import { consumeChangePreview, replayChangeReceipt, storeChangeConfirmation } from './previewConfirm'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { DomainIdSchema, SourceRefSchema, type AuthorizationContext, type SourceRef } from '@shared/ragCore'
import type { JobHandle } from '@shared/knowledgeHealth'
import type { ProviderKind } from '@shared/ai'
import type { SearchHit } from '@shared/types'
import { neutralizeExternalData } from '@shared/ui/sanitize'
import { getSqlite } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload } from '../../db/derivedPayloads'
import { createRequestReadSession, type RequestReadSession } from '../ai/requestReadSession'
import {
  QueryInputSchema,
  prepareQuery,
  resolveQueryScope,
  bindQueryPlan,
  focusQueryPlan,
  type QueryInput,
  type QueryCellFocus
} from '../ai/queryPlan'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { resolveScopeIntent, requestScopeContextHash } from '../ai/scopePlan'
import { retrieve, type RetrievalResult } from '../ai/retrieve'
import { contextProfile, hitBudgetEvidence, type ContextModelProfile } from '../ai/contextPlan'
import { compactEvidenceHeader, compactEvidenceMember } from '../ai/selectedContext'
import { createModelRequest } from '../ai/request'
import { capsFor, decryptKey, getProviderRow } from '../ai/providers'
import { resolveTargetPolicy } from '../ai/model'
import { PROVIDER_PRESETS } from '@shared/ai'
import { toUsd } from '@shared/money'
import { checkBudget, perRunLimit } from '../agent/usage'
import { priceFor } from '../agent/pricing'
import { withRun } from '../agent/context'
import { asExternalData, externalDataRule } from '../agent/wrap'
import { getSettings } from '../settings'
import { enqueue, registerJobKind, assertJobExecution, redactedJobFailure, type JobContext } from '../jobs'
import { createKnowledgeAccess, endpointIdentity, readKnowledgeContextOwner } from './access'
import { jobConfigurationHash } from './jobInput'
import { assertRegisteredKnowledgeConnection } from './vault'
import { readChatTrace, beginWorkTrace } from './traces'
import { ensureTraceRetention, traceRetentionPolicy } from './retention'
import { unknown } from './readModels'
import { readCoverageObservation, recordedCoverageSources } from './coverageContext'
import { coverageCellTarget } from './coverage'
import {
  ReexecutionRequestSchema,
  type ReexecutionRequest,
  type ReexecutionPreview,
  type ReexecutionContext,
  type ReexecutionJobStatus
} from './workTypes'

export const REEXECUTION_JOB_KIND = 'knowledge.reexecute'
export type ReexecutionJobResult = {
  vaultId: string
  jobId: string
  runId: string
  parentRunId: string | null
  status: 'partial'
  actualTargets: SourceRef[]
  unprocessed: JobHandle['unprocessed']
  retrieval: Pick<RetrievalResult, 'availability' | 'method'> & { returnedCount: number }
  model: { state: 'not_requested' } | { state: 'generated'; answerHash: string; contextPlanIds: string[]; attempts: number }
  externalStateReproduced: false
}
const TTL = 600000,
  DURATION = 900000,
  MAX_MODEL_CALLS = 3
const hash = (value: unknown) => payloadHash(JSON.stringify(value))
const key = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId])
const connections = new WeakMap<Database.Database, string>()
function connectionId(db: Database.Database) {
  let value = connections.get(db)
  if (!value) {
    value = uuidv7()
    connections.set(db, value)
  }
  return value
}
type ModelBinding = {
  id: string
  target: NonNullable<ReexecutionRequest['configuration']['modelTarget']>
  profile: ContextModelProfile
  configurationHash: string
  maxCost: number
}
type Snapshot = {
  namespace: string
  policyEpoch: number
  queryHash: string
  originHash: string
  manifestHash: string
  activeHash: string
  roots: { ref: SourceRef; epoch: number; revisionId: string | null; authorizations: AuthorizationContext[] }[]
  configurationHash: string
  permissionHash: string
  scopeHash: string
  scopeContextHash: string
}
type FrozenWork = {
  version: 'knowledge-reexecution-v1'
  actor: string
  vaultId: string
  connectionId: string
  query: string
  queryInput: QueryInput
  queryFocus?: QueryCellFocus
  parentRunId: string | null
  request: ReexecutionRequest
  model: ModelBinding | null
  snapshot: Snapshot
  preview: ReexecutionPreview
}
type PreviewRow = {
  id: string
  action: string
  payload_scope_key: string | null
  impact_payload_id: string | null
  availability: string
  content_hash: string
  permission_hash: string
  config_hash: string
  expires_at: number
  consumed_at: number | null
}
const previewScope = (id: string) => ({
  ownerType: 'artifact' as const,
  ownerId: `change_preview:${id}` as const,
  lifecycle: 'work-preview-v1'
})

type OriginalQuery = { query: string; queryInput: QueryInput; queryFocus?: QueryCellFocus; parentRunId: string | null; originHash: string }
function original(opened: OpenedRepresentationVault, request: ReexecutionRequest): OriginalQuery {
  if (request.origin.type === 'query')
    return { query: request.origin.query, queryInput: { text: request.origin.query }, parentRunId: null, originHash: hash(request.origin) }
  const coverage =
    request.origin.type === 'coverage'
      ? readCoverageObservation(opened, {
          vaultId: opened.vaultId,
          runId: request.origin.originRunId,
          ...(request.scope.conversationId ? { conversationId: request.scope.conversationId } : {})
        })
      : null
  if (coverage && coverage.state !== 'available') throw new Error(coverage.reasonCode)
  const trace = coverage?.trace ?? readChatTrace(opened.connection, opened.vaultId, request.origin.originRunId)
  if (trace.state !== 'available' || trace.retention !== 'persistent' || !trace.query) throw new Error('ORIGINAL_QUERY_UNAVAILABLE')
  if (!trace.payload.requestedScope) throw new Error('ORIGINAL_SCOPE_UNKNOWN')
  let queryFocus: QueryCellFocus | undefined
  if (request.origin.type === 'coverage') {
    if (!coverage || coverage.state !== 'available' || !coverage.plan) throw new Error('QUERY_PLAN_NOT_COLLECTED')
    if (request.includeAnswer) throw new Error('SUPPLEMENT_GENERATION_NOT_SUPPORTED')
    if (
      request.scope.conversationId !== trace.payload.requestedScope.conversationId ||
      request.scope.projectId !== trace.payload.requestedScope.projectId
    )
      throw new Error('ORIGINAL_SCOPE_CONFLICT')
    if (!request.scope.hardScope?.length) throw new Error('SUPPLEMENT_SOURCE_SELECTION_REQUIRED')
    const known = new Set(recordedCoverageSources(coverage).map(key))
    if (request.scope.hardScope.some((ref) => !known.has(key(ref)))) throw new Error('SUPPLEMENT_OUTSIDE_RECORDED_SCOPE')
    queryFocus = coverageCellTarget(coverage.plan, request.origin.cellKey) ?? undefined
    if (!queryFocus) throw new Error('COVERAGE_CELL_NOT_IN_RECORDED_PLAN')
  } else if (hash(request.scope) !== hash(trace.payload.requestedScope)) throw new Error('ORIGINAL_SCOPE_CONFLICT')
  const originalScope = trace.payload.requestedScope
  if (originalScope.hardScope === null && !trace.payload.scopeContextHash) throw new Error('ORIGINAL_SCOPE_UNKNOWN')
  if (
    trace.payload.scopeContextHash &&
    trace.payload.scopeContextHash !== requestScopeContextHash(opened, originalScope.hardScope, originalScope.conversationId)
  )
    throw new Error('ORIGINAL_SCOPE_CONTEXT_CHANGED')
  if (
    !trace.payload.queryInput &&
    trace.payload.queryPlan &&
    (trace.payload.queryPlan.previousQuery || trace.payload.queryPlan.inheritedQueries.length)
  )
    throw new Error('ORIGINAL_QUERY_CONTEXT_UNKNOWN')
  const queryInput = QueryInputSchema.parse(trace.payload.queryInput ?? { text: trace.query })
  if (queryInput.text !== trace.query) throw new Error('ORIGINAL_QUERY_CONTEXT_CONFLICT')
  if (queryFocus) {
    const plan = trace.payload.queryPlan!
    if (queryInput.text !== plan.originalQuery || payloadHash(queryInput.text) !== plan.originalQueryHash)
      throw new Error('ORIGINAL_QUERY_CONTEXT_CONFLICT')
    if (plan.relation === 'followup') {
      if (
        !queryInput.previous ||
        !plan.previousQuery ||
        queryInput.previous.ref !== plan.previousQuery.ref ||
        payloadHash(queryInput.previous.text) !== plan.previousQuery.hash
      )
        throw new Error('ORIGINAL_QUERY_CONTEXT_UNKNOWN')
      for (const inherited of plan.inheritedQueries)
        if (!queryInput.ancestors?.some((turn) => turn.ref === inherited.ref && payloadHash(turn.text) === inherited.hash))
          throw new Error('ORIGINAL_QUERY_CONTEXT_UNKNOWN')
    }
  }
  return {
    query: trace.query,
    queryInput,
    ...(queryFocus ? { queryFocus } : {}),
    parentRunId: request.origin.originRunId,
    originHash: hash([
      request.origin,
      trace.payload.queryHash,
      queryInput,
      trace.payload.requestedScope,
      trace.payload.retention,
      ...(queryFocus ? [queryFocus] : [])
    ])
  }
}
function modelConfiguration(
  opened: OpenedRepresentationVault,
  request: ReexecutionRequest,
  checkAvailableBudget = true
): Omit<ModelBinding, 'id'> | null {
  const target = request.configuration.modelTarget
  if (!request.includeAnswer) {
    if (target) throw new Error('MODEL_TARGET_CONFLICT')
    return null
  }
  if (!target) throw new Error('MODEL_TARGET_REQUIRED')
  const provider = getProviderRow(target.providerId, opened.connection),
    kind = provider.kind as ProviderKind,
    caps = capsFor(target.providerId, target.model),
    profile = contextProfile({ kind, baseUrl: provider.baseUrl, model: target.model, caps }),
    selected = getSettings(opened.connection).ai.chat
  if (!provider.enabled || selected?.providerId !== target.providerId || selected?.model !== target.model)
    throw new Error('MODEL_TARGET_UNAUTHORIZED')
  if (PROVIDER_PRESETS[kind].needsKey && !decryptKey(provider)) throw new Error('MODEL_CREDENTIAL_UNAVAILABLE')
  if (resolveTargetPolicy(provider, target).effectiveEffort !== target.effort) throw new Error('MODEL_EFFORT_CONFLICT')
  if (!profile.context || (!profile.calibrationHash && !profile.providerInputCount)) throw new Error('MODEL_BUDGET_UNKNOWN')
  const price = priceFor(target.providerId, target.model),
    configuredLimit = perRunLimit(),
    settings = getSettings(opened.connection)
  if (
    !price ||
    ![price.price.input, price.price.output, price.price.cachedInput ?? price.price.input].every(
      (value) => Number.isFinite(value) && value >= 0
    )
  )
    throw new Error('MODEL_BUDGET_UNKNOWN')
  const rateBound = toUsd(
    (Math.max(price.price.input, price.price.output, price.price.cachedInput ?? price.price.input) * profile.context * MAX_MODEL_CALLS) /
      1000000,
    price.price.currency,
    settings.money
  )
  if (
    rateBound === null ||
    !Number.isFinite(rateBound) ||
    (settings.budget.perRun !== null && toUsd(settings.budget.perRun, settings.budget.currency ?? 'USD', settings.money) === null)
  )
    throw new Error('MODEL_BUDGET_UNKNOWN')
  if (configuredLimit !== null && configuredLimit <= 0) throw new Error('MODEL_BUDGET_EXCEEDED')
  const maxCost = Math.min(rateBound, configuredLimit ?? Infinity)
  if (checkAvailableBudget) checkBudget()
  return {
    target,
    profile,
    maxCost,
    configurationHash: hash({
      target,
      profile,
      price,
      provider: {
        id: provider.id,
        kind,
        baseUrl: provider.baseUrl,
        modelCaps: provider.modelCaps,
        enabled: provider.enabled,
        sendEffort: provider.sendEffort,
        updatedAt: provider.updatedAt
      }
    })
  }
}

const safeReason = (error: unknown) =>
  error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.message) ? error.message : 'REEXECUTION_CONFIGURATION_UNAVAILABLE'
/** Run-detail metadata only. Old missing query/scope fields remain blocked;
 * historical random model profile IDs never resolve a current provider. */
export function readReexecutionContext(opened: OpenedRepresentationVault, runId: string): ReexecutionContext {
  DomainIdSchema.parse(runId)
  const blocked = (reasonCode: string): ReexecutionContext => ({
    state: 'blocked',
    request: null,
    reasonCodes: [reasonCode],
    answer: { state: 'blocked', modelTarget: null, reasonCodes: [reasonCode] },
    externalStateReproduced: false
  })
  return opened.connection.transaction(() => {
    try {
      const trace = readChatTrace(opened.connection, opened.vaultId, runId)
      if (trace.state !== 'available' || trace.retention !== 'persistent' || !trace.query) return blocked('ORIGINAL_QUERY_UNAVAILABLE')
      if (!trace.payload.requestedScope) return blocked('ORIGINAL_SCOPE_UNKNOWN')
      const store = new RepresentationStore(opened),
        active = store.active()
      if (!active) return blocked('MANIFEST_SELECTION_UNAVAILABLE')
      const manifest = store.getManifest(active.manifest),
        row = opened.connection.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(manifest.ref.id) as {
          strategy_hash: string
        }
      const request: ReexecutionRequest = {
        type: 'reexecute',
        origin: { type: 'run', originRunId: runId },
        scope: trace.payload.requestedScope,
        configuration: {
          manifestId: manifest.ref.id,
          embeddingProfileId: manifest.embeddingProfileId,
          modelProfileId: null,
          strategyHash: row.strategy_hash
        },
        includeAnswer: false
      }
      snapshot(opened, 'run-detail-metadata', request, null)
      const ai = getSettings(opened.connection).ai,
        target = ai.chat.providerId && ai.chat.model ? { providerId: ai.chat.providerId, model: ai.chat.model, effort: ai.effort } : null
      let answer: ReexecutionContext['answer'] = { state: 'blocked', modelTarget: target, reasonCodes: ['MODEL_TARGET_REQUIRED'] }
      if (target) {
        try {
          const effort = resolveTargetPolicy(getProviderRow(target.providerId, opened.connection), target).effectiveEffort
          if (effort === null) throw new Error('MODEL_EFFORT_CONFLICT')
          const selectedTarget = { ...target, effort }
          const answering = { ...request, includeAnswer: true, configuration: { ...request.configuration, modelTarget: selectedTarget } }
          const model = modelConfiguration(opened, answering)!
          snapshot(opened, 'run-detail-metadata', answering, model)
          answer = { state: 'available', modelTarget: selectedTarget, reasonCodes: [] }
        } catch (error) {
          answer = { state: 'blocked', modelTarget: target, reasonCodes: [safeReason(error)] }
        }
      }
      return { state: 'ready' as const, request, reasonCodes: [], answer, externalStateReproduced: false as const }
    } catch (error) {
      return blocked(safeReason(error))
    }
  })()
}

/** Metadata only. A snapshot is an observation, never permission to read/send. */
function snapshot(
  opened: OpenedRepresentationVault,
  actor: string,
  request: ReexecutionRequest,
  model: Omit<ModelBinding, 'id'> | null,
  checkAvailableBudget = true
): { value: Snapshot; query: string; queryInput: QueryInput; queryFocus?: QueryCellFocus; parentRunId: string | null } {
  const db = opened.connection,
    namespace = assertRegisteredKnowledgeConnection(db, opened.vaultId)
  if (request.scope.vaultId !== opened.vaultId || getSqlite() !== db) throw new Error('WRONG_VAULT')
  const access = createKnowledgeAccess(db, opened.vaultId),
    policy = access.policyStamp(),
    store = new RepresentationStore(opened),
    active = store.active(),
    manifest = store.getManifest({ vaultId: opened.vaultId, id: request.configuration.manifestId }),
    manifestRow = db.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(request.configuration.manifestId) as
      { strategy_hash: string } | undefined
  if (!manifest || !active || active.manifest.id !== manifest.ref.id || !manifestRow) throw new Error('MANIFEST_SELECTION_CONFLICT')
  if (request.configuration.embeddingProfileId !== manifest.embeddingProfileId) throw new Error('EMBEDDING_PROFILE_CONFLICT')
  if (request.configuration.strategyHash !== manifestRow.strategy_hash) throw new Error('STRATEGY_CONFLICT')
  const resolved = original(opened, request),
    intent = resolveScopeIntent(opened, request.scope.hardScope, request.scope.conversationId)
  if (intent.projectId !== request.scope.projectId) throw new Error('PROJECT_SCOPE_CONFLICT')
  if (request.scope.conversationId) {
    const owner = readKnowledgeContextOwner(db, request.scope.conversationId)
    if (!owner || owner.incognito) throw new Error('WORK_RETENTION_UNAVAILABLE')
  }
  if (!traceRetentionPolicy(db, opened.vaultId).enabled) throw new Error('TRACE_RETENTION_DISABLED')
  const narrowed = intent.narrowedRefs === null ? null : new Set(intent.narrowedRefs.map(key)),
    metadata = access.listMetadata(request.scope.conversationId).items.filter((item) => !narrowed || narrowed.has(key(item.rootRef)))
  if (narrowed && metadata.length !== narrowed.size) throw new Error('REQUEST_SCOPE_RESTRICTED')
  if (metadata.length > 20000) throw new Error('WORK_SCOPE_LIMIT')
  if (resolved.queryFocus) {
    // Metadata-only compilation catches a changed/ambiguous historical facet
    // before confirmation. No session, pin, retrieval or provider is created.
    const query = prepareQuery(resolved.queryInput),
      plan = bindQueryPlan(query, resolveQueryScope(query, metadata), { requestId: uuidv7(), scopeHash: hash(request.scope) })
    focusQueryPlan(plan, resolved.queryFocus)
  }
  const sink = model
    ? {
        type: 'cloud' as const,
        providerId: model.target.providerId,
        endpointIdentity: endpointIdentity(getProviderRow(model.target.providerId, db).baseUrl)
      }
    : null
  const roots = metadata
    .map(({ rootRef }) => {
      const authorizations = [
        access.authorize({ rootRef, conversationId: request.scope.conversationId, purpose: 'semantic_judgment', sink: { type: 'local' } }),
        access.authorize({ rootRef, conversationId: request.scope.conversationId, purpose: 'persistence', sink: { type: 'local' } }),
        ...(sink ? [access.authorize({ rootRef, conversationId: request.scope.conversationId, purpose: 'generation', sink })] : [])
      ]
      if (authorizations.some((auth) => auth.decision !== 'allowed') || authorizations[1].retention.bodyStorage !== 'persistent')
        throw new Error('REQUEST_SCOPE_RESTRICTED')
      const row = db
        .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
        .get(rootRef.entityType, rootRef.entityId) as { epoch: number } | undefined
      if (!row) throw new Error('SOURCE_EPOCH_UNKNOWN')
      return {
        ref: rootRef,
        epoch: row.epoch,
        revisionId:
          manifest.roots.find((item) => item.rootType === rootRef.entityType && item.rootId === rootRef.entityId)?.revisionId ?? null,
        authorizations
      }
    })
    .sort((a, b) => key(a.ref).localeCompare(key(b.ref)))
  const actualModel = modelConfiguration(opened, request, checkAvailableBudget)
  if (
    hash(actualModel) !==
    hash(
      model ? { target: model.target, profile: model.profile, maxCost: model.maxCost, configurationHash: model.configurationHash } : null
    )
  )
    throw new Error('MODEL_CONFIGURATION_CHANGED')
  if (sink && !access.inspectGenerationQuery(sink, request.scope.conversationId).allowed) throw new Error('QUERY_GENERATION_RESTRICTED')
  const embeddingMetadata = manifest.embeddingProfileId
    ? [
        db.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(manifest.embeddingProfileId),
        db.prepare('SELECT * FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch').all(manifest.embeddingProfileId)
      ]
    : null
  const ai = getSettings(db).ai.embedding,
    embeddingProvider =
      ai.mode === 'cloud' && ai.providerId
        ? db.prepare('SELECT id,base_url,enabled,deleted_at,updated_at FROM providers WHERE id=?').get(ai.providerId)
        : null,
    configurationHash = hash([
      jobConfigurationHash(db),
      getSettings(db).budget,
      getSettings(db).money,
      actualModel,
      embeddingMetadata,
      embeddingProvider
    ]),
    scopeHash = hash([request.scope, manifest.ref.id, roots.map(({ ref, epoch, revisionId }) => ({ ref, epoch, revisionId }))]),
    permissionHash = hash([
      opened.vaultId,
      actor,
      { epoch: policy.epoch, connectionId: connectionId(db) },
      roots.map((root) => root.authorizations)
    ])
  return {
    query: resolved.query,
    queryInput: resolved.queryInput,
    ...(resolved.queryFocus ? { queryFocus: resolved.queryFocus } : {}),
    parentRunId: resolved.parentRunId,
    value: {
      namespace,
      policyEpoch: policy.epoch,
      queryHash: payloadHash(resolved.query),
      originHash: resolved.originHash,
      manifestHash: hash([manifest, manifestRow.strategy_hash]),
      activeHash: hash(active),
      roots,
      configurationHash,
      permissionHash,
      scopeHash,
      scopeContextHash: requestScopeContextHash(opened, request.scope.hardScope, request.scope.conversationId)
    }
  }
}

export async function previewReexecution(opened: OpenedRepresentationVault, actor: string, raw: unknown): Promise<ReexecutionPreview> {
  const request = ReexecutionRequestSchema.parse(raw)
  if (!actor || actor.length > 128) throw new Error('INVALID_ACTOR')
  ensureTraceRetention(opened.connection, opened.vaultId)
  if (request.configuration.modelProfileId !== null) throw new Error('MODEL_PROFILE_CONFLICT')
  const resolvedModel = modelConfiguration(opened, request),
    model = resolvedModel ? { ...resolvedModel, id: uuidv7() } : null,
    current = snapshot(opened, actor, request, model),
    now = Date.now(),
    id = uuidv7(),
    preview: ReexecutionPreview = {
      previewToken: id,
      expiresAt: now + TTL,
      vaultId: opened.vaultId,
      scopeHash: current.value.scopeHash,
      baseManifestId: request.configuration.manifestId,
      permissionHash: current.value.permissionHash,
      configurationHash: current.value.configurationHash,
      work: { ...request, configuration: { ...request.configuration, modelProfileId: model?.id ?? null } },
      actualTargets: current.value.roots.map((item) => item.ref),
      requiredCapabilities: model ? [{ kind: 'model', id: model.target.model, state: 'available', reasonCode: null }] : [],
      unprocessed: [],
      authorizations: current.value.roots.flatMap((item) => item.authorizations),
      cost: unknown('EXECUTION_COST_NOT_YET_MEASURED'),
      budgetScope: 'generation',
      budget: {
        maxTokens: model?.profile.context ?? 0,
        maxModelCalls: model ? MAX_MODEL_CALLS : 0,
        maxDurationMs: DURATION,
        maxCost: model?.maxCost ?? 0,
        currency: 'USD'
      },
      budgetState: 'within',
      evaluation: null
    },
    frozen: FrozenWork = {
      version: 'knowledge-reexecution-v1',
      actor,
      vaultId: opened.vaultId,
      connectionId: connectionId(opened.connection),
      query: current.query,
      queryInput: current.queryInput,
      ...(current.queryFocus ? { queryFocus: current.queryFocus } : {}),
      parentRunId: current.parentRunId,
      request,
      model,
      snapshot: current.value,
      preview
    },
    encoded = Buffer.from(JSON.stringify(frozen)),
    db = opened.connection
  try {
    if (encoded.length > 8 * 1024 * 1024) throw new Error('WORK_PREVIEW_LIMIT')
    db.transaction(() => {
      if (hash(snapshot(opened, actor, request, model).value) !== hash(current.value)) throw new Error('STALE_PREVIEW')
      const scope = previewScope(id),
        payloadId = putDerivedPayload(db, scope, encoded)
      db.prepare(
        `INSERT INTO change_previews(id,payload_scope_key,action,base_manifest_id,content_hash,permission_hash,config_hash,impact_payload_id,expires_at,availability,created_at)
        VALUES(?,?,'reexecute',?,?,?,?,?,?,'available',?)`
      ).run(
        id,
        payloadScopeKey(scope),
        request.configuration.manifestId,
        payloadHash(encoded),
        current.value.permissionHash,
        current.value.configurationHash,
        payloadId,
        preview.expiresAt,
        now
      )
    })()
  } finally {
    encoded.fill(0)
  }
  return preview
}

function frozenWork(opened: OpenedRepresentationVault, actor: string, id: string): { row: PreviewRow; frozen: FrozenWork } {
  DomainIdSchema.parse(id)
  const db = opened.connection,
    row = db.prepare('SELECT * FROM change_previews WHERE id=?').get(id) as PreviewRow | undefined,
    scope = previewScope(id)
  if (
    !row ||
    row.action !== 'reexecute' ||
    row.availability !== 'available' ||
    !row.impact_payload_id ||
    row.payload_scope_key !== payloadScopeKey(scope)
  )
    throw new Error('WORK_PREVIEW_UNAVAILABLE')
  const bytes = readDerivedPayload(db, row.impact_payload_id, scope)
  if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('WORK_PREVIEW_UNAVAILABLE')
  const frozen = JSON.parse(bytes.toString()) as FrozenWork
  if (
    frozen.version !== 'knowledge-reexecution-v1' ||
    frozen.vaultId !== opened.vaultId ||
    frozen.actor !== actor ||
    frozen.preview.previewToken !== id ||
    frozen.preview.permissionHash !== row.permission_hash ||
    frozen.preview.configurationHash !== row.config_hash ||
    frozen.preview.expiresAt !== row.expires_at ||
    payloadHash(frozen.query) !== frozen.snapshot.queryHash
  )
    throw new Error('WORK_PREVIEW_RESTRICTED')
  ReexecutionRequestSchema.parse(frozen.request)
  if (QueryInputSchema.parse(frozen.queryInput).text !== frozen.query) throw new Error('WORK_PREVIEW_RESTRICTED')
  return { row, frozen }
}
function assertFrozen(opened: OpenedRepresentationVault, frozen: FrozenWork, checkAvailableBudget = true) {
  if (
    connectionId(opened.connection) !== frozen.connectionId ||
    hash(snapshot(opened, frozen.actor, frozen.request, frozen.model, checkAvailableBudget).value) !== hash(frozen.snapshot)
  )
    throw new Error('STALE_PREVIEW')
}
const ConfirmSchema = z.strictObject({ previewToken: DomainIdSchema, idempotencyKey: z.string().min(16).max(128) })
const WorkStatusSchema = z.strictObject({ jobId: DomainIdSchema })
/** Dedicated body-free public poll. A general job DTO never exposes its result. */
export function readReexecutionJob(opened: OpenedRepresentationVault, actor: string, raw: unknown): ReexecutionJobStatus {
  const input = WorkStatusSchema.parse(raw),
    db = opened.connection
  assertRegisteredKnowledgeConnection(db, opened.vaultId)
  if (getSqlite() !== db) throw new Error('WRONG_VAULT')
  return db.transaction(() => {
    const row = db
      .prepare(
        `SELECT c.preview_id,c.actor,c.receipt,j.status,j.payload,j.result FROM knowledge_work_confirmations c
      JOIN jobs j ON j.id=c.job_id WHERE c.job_id=? AND c.actor=? AND j.kind='knowledge.reexecute'`
      )
      .get(input.jobId, actor) as
      | {
          preview_id: string
          actor: string
          receipt: string
          status: string
          payload: string
          result: string | null
        }
      | undefined
    if (!row) throw new Error('RESTRICTED')
    const payload = JobSchema.parse(JSON.parse(row.payload)),
      receipt = JSON.parse(row.receipt) as JobHandle
    if (
      payload.previewId !== row.preview_id ||
      payload.actor !== actor ||
      payload.vaultId !== opened.vaultId ||
      receipt.jobId !== input.jobId ||
      receipt.vaultId !== opened.vaultId
    )
      throw new Error('WORK_QUERY_OWNER_MISMATCH')
    const status: ReexecutionJobStatus['status'] =
      row.status === 'done'
        ? 'partial'
        : ['queued', 'running', 'paused', 'failed', 'canceled'].includes(row.status)
          ? (row.status as ReexecutionJobStatus['status'])
          : 'failed'
    const unavailable = (reasonCode?: string): ReexecutionJobStatus => ({
      jobId: input.jobId,
      status,
      runId: null,
      parentRunId: null,
      reasonCodes: reasonCode ? [reasonCode] : []
    })
    const access = createKnowledgeAccess(db, opened.vaultId)
    for (const raw of receipt.actualTargets) {
      const ref = SourceRefSchema.parse(raw)
      if (access.authorize({ rootRef: ref, purpose: 'persistence', sink: { type: 'local' } }).decision !== 'allowed')
        return unavailable('WORK_SOURCE_RESTRICTED')
    }
    if (row.status !== 'done')
      return unavailable(row.status === 'failed' ? 'REEXECUTION_FAILED' : row.status === 'canceled' ? 'REEXECUTION_CANCELED' : undefined)
    const result = z
      .object({
        vaultId: z.string(),
        jobId: DomainIdSchema,
        runId: DomainIdSchema,
        parentRunId: DomainIdSchema.nullable(),
        status: z.literal('partial')
      })
      .safeParse(
        (() => {
          try {
            return JSON.parse(row.result ?? 'null')
          } catch {
            return null
          }
        })()
      )
    if (!result.success || result.data.vaultId !== opened.vaultId || result.data.jobId !== input.jobId)
      return unavailable('WORK_RESULT_UNAVAILABLE')
    const trace = readChatTrace(db, opened.vaultId, result.data.runId)
    if (trace.state !== 'available')
      return unavailable(
        trace.state === 'restricted' ? 'TRACE_RESTRICTED' : trace.state === 'expired' ? 'TRACE_EXPIRED' : 'TRACE_NOT_COLLECTED'
      )
    const owner = trace.payload.retention
    if (
      trace.retention !== 'persistent' ||
      owner.schemaVersion !== 'knowledge-work-retention-v1' ||
      owner.jobId !== input.jobId ||
      owner.actor !== actor ||
      owner.parentRunId !== result.data.parentRunId
    )
      return unavailable('WORK_RESULT_UNAVAILABLE')
    return { jobId: input.jobId, status, runId: result.data.runId, parentRunId: owner.parentRunId, reasonCodes: [] }
  })()
}
function confirmedReceipt(opened: OpenedRepresentationVault, actor: string, input: z.infer<typeof ConfirmSchema>): JobHandle | null {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  const row = opened.connection
    .prepare(
      `SELECT c.preview_id,c.receipt,j.payload FROM knowledge_work_confirmations c JOIN jobs j ON j.id=c.job_id
    WHERE c.actor=? AND (c.idempotency_key=? OR c.preview_id=?) ORDER BY c.idempotency_key=? DESC LIMIT 1`
    )
    .get(actor, input.idempotencyKey, input.previewToken, input.idempotencyKey) as
    { preview_id: string; receipt: string; payload: string } | undefined
  if (!row) return null
  if (row.preview_id !== input.previewToken) throw new Error('IDEMPOTENCY_CONFLICT')
  const payload = JobSchema.parse(JSON.parse(row.payload))
  if (payload.vaultId !== opened.vaultId || payload.actor !== actor || payload.previewId !== input.previewToken)
    throw new Error('WORK_PREVIEW_RESTRICTED')
  const result = JSON.parse(row.receipt) as JobHandle,
    access = createKnowledgeAccess(opened.connection, opened.vaultId)
  for (const raw of result.actualTargets) {
    const ref = SourceRefSchema.parse(raw)
    if (access.authorize({ rootRef: ref, purpose: 'persistence', sink: { type: 'local' } }).decision !== 'allowed')
      throw new Error('WORK_PREVIEW_RESTRICTED')
  }
  return result
}
export async function confirmReexecution(opened: OpenedRepresentationVault, actor: string, raw: unknown): Promise<JobHandle> {
  const input = ConfirmSchema.parse(raw),
    db = opened.connection,
    previous = confirmedReceipt(opened, actor, input)
  if (previous) return previous
  const { row, frozen } = frozenWork(opened, actor, input.previewToken),
    effects: (() => void)[] = []
  assertFrozen(opened, frozen)
  const result = db
    .transaction(() => {
      assertFrozen(opened, frozen)
      if (getSqlite() !== db) throw new Error('WRONG_VAULT')
      const replay = replayChangeReceipt(db, 'work_confirmation', actor, input, { recoverByToken: true })
      if (replay !== null) return JSON.parse(replay) as JobHandle
      const now = Date.now()
      if (frozen.preview.budgetState !== 'within') throw new Error('WORK_BUDGET_UNKNOWN')
      consumeChangePreview(db, 'reexecute', row.id, now)
      const jobId = enqueue(
          REEXECUTION_JOB_KIND,
          { vaultId: opened.vaultId, previewId: row.id, actor },
          { dedupeKey: `reexecute:${row.id}`, afterCommit: (effect) => effects.push(effect) }
        ),
        receipt: JobHandle = {
          vaultId: opened.vaultId,
          jobId,
          status: 'queued',
          actualTargets: frozen.preview.actualTargets,
          unprocessed: []
        }
      storeChangeConfirmation(db, {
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
const JobSchema = z.strictObject({ vaultId: z.string().min(1), previewId: DomainIdSchema, actor: z.string().min(1).max(128) })
/** Compose only actual selected inputs. The existing formatter/neutralizer
 * owns the evidence text; no citation number or ledger is manufactured. */
function reexecutionGenerationInput(reader: RequestReadSession, queryInput: QueryInput, hits: readonly SearchHit[]) {
  const plan = reader.queryPlan
  if (!plan || plan.originalQueryHash !== payloadHash(queryInput.text)) throw new Error('QUERY_CONTEXT_NOT_PLANNED')
  const previous = plan.relation === 'followup' ? plan.previousQuery : null
  if (previous && (queryInput.previous?.ref !== previous.ref || payloadHash(queryInput.previous.text) !== previous.hash))
    throw new Error('ORIGINAL_QUERY_CONTEXT_CONFLICT')
  const inheritedQuestions = plan.inheritedQueries.map((inherited) => {
    const ancestor = queryInput.ancestors?.find((value) => value.ref === inherited.ref)
    if (!ancestor || payloadHash(ancestor.text) !== inherited.hash) throw new Error('ORIGINAL_QUERY_CONTEXT_CONFLICT')
    return ancestor.text
  })
  const query = { currentQuestion: queryInput.text, previousQuestion: previous?.text ?? null, inheritedQuestions },
    sentHits = hits.map((hit) => ({ ...hit, text: neutralizeExternalData(hit.text) })),
    evidence = sentHits.map((hit) => `${compactEvidenceHeader(hit)}\n${compactEvidenceMember(hit, null, false)}`).join('\n\n'),
    limit = { maxChars: 8 * 1024 * 1024, overflow: 'reject' as const }
  return {
    prompt: [
      'Answer the current question in this recorded user input, preserving the inherited follow-up conditions.',
      asExternalData('reexecution-query-input', JSON.stringify(query), limit),
      asExternalData('reexecution-selected-evidence', evidence, limit)
    ].join('\n\n'),
    evidence: hitBudgetEvidence(sentHits)
  }
}
export function registerReexecutionJob(): void {
  registerJobKind(REEXECUTION_JOB_KIND, {
    executionOwner: true,
    lane: 'user',
    maxAttempts: 1,
    retryOnRestart: false,
    title: () => '重新执行检索',
    run: async (raw, ctx) => {
      try {
        return await executeReexecution(JobSchema.parse(raw), ctx)
      } catch (error) {
        throw redactedJobFailure(error, 'REEXECUTION_FAILED')
      }
    }
  })
}
async function executeReexecution(input: z.infer<typeof JobSchema>, ctx: JobContext): Promise<ReexecutionJobResult> {
  const opened = { connection: getSqlite(), vaultId: input.vaultId },
    db = opened.connection,
    { frozen } = frozenWork(opened, input.actor, input.previewId),
    lease = ctx.executionLease
  if (!lease || !ctx.jobId || lease.jobId !== ctx.jobId) throw new Error('UNOWNED_REEXECUTION')
  const jobId = ctx.jobId
  const confirmation = db
    .prepare('SELECT request_hash FROM knowledge_work_confirmations WHERE job_id=? AND preview_id=? AND actor=?')
    .get(ctx.jobId, input.previewId, input.actor) as { request_hash: string } | undefined
  if (!confirmation) throw new Error('UNCONFIRMED_REEXECUTION')
  const signal = AbortSignal.any([...(ctx.signal ? [ctx.signal] : []), AbortSignal.timeout(frozen.preview.budget.maxDurationMs)])
  let session: RequestReadSession | undefined, trace: ReturnType<typeof beginWorkTrace> | undefined
  const assertBindings = () => {
    signal.throwIfAborted()
    assertJobExecution(lease, db, opened.vaultId, 'metadata')
    assertFrozen(opened, frozen, false)
  }
  const guard = () => {
    assertBindings()
    session?.assertCurrent()
    if (session?.durable && session.durable.context.manifestId !== frozen.request.configuration.manifestId)
      throw new Error('MANIFEST_SELECTION_CONFLICT')
  }
  guard()
  if (frozen.model) checkBudget()
  try {
    session = createRequestReadSession(
      opened,
      {
        requestedHardScope: frozen.request.scope.hardScope,
        currentSupplements: frozen.preview.actualTargets,
        conversationId: frozen.request.scope.conversationId,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      { signal, query: frozen.queryInput, queryFocus: frozen.queryFocus, inputGuard: assertBindings }
    )
    guard()
    trace = beginWorkTrace(
      session,
      { executionLease: lease, actor: input.actor, parentRunId: frozen.parentRunId, query: frozen.query },
      frozen.preview.configurationHash,
      () => [...session!.domainRoots]
    )
    const owner = trace,
      reader = session
    return await withRun(
      {
        purpose: REEXECUTION_JOB_KIND,
        caller: 'job',
        perRun: frozen.model && frozen.model.maxCost > 0 ? frozen.model.maxCost : null,
        ...(reader.conversationId ? { conversationId: reader.conversationId } : {})
      },
      async () => {
        const result = await retrieve(frozen.query, { type: 'all' }, 8, {}, undefined, undefined, {
          readSession: reader,
          focusFacetIds: reader.queryFocusFacetIds ?? undefined,
          traceSink: { emit: owner.retrieval },
          signal
        })
        guard()
        let modelResult:
          { state: 'not_requested' } | { state: 'generated'; answerHash: string; contextPlanIds: string[]; attempts: number } = {
          state: 'not_requested'
        }
        if (frozen.model) {
          const sink = {
            type: 'cloud' as const,
            providerId: frozen.model.target.providerId,
            endpointIdentity: endpointIdentity(getProviderRow(frozen.model.target.providerId, db).baseUrl)
          }
          const authorize = () => {
            guard()
            if (!reader.authorizeWorkGenerationQuery(sink, lease).allowed) throw new Error('MODEL_SEND_RESTRICTED')
          }
          authorize()
          const generation = reexecutionGenerationInput(reader, frozen.queryInput, result.hits)
          const request = createModelRequest({
            ...frozen.model.target,
            system: `Answer the current recorded user question using the selected evidence. State missing evidence explicitly. The local evidence labels are not a registered citation ledger; do not invent numbered citations.\n${externalDataRule(false)}`,
            prompt: generation.prompt,
            signal,
            guard: authorize,
            purpose: REEXECUTION_JOB_KIND,
            manifestId: reader.durable?.context.manifestId ?? null,
            contextProfileBinding: { modelProfileId: frozen.model.id, profile: frozen.model.profile },
            maxPhysicalSends: frozen.preview.budget.maxModelCalls,
            persistLearnedLimits: false,
            evidence: generation.evidence,
            onContextPlan: owner.context,
            onModelEvidence: owner.model
          })
          const response = await request.generate('text')
          guard()
          owner.answer(response.text)
          modelResult = {
            state: 'generated',
            answerHash: payloadHash(response.text),
            contextPlanIds: request.state.plans.map((record) => record.plan.id),
            attempts: request.state.transportAttempts.length
          }
        }
        guard()
        const retained = owner.finish('done')
        if (retained.retentionState !== 'available') throw new Error('REEXECUTION_TRACE_NOT_RETAINED')
        return {
          vaultId: opened.vaultId,
          jobId,
          runId: retained.runId,
          parentRunId: frozen.parentRunId,
          status: 'partial' as const,
          actualTargets: frozen.preview.actualTargets,
          unprocessed: reader.unavailable.map(({ rootRef, reasonCode }) => ({ ref: rootRef, reasonCode })),
          retrieval: { availability: result.availability, method: result.method, returnedCount: result.hits.length },
          model: modelResult,
          externalStateReproduced: false as const
        }
      }
    )
  } catch (error) {
    trace?.finish(ctx.signal?.aborted ? 'stopped' : 'error')
    throw error
  } finally {
    session?.release()
  }
}
