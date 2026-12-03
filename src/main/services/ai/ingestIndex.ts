import { v7 as uuidv7 } from 'uuid'
import { CODE_EXTS, MEDIA_EXTS } from '@shared/attachments'
import { FORMATS } from '@shared/formats'
import { IndexCandidateReceiptSchema, type SourceIR, type IndexCandidateReceipt } from '@shared/ragCore'
import { getSettings } from '../settings'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { readQuery } from '../../db/readQuery'
import { createLogicalContentLayout } from '../../lib/logicalContent'
import { projectionCoverage } from './projectionCoverage'
import { currentRepresentationVault } from './requestReader'
import type { OpenedRepresentationVault, RevisionBundle, VaultRef } from './representationStore'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import { publishIngestRevision, requiresIndexCandidate } from '../knowledgeHealth/ingestCandidate'
import { buildIndexCandidate, publishIndexCandidate, findReusableIndexCandidate } from '../knowledgeHealth/candidate'
import type { JobInput } from '../knowledgeHealth/jobInput'
import { StaleInputError } from '../knowledgeHealth/sourceInput'
import { enqueue, registerJobKind, redactedJobFailure, captureJobWorkerBuild, JobDeferred } from '../jobs'
import { documentComponent, projectDocumentJob, configureInstalledDocumentProjection } from '../parsers/documentJobs'
import { projectCodeJob } from '../parsers/codeJobs'
import { DOCUMENT_PIPELINE_HASH } from '../parsers/documentRuntime'
import {
  BUILTIN_CODE_ENGINE,
  configureInstalledBuiltinCodeProjection,
  projectBuiltinCodeJob,
  selectedCodeParserEngine,
  BUILTIN_DOCUMENT_ENGINE,
  configureInstalledBuiltinDocumentProjection,
  doclingComponentInstalled,
  projectBuiltinDocumentJob,
  selectedDocumentParserEngine
} from '../parsers/builtinDocument'
import { withInstalledEmbeddingSession } from './localEmbedding'
import { ingestEmbeddingAvailable } from './projectionJob'
import {
  localEmbeddingProfile,
  freezeEmbeddingSpace,
  assertEmbeddingSpace,
  disconnectRemoteEmbedding,
  readVerifiedEmbeddingSpace,
  type EmbeddingSpace
} from './embeddingProfile'
import { cloudIngestSpace, observeConfiguredCloudSpace, readConfiguredCloudSpace } from './cloudEmbedding'
import { setStatus } from './embedding'
import { projectTableJob, configureInstalledTableProjection } from '../parsers/tableJobs'
import { projectNativeJob, configureInstalledNativeProjection } from '../parsers/nativeJobs'
import { projectTextJob, configureInstalledTextProjection } from '../parsers/textProjection'
import { registerDraftCorrectionJob } from '../knowledgeHealth/draftCorrectionJob'
import { nativeObservationRevisionCurrent } from '../knowledgeHealth/nativeObservationInput'
import { registerActiveManifestRebuildJob } from './activeManifestRebuild'
import { enqueueEmbeddingIndexSwitch, registerEmbeddingIndexSwitchJob } from './embeddingIndexSwitch'
import { registerStrategyReprocessJob } from '../knowledgeHealth/strategyWork'
import { strategySlots, type StrategySourceFamily } from '../knowledgeHealth/strategySlots'
import { strategyRecipeCandidateOwned } from '../knowledgeHealth/strategyVisibility'
import { readRecipeSelection } from '../knowledgeHealth/processingRecipe'
import { userId } from '../device'

export type IngestRoot = { type: 'source' | 'note'; id: string }
type IngestRequest = IngestRoot & { mode?: 'candidate' | 'vector' }
type PublicationRequest = { candidate: IndexCandidateReceipt; gateRun: VaultRef; preview: VaultRef }
type Family = StrategySourceFamily
export function ingestFamilyOf(opened: OpenedRepresentationVault, root: IngestRoot): Family {
  if (root.type === 'note') return 'note'
  const row = opened.connection.prepare('SELECT a.ext FROM sources s JOIN assets a ON a.id=s.asset_id WHERE s.id=?').get(root.id) as
    { ext: string } | undefined
  if (row && ['srt', 'vtt'].includes(row.ext)) return 'subtitles'
  if (row && MEDIA_EXTS.has(row.ext)) return 'media'
  if (row && row.ext !== 'svg' && FORMATS[row.ext]?.kind === 'image') return 'recognition'
  if (row?.ext === 'txt') return 'text'
  if (row?.ext === 'pdf') return 'pdf'
  if (row && CODE_EXTS.includes(row.ext)) return 'code'
  if (row && ['xlsx', 'csv'].includes(row.ext)) return 'table'
  if (row && ['docx', 'pptx', 'md', 'markdown', 'html', 'htm', 'epub', 'doc'].includes(row.ext)) return 'document'
  throw new Error('INGEST_FORMAT_UNAVAILABLE')
}

/** Application/model lifecycle only. This verifies already installed resources;
 * imports and source jobs never install/download/configure their own engines. */
export async function configureInstalledIngest(
  opened: OpenedRepresentationVault,
  options: { reprobeCloud?: boolean; retrySwitch?: boolean } = {}
) {
  const settings = getSettings(opened.connection).ai,
    ai = JSON.stringify(settings),
    assertCurrent = () => {
      if (!opened.connection.open || JSON.stringify(getSettings(opened.connection).ai) !== ai)
        throw new Error('EMBEDDING_CONFIGURATION_CHANGED')
    }
  // Keyword retrieval never waits for a model: without an installed local
  // model every family is configured lexical-only (embeddingProfileId null).
  const withVectors = await ingestEmbeddingAvailable(opened.connection)
  assertCurrent()
  const { mode, providerId, model } = settings.embedding
  if (mode === 'cloud' && providerId && model) {
    const previous = readConfiguredCloudSpace(opened.connection)
    if (options.reprobeCloud || !previous) {
      const observed = await observeConfiguredCloudSpace(opened.connection, { assertCurrent }).catch(() => null)
      assertCurrent()
      if (observed) setStatus({ mode: 'cloud', state: cloudIngestSpace(opened.connection) ? 'ready' : 'starting', message: null })
      else {
        if (previous) disconnectRemoteEmbedding(opened.connection, previous)
        setStatus({ mode: 'cloud', state: 'error', message: 'CLOUD_EMBEDDING_VERIFICATION_FAILED' }, `cloud:${providerId}:${model}`)
      }
    }
  }
  const space = withVectors
      ? await withInstalledEmbeddingSession(
          async (session) => {
            assertCurrent()
            session.assertCurrent()
            const frozen = freezeEmbeddingSpace(opened.connection, localEmbeddingProfile(session))
            // A matching recipe cannot make a revoked or expired epoch usable.
            assertEmbeddingSpace(opened.connection, frozen)
            return frozen
          },
          { assertCurrent }
        )
      : cloudIngestSpace(opened.connection),
    assertSpace = () => {
      if (space) assertEmbeddingSpace(opened.connection, space)
    },
    worker = captureJobWorkerBuild(),
    docling = await doclingComponentInstalled()
  assertCurrent()
  const configurations = {
      text: () => configureInstalledTextProjection(opened),
      table: () => configureInstalledTableProjection(opened),
      note: () => configureInstalledNativeProjection(opened, 'note'),
      recognition: () => configureInstalledNativeProjection(opened, 'recognition'),
      media: () => configureInstalledNativeProjection(opened, 'media'),
      subtitles: () => configureInstalledNativeProjection(opened, 'subtitles'),
      document: () => configureInstalledBuiltinDocumentProjection(opened),
      pdf: () =>
        docling
          ? configureInstalledDocumentProjection(opened, undefined, 'pdf-projection-v1')
          : configureInstalledBuiltinDocumentProjection(opened, 'pdf-projection-v1'),
      code: () => configureInstalledBuiltinCodeProjection(opened)
    },
    results: { family: Family; state: 'ready' | 'unavailable'; reasonCode?: string }[] = []
  for (const family of Object.keys(configurations) as Family[]) {
    assertSpace()
    try {
      const speech = family === 'media' ? await (await import('../asr')).captureInstalledAsr() : null
      assertCurrent()
      worker.assertCurrent()
      speech?.assertCurrentSync()
      const selected = opened.connection
          .prepare(
            `SELECT r.config,p.engine,p.profile_hash,p.runtime_capabilities
        FROM processing_recipe_selection s JOIN processing_recipes r ON r.id=s.recipe_id
        JOIN parser_profiles p ON p.id=json_extract(r.config,'$.parserProfileId') WHERE s.selector=?`
          )
          .get(strategySlots[family].base) as
          { config: string; engine: string; profile_hash: string; runtime_capabilities: string } | undefined,
        config = selected ? JSON.parse(selected.config) : null,
        capabilities = selected ? JSON.parse(selected.runtime_capabilities) : null,
        parserCurrent =
          !!selected &&
          (family === 'document' || family === 'pdf'
            ? family === 'pdf' && docling
              ? selected.profile_hash === DOCUMENT_PIPELINE_HASH
              : selected.engine === BUILTIN_DOCUMENT_ENGINE &&
                capabilities.protocol === 'jiwei-builtin-document-v1' &&
                (family !== 'pdf' || capabilities.format === 'pdf')
            : family === 'code'
              ? selected.engine === BUILTIN_CODE_ENGINE && capabilities.protocol === 'jiwei-builtin-code-v1'
              : family === 'text'
                ? selected.engine === 'jiwei-original-text' && capabilities.protocol === 'jiwei-original-text-v1'
                : family === 'table'
                  ? selected.engine === 'jiwei-table-pipeline' && capabilities.protocol === 'jiwei-table-pipeline-v1'
                  : selected.engine === 'jiwei-native-pipeline' &&
                    capabilities.protocol === 'jiwei-native-pipeline-v1' &&
                    capabilities.family === family &&
                    (!speech ||
                      (capabilities.speech?.hash === speech.proof.hash && capabilities.speech?.runtimeHash === speech.proof.runtimeHash))),
        current = parserCurrent && config.embeddingProfileId === (space?.profile.id ?? null)
      // A changed installed component may refresh an uncalibrated default.
      // Preserve calibrated choices until their existing configuration owner
      // can revalidate them; never silently replace a human-calibrated recipe.
      if (!current && (config?.prosePolicy || config?.prosePolicies?.length)) throw new Error('INGEST_CALIBRATED_RECONFIGURATION_REQUIRED')
      if (!current) await configurations[family]()
      results.push({ family, state: 'ready' })
    } catch (error) {
      const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'INGEST_COMPONENT_UNAVAILABLE'
      results.push({ family, state: 'unavailable', reasonCode: code })
    }
  }
  assertSpace()
  assertCurrent()
  const target = withVectors ? space : readConfiguredCloudSpace(opened.connection)
  if (target) enqueueEmbeddingIndexSwitch(opened, target, options.retrySwitch)
  return results
}

function requestedVectorSpace(db: OpenedRepresentationVault['connection']): EmbeddingSpace | null {
  const mode = getSettings(db).ai.embedding.mode
  if (mode === 'cloud') return readConfiguredCloudSpace(db)
  if (mode !== 'local') return null
  // The built-in text recipe is installed with the same local session used by the other ordinary producers.
  const selected = db
    .prepare(
      `SELECT c.profile_id,c.id FROM processing_recipe_selection s JOIN processing_recipes r ON r.id=s.recipe_id
     JOIN embedding_compatibility_epochs c ON c.profile_id=json_extract(r.config,'$.embeddingProfileId')
     WHERE s.selector='text-projection-v1' ORDER BY c.epoch DESC LIMIT 1`
    )
    .get() as { profile_id: string; id: string } | undefined
  if (!selected) return null
  try {
    const space = readVerifiedEmbeddingSpace(db, selected.profile_id, selected.id)
    return space.profile.model.mode === 'local' ? space : null
  } catch {
    return null
  }
}

function hasRetainedEmbeddingSwitch(db: OpenedRepresentationVault['connection'], target: EmbeddingSpace): boolean {
  const active = db
    .prepare(
      `SELECT m.embedding_profile_id profile,m.compatibility_epoch epoch FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id
       WHERE a.key='retrieval' AND EXISTS (SELECT 1 FROM index_manifest_entries e WHERE e.manifest_id=m.id)`
    )
    .get() as { profile: string | null; epoch: string | null } | undefined
  return !!active && (active.profile !== target.profile.id || (target.profile.model.mode === 'remote' && active.epoch !== target.epochId))
}

/** Enqueue real producers for current authorized roots, including pre-upgrade
 * libraries. Permission checks happen again in the queue and publication. */
function enqueueCloudProjection(
  opened: OpenedRepresentationVault,
  root: IngestRoot,
  selector: string,
  revisionId: string,
  space: EmbeddingSpace
): void {
  const db = opened.connection,
    model = space.profile.model
  if (model.mode !== 'remote') return
  const recipe = readRecipeSelection(db, selector)
  if (recipe.config.embeddingProfileId !== space.profile.id) return
  const access = createKnowledgeAccess(db, opened.vaultId)
  const authorization = access.authorize({
    rootRef: { vaultId: opened.vaultId, entityType: root.type, entityId: root.id },
    purpose: 'cloud_embedding',
    sink: { type: 'cloud', providerId: model.credentialRef, endpointIdentity: model.endpointIdentity }
  })
  if (authorization.decision !== 'allowed') return
  if (
    db
      .prepare(
        `SELECT 1 FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id
       JOIN manifest_projection_members k ON k.manifest_id=m.id
       JOIN index_revision_entries e ON e.id=k.index_entry_id AND e.state='ready'
       JOIN retrieval_projections p ON p.id=e.projection_id AND p.revision_id=?
       WHERE a.key='retrieval' AND m.embedding_profile_id=? AND m.compatibility_epoch=? LIMIT 1`
      )
      .get(revisionId, space.profile.id, space.epochId)
  )
    return
  if (findReusableIndexCandidate(opened, { vaultId: opened.vaultId, entityType: root.type, entityId: root.id }, recipe.id, selector)) return
  enqueue(
    'ingest.project',
    { ...root, mode: 'vector' },
    { dedupeKey: `ingest:vector:${root.type}:${root.id}`, coalesceUnchangedInput: true }
  )
}

export function enqueueIngestBuilds(affected?: readonly IngestRoot[], options: { refresh?: boolean } = {}): void {
  const opened = currentRepresentationVault(),
    db = opened.connection
  const mode = getSettings(db).ai.embedding.mode,
    cloudMode = mode === 'cloud',
    cloud = cloudMode ? cloudIngestSpace(db) : null,
    target = requestedVectorSpace(db),
    switching = target && hasRetainedEmbeddingSwitch(db, target),
    access = createKnowledgeAccess(db, opened.vaultId),
    policy = access.policyStamp(),
    roots =
      affected ??
      (db
        .prepare(
          "SELECT 'source' type,id FROM sources WHERE deleted_at IS NULL UNION ALL SELECT 'note',id FROM notes WHERE deleted_at IS NULL"
        )
        .all() as IngestRoot[])
  for (const root of roots) {
    const rootRef = { vaultId: opened.vaultId, entityType: root.type, entityId: root.id }
    if (
      access.authorize({ rootRef, purpose: 'semantic_judgment', sink: { type: 'local' } }, policy).decision !== 'allowed' ||
      access.authorize({ rootRef, purpose: 'persistence', sink: { type: 'local' } }, policy).decision !== 'allowed'
    )
      continue
    let family: Family
    try {
      family = ingestFamilyOf(opened, root)
    } catch {
      continue
    }
    const selector = strategySlots[family].base
    const selection = db.prepare('SELECT recipe_id FROM processing_recipe_selection WHERE selector=?').get(selector) as
      { recipe_id: string } | undefined
    if (!selection) continue
    // Bind the manifest member to the root before reading its revision.
    const serving = readQuery(
      db,
      `SELECT r.id, EXISTS (SELECT 1 FROM vector_revision_plans p WHERE p.revision_id=r.id AND
          p.physical_index_id=json_extract(m.vector_binding,'$.physicalIndexId')) AS retargeted
      FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id
      JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id AND e.root_type=? AND e.root_id=?
      JOIN representation_revisions r ON r.id=e.revision_id AND r.root_type=e.root_type AND r.root_id=e.root_id
      JOIN source_input_epochs s ON s.root_type=r.root_type AND s.root_id=r.root_id
      WHERE a.key='retrieval' AND r.source_epoch=s.epoch AND r.availability='available'
        AND (?=1 OR (SELECT json_extract(config,'$.embeddingProfileId') FROM processing_recipes WHERE id=?) IS NULL OR a.manifest_id IN (
          SELECT m.id FROM embedding_compatibility_epochs c
          WHERE c.id=m.compatibility_epoch AND c.profile_id=m.embedding_profile_id
            AND m.embedding_profile_id=(SELECT json_extract(config,'$.embeddingProfileId') FROM processing_recipes WHERE id=?)
            AND (m.embedding_profile_id=(SELECT json_extract(config,'$.embeddingProfileId') FROM processing_recipes WHERE id=r.recipe_id)
              OR retargeted)
            AND c.id=(SELECT id FROM embedding_compatibility_epochs WHERE profile_id=m.embedding_profile_id ORDER BY epoch DESC LIMIT 1)
            AND c.state='verified' AND (c.lease_expires_at IS NULL OR c.lease_expires_at>?)))`
    ).get(root.type, root.id, Number(cloudMode || !!switching), selection.recipe_id, selection.recipe_id, Date.now()) as
      | { id: string; retargeted: number }
      | undefined
    if (serving && (!options.refresh || switching || serving.retargeted) && nativeObservationRevisionCurrent(opened, rootRef, serving.id)) {
      if (cloud && !switching) enqueueCloudProjection(opened, root, selector, serving.id, cloud)
      continue
    }
    if (findReusableIndexCandidate(opened, rootRef, selection.recipe_id, selector)) continue
    enqueue('ingest.project', root, { dedupeKey: `ingest:${root.type}:${root.id}`, coalesceUnchangedInput: true })
  }
  if (target) enqueueEmbeddingIndexSwitch(opened, target)
}

/** Main-only entry points. Neither a generic renderer job launcher nor an AI
 * capability is exposed; correction previews/quality producers own their calls. */
export function enqueueIndexCandidate(root: IngestRoot): string {
  return enqueue('ingest.project', { ...root, mode: 'candidate' }, { dedupeKey: `candidate:${root.type}:${root.id}` })
}
export function enqueueIndexCandidatePublication(request: PublicationRequest): string {
  const candidate = IndexCandidateReceiptSchema.parse(request.candidate)
  return enqueue(
    'index.publishCandidate',
    { ...request, candidate },
    {
      dedupeKey: `publication:${request.candidate.manifest.id}:${request.gateRun.id}:${request.preview.id}`
    }
  )
}

export function registerIngestJob(): void {
  registerDraftCorrectionJob()
  registerActiveManifestRebuildJob()
  registerEmbeddingIndexSwitchJob()
  registerStrategyReprocessJob()
  registerJobKind<PublicationRequest>('index.publishCandidate', {
    lane: 'background',
    pausable: true,
    title: () => '发布已评测检索候选',
    input: ({ candidate }, vaultId): JobInput => {
      const receipt = IndexCandidateReceiptSchema.parse(candidate),
        root = receipt.builtRoot
      if (root.vaultId !== vaultId || !['source', 'note'].includes(root.entityType)) throw new Error('WRONG_VAULT')
      const family = ingestFamilyOf(
          { connection: getSqlite(), vaultId },
          { type: root.entityType as 'source' | 'note', id: root.entityId }
        ),
        alternate = strategyRecipeCandidateOwned(getSqlite(), userId(), receipt)
          ? readRecipeSelection(getSqlite(), strategySlots[family].alternate)
          : null
      return {
        kind: 'parser',
        root,
        recipeSelector:
          alternate?.id === receipt.recipeId && alternate.revision === receipt.recipeRevision
            ? strategySlots[family].alternate
            : strategySlots[family].base
      }
    },
    async run({ candidate, gateRun, preview }, ctx) {
      try {
        return await publishIndexCandidate(
          { connection: getSqlite(), vaultId: ctx.inputGuard!.proof.original.root.vaultId },
          ctx,
          candidate,
          {
            gateRun,
            preview
          }
        )
      } catch (error) {
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'CANDIDATE_PUBLISH_FAILED'
        throw Object.assign(redactedJobFailure(error, code), { permanent: true })
      }
    }
  })
  registerJobKind<IngestRequest>('ingest.project', {
    lane: 'background',
    projectionCache: true,
    pausable: true,
    restartOnPolicyChange: (root) => root.mode !== 'candidate',
    processingOwner: (root) => ({ entityType: root.type, entityId: root.id }),
    title: (root) => (root.mode === 'vector' ? '补齐资料向量索引' : '构建资料检索索引'),
    input: (root, vaultId): JobInput => {
      const db = getSqlite(),
        mode = getSettings(db).ai.embedding.mode,
        recipeSelector = strategySlots[ingestFamilyOf({ connection: db, vaultId }, root)].base
      if (root.mode === 'vector') {
        const space = cloudIngestSpace(db)
        if (!space || readRecipeSelection(db, recipeSelector).config.embeddingProfileId !== space.profile.id)
          throw new StaleInputError('EMBEDDING_SPACE_UNVERIFIED')
      }
      const target = mode === 'local' ? requestedVectorSpace(db) : null,
        lexical = mode !== 'local' || (target && hasRetainedEmbeddingSwitch(db, target))
      return {
        kind: 'parser',
        root: { vaultId, entityType: root.type, entityId: root.id },
        recipeSelector,
        ...(lexical && !root.mode ? { lexicalOnly: true } : {})
      }
    },
    async run(root, ctx) {
      try {
        return await runIngestProducer({ connection: getSqlite(), vaultId: ctx.inputGuard!.proof.original.root.vaultId }, root, ctx)
      } catch (error) {
        if (error instanceof JobDeferred || error instanceof StaleInputError) throw error
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'INGEST_BUILD_FAILED'
        const failure = redactedJobFailure(error, code)
        // Ordinary ingest follows the queue's bounded exponential retry. A
        // stale owner must instead be retired by the queue's authority checks.
        throw Object.assign(failure, {
          permanent:
            failure.permanent ||
            code === 'INGEST_REBUILD_REQUIRED' ||
            code === 'CANDIDATE_GATE_REQUIRED' ||
            (root.mode === 'candidate' && !failure.temporary && !INGEST_TRANSIENT.test(code))
        })
      }
    }
  })
}

const INGEST_TRANSIENT = /^(?:RESOURCE_BUSY|DOCUMENT_WORKER_BUSY|ACTIVE_CAS_CONFLICT|STALE_INPUT|STALE_PREVIEW|[A-Z_]*_CHANGED)$/

/** Shared real producer; the registered queue guard owns its recipe and source. */
export async function runIngestProducer(
  opened: OpenedRepresentationVault,
  root: IngestRequest,
  ctx: import('../jobs').JobContext,
  forceCandidate = false,
  author?: string
) {
  const family = ingestFamilyOf(opened, root),
    documentSelector = family === 'pdf' ? 'pdf-projection-v1' : 'document-projection-v1'
  const parsed =
      family === 'text'
        ? await projectTextJob(opened, ctx)
        : family === 'table'
          ? await projectTableJob(opened, ctx)
          : ['note', 'recognition', 'media', 'subtitles'].includes(family)
            ? await projectNativeJob(opened, ctx)
            : family === 'code'
              ? !forceCandidate || selectedCodeParserEngine(opened) === BUILTIN_CODE_ENGINE
                ? await projectBuiltinCodeJob(opened, ctx)
                : await projectCodeJob(opened, ctx, documentComponent())
              : (family !== 'pdf' && !forceCandidate) || selectedDocumentParserEngine(opened, documentSelector) === BUILTIN_DOCUMENT_ENGINE
                ? await projectBuiltinDocumentJob(opened, ctx, documentSelector)
                : await projectDocumentJob(opened, ctx, documentComponent(), documentSelector),
    ir: SourceIR = 'data' in parsed.sourceIR ? parsed.sourceIR.data! : parsed.sourceIR,
    artifact = 'artifact' in parsed ? parsed.artifact : parsed.nativeArtifact,
    projections = parsed.projectionPlan.result.data ?? [],
    revisionId = parsed.projectionPlan.result.revisionId,
    layout = createLogicalContentLayout(ir, parsed.semanticUnits, revisionId),
    bundle: RevisionBundle = {
      revision: { vaultId: opened.vaultId, id: revisionId },
      parentRevision: null,
      sourceIR: ir,
      artifactBytes: artifact.bytes,
      scope: ctx.inputGuard!.proof.persistenceScope!,
      origin: 'machine',
      sourceEpoch: ctx.inputGuard!.proof.original.sourceEpoch,
      recipeId: (ctx.inputGuard!.proof.recipe as { id: string }).id,
      author: author ?? 'ordinary-ingest',
      reasonCode: author ? 'STRATEGY_REPROCESS' : 'SOURCE_INGEST',
      units: parsed.semanticUnits.map((unit) => {
        const text = layout.content(layout.bodies.get(unit.unitId)!)
        return {
          unit,
          chunkId: uuidv7(),
          text,
          contentHash: payloadHash(text),
          stableOwner: { type: 'semantic_unit', id: unit.unitId }
        }
      }),
      projections: projections.map((projection) => {
        const input = parsed.projectionPlan.inputs.find((item) => item.projectionId === projection.projectionId)!.input
        return { projection, actualInput: Buffer.from(input.text), representationContextHash: input.representationContextHash }
      }),
      nativeMappings: []
    }
  // These lists describe actual indexed spans; the original parser's
  // unknown denominator/issues remain unknown and are never promoted.
  bundle.sourceIR = {
    ...ir,
    contentInventory: projectionCoverage(ir, parsed.semanticUnits, parsed.projectionPlan)
  }
  if (forceCandidate || root.mode === 'candidate' || requiresIndexCandidate(opened, bundle))
    return buildIndexCandidate(opened, ctx, bundle, parsed.vectors)
  const published = await publishIngestRevision(opened, ctx, bundle, parsed.vectors)
  if (ctx.inputGuard!.proof.lexicalOnly && opened.connection.open && getSqlite() === opened.connection) {
    const db = opened.connection,
      cloud = cloudIngestSpace(db),
      target = cloud ?? requestedVectorSpace(db)
    if (cloud && !hasRetainedEmbeddingSwitch(db, cloud)) enqueueCloudProjection(opened, root, strategySlots[family].base, revisionId, cloud)
    else if (target) enqueueEmbeddingIndexSwitch(opened, target)
  }
  return published
}
