import { consumeChangePreview, storeChangeConfirmation } from './previewConfirm'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { DomainIdSchema, EmbeddingProfileSchema, IndexCandidateReceiptSchema, sameSource, type SourceRef } from '@shared/ragCore'
import { WorkRequestSchema } from '@shared/knowledgeHealthSchemas'
import type { WorkRequest, WorkPreview, JobHandle, ReexecutionJobStatus } from '@shared/knowledgeHealth'
import { StrategyBuildContextInputSchema, type StrategyBuildContext } from '@shared/knowledgeStrategies'
import { getSqlite } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload } from '../../db/derivedPayloads'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { withInstalledEmbeddingSession } from '../ai/localEmbedding'
import { assertEmbeddingSpace, embeddingConfiguration, localEmbeddingProfile } from '../ai/embeddingProfile'
import { enqueue, registerJobKind, assertJobExecution, redactedJobFailure, type JobContext } from '../jobs'
import { authorizedPayloadScope, createKnowledgeAccess } from './access'
import { assertPublicLocalPreviewRoot } from './previewPolicy'
import { readStoredRecipe, readRecipeSelection, registerRecipe, selectRecipe } from './processingRecipe'
import { jobConfigurationHash, type JobInput } from './jobInput'
import { captureOriginal } from './sourceInput'
import { captureNativeObservationIntent, isNativeObservationSelector } from './nativeObservationInput'
import { strategySlots, type StrategySourceFamily } from './strategySlots'
import { assertRegisteredKnowledgeConnection } from './vault'
import { getSettings } from '../settings'
import { attachStrategyProjectionBudget } from './strategyBudget'
import type { ParserProfileRecord } from './parserCapabilities'

export const STRATEGY_REPROCESS_JOB = 'knowledge.reprocess'
const stages = ['parse', 'semantic_units', 'projection', 'lexical_index', 'vector_index'] as const,
  budget = { maxTokens: 8_388_608, maxModelCalls: 4096, maxDurationMs: 900_000, maxCost: 0, currency: 'USD' },
  ttl = 600_000,
  hash = (value: unknown) => payloadHash(JSON.stringify(value ?? null)),
  unknown = (reasonCode: string) => ({ state: 'unknown' as const, value: null, reasonCode })
type Request = Extract<WorkRequest, { type: 'reprocess' }>
type Snapshot = ReturnType<typeof snapshot>
type Plan = {
  version: 'strategy-reprocess-v1'
  actor: string
  vaultId: string
  root: SourceRef
  family: StrategySourceFamily
  request: Request
  original: { snapshotHash: string; sourceEpoch: number }
  snapshot: Snapshot
  slotBaseline: unknown
  preview: WorkPreview
}
type PreviewRow = {
  id: string
  action: string
  availability: string
  payload_scope_key: string | null
  impact_payload_id: string | null
  content_hash: string
  permission_hash: string
  config_hash: string
  expires_at: number
  consumed_at: number | null
}
const JobSchema = z.strictObject({
    vaultId: z.string().min(1),
    previewId: DomainIdSchema,
    actor: z.string().min(1).max(128),
    slotRevision: z.number().int().positive()
  }),
  ConfirmSchema = z.strictObject({ previewToken: DomainIdSchema, idempotencyKey: z.string().min(16).max(128) }),
  StatusSchema = z.strictObject({ jobId: DomainIdSchema }),
  scopeFor = (id: string) => ({ ownerType: 'artifact' as const, ownerId: `change_preview:${id}` as const, lifecycle: 'work-preview-v1' })
function namespace(opened: OpenedRepresentationVault, actor: string, root?: SourceRef) {
  if (!actor.trim() || actor.length > 128) throw new Error('RESTRICTED')
  if (getSqlite() !== opened.connection || !opened.connection.open || (root && root.vaultId !== opened.vaultId))
    throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (root) assertPublicLocalPreviewRoot(opened.connection, opened.vaultId, root)
}
function slot(opened: OpenedRepresentationVault, family: StrategySourceFamily) {
  return opened.connection
    .prepare('SELECT recipe_id,revision FROM processing_recipe_selection WHERE selector=?')
    .get(strategySlots[family].alternate)
}
function snapshot(opened: OpenedRepresentationVault, actor: string, root: SourceRef, family: StrategySourceFamily, request: Request) {
  namespace(opened, actor, root)
  const db = opened.connection,
    access = createKnowledgeAccess(db, opened.vaultId),
    policy = access.policyStamp(),
    authorizations = (['semantic_judgment', 'persistence', 'local_embedding'] as const).map((purpose) =>
      access.authorize({ rootRef: root, purpose, sink: { type: 'local' } }, policy)
    )
  if (authorizations.some((value) => value.decision !== 'allowed') || !authorizedPayloadScope(authorizations[1]))
    throw new Error('RESTRICTED')
  if (getSettings(db).ai.embedding.mode !== 'local') throw new Error('STRATEGY_LOCAL_MODEL_REQUIRED')
  const base = readRecipeSelection(db, strategySlots[family].base),
    selected = readStoredRecipe(db, request.recipeId),
    parser = db.prepare('SELECT * FROM parser_profiles WHERE id=?').get(selected.config.parserProfileId),
    epoch = db.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?').get(root.entityType, root.entityId) as
      { epoch: number } | undefined,
    embedding = db
      .prepare(
        `SELECT p.profile,p.profile_hash,e.id,e.state,e.lease_expires_at FROM embedding_profiles p JOIN embedding_compatibility_epochs e
      ON e.profile_id=p.id WHERE p.id=? ORDER BY e.epoch DESC LIMIT 1`
      )
      .get(selected.config.embeddingProfileId) as
      { profile: string; profile_hash: string; id: string; state: string; lease_expires_at: number | null } | undefined
  if (!epoch || epoch.epoch !== request.sourceEpoch) throw new Error('STALE_INPUT')
  if (
    !parser ||
    selected.config.algorithm !== strategySlots[family].algorithm ||
    selected.config.parserProfileId !== request.parserProfileId ||
    selected.config.embeddingProfileId !== request.embeddingProfileId ||
    selected.config.parserProfileId !== base.config.parserProfileId ||
    selected.config.embeddingProfileId !== base.config.embeddingProfileId ||
    !embedding ||
    payloadHash(embedding.profile) !== embedding.profile_hash
  )
    throw new Error('STRATEGY_RECIPE_UNCONFIGURED')
  const profile = EmbeddingProfileSchema.parse(JSON.parse(embedding.profile))
  if (profile.model.mode !== 'local') throw new Error('RESTRICTED')
  assertEmbeddingSpace(db, { profile, epochId: embedding.id })
  return {
    policyEpoch: policy.epoch,
    permissionHash: hash(authorizations),
    configurationHash: jobConfigurationHash(db),
    active: new RepresentationStore(opened).active(),
    base,
    recipe: selected,
    parserHash: hash(parser),
    embedding,
    sourceEpoch: epoch.epoch,
    authorizations,
    observation: isNativeObservationSelector(strategySlots[family].alternate) ? captureNativeObservationIntent(opened, root) : null
  }
}
function rootOf(request: Request): SourceRef {
  if (request.selection.type !== 'ids' || request.selection.refs.length !== 1) throw new Error('UNSUPPORTED')
  const root = request.selection.refs[0]
  if (!['source', 'note'].includes(root.entityType)) throw new Error('UNSUPPORTED')
  if (
    request.constraintPolicy !== 'require_unique_mapping' ||
    request.stages.length !== stages.length ||
    !stages.every((stage) => request.stages.includes(stage))
  )
    throw new Error('UNSUPPORTED')
  return root
}
async function familyOf(opened: OpenedRepresentationVault, root: SourceRef): Promise<StrategySourceFamily> {
  const { ingestFamilyOf } = await import('../ai/ingestIndex')
  return ingestFamilyOf(opened, { type: root.entityType as 'source' | 'note', id: root.entityId })
}
function recipeView(value: ReturnType<typeof readStoredRecipe>) {
  const policies = value.config.prosePolicies ?? (value.config.prosePolicy ? [value.config.prosePolicy] : [])
  return {
    state: 'available' as const,
    id: value.id,
    hash: value.hash,
    algorithm: value.config.algorithm,
    version: value.config.version,
    parserProfileId: value.config.parserProfileId,
    embeddingProfileId: value.config.embeddingProfileId,
    semanticSourceFamilies: policies.map((policy) => policy.sourceFamily)
  }
}
/** Body-free configuration choices, never a parser/model grant. Missing actual
 * installed configuration stays blocked rather than creating an invented recipe. */
export async function readStrategyBuildContext(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown
): Promise<StrategyBuildContext> {
  const { ref } = StrategyBuildContextInputSchema.parse(raw)
  namespace(opened, actor, ref)
  let family: StrategySourceFamily | null = null
  try {
    family = await familyOf(opened, ref)
    namespace(opened, actor, ref)
    const selected = readRecipeSelection(opened.connection, strategySlots[family].base),
      epoch = opened.connection
        .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
        .get(ref.entityType, ref.entityId) as { epoch: number } | undefined
    if (!selected.config.parserProfileId || !selected.config.embeddingProfileId || !epoch) throw new Error('STRATEGY_RECIPE_UNCONFIGURED')
    const request: Request = {
        type: 'reprocess',
        selection: { type: 'ids', refs: [ref] },
        stages: [...stages],
        parserProfileId: selected.config.parserProfileId,
        recipeId: selected.id,
        embeddingProfileId: selected.config.embeddingProfileId,
        sourceEpoch: epoch.epoch,
        constraintPolicy: 'require_unique_mapping'
      },
      all = opened.connection.prepare('SELECT id FROM processing_recipes ORDER BY created_at DESC,id DESC').all() as { id: string }[],
      compatible = all
        .map((row) => readStoredRecipe(opened.connection, row.id))
        .filter(
          (value) =>
            value.config.algorithm === selected.config.algorithm &&
            value.config.parserProfileId === selected.config.parserProfileId &&
            value.config.embeddingProfileId === selected.config.embeddingProfileId
        ),
      options: StrategyBuildContext['options'] = compatible.slice(0, 50).map((recipe) => ({
        id: recipe.id,
        kind: 'registered',
        recipe: recipeView(recipe),
        request: { ...request, recipeId: recipe.id, strategy: 'registered' }
      }))
    snapshot(opened, actor, ref, family, request)
    if (selected.config.prosePolicy || selected.config.prosePolicies?.length)
      options.unshift({
        id: 'structural:' + selected.id,
        kind: 'structural_from_registered',
        recipe: recipeView(selected),
        request: { ...request, strategy: 'structural_from_registered' }
      })
    return freeze({
      ref,
      state: 'ready',
      sourceFamily: family,
      sourceEpoch: { state: 'known', value: epoch.epoch },
      reasonCodes: [],
      options
    })
  } catch (error) {
    const code = error instanceof Error && /^(?:RECIPE_|STRATEGY_|EMBEDDING_|INGEST_)[A-Z0-9_]+$/.test(error.message) ? error.message : null
    if (!code) throw error
    return freeze({ ref, state: 'blocked', sourceFamily: family, sourceEpoch: unknown(code), reasonCodes: [code], options: [] })
  }
}
function readPlan(opened: OpenedRepresentationVault, actor: string, id: string): { row: PreviewRow; plan: Plan } {
  namespace(opened, actor)
  const row = opened.connection.prepare('SELECT * FROM change_previews WHERE id=?').get(DomainIdSchema.parse(id)) as PreviewRow | undefined,
    scope = scopeFor(id)
  if (
    !row ||
    row.action !== 'reprocess' ||
    row.availability !== 'available' ||
    !row.impact_payload_id ||
    row.payload_scope_key !== payloadScopeKey(scope)
  )
    throw new Error('STALE_PREVIEW')
  const bytes = readDerivedPayload(opened.connection, row.impact_payload_id, scope)
  if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('STALE_PREVIEW')
  const plan = JSON.parse(bytes.toString()) as Plan
  if (
    plan.version !== 'strategy-reprocess-v1' ||
    plan.actor !== actor ||
    plan.vaultId !== opened.vaultId ||
    plan.preview.previewToken !== id ||
    plan.preview.permissionHash !== row.permission_hash ||
    plan.preview.configurationHash !== row.config_hash ||
    plan.preview.expiresAt !== row.expires_at ||
    WorkRequestSchema.parse(plan.request).type !== 'reprocess' ||
    !sameSource(rootOf(plan.request), plan.root) ||
    !Object.hasOwn(strategySlots, plan.family)
  )
    throw new Error('RESTRICTED')
  return { row, plan }
}
function assertPlan(opened: OpenedRepresentationVault, plan: Plan, beforeConfirm = false) {
  if (
    hash(snapshot(opened, plan.actor, plan.root, plan.family, plan.request)) !== hash(plan.snapshot) ||
    (beforeConfirm && hash(slot(opened, plan.family)) !== hash(plan.slotBaseline))
  )
    throw new Error('STALE_PREVIEW')
}
export async function previewStrategyReprocess(opened: OpenedRepresentationVault, actor: string, raw: unknown): Promise<WorkPreview> {
  const parsed = WorkRequestSchema.parse(raw)
  if (parsed.type !== 'reprocess') throw new Error('INVALID_INPUT')
  let request: Request = { ...parsed, strategy: parsed.strategy ?? 'registered' }
  const root = rootOf(request)
  namespace(opened, actor, root)
  const family = await familyOf(opened, root),
    initial = snapshot(opened, actor, root, family, request),
    baseline = slot(opened, family),
    original = await captureOriginal(opened, root)
  original.assertCurrent()
  if (hash(snapshot(opened, actor, root, family, request)) !== hash(initial) || hash(slot(opened, family)) !== hash(baseline))
    throw new Error('STALE_PREVIEW')
  if (request.strategy === 'structural_from_registered') {
    const { prosePolicy: _policy, prosePolicies: _policies, ...configuration } = initial.recipe.config,
      actual = registerRecipe(opened.connection, {
        ...configuration,
        version: family === 'document' || family === 'pdf' ? 3 : family === 'note' || family === 'recognition' ? 2 : configuration.version
      })
    request = { ...request, recipeId: actual.id, strategy: 'registered' }
  }
  const current = snapshot(opened, actor, root, family, request),
    check = () => {
      original.assertCurrent()
      if (hash(snapshot(opened, actor, root, family, request)) !== hash(current) || hash(slot(opened, family)) !== hash(baseline))
        throw new Error('STALE_PREVIEW')
    }
  const { recipe: _oldRecipe, ...initialRuntime } = initial,
    { recipe: _newRecipe, ...currentRuntime } = current
  if (hash(initialRuntime) !== hash(currentRuntime)) throw new Error('STALE_PREVIEW')
  await withInstalledEmbeddingSession(
    async (session) => {
      check()
      session.assertCurrent()
      const profile = EmbeddingProfileSchema.parse(JSON.parse(current.embedding!.profile))
      if (embeddingConfiguration(profile) !== embeddingConfiguration(localEmbeddingProfile(session)))
        throw new Error('EMBEDDING_SESSION_PROFILE_MISMATCH')
      const { observeParser } = await import('./parserCapabilities'),
        parser = opened.connection.prepare('SELECT * FROM parser_profiles WHERE id=?').get(request.parserProfileId) as ParserProfileRecord,
        observation = await observeParser(parser)
      if (observation.reasonCode) throw new Error('STRATEGY_PARSER_UNAVAILABLE')
      for (const guard of observation.guards) await guard()
      check()
      session.assertCurrent()
    },
    { assertCurrent: check }
  )
  check()
  const id = uuidv7(),
    now = Date.now(),
    preview: WorkPreview = {
      previewToken: id,
      expiresAt: now + ttl,
      vaultId: opened.vaultId,
      scopeHash: hash([root]),
      baseManifestId: current.active?.manifest.id ?? '',
      permissionHash: current.permissionHash,
      configurationHash: current.configurationHash,
      work: request,
      actualTargets: [root],
      unprocessed: [],
      requiredCapabilities: [
        { kind: 'parser', id: request.parserProfileId, state: 'available', reasonCode: null },
        { kind: 'model', id: request.embeddingProfileId, state: 'available', reasonCode: null }
      ],
      authorizations: current.authorizations,
      cost: unknown('LOCAL_EXECUTION_COST_NOT_MEASURED'),
      budgetScope: 'projection',
      budget: { ...budget },
      budgetState: 'within',
      evaluation: null
    },
    plan: Plan = {
      version: 'strategy-reprocess-v1',
      actor,
      vaultId: opened.vaultId,
      root,
      family,
      request,
      original: { snapshotHash: original.proof.snapshotHash, sourceEpoch: original.proof.sourceEpoch },
      snapshot: current,
      slotBaseline: baseline ?? null,
      preview
    },
    encoded = Buffer.from(JSON.stringify(plan))
  try {
    opened.connection.transaction(() => {
      check()
      const scope = scopeFor(id),
        payload = putDerivedPayload(opened.connection, scope, encoded)
      opened.connection
        .prepare(
          `INSERT INTO change_previews(id,payload_scope_key,action,base_manifest_id,content_hash,permission_hash,config_hash,impact_payload_id,expires_at,availability,created_at)
        VALUES(?,?,'reprocess',?,?,?,?,?,?,'available',?)`
        )
        .run(
          id,
          payloadScopeKey(scope),
          current.active?.manifest.id ?? null,
          payloadHash(encoded),
          current.permissionHash,
          current.configurationHash,
          payload,
          preview.expiresAt,
          now
        )
    })()
  } finally {
    encoded.fill(0)
  }
  return freeze(preview)
}
function replay(opened: OpenedRepresentationVault, actor: string, input: z.infer<typeof ConfirmSchema>): JobHandle | null {
  namespace(opened, actor)
  const row = opened.connection
    .prepare(
      `SELECT c.preview_id,c.receipt,j.payload,j.kind FROM knowledge_work_confirmations c JOIN jobs j ON j.id=c.job_id
    WHERE c.actor=? AND (c.idempotency_key=? OR c.preview_id=?) ORDER BY c.idempotency_key=? DESC LIMIT 1`
    )
    .get(actor, input.idempotencyKey, input.previewToken, input.idempotencyKey) as
    { preview_id: string; receipt: string; payload: string; kind: string } | undefined
  if (!row) return null
  if (row.preview_id !== input.previewToken) throw new Error('DRAFT_CONFLICT')
  const payload = JobSchema.parse(JSON.parse(row.payload))
  if (
    row.kind !== STRATEGY_REPROCESS_JOB ||
    payload.actor !== actor ||
    payload.vaultId !== opened.vaultId ||
    payload.previewId !== input.previewToken
  )
    throw new Error('RESTRICTED')
  const { plan } = readPlan(opened, actor, input.previewToken)
  namespace(opened, actor, plan.root)
  if (
    createKnowledgeAccess(opened.connection, opened.vaultId).authorize({
      rootRef: plan.root,
      purpose: 'persistence',
      sink: { type: 'local' }
    }).decision !== 'allowed'
  )
    throw new Error('RESTRICTED')
  return JSON.parse(row.receipt) as JobHandle
}
export async function confirmStrategyReprocess(opened: OpenedRepresentationVault, actor: string, raw: unknown): Promise<JobHandle> {
  const input = ConfirmSchema.parse(raw),
    previous = replay(opened, actor, input)
  if (previous) return previous
  const { row, plan } = readPlan(opened, actor, input.previewToken),
    original = await captureOriginal(opened, plan.root),
    effects: (() => void)[] = []
  original.assertCurrent()
  if (original.proof.snapshotHash !== plan.original.snapshotHash || original.proof.sourceEpoch !== plan.original.sourceEpoch)
    throw new Error('STALE_PREVIEW')
  assertPlan(opened, plan, true)
  const result = opened.connection
    .transaction(() => {
      original.assertCurrent()
      assertPlan(opened, plan, true)
      const existing = replay(opened, actor, input)
      if (existing) return existing
      const now = Date.now()
      consumeChangePreview(opened.connection, 'reprocess', row.id, now)
      selectRecipe(opened.connection, strategySlots[plan.family].alternate, plan.request.recipeId)
      const selected = readRecipeSelection(opened.connection, strategySlots[plan.family].alternate),
        jobId = enqueue(
          STRATEGY_REPROCESS_JOB,
          { vaultId: opened.vaultId, previewId: row.id, actor, slotRevision: selected.revision },
          { dedupeKey: `strategy:${row.id}`, afterCommit: (effect) => effects.push(effect) }
        ),
        receipt: JobHandle = {
          vaultId: opened.vaultId,
          jobId,
          status: 'queued',
          actualTargets: [plan.root],
          unprocessed: [],
          allowedActions: ['cancel']
        }
      storeChangeConfirmation(opened.connection, {
        recordType: 'work_confirmation',
        id: uuidv7(),
        previewId: row.id,
        actor,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        jobId,
        requestHash: row.content_hash,
        receipt: JSON.stringify(receipt)
      })
      return receipt
    })
    .immediate()
  effects.forEach((effect) => effect())
  return result
}
function jobPlan(opened: OpenedRepresentationVault, raw: unknown, jobId?: string) {
  const input = JobSchema.parse(raw),
    { row, plan } = readPlan(opened, input.actor, input.previewId)
  if (input.vaultId !== opened.vaultId || !row.consumed_at) throw new Error('RESTRICTED')
  if (jobId) {
    const confirmed = opened.connection
      .prepare('SELECT request_hash FROM knowledge_work_confirmations WHERE job_id=? AND preview_id=? AND actor=?')
      .get(jobId, input.previewId, input.actor) as { request_hash: string } | undefined
    if (confirmed?.request_hash !== row.content_hash) throw new Error('RESTRICTED')
  }
  const selected = readRecipeSelection(opened.connection, strategySlots[plan.family].alternate)
  if (selected.id !== plan.request.recipeId || selected.revision !== input.slotRevision) throw new Error('STALE_INPUT')
  assertPlan(opened, plan)
  return { input, plan }
}
export function registerStrategyReprocessJob() {
  registerJobKind<z.infer<typeof JobSchema>>(STRATEGY_REPROCESS_JOB, {
    projectionCache: true,
    title: () => '构建解析策略候选',
    lane: 'background',
    maxAttempts: 1,
    retryOnRestart: false,
    processingRoot: (raw) => jobPlan({ connection: getSqlite(), vaultId: JobSchema.parse(raw).vaultId }, raw).plan.root,
    input: (raw, vaultId): JobInput => {
      const { plan } = jobPlan({ connection: getSqlite(), vaultId }, raw)
      return { kind: 'parser', root: plan.root, recipeSelector: strategySlots[plan.family].alternate }
    },
    onRetry: () => {
      throw new Error('TERMINAL_RETRY_REQUIRED')
    },
    async run(raw, ctx) {
      const opened = { connection: getSqlite(), vaultId: raw.vaultId },
        { plan } = jobPlan(opened, raw, ctx.jobId),
        execution = ctx.executionLease,
        guard = ctx.inputGuard
      if (!execution || !guard || !ctx.commit) throw new Error('RESTRICTED')
      const deadline = AbortSignal.timeout(plan.preview.budget.maxDurationMs),
        signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline,
        check = () => {
          signal.throwIfAborted()
          assertJobExecution(execution, opened.connection, opened.vaultId)
          guard.assertCurrent()
          assertPlan(opened, plan)
        },
        commit = ctx.commit,
        controlled: JobContext = {
          ...ctx,
          signal,
          worker: (task, payload, childSignal, buildHash) =>
            ctx.worker(task, payload, childSignal ? AbortSignal.any([signal, childSignal]) : signal, buildHash),
          commit: (write) =>
            commit(() => {
              check()
              const result = write()
              check()
              return result
            })
        }
      const releaseBudget = attachStrategyProjectionBudget(opened, controlled, raw.previewId)
      try {
        check()
        const { runIngestProducer } = await import('../ai/ingestIndex')
        check()
        return IndexCandidateReceiptSchema.parse(
          await runIngestProducer(
            opened,
            { type: plan.root.entityType as 'source' | 'note', id: plan.root.entityId, mode: 'candidate' },
            controlled,
            true,
            raw.actor
          )
        )
      } catch (error) {
        const code = signal.aborted
          ? deadline.aborted
            ? 'READ_TIMEOUT'
            : 'CANCELED'
          : error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
            ? error.message
            : 'STRATEGY_BUILD_FAILED'
        throw Object.assign(redactedJobFailure(error, code), { permanent: true })
      } finally {
        releaseBudget()
      }
    }
  })
}
export function readStrategyReprocessJob(opened: OpenedRepresentationVault, actor: string, raw: unknown): ReexecutionJobStatus {
  const { jobId } = StatusSchema.parse(raw)
  namespace(opened, actor)
  const row = opened.connection
    .prepare(
      `SELECT j.payload,j.status,j.result,j.error,c.preview_id,c.request_hash FROM jobs j JOIN knowledge_work_confirmations c ON c.job_id=j.id
    WHERE j.id=? AND j.kind=? AND c.actor=?`
    )
    .get(jobId, STRATEGY_REPROCESS_JOB, actor) as
    { payload: string; status: string; result: string | null; error: string | null; preview_id: string; request_hash: string } | undefined
  if (!row) throw new Error('NOT_FOUND')
  const input = JobSchema.parse(JSON.parse(row.payload)),
    { row: preview, plan } = readPlan(opened, actor, row.preview_id)
  if (
    input.actor !== actor ||
    input.vaultId !== opened.vaultId ||
    input.previewId !== row.preview_id ||
    row.request_hash !== preview.content_hash
  )
    throw new Error('RESTRICTED')
  namespace(opened, actor, plan.root)
  if (
    createKnowledgeAccess(opened.connection, opened.vaultId).authorize({
      rootRef: plan.root,
      purpose: 'semantic_judgment',
      sink: { type: 'local' }
    }).decision !== 'allowed'
  )
    throw new Error('RESTRICTED')
  const result = row.result ? IndexCandidateReceiptSchema.safeParse(JSON.parse(row.result)) : null,
    status = row.status === 'done' ? (result?.success ? 'complete' : 'partial') : (row.status as JobHandle['status'])
  return {
    jobId,
    status,
    runId: null,
    parentRunId: null,
    reasonCodes: result?.success
      ? ['CANDIDATE_READY_SEPARATE_GATE_REQUIRED']
      : row.status === 'failed'
        ? [row.error && /^[A-Z][A-Z0-9_]+$/.test(row.error) ? row.error : 'STRATEGY_BUILD_FAILED']
        : []
  }
}
