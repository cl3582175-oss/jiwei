import { EmbeddingProfileSchema, type SourceIR, type SemanticUnit, type ProseSourceFamily } from '../../../shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import type { OpenedRepresentationVault } from './representationStore'
import type { JobContext } from '../jobs'
import { jobAllowsProjectionCache } from '../jobExecutionAuthority'
import { readParserRecipeSelection, assertParserJobInput } from '../knowledgeHealth/jobInput'
import { registerRecipe, guardRecipeSelection, type DocumentProjectionSelector } from '../knowledgeHealth/processingRecipe'
import { getSettings } from '../settings'
import { withInstalledEmbeddingSession, isInstalled as isLocalEmbeddingInstalled, type LocalEmbeddingSession } from './localEmbedding'
import type { Database } from 'better-sqlite3'

/** Ordinary ingest never depends on a vector model. Without an installed local
 * model the same parser/unit pipeline publishes a lexical-only revision, and
 * vectors are added later by the active-manifest rebuild. */
export async function ingestEmbeddingAvailable(db: Database): Promise<boolean> {
  return getSettings(db).ai.embedding.mode === 'local' && (await isLocalEmbeddingInstalled().catch(() => false))
}
import { localEmbeddingProfile, freezeEmbeddingSpace, assertEmbeddingSpace, embeddingConfiguration } from './embeddingProfile'
import { buildRetrievalProjections, lexicalProjectionPlan } from './projections'
import { assertInputCapacity, type CountedEmbeddingInput } from './tokenizer'
import { normalizeEmbeddingVector } from './embeddingResponse'
import { createEmbeddingCache } from './embeddingProfile'
import { cloudIngestSpace, withCloudEmbeddingSession, type CloudEmbeddingSession } from './cloudEmbedding'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import {
  assertCorrectionCurrent,
  bindCloudCorrectionProjection,
  type CorrectionBuildLease
} from '../knowledgeHealth/draftCorrectionAuthority'
import { readReusableCorrectionVectors } from '../knowledgeHealth/candidate'
import { strategyBudgetSession } from '../knowledgeHealth/strategyBudget'
import { deriveLogicalUnits } from '../parsers/logicalUnits'
import { calibrateProsePolicy, validateProsePolicy, type ProsePolicyLease } from '../knowledgeHealth/proseCalibration'
import {
  DocumentProseConfigurationsSchema,
  type DocumentProseConfiguration,
  type DocumentProseFamily
} from '../knowledgeHealth/proseConfiguration'

/** Explicit installed-parser configuration. Never invoked by source processing.
 * Capture the selected recipe before the parser owner awaits its actual fixed
 * component verification, and retain that baseline through model publication. */
export async function configureInstalledProjectionRecipe(
  opened: OpenedRepresentationVault,
  input: {
    prepareParser(): Promise<string>
    /** Actual parser owner's runtime consistency check, never a source grant. */
    assertParserCurrent?(): void
    selector: DocumentProjectionSelector | 'text-projection-v1' | 'code-projection-v1' | 'table-projection-v1'
    algorithm: 'document-structure' | 'code-structure' | 'table-structure'
    version: number
    proseConfigurations?: readonly DocumentProseConfiguration[]
  }
) {
  const { selector, algorithm, version, prepareParser, assertParserCurrent } = input,
    configurations = DocumentProseConfigurationsSchema.parse(input.proseConfigurations === undefined ? [] : input.proseConfigurations)
  if (configurations.length && (selector !== 'document-projection-v1' || algorithm !== 'document-structure' || version !== 3))
    throw new Error('PROSE_SOURCE_FAMILY_NOT_ELIGIBLE')
  const db = opened.connection,
    ai = JSON.stringify(getSettings(db).ai),
    selection = guardRecipeSelection(db, selector)
  const checkSelection = () => {
    if (JSON.stringify(getSettings(db).ai) !== ai) throw new Error('EMBEDDING_CONFIGURATION_CHANGED')
    selection.assertCurrent()
    assertParserCurrent?.()
  }
  checkSelection()
  const withVectors = await ingestEmbeddingAvailable(db)
  checkSelection()
  const parserProfileId = await prepareParser()
  checkSelection()
  const parser = db.prepare('SELECT * FROM parser_profiles WHERE id=?').get(parserProfileId)
  if (!parser) throw new Error('PARSER_PROFILE_UNAVAILABLE')
  const parserHash = payloadHash(JSON.stringify(parser))
  const check = () => {
    checkSelection()
    if (payloadHash(JSON.stringify(db.prepare('SELECT * FROM parser_profiles WHERE id=?').get(parserProfileId))) !== parserHash)
      throw new Error('PARSER_PROFILE_UNAVAILABLE')
  }
  check()
  const cloudSpace = cloudIngestSpace(db)
  if (cloudSpace && configurations.length) throw new Error('PROSE_CALIBRATION_REQUIRES_LOCAL_EMBEDDING')
  if (!withVectors)
    // Lexical-only recipe: structural units only. Prose calibration needs the
    // model and is skipped; a later model install reconfigures this selector.
    return db.transaction(() => {
      check()
      if (cloudSpace) assertEmbeddingSpace(db, cloudSpace)
      const recipe = registerRecipe(db, { algorithm, version, parserProfileId, embeddingProfileId: cloudSpace?.profile.id ?? null })
      selection.select(recipe.id)
      return {
        parserProfileId,
        recipeId: recipe.id,
        profileId: cloudSpace?.profile.id ?? null,
        compatibilityEpoch: cloudSpace?.epochId ?? null,
        proseBoundaries: configurations.map((c) => ({
          sourceFamily: c.sourceFamily,
          state: 'unavailable' as const,
          reasonCode: 'EMBEDDING_MODEL_NOT_INSTALLED'
        }))
      }
    })()
  return withInstalledEmbeddingSession(
    async (session) => {
      check()
      session.assertCurrent()
      const space = freezeEmbeddingSpace(db, localEmbeddingProfile(session)),
        leases: ProsePolicyLease[] = [],
        proseBoundaries: { sourceFamily: DocumentProseFamily; state: 'ready' | 'unavailable'; reasonCode?: string }[] = [],
        checkModel = () => {
          check()
          session.assertCurrent()
          assertEmbeddingSpace(db, space)
        },
        checkAll = () => {
          checkModel()
          for (const lease of leases) lease.assertCurrent()
        }
      for (const configuration of configurations) {
        checkAll()
        // Each report owns its own label lease. Do not give it a callback that
        // later contains itself and recursively revalidates the report forever.
        const calibrated = await calibrateProsePolicy(
          opened,
          {
            ...configuration,
            profile: space.profile,
            profileHash: payloadHash(JSON.stringify(space.profile))
          },
          { ...session, assertCurrent: checkModel }
        )
        checkAll()
        if (calibrated.state === 'ready') {
          calibrated.assertCurrent()
          leases.push(calibrated)
          proseBoundaries.push({ sourceFamily: configuration.sourceFamily, state: 'ready' })
        } else proseBoundaries.push({ sourceFamily: configuration.sourceFamily, state: 'unavailable', reasonCode: calibrated.reasonCode })
      }
      const policies = leases.map((lease) => lease.policy).sort((a, b) => a.sourceFamily.localeCompare(b.sourceFamily))
      // No model work is performed in this transaction. Recheck every label and
      // the actual selected model while atomically publishing one immutable recipe.
      return db.transaction(() => {
        checkAll()
        const recipe = registerRecipe(db, {
          algorithm,
          version: policies.length ? 4 : version,
          parserProfileId,
          embeddingProfileId: space.profile.id,
          ...(policies.length ? { prosePolicies: policies } : {})
        })
        checkAll()
        selection.select(recipe.id)
        checkAll()
        return { parserProfileId, recipeId: recipe.id, profileId: space.profile.id, compatibilityEpoch: space.epochId, proseBoundaries }
      })()
    },
    { assertCurrent: check }
  )
}

/** Shared queue-owned encode stage. A pure parsed object never grants authority:
 * the real execution guard must bind source, parser, recipe and model on this
 * exact connection, and remains current across every model await. T035 owns
 * durable drafts, representation persistence and index activation. */
export async function projectParsedSourceJob(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  input: {
    sourceIR: SourceIR
    semanticUnits: readonly SemanticUnit[]
    revisionId: string
    recipeSelector: string
    sourceFamily: ProseSourceFamily | null
    /** Parser owner's fixed-runtime check; never substitutes for source authority. */
    assertParserCurrent?(): void
  }
) {
  const guard = ctx.inputGuard,
    execution = ctx.executionLease
  if (!guard || !execution) throw new Error('PROJECTION_JOB_AUTHORITY_REQUIRED')
  assertParserJobInput(guard, opened.connection, opened.vaultId, execution)
  if (!guard.proof.embedding) return projectLexicalOnly(opened, ctx, input)
  const binding = guard.proof.embedding,
    db = opened.connection
  const titleNow = () =>
    (
      db
        .prepare(`SELECT title FROM ${guard.proof.original.root.entityType === 'note' ? 'notes' : 'sources'} WHERE id=?`)
        .get(guard.proof.original.root.entityId) as { title: string } | undefined
    )?.title
  const title = titleNow()
  if (typeof title !== 'string') throw new Error('SOURCE_UNAVAILABLE')
  const row = db.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(binding.id) as
    { profile: string; profile_hash: string } | undefined
  if (!row || row.profile_hash !== binding.hash || payloadHash(row.profile) !== binding.hash) throw new Error('EMBEDDING_PROFILE_INVALID')
  const profile = EmbeddingProfileSchema.parse(JSON.parse(row.profile)),
    space = { profile, epochId: binding.epoch }
  const assertCurrent = () => {
    ctx.signal?.throwIfAborted()
    assertParserJobInput(guard, db, opened.vaultId, execution)
    input.assertParserCurrent?.()
    assertEmbeddingSpace(db, space)
    if (titleNow() !== title) throw new Error('STALE_INPUT')
  }
  assertCurrent()
  const selectedRecipe = readParserRecipeSelection(guard, db, opened.vaultId, execution, input.recipeSelector).recipe
  if (
    JSON.stringify(selectedRecipe) !== JSON.stringify(guard.proof.recipe) ||
    input.sourceIR.snapshotHash !== guard.proof.original.snapshotHash ||
    JSON.stringify(input.sourceIR.rootRef) !== JSON.stringify(guard.proof.original.root) ||
    input.sourceIR.parserProfileId !== selectedRecipe.config.parserProfileId
  )
    throw new Error('PROJECTION_SOURCE_BINDING_MISMATCH')
  // T032/T033/T035 will supply the authorized, revision-bound draft constraints
  // at their existing owner boundary, never from an arbitrary job payload.
  const logicalRequest = {
    sourceIR: input.sourceIR,
    semanticUnits: input.semanticUnits,
    revisionId: input.revisionId,
    recipeId: selectedRecipe.id,
    constraints: []
  }
  ctx.processing?.('semantic_units', 'running')
  const structural = await deriveLogicalUnits(logicalRequest, { assertCurrent })
  assertCurrent()
  if (structural.status !== 'ready') throw new Error('PROJECTION_LOGICAL_CONSTRAINT_CONFLICT')
  const project = async (
    session: Pick<LocalEmbeddingSession, 'assertCurrent' | 'count' | 'embed'> & { maxInputBytes?: number },
    localSession?: LocalEmbeddingSession
  ) => {
    const checkModel = () => {
      // The installed session synchronously invokes this call's owner check
      // as well as its model/runtime check; do not repeat the same DB guards.
      session.assertCurrent()
    }
    let calibration: ProsePolicyLease | undefined
    const check = () => {
      checkModel()
      calibration?.assertCurrent()
    }
    checkModel()
    if (localSession && embeddingConfiguration(localEmbeddingProfile(localSession)) !== embeddingConfiguration(profile))
      throw new Error('EMBEDDING_SESSION_PROFILE_MISMATCH')
    const policy =
      selectedRecipe.config.prosePolicy ?? selectedRecipe.config.prosePolicies?.find((item) => item.sourceFamily === input.sourceFamily)
    if (policy && policy.sourceFamily !== input.sourceFamily) throw new Error('PROSE_POLICY_BINDING_MISMATCH')
    let logical = structural
    if (policy) {
      if (!localSession) throw new Error('PROSE_CALIBRATION_REQUIRES_LOCAL_EMBEDDING')
      const validated = validateProsePolicy(opened, policy, { assertCurrent: checkModel })
      checkModel()
      if (validated.state === 'ready') calibration = validated
      const planned = await deriveLogicalUnits(logicalRequest, {
        assertCurrent: check,
        ...(validated.state === 'ready'
          ? {
              prose: {
                policy: validated.policy,
                profile,
                profileHash: binding.hash,
                sourceFamily: input.sourceFamily!,
                model: { ...localSession, assertCurrent: check }
              }
            }
          : { proseUnavailableReason: validated.reasonCode })
      })
      check()
      if (planned.status !== 'ready') throw new Error('PROJECTION_LOGICAL_CONSTRAINT_CONFLICT')
      logical = planned
    }
    ctx.processing?.('semantic_units', 'ready')
    const projectionPlan = await buildRetrievalProjections(
      {
        sourceIR: input.sourceIR,
        semanticUnits: logical.units,
        profile,
        revisionId: input.revisionId,
        recipeId: selectedRecipe.id,
        sourceEpoch: guard.proof.original.sourceEpoch,
        policyEpoch: guard.proof.policyEpoch,
        title
      },
      {
        assertCurrent: check,
        maxInputBytes: session.maxInputBytes,
        count: async (text) => {
          check()
          const value = await session.count(text)
          check()
          return value
        }
      }
    )
    check()
    const cache = jobAllowsProjectionCache(execution, db, opened.vaultId) ? createEmbeddingCache(db, opened.vaultId) : null,
      cacheWrites: { input: CountedEmbeddingInput; vector: number[] }[] = [],
      vectors: { projectionId: string; actualInputHash: string; vector: number[] }[] = []
    for (const item of projectionPlan.inputs) {
      check()
      assertInputCapacity(profile, item.input)
      let vector = cache?.read(space, item.input, guard.proof.original.root, null)
      if (!vector) {
        const batch = await session.embed([item.input.text])
        check()
        if (batch.length !== 1) throw new Error('EMBEDDING_RESPONSE_COUNT_INVALID')
        vector = normalizeEmbeddingVector(batch[0], profile.outputDimension)
        if (cache) cacheWrites.push({ input: item.input, vector })
      } else {
        // A warm batch still needs an event-loop boundary so queued IPC
        // cancellation/revocation can run before any vector is delivered.
        await new Promise<void>((resolve) => setImmediate(resolve))
        check()
      }
      vectors.push({
        projectionId: item.projectionId,
        actualInputHash: item.input.actualInputHash,
        vector: normalizeEmbeddingVector(vector, profile.outputDimension)
      })
      ctx.progress(0.25 + (0.75 * vectors.length) / projectionPlan.inputs.length)
    }
    check()
    // Reuse the existing exact input/context/profile/epoch/scope identity.
    // A failed or revoked later send must not leave a partial new cache.
    if (cache && cacheWrites.length)
      db.transaction(() => {
        check()
        for (const item of cacheWrites) cache.write(space, item.input, item.vector, guard.proof.original.root, null)
        check()
      })()
    ctx.progress(1)
    return {
      semanticUnits: logical.units,
      logicalBoundaryState: logical.semanticState,
      logicalBoundaryReasonCode:
        logical.units
          .map((unit) => unit.boundaryEvidence?.semantic)
          .find((semantic) => semantic?.state === 'unavailable' || semantic?.state === 'partial')?.reasonCode ?? null,
      projectionPlan,
      vectors,
      profileId: profile.id,
      compatibilityEpoch: space.epochId
    }
  }
  if (profile.model.mode === 'remote') {
    const access = createKnowledgeAccess(db, opened.vaultId),
      stamp = access.policyStamp(),
      sink = { type: 'cloud' as const, providerId: profile.model.credentialRef, endpointIdentity: profile.model.endpointIdentity }
    const authorize = () => {
      assertCurrent()
      const decision = access.authorize({ rootRef: guard.proof.original.root, purpose: 'cloud_embedding', sink }, stamp)
      if (decision.decision !== 'allowed') throw new Error(decision.reasonCode)
    }
    return withCloudEmbeddingSession(db, space, { signal: ctx.signal, assertCurrent: authorize }, project)
  }
  return withInstalledEmbeddingSession(
    (installed) => {
      const session = strategyBudgetSession(ctx, installed)
      return project(session, session)
    },
    { signal: ctx.signal, assertCurrent }
  )
}

/** Structural units with an empty projection plan: every enabled unit is
 * lexically indexed; no span is claimed as vector encoded. */
async function projectLexicalOnly(opened: OpenedRepresentationVault, ctx: JobContext, input: Parameters<typeof projectParsedSourceJob>[2]) {
  const guard = ctx.inputGuard!,
    execution = ctx.executionLease!,
    db = opened.connection
  const assertCurrent = () => {
    ctx.signal?.throwIfAborted()
    assertParserJobInput(guard, db, opened.vaultId, execution)
    input.assertParserCurrent?.()
  }
  assertCurrent()
  const selectedRecipe = readParserRecipeSelection(guard, db, opened.vaultId, execution, input.recipeSelector).recipe
  if (
    JSON.stringify(selectedRecipe) !== JSON.stringify(guard.proof.recipe) ||
    (selectedRecipe.config.embeddingProfileId !== null && !guard.proof.lexicalOnly) ||
    input.sourceIR.snapshotHash !== guard.proof.original.snapshotHash ||
    JSON.stringify(input.sourceIR.rootRef) !== JSON.stringify(guard.proof.original.root) ||
    input.sourceIR.parserProfileId !== selectedRecipe.config.parserProfileId
  )
    throw new Error('PROJECTION_SOURCE_BINDING_MISMATCH')
  ctx.processing?.('semantic_units', 'running')
  const logical = await deriveLogicalUnits(
    {
      sourceIR: input.sourceIR,
      semanticUnits: input.semanticUnits,
      revisionId: input.revisionId,
      recipeId: selectedRecipe.id,
      constraints: []
    },
    { assertCurrent }
  )
  assertCurrent()
  if (logical.status !== 'ready') throw new Error('PROJECTION_LOGICAL_CONSTRAINT_CONFLICT')
  ctx.processing?.('semantic_units', 'ready')
  const projectionPlan = lexicalProjectionPlan({
    sourceIR: input.sourceIR,
    revisionId: input.revisionId,
    recipeId: selectedRecipe.id,
    sourceEpoch: guard.proof.original.sourceEpoch,
    policyEpoch: guard.proof.policyEpoch
  })
  ctx.progress(1)
  return {
    semanticUnits: logical.units,
    logicalBoundaryState: logical.semanticState,
    logicalBoundaryReasonCode: null,
    projectionPlan,
    vectors: [] as { projectionId: string; actualInputHash: string; vector: number[] }[],
    profileId: null,
    compatibilityEpoch: null
  }
}

/** Encode the confirmed logical draft. Local projections remain exactly as
 * previewed. Cloud counts and projection splits are resolved on this attempt. */
export async function projectConfirmedCorrectionJob(opened: OpenedRepresentationVault, ctx: JobContext, correction: CorrectionBuildLease) {
  const execution = ctx.executionLease
  if (!execution) throw new Error('CORRECTION_JOB_AUTHORITY_REQUIRED')
  const frozen = assertCorrectionCurrent(correction, opened, execution)
  if (frozen.preview.projectionChanges.state === 'keyword_only') return { vectors: [], reused: 0, encoded: 0 }
  const profile = frozen.profile!,
    space = { profile, epochId: frozen.compatibilityEpoch! },
    db = opened.connection,
    remote = profile.model.mode === 'remote',
    owner = {
      signal: ctx.signal,
      assertCurrent: () => {
        ctx.signal?.throwIfAborted()
        assertCorrectionCurrent(correction, opened, execution)
      }
    }
  const encode = async (session: Pick<CloudEmbeddingSession, 'assertCurrent' | 'count' | 'embed'>) => {
    const plan = assertCorrectionCurrent(correction, opened, execution).projectionPlan
    if (!plan) throw new Error('CORRECTION_PLAN_INCOMPLETE')
    const cache = createEmbeddingCache(db, opened.vaultId),
      retained = readReusableCorrectionVectors(opened, ctx, correction),
      cacheWrites: { input: CountedEmbeddingInput; vector: number[] }[] = [],
      vectors: { projectionId: string; actualInputHash: string; vector: number[] }[] = [],
      check = () => session.assertCurrent()
    let reused = 0,
      encoded = 0
    for (const item of plan.inputs) {
      check()
      assertInputCapacity(profile, item.input)
      if (payloadHash(item.input.text) !== item.input.actualInputHash) throw new Error('CORRECTION_PLAN_BINDING_MISMATCH')
      const counted = await session.count(item.input.text)
      check()
      if (counted.state !== 'known' || item.input.tokens.state !== 'known' || counted.value !== item.input.tokens.value)
        throw new Error('STALE_PREVIEW')
      let vector =
        retained.get(`${item.input.actualInputHash}:${item.input.representationContextHash}`) ??
        cache.read(space, item.input, frozen.original.root, null)
      check()
      if (vector) reused++
      else {
        const batch = await session.embed([item.input.text])
        check()
        if (batch.length !== 1) throw new Error('EMBEDDING_RESPONSE_COUNT_INVALID')
        vector = normalizeEmbeddingVector(batch[0], profile.outputDimension)
        if (remote) cacheWrites.push({ input: item.input, vector })
        else cache.write(space, item.input, vector, frozen.original.root, null)
        encoded++
      }
      vectors.push({
        projectionId: item.projectionId,
        actualInputHash: item.input.actualInputHash,
        vector: normalizeEmbeddingVector(vector, profile.outputDimension)
      })
      ctx.progress(0.25 + (0.7 * vectors.length) / plan.inputs.length)
    }
    check()
    if (cacheWrites.length)
      db.transaction(() => {
        check()
        for (const { input, vector } of cacheWrites) cache.write(space, input, vector, frozen.original.root, null)
        check()
      })()
    return { vectors, reused, encoded }
  }
  if (remote) {
    return withCloudEmbeddingSession(db, space, owner, async (session) => {
      const { sourceIR, units, revisionId } = frozen.materialization
      const plan = await buildRetrievalProjections(
        {
          sourceIR,
          semanticUnits: units,
          revisionId,
          recipeId: frozen.recipe!.id,
          sourceEpoch: frozen.original.sourceEpoch,
          policyEpoch: frozen.policyEpoch,
          profile,
          title: frozen.title
        },
        session
      )
      if (plan.result.status !== 'complete') throw new Error('CORRECTION_PLAN_INCOMPLETE')
      await bindCloudCorrectionProjection(correction, opened, execution, plan)
      return encode(session)
    })
  }
  return withInstalledEmbeddingSession(async (session) => {
    session.assertCurrent()
    if (embeddingConfiguration(localEmbeddingProfile(session)) !== embeddingConfiguration(profile))
      throw new Error('EMBEDDING_SESSION_PROFILE_MISMATCH')
    return encode(session)
  }, owner)
}
