import { consumeChangePreview, replayChangeReceipt, storeChangeConfirmation } from './previewConfirm'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import {
  DomainIdSchema,
  EmbeddingProfileSchema,
  SourceIRSchema,
  SemanticUnitSchema,
  ProjectionBuildResultSchema,
  sameSource,
  type EmbeddingProfile
} from '@shared/ragCore'
import type {
  CandidateBuild,
  ChangePreview,
  ChangeImpact,
  DraftLogicalChange,
  DraftProjectionChanges,
  DraftInfo,
  OverrideConflict,
  HealthPatch
} from '@shared/knowledgeHealth'
import { MediaTimeChangeSchema } from '@shared/knowledgeMediaTime'
import { SpeakerReferenceChangeSchema } from '@shared/knowledgeSpeakerReference'
import { captureSpeakerReferenceState } from './speakerReferences'
import { captureFrozenHumanMediaCueAuthority, assertHumanMediaCueCurrent } from './humanMediaCue'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload } from '../../db/derivedPayloads'
import { createLogicalContentLayout } from '../../lib/logicalContent'
import { projectionCoverage } from '../ai/projectionCoverage'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { buildRetrievalProjections, lexicalProjectionPlan, type ProjectionPlan } from '../ai/projections'
import { withInstalledEmbeddingSession } from '../ai/localEmbedding'
import { readConfiguredCloudSpace } from '../ai/cloudEmbedding'
import { freeze } from '../ai/representationEncoding'
import { assertEmbeddingSpace, embeddingConfiguration, localEmbeddingProfile } from '../ai/embeddingProfile'
import { enqueue } from '../jobs'
import { createKnowledgeAccess, authorizedPayloadScope } from './access'
import { captureOriginal, type OriginalProof } from './sourceInput'
import { embeddingAccess, jobConfigurationHash } from './jobInput'
import { readRecipeSelection, readStoredRecipe, registerRecipe, selectRecipe } from './processingRecipe'
import { retainedMediaKeywordSelector } from './nativeObservationInput'
import { readDraftImpactDependencies } from './draftChangeImpact'
import { encodeDraftChange } from './draftChangeLimits'
import { getSqlite } from '../../db'
import type { RebaseRevision } from './drafts'
import type { DraftMaterialization } from './draftMaterialization'

type Selection = ReturnType<typeof readRecipeSelection>
type CorrectionRecipe = {
  selector: (typeof draftProjectionSelectors)[number] | ReturnType<typeof retainedMediaKeywordSelector>
  recipe: Selection
  mediaSelectionHash?: string
}
type Source = {
  base: RebaseRevision
  draftId: string
  editSequence: number
  draft: DraftInfo
  overrideChanges: OverrideConflict[]
  patches: HealthPatch[]
  constraintIds: string[]
}
export type FrozenDraftChange = {
  version: 'health-draft-change-v1'
  vaultId: string
  actor: string
  connectionId: string
  original: OriginalProof
  baseContentHash: string
  impactDependencyHash: string
  policyEpoch: number
  configurationHash: string
  active: ReturnType<RepresentationStore['active']>
  recipeSelector: string | null
  recipe: Selection | null
  mediaSelectionHash?: string
  profile: EmbeddingProfile | null
  compatibilityEpoch: string | null
  title: string
  candidateManifestId: string
  materialization: DraftMaterialization
  projectionPlan: ProjectionPlan | null
  preview: ChangePreview
}
export type DraftChangeRow = {
  preview_id: string
  draft_id: string
  base_revision_id: string
  edit_sequence: number
  revision_id: string
  candidate_manifest_id: string
  actor: string
  payload_scope_key: string
  plan_payload_id: string | null
  content_hash: string
  availability: string
}
const hash = (value: unknown) => payloadHash(JSON.stringify(value))
const connectionIds = new WeakMap<Database.Database, string>()
function connectionId(connection: Database.Database): string {
  let id = connectionIds.get(connection)
  if (!id) {
    id = uuidv7()
    connectionIds.set(connection, id)
  }
  return id
}
const safeReason = (error: unknown) =>
  error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'PROJECTION_COMPONENT_UNAVAILABLE'
const draftProjectionSelectors = [
  'document-projection-v1',
  'pdf-projection-v1',
  'text-projection-v1',
  'code-projection-v1',
  'table-projection-v1',
  'native-projection-v1',
  'recognition-projection-v1',
  'media-projection-v1',
  'subtitles-projection-v1'
] as const

function legacyMediaParserMatches(db: Database.Database, retainedId: string, configuredId: string): boolean {
  const profile = db.prepare(
    'SELECT engine,package_version,model_hash,grammar_hash,runtime_capabilities,profile_hash FROM parser_profiles WHERE id=?'
  )
  const read = (id: string) => {
    const row = profile.get(id) as
      | {
          engine: string
          package_version: string
          model_hash: string | null
          grammar_hash: string | null
          runtime_capabilities: string
          profile_hash: string
        }
      | undefined
    if (
      !row ||
      row.engine !== 'jiwei-native-pipeline' ||
      row.package_version !== '1' ||
      row.grammar_hash !== null ||
      payloadHash(row.runtime_capabilities) !== row.profile_hash
    )
      return null
    const { workerBuildHash, ...capabilities } = JSON.parse(row.runtime_capabilities) as {
      workerBuildHash?: string
      protocol?: string
      family?: string
      speech?: { hash: string; runtimeHash: string }
    }
    if (
      capabilities.protocol !== 'jiwei-native-pipeline-v1' ||
      capabilities.family !== 'media' ||
      !capabilities.speech ||
      capabilities.speech.hash !== row.model_hash ||
      !/^[a-f0-9]{64}$/.test(capabilities.speech.hash) ||
      !/^[a-f0-9]{64}$/.test(capabilities.speech.runtimeHash)
    )
      return null
    return { workerBuildHash, capabilities }
  }
  const retained = read(retainedId),
    configured = read(configuredId)
  return (
    !!retained &&
    !!configured &&
    typeof retained.workerBuildHash === 'string' &&
    /^[a-f0-9]{64}$/.test(retained.workerBuildHash) &&
    configured.workerBuildHash === undefined &&
    hash(retained.capabilities) === hash(configured.capabilities)
  )
}

function readRetainedMediaKeywordRecipe(
  db: Database.Database,
  retained: ReturnType<typeof readStoredRecipe>,
  parserProfileId: string,
  prepare: boolean
): CorrectionRecipe {
  const projected = { ...retained.config, embeddingProfileId: null }
  if (
    projected.algorithm !== 'media-structure' ||
    projected.version !== 2 ||
    projected.parserProfileId !== parserProfileId ||
    projected.prosePolicy ||
    projected.prosePolicies
  )
    throw new Error('RECIPE_UNCONFIGURED')
  const selected = readRecipeSelection(db, 'media-projection-v1'),
    selectedParser = selected.config.parserProfileId
  if (
    !selectedParser ||
    hash({ ...projected, parserProfileId: selectedParser }) !== hash(selected.config) ||
    !legacyMediaParserMatches(db, parserProfileId, selectedParser)
  )
    throw new Error('RECIPE_UNCONFIGURED')
  // A correction materializes the retained SourceIR and carries its parser
  // identity. Only the projection recipe changes, and ordinary ingest keeps
  // its selected parser. Separate retained recipes can coexist across files.
  const selector = retainedMediaKeywordSelector(retained.id)
  if (prepare && !db.prepare('SELECT 1 FROM processing_recipe_selection WHERE selector=?').get(selector))
    db.transaction(() => selectRecipe(db, selector, registerRecipe(db, projected).id))()
  const recipe = readRecipeSelection(db, selector)
  if (hash(recipe.config) !== hash(projected)) throw new Error('RECIPE_UNCONFIGURED')
  return { selector, recipe, mediaSelectionHash: hash(selected) }
}

export function readDraftCorrectionRecipe(
  connection: Database.Database,
  baseRecipeId: string,
  parserProfileId: string | null,
  options?: { prepare: true }
): CorrectionRecipe {
  if (!parserProfileId) throw new Error('RECIPE_UNCONFIGURED')
  const configured = connection
    .prepare(
      `SELECT s.selector,s.recipe_id FROM processing_recipe_selection s
       JOIN processing_recipes r ON r.id=s.recipe_id
       WHERE s.selector IN (SELECT value FROM json_each(?))
         AND json_extract(r.config,'$.parserProfileId')=? ORDER BY s.selector`
    )
    .all(JSON.stringify(draftProjectionSelectors), parserProfileId) as {
    selector: (typeof draftProjectionSelectors)[number]
    recipe_id: string
  }[]
  const exact = configured.filter(({ recipe_id }) => recipe_id === baseRecipeId),
    read = ({ selector }: (typeof configured)[number]) => ({ selector, recipe: readRecipeSelection(connection, selector) })
  if (exact.length === 1) return read(exact[0])
  if (exact.length || !DomainIdSchema.safeParse(baseRecipeId).success) throw new Error('RECIPE_UNCONFIGURED')
  const retained = readStoredRecipe(connection, baseRecipeId)
  if (!configured.length) return readRetainedMediaKeywordRecipe(connection, retained, parserProfileId, options?.prepare === true)
  // An embedding switch preserves authored revisions. They can use the newly
  // selected projection recipe when their parser and segmentation still match.
  // Every other recipe field participates, including any calibrated policy.
  const structure = (config: Selection['config']) => JSON.stringify({ ...config, embeddingProfileId: null }),
    compatible = configured
      .map(read)
      .filter(
        ({ recipe }) =>
          recipe.config.embeddingProfileId !== retained.config.embeddingProfileId && structure(recipe.config) === structure(retained.config)
      )
  if (compatible.length !== 1) throw new Error('RECIPE_UNCONFIGURED')
  return compatible[0]
}

function correctionRecipeIsCurrent(db: Database.Database, selector: string, recipe: Selection, mediaSelectionHash?: string): boolean {
  return (
    hash(readRecipeSelection(db, selector)) === hash(recipe) &&
    (!mediaSelectionHash || hash(readRecipeSelection(db, 'media-projection-v1')) === mediaSelectionHash)
  )
}

function mediaTimeChanges(base: RebaseRevision, plan: DraftMaterialization, patches: readonly HealthPatch[]) {
  return patches
    .filter((patch) => patch.type === 'media_time')
    .map((patch) => {
      const id = patch.unitRef.unitId,
        before = base.revision.sourceIR!.nodes.find((node) => node.id === id)!,
        after = plan.sourceIR.nodes.find((node) => node.id === id)!
      return MediaTimeChangeSchema.parse({
        nodeId: id,
        nativeRef: patch.mediaRef,
        before: before.mediaTimeOverride ?? null,
        after: after.mediaTimeOverride ?? null,
        durationMs: { state: 'unknown' as const, value: null, reasonCode: 'MEDIA_DURATION_NOT_PROVEN' }
      })
    })
}
function speakerReferenceChanges(base: RebaseRevision, plan: DraftMaterialization, patches: readonly HealthPatch[]) {
  return patches
    .filter((patch) => patch.type === 'speaker_reference')
    .map((patch) => {
      const id = patch.unitRef.unitId,
        before = base.revision.sourceIR!.nodes.find((node) => node.id === id)!,
        after = plan.sourceIR.nodes.find((node) => node.id === id)!
      return SpeakerReferenceChangeSchema.parse({
        nodeId: id,
        nativeRef: patch.mediaRef,
        before: before.speakerReferenceOverride ?? null,
        after: after.speakerReferenceOverride ?? null
      })
    })
}

function logicalChanges(base: RebaseRevision, plan: DraftMaterialization): DraftLogicalChange[] {
  const before = new Map(base.revision.units.map((item) => [item.unit.unitId, item])),
    after = new Map(plan.units.map((unit) => [unit.unitId, unit])),
    layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId)
  return [...new Set([...before.keys(), ...after.keys()])].map((id) => {
    const old = before.get(id),
      unit = after.get(id)
    return {
      unitId: id,
      before: old?.unit ?? null,
      after: unit ?? null,
      beforeTextHash: old?.contentHash ?? null,
      afterTextHash: unit ? payloadHash(layout.content(layout.bodies.get(id)!)) : null,
      beforeText: old?.text ?? null,
      afterText: unit ? layout.content(layout.bodies.get(id)!) : null
    }
  })
}

function encodingChanges(
  plan: DraftMaterialization,
  projections: ProjectionPlan | null,
  unavailable: string | null,
  pendingCloud: boolean
): ChangePreview['encodingChanges'] {
  const layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId),
    reasons = new Map<string, string>(),
    canPlan = pendingCloud || (projections && ['complete', 'partial'].includes(projections.result.status))
  for (const item of projections?.coverage.uncovered ?? []) {
    const body = layout.bodies.get(item.unitId)
    if (body) for (const span of layout.spans(body)) reasons.set(JSON.stringify(span), item.reasonCode)
  }
  return plan.unencodedSpans.map((span) => {
    const reason = reasons.get(JSON.stringify(span))
    return {
      span,
      text: span.textRange ? layout.textMap.resolve(span).text : null,
      state: !canPlan ? 'unavailable' : reason ? 'uncovered' : 'pending',
      reasonCode: !canPlan
        ? (unavailable ??
          (projections && projections.result.status !== 'complete' ? projections.result.reasonCode : 'PROJECTION_COMPONENT_UNAVAILABLE'))
        : (reason ?? 'CANDIDATE_NOT_BUILT')
    }
  })
}

function impact(
  dependencies: ReturnType<typeof readDraftImpactDependencies>,
  source: Source,
  plan: DraftMaterialization,
  projections: ProjectionPlan | null
): ChangeImpact {
  const root = source.base.ref
  return {
    sourceRefs: [root],
    semanticUnitIds: [
      ...new Set([...source.base.revision.units.map((item) => item.unit.unitId), ...plan.units.map((unit) => unit.unitId)])
    ],
    projectionIds: [
      ...new Set([
        ...source.base.revision.projections.map((item) => item.projectionId),
        ...(projections?.result.data ?? []).map((item) => item.projectionId)
      ])
    ],
    indexIds: dependencies.indexIds,
    evidenceBundleIds: dependencies.evidenceBundleIds,
    caseIds: dependencies.caseIds,
    caseCount: dependencies.caseCount,
    // Legacy/not-retained histories have no complete cross-message denominator.
    // Existing registrations are observable, independently of send/final use.
    citationCount: { state: 'unknown', value: null, reasonCode: 'CITATION_CAPTURE_INCOMPLETE' },
    observedCitationCount: dependencies.observedCitationCount,
    unencodedSpans: plan.unencodedSpans,
    overrideConflicts: source.draft.conflicts
  }
}

/** Freeze the exact logical draft. A configured cloud model measures and
 * encodes its inputs only in a confirmed correction job. */
export async function createDraftChangePreview(
  opened: OpenedRepresentationVault,
  actor: string,
  source: Source,
  materialization: DraftMaterialization,
  owner: { assertCurrent(): void; assertPersist(): void }
): Promise<ChangePreview> {
  const db = opened.connection,
    access = createKnowledgeAccess(db, opened.vaultId),
    policy = { epoch: access.policyStamp().epoch, connectionId: connectionId(db) },
    configurationHash = jobConfigurationHash(db),
    store = new RepresentationStore(opened),
    active = store.active(),
    original = await captureOriginal(opened, source.base.ref)
  owner.assertCurrent()
  if (
    original.proof.sourceEpoch !== source.base.row.source_epoch ||
    original.proof.snapshotHash !== source.base.revision.sourceIR!.snapshotHash
  )
    throw new Error('STALE_INPUT')
  const titleNow = () =>
      (
        db
          .prepare(`SELECT title FROM ${source.base.ref.entityType === 'note' ? 'notes' : 'sources'} WHERE id=?`)
          .get(source.base.ref.entityId) as { title: string } | undefined
      )?.title,
    title = titleNow()
  if (typeof title !== 'string') throw new Error('STALE_INPUT')
  const authorization = () => access.authorize({ rootRef: source.base.ref, purpose: 'persistence', sink: { type: 'local' } }),
    permissionHash = hash([opened.vaultId, actor, policy, authorization()])
  let selected: ReturnType<typeof readDraftCorrectionRecipe> | null = null,
    profile: EmbeddingProfile | null = null,
    epoch: string | null = null,
    projectionPlan: ProjectionPlan | null = null,
    unavailable: string | null = null,
    spaceVerified = false,
    spaceStamp: string | null = null,
    pendingCloud = false
  const readSpaceMetadata = (id: string) =>
    db.transaction(() => ({
      row: db.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(id) as
        { profile: string; profile_hash: string } | undefined,
      latest: db.prepare('SELECT * FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch DESC LIMIT 1').get(id) as
        { id: string } | undefined
    }))()
  const assertCurrent = () => {
    owner.assertCurrent()
    original.assertCurrent()
    if (
      connectionId(db) !== policy.connectionId ||
      access.policyStamp().epoch !== policy.epoch ||
      hash([opened.vaultId, actor, policy, authorization()]) !== permissionHash ||
      jobConfigurationHash(db) !== configurationHash ||
      hash(store.active()) !== hash(active) ||
      titleNow() !== title
    )
      throw new Error('STALE_PREVIEW')
    if (selected && !correctionRecipeIsCurrent(db, selected.selector, selected.recipe, selected.mediaSelectionHash))
      throw new Error('STALE_PREVIEW')
    if (spaceStamp && selected && hash(readSpaceMetadata(selected.recipe.config.embeddingProfileId!)) !== spaceStamp)
      throw new Error('STALE_PREVIEW')
    if (profile && epoch && spaceVerified) assertEmbeddingSpace(db, { profile, epochId: epoch })
  }
  try {
    // Conflicted intent is reviewable but never grants counting/encoding or a
    // candidate. The tentative logical diff contains mapped operations only;
    // unresolved originals are separately retained in the impact list.
    if (source.draft.validity !== 'valid') throw new Error('DRAFT_CONFLICT')
    selected = readDraftCorrectionRecipe(db, source.base.row.recipe_id, source.base.revision.sourceIR!.parserProfileId, { prepare: true })
    const projectionIdentity = {
      sourceIR: materialization.sourceIR,
      revisionId: materialization.revisionId,
      recipeId: selected.recipe.id,
      sourceEpoch: original.proof.sourceEpoch,
      policyEpoch: policy.epoch
    }
    const profileId = selected.recipe.config.embeddingProfileId
    if (profileId === null) {
      projectionPlan = lexicalProjectionPlan(projectionIdentity)
    } else {
      const metadata = readSpaceMetadata(profileId),
        { row, latest } = metadata
      spaceStamp = hash(metadata)
      if (!row || payloadHash(row.profile) !== row.profile_hash || !latest) throw new Error('EMBEDDING_SPACE_UNVERIFIED')
      profile = EmbeddingProfileSchema.parse(JSON.parse(row.profile))
      epoch = latest.id
      assertCurrent()
      assertEmbeddingSpace(db, { profile, epochId: epoch })
      spaceVerified = true
      if (access.authorize(embeddingAccess(source.base.ref, profile)).decision !== 'allowed') throw new Error('RESTRICTED')
      const frozenProfile = profile
      if (profile.model.mode === 'remote') {
        const configured = readConfiguredCloudSpace(db)
        if (configured?.profile.id !== profile.id || configured.epochId !== epoch) throw new Error('SELECTED_PROFILE_UNAVAILABLE')
        pendingCloud = true
      } else {
        projectionPlan = await withInstalledEmbeddingSession(
          async (session) => {
            const check = () => {
              assertCurrent()
              session.assertCurrent()
            }
            check()
            if (embeddingConfiguration(localEmbeddingProfile(session)) !== embeddingConfiguration(frozenProfile))
              throw new Error('EMBEDDING_SESSION_PROFILE_MISMATCH')
            return buildRetrievalProjections(
              { ...projectionIdentity, semanticUnits: materialization.units, profile: frozenProfile, title },
              {
                assertCurrent: check,
                count: async (text) => {
                  check()
                  const count = await session.count(text)
                  check()
                  return count
                }
              }
            )
          },
          { assertCurrent }
        )
      }
    }
    assertCurrent()
    if (projectionPlan)
      materialization.sourceIR = {
        ...materialization.sourceIR,
        contentInventory: projectionCoverage(materialization.sourceIR, materialization.units, projectionPlan)
      }
  } catch (error) {
    // A capability failure is visible, never a fabricated empty projection list.
    // Authority/configuration changes still fail the entire preview.
    assertCurrent()
    unavailable = safeReason(error)
    pendingCloud = false
  }
  const keywordOnly = projectionPlan?.result.status === 'complete' && projectionPlan.result.embeddingProfileId === null
  const projectionChanges: DraftProjectionChanges = keywordOnly
    ? { state: 'keyword_only', count: { state: 'known', value: 0, unit: 'projections' } }
    : pendingCloud
      ? { state: 'pending_cloud', count: { state: 'unknown', value: null, reasonCode: 'CANDIDATE_NOT_BUILT' } }
      : projectionPlan?.result.status === 'complete'
        ? {
            state: 'ready',
            count: { state: 'known', value: projectionPlan.result.data!.length, unit: 'projections' },
            projections: projectionPlan.result.data!
          }
        : {
            state: 'unavailable',
            count: { state: 'unknown', value: null, reasonCode: unavailable ?? projectionPlan?.result.reasonCode ?? 'VECTOR_UNCOVERED' },
            reasonCode: unavailable ?? projectionPlan?.result.reasonCode ?? 'VECTOR_UNCOVERED'
          }
  const dependencies = readDraftImpactDependencies(db, source.base.ref, source.base.revision.revision.id),
    now = Date.now(),
    previewId = uuidv7(),
    preview: ChangePreview = {
      previewToken: previewId,
      expiresAt: now + 600_000,
      vaultId: opened.vaultId,
      scopeHash: hash([source.base.ref, source.base.scope, original.proof, source.draftId, source.editSequence, source.constraintIds]),
      baseManifestId: active?.manifest.id ?? null,
      permissionHash,
      configurationHash,
      draftId: source.draftId,
      editSequence: source.editSequence,
      patches: source.patches,
      draftValidity: source.draft.validity,
      rebase: source.draft.rebase ?? null,
      overrideChanges: source.overrideChanges,
      impact: impact(dependencies, source, materialization, projectionPlan),
      baseRevisionId: source.base.revision.revision.id,
      logicalChanges: logicalChanges(source.base, materialization),
      mediaTimeChanges: mediaTimeChanges(source.base, materialization, source.patches),
      speakerReferenceChanges: speakerReferenceChanges(source.base, materialization, source.patches),
      beforeProjections: source.base.revision.projections,
      plannedProjections: projectionPlan?.result.data ?? [],
      encodingChanges: keywordOnly ? [] : encodingChanges(materialization, projectionPlan, unavailable, pendingCloud),
      projectionChanges
    },
    frozen: FrozenDraftChange = {
      version: 'health-draft-change-v1',
      vaultId: opened.vaultId,
      actor,
      connectionId: policy.connectionId,
      original: original.proof,
      baseContentHash: source.base.row.content_hash,
      impactDependencyHash: dependencies.hash,
      policyEpoch: policy.epoch,
      configurationHash,
      active,
      recipeSelector: selected?.selector ?? null,
      recipe: selected?.recipe ?? null,
      ...(selected?.mediaSelectionHash && { mediaSelectionHash: selected.mediaSelectionHash }),
      profile,
      compatibilityEpoch: epoch,
      title,
      candidateManifestId: uuidv7(),
      materialization,
      projectionPlan,
      preview
    },
    bytes = encodeDraftChange(frozen),
    contentHash = payloadHash(bytes),
    artifactScope = {
      ownerType: 'artifact' as const,
      ownerId: `change_preview:${previewId}` as const,
      lifecycle: JSON.stringify(['draft_change', now])
    },
    metadata = Buffer.from(
      JSON.stringify({
        version: 'draft-change-impact-v1',
        draftId: source.draftId,
        editSequence: source.editSequence,
        sourceRefs: preview.impact.sourceRefs,
        unitIds: preview.impact.semanticUnitIds,
        projectionIds: preview.impact.projectionIds,
        indexIds: preview.impact.indexIds,
        evidenceBundleIds: preview.impact.evidenceBundleIds,
        caseIds: preview.impact.caseIds,
        caseCount: preview.impact.caseCount,
        citationCount: preview.impact.citationCount,
        observedCitationCount: preview.impact.observedCitationCount,
        projectionCount: projectionChanges.count
      })
    )
  return db.transaction(() => {
    assertCurrent()
    owner.assertPersist()
    if (readDraftImpactDependencies(db, source.base.ref, source.base.revision.revision.id).hash !== dependencies.hash)
      throw new Error('STALE_PREVIEW')
    const planId = putDerivedPayload(db, source.base.scope, bytes, now),
      impactId = putDerivedPayload(db, artifactScope, metadata, now)
    db.prepare(
      `INSERT INTO change_previews(id,payload_scope_key,draft_id,action,base_manifest_id,content_hash,permission_hash,config_hash,impact_payload_id,expires_at,availability,created_at)
      VALUES(?,?,?,'draft_change',?,?,?,?,?,?,'available',?)`
    ).run(
      previewId,
      payloadScopeKey(artifactScope),
      source.draftId,
      preview.baseManifestId,
      contentHash,
      permissionHash,
      configurationHash,
      impactId,
      preview.expiresAt,
      now
    )
    db.prepare(
      `INSERT INTO draft_change_plans(id,preview_id,draft_id,base_revision_id,edit_sequence,revision_id,candidate_manifest_id,actor,payload_scope_key,plan_payload_id,content_hash,availability,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'available',?)`
    ).run(
      previewId,
      previewId,
      source.draftId,
      source.base.revision.revision.id,
      source.editSequence,
      materialization.revisionId,
      frozen.candidateManifestId,
      actor,
      payloadScopeKey(source.base.scope),
      planId,
      contentHash,
      now
    )
    return preview
  })()
}

/** Read immutable source-owned bytes only after the actual draft/source owner
 * has authorized this base. The returned data never grants queue authority. */
export function readFrozenDraftChange(opened: OpenedRepresentationVault, actor: string, previewId: string, base: RebaseRevision) {
  const db = opened.connection,
    row = db.prepare('SELECT * FROM draft_change_plans WHERE preview_id=?').get(previewId) as DraftChangeRow | undefined
  if (!row) throw new Error('NOT_FOUND')
  if (row.actor !== actor || row.base_revision_id !== base.revision.revision.id || row.payload_scope_key !== payloadScopeKey(base.scope))
    throw new Error('RESTRICTED')
  const bytes = row.plan_payload_id && row.availability === 'available' ? readDerivedPayload(db, row.plan_payload_id, base.scope) : null
  if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('NO_PAYLOAD')
  const value = JSON.parse(bytes.toString()) as FrozenDraftChange
  if (
    value.version !== 'health-draft-change-v1' ||
    value.vaultId !== opened.vaultId ||
    value.actor !== actor ||
    value.preview.previewToken !== previewId ||
    value.preview.draftId !== row.draft_id ||
    value.preview.editSequence !== row.edit_sequence ||
    value.preview.baseRevisionId !== row.base_revision_id ||
    value.materialization.revisionId !== row.revision_id ||
    value.candidateManifestId !== row.candidate_manifest_id ||
    value.baseContentHash !== base.row.content_hash ||
    !sameSource(value.original.root, base.ref) ||
    value.original.sourceEpoch !== base.row.source_epoch ||
    value.original.snapshotHash !== base.revision.sourceIR!.snapshotHash
  )
    throw new Error('NO_PAYLOAD')
  SourceIRSchema.parse(value.materialization.sourceIR)
  value.materialization.units.forEach((unit) => SemanticUnitSchema.parse(unit))
  if (value.projectionPlan) ProjectionBuildResultSchema.parse(value.projectionPlan.result)
  return { row, frozen: freeze(value) }
}

export function projectionMatchesDraft(frozen: FrozenDraftChange, plan: ProjectionPlan): boolean {
  const { result } = plan,
    { recipe, materialization, original } = frozen
  return (
    !!recipe &&
    result.status === 'complete' &&
    !!result.data &&
    result.revisionId === materialization.revisionId &&
    result.recipeId === recipe.id &&
    result.parserProfileId === materialization.sourceIR.parserProfileId &&
    sameSource(result.rootRef, original.root) &&
    result.snapshotHash === original.snapshotHash &&
    result.sourceEpoch === original.sourceEpoch &&
    result.policyEpoch === frozen.policyEpoch &&
    result.embeddingProfileId === recipe.config.embeddingProfileId
  )
}

export function canBuildDraftChange(frozen: FrozenDraftChange): boolean {
  const { recipe, recipeSelector, profile, projectionPlan: plan, compatibilityEpoch } = frozen,
    state = frozen.preview.projectionChanges.state
  if (!recipe || !recipeSelector) return false
  if (state === 'pending_cloud')
    return (
      plan === null && profile?.model.mode === 'remote' && profile.id === recipe.config.embeddingProfileId && compatibilityEpoch !== null
    )
  if (!plan || !projectionMatchesDraft(frozen, plan)) return false
  if (state === 'keyword_only')
    return (
      plan.result.embeddingProfileId === null &&
      plan.result.data?.length === 0 &&
      plan.inputs.length === 0 &&
      frozen.profile === null &&
      frozen.compatibilityEpoch === null
    )
  return (
    state === 'ready' &&
    frozen.profile?.model.mode === 'local' &&
    frozen.profile.id === plan.result.embeddingProfileId &&
    frozen.compatibilityEpoch !== null
  )
}

/** Confirmed jobs may resume on a new connection after restart. The durable
 * confirmation binds the old token; a fresh queue guard supplies live authority.
 * Expiry/connection identity still apply to an unconsumed confirmation request. */
export function createFrozenCorrectionInputCheck(opened: OpenedRepresentationVault, frozen: FrozenDraftChange): () => void {
  const db = opened.connection,
    access = createKnowledgeAccess(db, opened.vaultId),
    references = captureSpeakerReferenceState(frozen.materialization.sourceIR, []),
    mediaAuthority = captureFrozenHumanMediaCueAuthority(
      opened,
      frozen.actor,
      frozen.original.root,
      frozen.preview.baseRevisionId,
      frozen.preview.patches
    )
  // Reuse the admitted owners, never their authorization decisions. Every
  // model boundary still reads current policy and source/config. The complete
  // queue binding below additionally requires the original active generation.
  return () => {
    references.assertCurrent()
    if (mediaAuthority) assertHumanMediaCueCurrent(mediaAuthority)
    const policy = { epoch: access.policyStamp().epoch, connectionId: frozen.connectionId },
      auth = access.authorize({ rootRef: frozen.original.root, purpose: 'persistence', sink: { type: 'local' } }),
      base = db
        .prepare('SELECT content_hash,source_epoch,availability FROM representation_revisions WHERE id=?')
        .get(frozen.preview.baseRevisionId) as { content_hash: string; source_epoch: number; availability: string } | undefined,
      title = (
        db
          .prepare(`SELECT title FROM ${frozen.original.root.entityType === 'note' ? 'notes' : 'sources'} WHERE id=?`)
          .get(frozen.original.root.entityId) as { title: string } | undefined
      )?.title
    if (
      frozen.vaultId !== opened.vaultId ||
      policy.epoch !== frozen.policyEpoch ||
      hash([opened.vaultId, frozen.actor, policy, auth]) !== frozen.preview.permissionHash ||
      jobConfigurationHash(db) !== frozen.configurationHash ||
      !base ||
      base.content_hash !== frozen.baseContentHash ||
      base.source_epoch !== frozen.original.sourceEpoch ||
      base.availability !== 'available' ||
      title !== frozen.title
    )
      throw new Error('STALE_INPUT')
    if (
      !frozen.recipeSelector ||
      !frozen.recipe ||
      !correctionRecipeIsCurrent(db, frozen.recipeSelector, frozen.recipe, frozen.mediaSelectionHash)
    )
      throw new Error('STALE_INPUT')
    if (frozen.preview.projectionChanges.state === 'keyword_only') return
    if (!frozen.profile || !frozen.compatibilityEpoch) throw new Error('STALE_INPUT')
    if (
      frozen.profile.model.mode === 'remote' &&
      access.authorize(embeddingAccess(frozen.original.root, frozen.profile)).decision !== 'allowed'
    )
      throw new Error('RESTRICTED')
    const latest = db
      .prepare('SELECT id FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch DESC LIMIT 1')
      .get(frozen.profile.id) as { id: string } | undefined
    if (latest?.id !== frozen.compatibilityEpoch) throw new Error('STALE_INPUT')
    assertEmbeddingSpace(db, { profile: frozen.profile, epochId: frozen.compatibilityEpoch })
    // Related cases/citations are an impact snapshot validated at confirmation.
    // Later old-index reads must not invalidate an already approved build.
    // Publication separately requires its current evaluation and impact gate.
  }
}

/** A queue build never ignores its active generation. Read-only currentness
 * may classify this difference only after the exact same input checks pass. */
export function createFrozenCorrectionBindingCheck(opened: OpenedRepresentationVault, frozen: FrozenDraftChange): () => void {
  const assertInputsCurrent = createFrozenCorrectionInputCheck(opened, frozen),
    store = new RepresentationStore(opened)
  return () => {
    assertInputsCurrent()
    if (hash(store.active()) !== hash(frozen.active)) throw new Error('STALE_INPUT')
  }
}

export async function confirmDraftChange(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: HealthInput<'confirmChange'>,
  readBase: (draftId: string, revisionId: string, sequence: number) => RebaseRevision
): Promise<CandidateBuild> {
  const input = healthInputs.confirmChange.safeParse(raw)
  if (!input.success || !DomainIdSchema.safeParse(input.data.previewToken).success) throw new Error('INVALID_INPUT')
  const db = opened.connection,
    row = db.prepare('SELECT * FROM draft_change_plans WHERE preview_id=?').get(input.data.previewToken) as DraftChangeRow | undefined
  if (!row) throw new Error('NOT_FOUND')
  if (row.actor !== actor) throw new Error('RESTRICTED')
  const base = readBase(row.draft_id, row.base_revision_id, row.edit_sequence),
    { frozen } = readFrozenDraftChange(opened, actor, row.preview_id, base),
    original = await captureOriginal(opened, base.ref),
    access = createKnowledgeAccess(db, opened.vaultId),
    store = new RepresentationStore(opened)
  const references = captureSpeakerReferenceState(frozen.materialization.sourceIR, [])
  const assertCurrent = () => {
    references.assertCurrent()
    original.assertCurrent()
    const policy = { epoch: access.policyStamp().epoch, connectionId: connectionId(db) },
      auth = access.authorize({ rootRef: base.ref, purpose: 'persistence', sink: { type: 'local' } }),
      scope = authorizedPayloadScope(auth)
    if (
      policy.connectionId !== frozen.connectionId ||
      policy.epoch !== frozen.policyEpoch ||
      !scope ||
      payloadScopeKey(scope) !== row.payload_scope_key ||
      hash([opened.vaultId, actor, policy, auth]) !== frozen.preview.permissionHash ||
      jobConfigurationHash(db) !== frozen.configurationHash ||
      hash(store.active()) !== hash(frozen.active) ||
      hash(original.proof) !== hash(frozen.original) ||
      frozen.preview.expiresAt <= Date.now()
    )
      throw new Error('STALE_PREVIEW')
    if (
      frozen.recipeSelector &&
      (!frozen.recipe || !correctionRecipeIsCurrent(db, frozen.recipeSelector, frozen.recipe, frozen.mediaSelectionHash))
    )
      throw new Error('STALE_PREVIEW')
    if (readDraftImpactDependencies(db, base.ref, row.base_revision_id).hash !== frozen.impactDependencyHash)
      throw new Error('STALE_PREVIEW')
    if (frozen.profile && frozen.compatibilityEpoch) {
      const latest = db
        .prepare('SELECT id FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch DESC LIMIT 1')
        .get(frozen.profile.id) as { id: string } | undefined
      if (latest?.id !== frozen.compatibilityEpoch) throw new Error('STALE_PREVIEW')
      const projectionState = frozen.preview.projectionChanges.state
      if (projectionState === 'ready' || projectionState === 'pending_cloud') {
        if (frozen.profile.model.mode === 'remote' && access.authorize(embeddingAccess(base.ref, frozen.profile)).decision !== 'allowed')
          throw new Error('RESTRICTED')
        try {
          assertEmbeddingSpace(db, { profile: frozen.profile, epochId: frozen.compatibilityEpoch })
        } catch (error) {
          // A revoked/expired space invalidates the reviewed configuration.
          // Unexpected storage/integrity failures retain their original error.
          if (error instanceof Error && error.message === 'EMBEDDING_SPACE_UNVERIFIED') throw new Error('STALE_PREVIEW', { cause: error })
          throw error
        }
      }
    }
  }
  assertCurrent()
  if (frozen.preview.draftValidity === 'conflicted' || frozen.preview.impact.overrideConflicts.length) throw new Error('DRAFT_CONFLICT')
  if (!canBuildDraftChange(frozen)) throw new Error('UNSUPPORTED')
  return db
    .transaction(() => {
      assertCurrent()
      if (getSqlite() !== db) throw new Error('WRONG_VAULT')
      readBase(row.draft_id, row.base_revision_id, row.edit_sequence)
      const replay = replayChangeReceipt(db, 'draft_confirmation', actor, input.data, {
        recoverByToken: true,
        conflictCode: 'STALE_PREVIEW'
      })
      if (replay !== null) return JSON.parse(replay) as CandidateBuild
      const now = Date.now()
      consumeChangePreview(db, 'draft_change', row.preview_id, now)
      const jobId = enqueue(
          'health.correction',
          { vaultId: opened.vaultId, previewId: row.preview_id, actor },
          { dedupeKey: `health-correction:${row.preview_id}` }
        ),
        result: CandidateBuild = {
          candidateManifestId: row.candidate_manifest_id,
          purpose: 'health_correction',
          state: 'building',
          job: {
            vaultId: opened.vaultId,
            jobId,
            status: 'queued',
            actualTargets: [base.ref],
            unprocessed: [],
            allowedActions: ['pause', 'cancel']
          },
          baseManifestId: frozen.preview.baseManifestId
        }
      storeChangeConfirmation(db, {
        recordType: 'draft_confirmation',
        id: uuidv7(),
        previewId: row.preview_id,
        actor,
        idempotencyKey: input.data.idempotencyKey,
        createdAt: now,
        jobId,
        receipt: JSON.stringify(result)
      })
      return result
    })
    .immediate()
}
