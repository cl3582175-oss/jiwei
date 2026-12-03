import type Database from 'better-sqlite3'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import {
  DomainIdSchema,
  EvidenceDependencyGraphSchema,
  type EvaluationExecutionPolicy,
  type EvaluationModelBinding,
  type SourceRef
} from '@shared/ragCore'
import { canonicalGoldSourceBindings } from '@shared/ragEvidenceGold'
import { RETRIEVAL_EVALUATION_TOP_K } from '@shared/ragRetrievalEvaluation'
import { ChatScopeSchema } from '@shared/schemas'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { assertJobExecution, type JobExecutionLease } from '../jobExecutionAuthority'
import { freeze } from '../ai/representationEncoding'
import { assertPreparedContextPlan, tokenTotal, type ContextPlanRecord } from '../ai/contextPlan'
import { readModelPhysicalSend, type ModelPhysicalSend } from '../ai/evidenceCapture'
import { readQueryEmbeddingInvocation, type QueryEmbeddingInvocation } from '../ai/embedding'
import { cloudEmbeddingRequestCostUsd, type CloudEmbeddingQuote } from '../ai/cloudEmbedding'
import type { RequestReadSession } from '../ai/requestReadSession'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { checkBudget, reserveEvaluationCloudBudget } from '../agent/usage'
import { exceedsUsdBudget, priceFor } from '../agent/pricing'
import { getSettings } from '../settings'
import { readOpenedNoteState } from '../noteStoredState'
import { historyEvidenceDependenciesReadable, messageEvidenceDependencies } from '../ai/evidenceDependencies'
import { RetrievalScopeIntentSchema } from '../ai/chatScopeIntent'
import { captureEvaluationExecutionPlan, captureEvaluationJobPlan, evaluationGenerationBudget } from './evaluation'
import { createKnowledgeAccess } from './access'
import { captureOriginal } from './sourceInput'
import { assertRegisteredKnowledgeConnection } from './vault'
import { datasetDependencyRoots } from './datasetDependencies'
import type { JobKind } from '../jobs'
import { evaluationSendCostUpperBoundUsd } from './evaluationSendPricing'

const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  rootKey = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId])
import { EvaluationJobPayloadSchema, assertEvaluationJobOwnerIn, type EvaluationJobPayload } from './evaluationJobRead'
export { EvaluationJobPayloadSchema } from './evaluationJobRead'
export type { EvaluationJobPayload } from './evaluationJobRead'

declare const cellLeaseBrand: unique symbol
export interface EvaluationCellLease {
  readonly [cellLeaseBrand]: true
}
export interface EvaluationCellContext {
  readonly connection: Database.Database
  readonly vaultId: string
  readonly jobId: string
  readonly evalRunId: string
  readonly evalPlanId: string
  readonly matrixCellId: string
  readonly caseId: string
  readonly configurationId: string
  readonly repetition: number
  readonly executionAttemptId: string
  readonly manifestId: string
  readonly controlHash: string
  readonly queryHash: string
  readonly questionInputHash: string
  readonly previousQuestions: readonly string[]
  readonly questionDependencyRoots: readonly SourceRef[]
  readonly requestedScope: readonly SourceRef[] | null
  readonly modelBinding: EvaluationModelBinding | null
  readonly cloudEmbeddingQuote: Readonly<CloudEmbeddingQuote> | null
  readonly executionPolicy: EvaluationExecutionPolicy
  readonly signal: AbortSignal
}
export interface EvaluationChatIdentity {
  conversationId: string
  userMessageId: string
  assistantMessageId: string
  contextMessageIds: readonly string[]
}
interface Run {
  id: string
  eval_plan_id: string
  job_id: string | null
  status: string
  active_cell_id: string | null
  active_execution_id: string | null
  active_attempt: number | null
  active_message_id: string | null
  active_message_bound_at: number | null
  active_started_at: number | null
  active_scoring_id: string | null
  judge_reserved_calls: number | null
  judge_reserved_tokens: number | null
  judge_reserved_usd: number | null
  generation_reserved_calls: number | null
  generation_reserved_tokens: number | null
  generation_reserved_usd: number | null
  answer_embedding_reserved_usd: number
  active_generation_reserved_calls: number | null
  active_generation_reserved_tokens: number | null
  active_generation_reserved_usd: number | null
  active_answer_embedding_reserved_usd: number
}
interface Message {
  id: string
  rowid: number
  conversation_id: string
  role: string
  content: string
  context: string | null
  provider_id: string | null
  model: string | null
  effort: string | null
  status: string
  created_at: number
}
type Capture = Awaited<ReturnType<typeof captureEvaluationExecutionPlan>>
export const EVALUATION_ANSWER_PROTOCOL_ERROR = 'CHAT_ANSWER_PROTOCOL_ERROR'
type CellOwner = {
  context: EvaluationCellContext
  payload: EvaluationJobPayload
  queueLease: JobExecutionLease
  runSignal: AbortSignal
  capture: Capture
  question: string
  sourceBindingsHash: string
  epoch: number
  dataHash: string
  accessHash: string
  originalReceipts: Awaited<ReturnType<typeof captureOriginal>>[]
  initialConversationRowid: number
  initialMessageRowid: number
  identity: Readonly<EvaluationChatIdentity> | null
  sends: Map<string, ModelPhysicalSend>
  violations: number
  generationLimitReached: boolean
  answerProtocolRejected: boolean
  released: boolean
  committedCompletionError: string | null
  outputCommitted: boolean
}
const cells = new WeakMap<EvaluationCellLease, CellOwner>(),
  lifecycleCells = new WeakMap<Database.Database, Map<string, WeakRef<EvaluationCellLease>>>(),
  sent = new WeakSet<ModelPhysicalSend>(),
  reservedQueryInvocations = new WeakSet<QueryEmbeddingInvocation>()
function fail(code = 'EVALUATION_CELL_UNOWNED'): never {
  throw new Error(code)
}
function opaque(): EvaluationCellLease {
  return Object.freeze(
    Object.defineProperty(Object.create(null), 'toJSON', {
      value() {
        return fail('EVALUATION_CELL_NOT_SERIALIZABLE')
      }
    })
  ) as EvaluationCellLease
}
function run(connection: Database.Database, id: string): Run {
  const row = connection.prepare('SELECT * FROM eval_runs WHERE id=?').get(id) as Run | undefined
  if (!row) fail('EVALUATION_RUN_UNOWNED')
  return row
}
/** Main retains its live namespace guard; the shared read owner grants no execution authority. */
export function assertEvaluationJobOwner(opened: OpenedRepresentationVault, jobId: string): EvaluationJobPayload {
  if (getSqlite() !== opened.connection) fail('WRONG_VAULT')
  return assertEvaluationJobOwnerIn(
    {
      ...opened,
      assertNamespace: () => assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId),
      createAccess: () => createKnowledgeAccess(opened.connection, opened.vaultId)
    },
    jobId
  )
}

function datasetHash(owner: CellOwner): string {
  const db = owner.context.connection,
    versionId = owner.capture.plan.datasetVersionId
  return hash({
    dataset: db.prepare('SELECT * FROM eval_datasets WHERE id=?').get(owner.capture.dataset.datasetId),
    version: db.prepare('SELECT * FROM eval_dataset_versions WHERE id=?').get(versionId),
    cases: db.prepare('SELECT * FROM eval_cases WHERE version_id=? ORDER BY id').all(versionId),
    atoms: db.prepare('SELECT * FROM eval_evidence_atoms WHERE dataset_version_id=? ORDER BY id').all(versionId)
  })
}
function withoutEpoch(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutEpoch)
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === 'policyEpoch' ? 0 : withoutEpoch(item)]))
  return value
}
function permissionHash(owner: CellOwner): string {
  const { connection, vaultId, modelBinding, requestedScope, manifestId } = owner.context,
    access = createKnowledgeAccess(connection, vaultId),
    configuration = owner.capture.plan.configurations.find(
      (value) => value.manifestId === manifestId && value.id === owner.context.configurationId
    )!,
    goldRoots = datasetDependencyRoots(
      vaultId,
      connection.prepare('SELECT scope FROM eval_cases WHERE version_id=? ORDER BY id').all(owner.capture.plan.datasetVersionId) as {
        scope: string
      }[],
      connection
        .prepare('SELECT root_type,root_id FROM eval_evidence_atoms WHERE dataset_version_id=? ORDER BY id')
        .all(owner.capture.plan.datasetVersionId) as { root_type: string; root_id: string }[]
    ),
    generationRoots = configuration.parserBindings
      .map((value) => value.rootRef)
      .filter((root) => requestedScope === null || requestedScope.some((ref) => rootKey(ref) === rootKey(root))),
    requests = [
      ...goldRoots.flatMap((rootRef) =>
        (['semantic_judgment', 'persistence'] as const).map((purpose) => ({
          rootRef,
          purpose,
          sink: { type: 'local' as const },
          conversationId: null
        }))
      ),
      ...generationRoots.map((rootRef) => ({
        rootRef,
        purpose: modelBinding ? ('generation' as const) : ('local_preview' as const),
        sink: modelBinding
          ? { type: 'cloud' as const, providerId: modelBinding.target.providerId, endpointIdentity: modelBinding.endpointIdentity }
          : { type: 'local' as const },
        conversationId: null
      }))
    ],
    grants = requests.map((request) => access.authorize(request))
  if (grants.some((grant) => grant.decision !== 'allowed')) fail('EVALUATION_SOURCE_UNAUTHORIZED')
  return hash(withoutEpoch(grants))
}
function assertInputs(owner: CellOwner, signal = owner.context.signal): void {
  const context = owner.context
  signal.throwIfAborted()
  if (getSqlite() !== context.connection) fail('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(context.connection, context.vaultId)
  owner.capture.assertConfigurationCurrent()
  if (datasetHash(owner) !== owner.dataHash || permissionHash(owner) !== owner.accessHash) fail('EVALUATION_INPUT_CHANGED')
  for (const original of owner.originalReceipts) {
    original.assertCurrent()
    if (
      original.proof.root.entityType === 'note' &&
      payloadHash(readOpenedNoteState(context.connection, original.proof.root.entityId)) !== original.proof.snapshotHash
    )
      fail('EVALUATION_INPUT_CHANGED')
  }
}
function assertQueue(owner: CellOwner): void {
  const { connection, vaultId, jobId } = owner.context
  assertJobExecution(owner.queueLease, connection, vaultId, 'metadata')
  if (JSON.stringify(assertEvaluationJobOwner({ connection, vaultId }, jobId)) !== JSON.stringify(owner.payload))
    fail('EVALUATION_RUN_UNOWNED')
}
function generationDeadlineElapsed(owner: CellOwner, row: Pick<Run, 'active_started_at'>): boolean {
  return (
    row.active_started_at !== null &&
    Date.now() - row.active_started_at > evaluationGenerationBudget(owner.capture.definition).maxDurationMs
  )
}

/** The combined signal can expire independently of the parent job. */
export function evaluationChatTimedOut(lease: EvaluationCellLease): boolean {
  const owner = cells.get(lease)
  if (!owner || owner.released || owner.runSignal.aborted || !owner.context.connection.open) return false
  const row = owner.context.connection
    .prepare('SELECT active_execution_id,active_started_at FROM eval_runs WHERE id=?')
    .get(owner.context.evalRunId) as Pick<Run, 'active_execution_id' | 'active_started_at'> | undefined
  return (
    row?.active_execution_id === owner.context.executionAttemptId && (owner.context.signal.aborted || generationDeadlineElapsed(owner, row))
  )
}

function assertRunningCell(owner: CellOwner, phase: 'execution' | 'deadline-settlement'): void {
  const context = owner.context,
    row = run(context.connection, context.evalRunId)
  if (phase === 'execution' && generationDeadlineElapsed(owner, row)) fail('EVALUATION_DURATION_EXCEEDED')
  if (phase === 'deadline-settlement' && !context.signal.aborted && !generationDeadlineElapsed(owner, row)) fail('EVALUATION_CELL_STALE')
  if (
    createKnowledgeAccess(context.connection, context.vaultId).policyStamp().epoch !== owner.epoch ||
    row.eval_plan_id !== context.evalPlanId ||
    row.job_id !== context.jobId ||
    row.status !== 'running' ||
    row.active_cell_id !== context.matrixCellId ||
    row.active_execution_id !== context.executionAttemptId ||
    row.active_attempt === null ||
    (owner.identity && row.active_message_id !== owner.identity.assistantMessageId)
  )
    fail('EVALUATION_CELL_STALE')
}
function currentOwner(lease: EvaluationCellLease, phase: 'execution' | 'deadline-settlement' = 'execution'): CellOwner {
  const owner = cells.get(lease)
  if (!owner || owner.released) fail()
  assertQueue(owner)
  assertInputs(owner, phase === 'deadline-settlement' ? owner.runSignal : owner.context.signal)
  assertRunningCell(owner, phase)
  return owner
}
export function assertEvaluationCellLease(lease: EvaluationCellLease): EvaluationCellContext {
  return currentOwner(lease).context
}

/** Live checks for buffered chat output whose reader already proved the frozen
 * inputs on the same committed snapshot. Grants no read, send or commit. */
export function assertEvaluationChatStreamLifetime(lease: EvaluationCellLease): void {
  const owner = cells.get(lease)
  if (!owner || owner.released || !owner.identity) fail()
  const { connection, vaultId, signal } = owner.context
  signal.throwIfAborted()
  if (getSqlite() !== connection) fail('WRONG_VAULT')
  assertJobExecution(owner.queueLease, connection, vaultId, 'metadata')
  assertRunningCell(owner, 'execution')
  owner.capture.assertStreamConfigurationCurrent()
  for (const original of owner.originalReceipts) original.assertFileCurrent()
}

/** Record the Main-owned terminal rejection before the SDK wraps its stream error. */
export function rejectEvaluationAnswerProtocol(lease: EvaluationCellLease): never {
  const owner = currentOwner(lease)
  if (!owner.identity) fail()
  owner.answerProtocolRejected = true
  throw new Error(EVALUATION_ANSWER_PROTOCOL_ERROR)
}

export function evaluationChatFailureCode(lease: EvaluationCellLease): string | null {
  const owner = cells.get(lease)
  if (!owner || owner.released) return null
  if (owner.answerProtocolRejected) return EVALUATION_ANSWER_PROTOCOL_ERROR
  return owner.generationLimitReached ? 'EVALUATION_GENERATION_BUDGET_EXCEEDED' : null
}

// Only chat's final, locally classified completion can register this error.
export function bindEvaluationCompletionError(lease: EvaluationCellLease, message: string): void {
  const owner = currentOwner(lease)
  if (!owner.identity || !owner.outputCommitted || owner.committedCompletionError !== null) fail('EVALUATION_CHAT_TERMINAL_UNOWNED')
  owner.committedCompletionError = message
}

/** Leave room for an answer using the evidence already read. Recheck the
 * actual serialized request and reserve its charge when it is sent. */
export function isFinalEvaluationGenerationCall(
  lease: EvaluationCellLease,
  probe?: () => { withTools: ContextPlanRecord; answer: ContextPlanRecord } | null
): boolean {
  const owner = currentOwner(lease)
  const row = run(owner.context.connection, owner.context.evalRunId)
  const used = row.active_generation_reserved_calls
  if (used !== null && used + 1 === evaluationGenerationBudget(owner.capture.definition).maxModelCalls) return true
  // Give the cell its initial read opportunity before budgeting another round.
  if (!used) return false
  const prepared = probe?.()
  if (!prepared) return false
  const quote = (record: ContextPlanRecord): GenerationCharge | null => {
    const tokens = generationTokens(record)
    if (tokens === null) return null
    const usd = generationUsd(owner, record, tokens, record.budget.maxOutputTokens)
    return usd === null ? null : { calls: 1, tokens, usd }
  }
  const final = quote(prepared.answer),
    optional = quote(prepared.withTools)
  if (!final || !optional || projectGenerationCharge(owner, row, final).state !== 'within_budget') return false
  return (
    projectGenerationCharge(owner, row, { calls: 2, tokens: optional.tokens + final.tokens, usd: optional.usd + final.usd }).state !==
    'within_budget'
  )
}

/** A notification cannot retire a cell whose actual queue, frozen inputs and
 * epoch-specific lease are still current. This performs no epoch renewal;
 * answer cells must already own their validated conversation/message binding.
 * Committed outputs separately require the stronger settlement proof below. */
export function activeEvaluationRuns(connection: Database.Database, vaultId: string): readonly string[] {
  const actual = lifecycleCells.get(connection),
    runs: string[] = []
  if (!actual) return runs
  for (const [runId, reference] of actual) {
    const lease = reference.deref(),
      owner = lease && cells.get(lease)
    if (!lease || !owner || owner.released) {
      actual.delete(runId)
      continue
    }
    try {
      currentOwner(lease)
      if (owner.context.vaultId !== vaultId || owner.outputCommitted || (owner.context.modelBinding && !owner.identity)) continue
      runs.push(runId)
    } catch {
      // Real input, authority, scope, queue or configuration loss still closes
      // the cell. Neither a stored run ID nor an event name proves continuity.
    }
  }
  return runs
}

/** A live queue can settle its own committed answer or a bounded failure.
 * Failure settlement only closes the cell while its inputs are still current. */
export function settlingEvaluationRuns(connection: Database.Database, vaultId: string): readonly string[] {
  const actual = lifecycleCells.get(connection),
    runs: string[] = []
  if (!actual) return runs
  for (const [runId, reference] of actual) {
    const lease = reference.deref(),
      owner = lease && cells.get(lease)
    if (!lease || !owner || owner.released) {
      actual.delete(runId)
      continue
    }
    try {
      if (owner.context.vaultId !== vaultId || !owner.identity) continue
      const message = connection
        .prepare("SELECT context,conversation_id,status,error FROM messages WHERE id=? AND role='assistant'")
        .get(owner.identity.assistantMessageId) as
        { context: string | null; conversation_id: string; status: string; error: string | null } | undefined
      if (!message || message.conversation_id !== owner.identity.conversationId) continue
      const timedOut = evaluationChatTimedOut(lease)
      const failureCode = evaluationChatFailureCode(lease)
      const boundedError =
        message.status === 'error' &&
        ((timedOut && message.error === 'EVALUATION_DURATION_EXCEEDED') ||
          (failureCode !== null && message.error?.split(':', 1)[0] === failureCode))
      const committedFailure =
        message.status === 'error' && owner.committedCompletionError !== null && message.error === owner.committedCompletionError
      if (!boundedError && (!owner.outputCommitted || (message.status !== 'done' && !committedFailure))) continue
      currentOwner(lease, timedOut ? 'deadline-settlement' : 'execution')
      if (
        !boundedError &&
        (!messageEvidenceDependencies(message.context, owner.identity.assistantMessageId, connection) ||
          !historyEvidenceDependenciesReadable(message.context, message.conversation_id, connection))
      )
        continue
      runs.push(runId)
    } catch {
      // Unknown ownership, an unrelated epoch change, cancellation, source or
      // configuration drift retain the existing fail-closed invalidation.
    }
  }
  return runs
}

/** Only the actual metadata queue execution can claim a frozen matrix cell.
 * Its UUID is a durable in-progress claim, not a fictitious terminal attempt. */
export async function claimEvaluationCell(
  opened: OpenedRepresentationVault,
  queueLease: JobExecutionLease,
  input: { evalRunId: string; matrixCellId: string; signal: AbortSignal }
): Promise<EvaluationCellLease> {
  DomainIdSchema.parse(input.evalRunId)
  DomainIdSchema.parse(input.matrixCellId)
  assertJobExecution(queueLease, opened.connection, opened.vaultId, 'metadata')
  const payload = assertEvaluationJobOwner(opened, queueLease.jobId)
  if (payload.scoring) fail('EVALUATION_GENERATION_FORBIDDEN')
  if (payload.evalRunId !== input.evalRunId) fail('EVALUATION_RUN_UNOWNED')
  const capture = await captureEvaluationExecutionPlan(opened, payload.actor, payload.evalPlanId),
    cell = capture.cells.find((value) => value.id === input.matrixCellId),
    item = cell ? capture.dataset.cases.find((value) => value.caseId === cell.case_id) : null,
    configuration = cell ? capture.plan.configurations.find((value) => value.id === cell.configuration_id) : null
  if (!cell || !item?.data || !configuration || !capture.plan.executionPolicy) fail('EVALUATION_CELL_UNOWNED')
  if (cell.source_bindings !== JSON.stringify(canonicalGoldSourceBindings(item.data.expectedEvidence)))
    fail('EVALUATION_SOURCE_BINDINGS_INVALID')
  const caseRow = opened.connection
      .prepare('SELECT scope,expected_atom_refs FROM eval_cases WHERE id=? AND version_id=?')
      .get(cell.case_id, capture.plan.datasetVersionId) as { scope: string; expected_atom_refs: string },
    questionDependencyRoots = datasetDependencyRoots(
      opened.vaultId,
      [caseRow],
      opened.connection
        .prepare(
          'SELECT root_type,root_id FROM eval_evidence_atoms WHERE dataset_version_id=? AND id IN (SELECT value FROM json_each(?)) ORDER BY id'
        )
        .all(capture.plan.datasetVersionId, caseRow.expected_atom_refs) as { root_type: string; root_id: string }[]
    )
  const originalRoots = [
      ...new Map(
        [
          ...questionDependencyRoots,
          ...capture.plan.configurations.flatMap((value) => value.parserBindings.map((binding) => binding.rootRef)),
          ...canonicalGoldSourceBindings(capture.dataset.cases.flatMap((value) => value.data!.expectedEvidence)).map(
            (value) => value.rootRef
          )
        ].map((root) => [rootKey(root), root])
      ).values()
    ],
    originalReceipts: CellOwner['originalReceipts'] = []
  for (const root of originalRoots) originalReceipts.push(await captureOriginal(opened, root, input.signal))
  capture.dataset.assertCurrent()
  const duration = evaluationGenerationBudget(capture.definition).maxDurationMs,
    generationSignal = duration <= 4294967295 ? AbortSignal.any([input.signal, AbortSignal.timeout(duration)]) : input.signal,
    executionAttemptId = uuidv7(),
    context: EvaluationCellContext = Object.freeze({
      connection: opened.connection,
      vaultId: opened.vaultId,
      jobId: queueLease.jobId,
      evalRunId: payload.evalRunId,
      evalPlanId: payload.evalPlanId,
      matrixCellId: cell.id,
      caseId: cell.case_id,
      configurationId: cell.configuration_id,
      repetition: cell.repetition,
      executionAttemptId,
      manifestId: configuration.manifestId,
      controlHash: capture.plan.controlHash,
      queryHash: payloadHash(item.data.question),
      questionInputHash: hash({ text: item.data.question, previousQuestion: item.data.previousQuestion }),
      previousQuestions: Object.freeze(item.data.previousQuestion ? [item.data.previousQuestion] : []),
      questionDependencyRoots: freeze(questionDependencyRoots),
      requestedScope: item.data.scope === null ? null : freeze(structuredClone(item.data.scope)),
      modelBinding: capture.plan.modelBinding,
      cloudEmbeddingQuote: capture.cloudEmbeddingQuotes.get(configuration.id) ?? null,
      executionPolicy: capture.plan.executionPolicy,
      signal: generationSignal
    }),
    owner: CellOwner = {
      context,
      payload,
      queueLease,
      runSignal: input.signal,
      capture,
      question: item.data.question,
      sourceBindingsHash: payloadHash(cell.source_bindings),
      epoch: createKnowledgeAccess(opened.connection, opened.vaultId).policyStamp().epoch,
      dataHash: '',
      accessHash: '',
      originalReceipts,
      initialConversationRowid: (opened.connection.prepare('SELECT COALESCE(MAX(rowid),0) n FROM conversations').get() as { n: number }).n,
      initialMessageRowid: (opened.connection.prepare('SELECT COALESCE(MAX(rowid),0) n FROM messages').get() as { n: number }).n,
      identity: null,
      sends: new Map(),
      violations: 0,
      generationLimitReached: false,
      answerProtocolRejected: false,
      released: false,
      committedCompletionError: null,
      outputCommitted: false
    }
  owner.dataHash = datasetHash(owner)
  owner.accessHash = permissionHash(owner)
  opened.connection.transaction(() => {
    assertQueue(owner)
    assertInputs(owner)
    const prior = run(opened.connection, payload.evalRunId)
    if (prior.active_execution_id !== null || prior.active_scoring_id !== null) fail('EVALUATION_RECOVERY_REQUIRED')
    if (
      opened.connection
        .prepare('SELECT 1 FROM eval_runs WHERE eval_plan_id=? AND active_cell_id=? AND id<>? LIMIT 1')
        .get(payload.evalPlanId, cell.id, payload.evalRunId)
    )
      fail('EVALUATION_CELL_BUSY')
    if (
      opened.connection
        .prepare(
          `SELECT 1 FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id WHERE r.eval_plan_id=? AND e.matrix_cell_id=? AND e.status='complete' AND r.job_id IS NOT NULL LIMIT 1`
        )
        .get(payload.evalPlanId, cell.id)
    )
      fail('EVALUATION_SCORING_RETRY_REQUIRED')
    const attempt = (
        opened.connection
          .prepare('SELECT COALESCE(MAX(attempt),0)+1 n FROM eval_execution_attempts WHERE run_id=? AND matrix_cell_id=?')
          .get(payload.evalRunId, cell.id) as { n: number }
      ).n,
      now = Date.now()
    opened.connection
      .prepare(
        `UPDATE eval_runs SET status='running',started_at=COALESCE(started_at,?),active_cell_id=?,active_execution_id=?,active_attempt=?,
      active_started_at=?,active_generation_reserved_calls=0,active_generation_reserved_tokens=0,active_generation_reserved_usd=0,updated_at=? WHERE id=?`
      )
      .run(now, cell.id, executionAttemptId, attempt, now, now, payload.evalRunId)
  })()
  const lease = opaque()
  cells.set(lease, owner)
  currentOwner(lease)
  const live = lifecycleCells.get(opened.connection) ?? new Map<string, WeakRef<EvaluationCellLease>>()
  live.set(payload.evalRunId, new WeakRef(lease))
  lifecycleCells.set(opened.connection, live)
  return lease
}

/** Called only by the concrete normal-chat insertion transaction, before any
 * provider work. This may advance solely the actual newly created chat owner. */
export function bindEvaluationChatMessage(lease: EvaluationCellLease, identity: EvaluationChatIdentity): void {
  const owner = cells.get(lease)
  if (!owner || owner.released || owner.identity) fail('EVALUATION_CHAT_ALREADY_BOUND')
  const { connection, modelBinding, requestedScope } = owner.context
  if (!connection.inTransaction || !modelBinding) fail('EVALUATION_CHAT_BINDING_INVALID')
  assertQueue(owner)
  // Recheck real originals/data/ACLs before renewing the epoch-specific owner.
  assertInputs(owner)
  const conversation = connection.prepare('SELECT rowid,* FROM conversations WHERE id=?').get(identity.conversationId) as
      | {
          rowid: number
          project_id: string | null
          incognito: number
          kind: string
          web: string | null
          deleted_at: number | null
          meta: string | null
          anchor: string | null
          scope: string
        }
      | undefined,
    rows = connection
      .prepare('SELECT rowid,* FROM messages WHERE conversation_id=? ORDER BY created_at,rowid')
      .all(identity.conversationId) as Message[],
    user = rows.find((value) => value.id === identity.userMessageId),
    assistant = rows.find((value) => value.id === identity.assistantMessageId),
    previous = rows.filter((value) => identity.contextMessageIds.includes(value.id))
  if (
    !conversation ||
    conversation.rowid <= owner.initialConversationRowid ||
    conversation.project_id !== null ||
    conversation.incognito !== 0 ||
    conversation.kind !== 'chat' ||
    conversation.web !== 'off' ||
    conversation.deleted_at !== null ||
    conversation.anchor !== null ||
    rows.length !== 2 + owner.context.previousQuestions.length ||
    !user ||
    !assistant ||
    rows.some((row) => row.rowid <= owner.initialMessageRowid) ||
    user.role !== 'user' ||
    user.status !== 'done' ||
    user.content !== owner.question ||
    assistant.role !== 'assistant' ||
    assistant.status !== 'streaming' ||
    assistant.content !== '' ||
    assistant.provider_id !== modelBinding.target.providerId ||
    assistant.model !== modelBinding.target.model ||
    assistant.effort !== modelBinding.target.effort ||
    previous.length !== owner.context.previousQuestions.length ||
    identity.contextMessageIds.length !== previous.length ||
    previous.some(
      (value, index) =>
        value.role !== 'user' ||
        value.status !== 'done' ||
        value.content !== owner.context.previousQuestions[index] ||
        value.created_at >= user.created_at
    ) ||
    assistant.created_at <= user.created_at
  )
    fail('EVALUATION_CHAT_BINDING_INVALID')
  const scope = ChatScopeSchema.parse(JSON.parse(conversation.scope)),
    meta = z.strictObject({ retrievalScopeIntent: RetrievalScopeIntentSchema }).parse(JSON.parse(conversation.meta ?? '{}')),
    actualRefs =
      scope.type === 'items'
        ? [
            ...scope.sources.map((entityId) => ({ vaultId: owner.context.vaultId, entityType: 'source' as const, entityId })),
            ...scope.notes.map((entityId) => ({ vaultId: owner.context.vaultId, entityType: 'note' as const, entityId }))
          ]
            .map(rootKey)
            .sort()
        : null
  if (
    requestedScope === null
      ? scope.type !== 'all'
      : requestedScope.length === 0
        ? scope.type !== 'none'
        : scope.type !== 'items' || JSON.stringify(actualRefs) !== JSON.stringify(requestedScope.map(rootKey).sort())
  )
    fail('EVALUATION_CHAT_SCOPE_INVALID')
  if (
    meta.retrievalScopeIntent.mode !== 'explicit' ||
    meta.retrievalScopeIntent.origin !== 'request' ||
    JSON.stringify(meta.retrievalScopeIntent.selection) !== JSON.stringify(scope)
  )
    fail('EVALUATION_CHAT_SCOPE_INVALID')
  for (const row of [user, assistant]) {
    const content = JSON.parse(row.context ?? '{}')
    if (
      content.previousUserMessageId !== (previous[0]?.id ?? null) ||
      ['attachmentSourceIds', 'attachmentNotes', 'projectPrivateSourceIds'].some(
        (field) => content[field] !== undefined && (!Array.isArray(content[field]) || content[field].length)
      )
    )
      fail('EVALUATION_CHAT_BINDING_INVALID')
    if (row === assistant && content.userMessageId !== user.id) fail('EVALUATION_CHAT_BINDING_INVALID')
  }
  for (const row of [...previous, user]) {
    const graph = EvidenceDependencyGraphSchema.parse(JSON.parse(row.context ?? '{}').evidenceDependencies),
      metadataHash = hash({
        evalPlanId: owner.context.evalPlanId,
        caseId: owner.context.caseId,
        questionInputHash: owner.context.questionInputHash
      }),
      direct = graph.dependencies.filter(
        (dependency) => dependency.parent.type === 'root_metadata' && dependency.parent.capturedMetadataHash === metadataHash
      )
    if (
      graph.artifactRef !== row.id ||
      graph.completeness !== 'complete' ||
      owner.context.questionDependencyRoots.some(
        (root) =>
          !direct.some((dependency) => dependency.parent.type === 'root_metadata' && rootKey(dependency.parent.rootRef) === rootKey(root))
      )
    )
      fail('EVALUATION_QUESTION_DEPENDENCIES_INVALID')
    if (!historyEvidenceDependenciesReadable(row.context, identity.conversationId, connection))
      fail('EVALUATION_QUESTION_DEPENDENCIES_INVALID')
  }
  const epoch = createKnowledgeAccess(connection, owner.context.vaultId).policyStamp().epoch,
    // The ordinary owner inserts the fresh conversation, then persists its
    // explicit retrieval intent before inserting the actual message rows.
    expected = owner.epoch + 2 + rows.filter((row) => row.context !== null).length,
    active = run(connection, owner.context.evalRunId)
  if (
    epoch !== expected ||
    active.active_execution_id !== owner.context.executionAttemptId ||
    active.active_message_id !== null ||
    active.active_message_bound_at !== null
  )
    fail('EVALUATION_CHAT_PERMISSION_CHANGED')
  connection
    .prepare('UPDATE eval_runs SET active_message_id=?,active_message_bound_at=?,updated_at=? WHERE id=?')
    .run(assistant.id, Date.now(), Date.now(), owner.context.evalRunId)
  owner.epoch = epoch
  owner.identity = freeze({ ...identity, contextMessageIds: [...identity.contextMessageIds] })
}

function generationTokens(record: ContextPlanRecord): number | null {
  const { inputTotal } = record.plan
  return inputTotal
    ? inputTotal.state === 'exact'
      ? inputTotal.tokens + record.budget.maxOutputTokens!
      : null
    : tokenTotal(record.plan.tokenLedger)
}

function generationUsd(owner: CellOwner, record: ContextPlanRecord, tokens: number, wireOutputTokens: unknown): number | null {
  const binding = owner.context.modelBinding
  if (!binding) return null
  const price = priceFor(binding.target.providerId, binding.target.model)
  if (!price) return null
  return evaluationSendCostUpperBoundUsd({
    record,
    binding,
    wireOutputTokens,
    tokens,
    price: price.price,
    money: getSettings(owner.context.connection).money
  })
}

type GenerationCharge = { calls: number; tokens: number; usd: number }
function projectGenerationCharge(owner: CellOwner, row: Run, charge: GenerationCharge) {
  const binding = owner.context.modelBinding,
    runBudget = owner.capture.plan.budget,
    cellBudget = evaluationGenerationBudget(owner.capture.definition)
  if (
    !binding ||
    row.generation_reserved_calls === null ||
    row.generation_reserved_tokens === null ||
    row.generation_reserved_usd === null ||
    row.active_generation_reserved_calls === null ||
    row.active_generation_reserved_tokens === null ||
    row.active_generation_reserved_usd === null ||
    row.judge_reserved_calls === null ||
    row.judge_reserved_tokens === null ||
    row.judge_reserved_usd === null
  )
    return { state: 'run_limit' as const }

  const calls = row.generation_reserved_calls + charge.calls,
    totalTokens = row.generation_reserved_tokens + charge.tokens,
    totalUsd = row.generation_reserved_usd + charge.usd,
    cellCalls = row.active_generation_reserved_calls + charge.calls,
    cellTokens = row.active_generation_reserved_tokens + charge.tokens,
    cellUsd = row.active_generation_reserved_usd + charge.usd
  // The run limit covers both transports. The language-model ceiling also
  // applies to its own portion across all attempts.
  if (
    calls + row.judge_reserved_calls > runBudget.maxModelCalls ||
    totalTokens + row.judge_reserved_tokens > runBudget.maxTokens ||
    totalUsd + row.judge_reserved_usd > runBudget.maxCost ||
    exceedsUsdBudget(totalUsd, binding.maxCost + row.answer_embedding_reserved_usd)
  )
    return { state: 'run_limit' as const }
  if (
    cellCalls > cellBudget.maxModelCalls ||
    cellTokens > cellBudget.maxTokens ||
    exceedsUsdBudget(
      cellUsd,
      Math.min(cellBudget.maxCost, binding.maxCost / owner.capture.matrix.cells.length) + row.active_answer_embedding_reserved_usd
    )
  )
    return { state: 'cell_limit' as const }
  return { state: 'within_budget' as const, calls, totalTokens, totalUsd, cellCalls, cellTokens, cellUsd }
}

function checkSend(owner: CellOwner, send: ModelPhysicalSend, serializedBody: unknown): number {
  const binding = owner.context.modelBinding,
    record = send.record
  if (
    !owner.identity ||
    owner.outputCommitted ||
    !binding ||
    typeof serializedBody !== 'string' ||
    readModelPhysicalSend(send).state !== 'prepared' ||
    sent.has(send) ||
    send.method !== 'POST' ||
    !['openai', 'anthropic'].includes(send.protocol) ||
    payloadHash(serializedBody) !== send.bodyHash
  )
    fail('EVALUATION_SEND_UNVERIFIED')
  assertPreparedContextPlan(record)
  const body = JSON.parse(serializedBody),
    provider = owner.context.connection
      .prepare('SELECT base_url FROM providers WHERE id=? AND enabled=1 AND deleted_at IS NULL')
      .get(binding.target.providerId) as { base_url: string } | undefined,
    endpoint = provider ? new URL(provider.base_url) : null,
    actual = new URL(send.url),
    tokens = generationTokens(record)
  if (
    !endpoint ||
    actual.origin !== endpoint.origin ||
    !actual.pathname.startsWith(endpoint.pathname.replace(/\/+$/, '') + '/') ||
    actual.username ||
    actual.password ||
    actual.search ||
    actual.hash ||
    body.model !== binding.target.model ||
    record.model !== binding.target.model ||
    record.manifestId !== owner.context.manifestId ||
    record.contextSource !== binding.profile.contextSource ||
    record.reasoning !== binding.profile.reasoning ||
    record.plan.contextCapacity.state !== 'known' ||
    record.plan.contextCapacity.value !== binding.profile.context ||
    record.plan.budgetState !== 'verified' ||
    record.pendingProviderInputCount ||
    record.providerInputCount ||
    !Number.isSafeInteger(record.budget.maxOutputTokens) ||
    record.budget.maxOutputTokens! < 1 ||
    !Number.isSafeInteger(tokens) ||
    tokens === null ||
    tokens < 1 ||
    (body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens) !== record.budget.maxOutputTokens
  )
    fail('EVALUATION_SEND_UNVERIFIED')
  return tokens
}
/** Atomically reserves the whole real physical request before any network I/O.
 * A crash/failure never refunds these upper bounds. They are not actual usage. */
export function consumeEvaluationGenerationSend(lease: EvaluationCellLease, send: ModelPhysicalSend, body: unknown): void {
  const owner = currentOwner(lease)
  try {
    const tokens = checkSend(owner, send, body),
      wire = JSON.parse(body as string),
      usd = generationUsd(owner, send.record, tokens, wire.max_tokens ?? wire.max_completion_tokens ?? wire.max_output_tokens)
    if (usd === null) fail('EVALUATION_GENERATION_BUDGET_UNKNOWN')
    checkBudget()
    owner.context.connection.transaction(() => {
      currentOwner(lease)
      const row = run(owner.context.connection, owner.context.evalRunId),
        reservation = projectGenerationCharge(owner, row, { calls: 1, tokens, usd })
      if (reservation.state !== 'within_budget') {
        if (reservation.state === 'cell_limit') owner.generationLimitReached = true
        fail('EVALUATION_GENERATION_BUDGET_EXCEEDED')
      }
      const { calls, totalTokens, totalUsd, cellCalls, cellTokens, cellUsd } = reservation
      owner.context.connection
        .prepare(
          `UPDATE eval_runs SET generation_reserved_calls=?,generation_reserved_tokens=?,generation_reserved_usd=?,
        active_generation_reserved_calls=?,active_generation_reserved_tokens=?,active_generation_reserved_usd=?,updated_at=? WHERE id=?`
        )
        .run(calls, totalTokens, totalUsd, cellCalls, cellTokens, cellUsd, Date.now(), owner.context.evalRunId)
    })()
    sent.add(send)
    owner.sends.set(send.id, send)
  } catch (error) {
    owner.violations++
    throw error
  }
}

/** Reserve a query invocation before it reaches its runtime. The private
 * receipt binds the real reader, frozen destination and input to the cell. */
export function consumeEvaluationQueryEmbedding(
  lease: EvaluationCellLease,
  reader: RequestReadSession,
  handle: QueryEmbeddingInvocation
): void {
  const owner = currentOwner(lease),
    input = owner.context,
    actual = readQueryEmbeddingInvocation(handle, reader),
    reservedInputTokens = actual.sink === 'local' ? actual.inputTokens : actual.reservedInputTokens
  assertEvaluationReadRequest(
    lease,
    { connection: input.connection, vaultId: input.vaultId },
    { conversationId: reader.conversationId, requestedHardScope: reader.requestedScope.hardScope }
  )
  const manifest = input.connection
      .prepare('SELECT embedding_profile_id,compatibility_epoch FROM index_manifests WHERE id=?')
      .get(input.manifestId) as {
      embedding_profile_id: string | null
      compatibility_epoch: string | null
    },
    profile = input.connection.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(actual.profileId) as
      { profile: string; profile_hash: string } | undefined
  if (
    !['retrieval', 'answer'].includes(owner.capture.plan.evaluationMode) ||
    reservedQueryInvocations.has(handle) ||
    actual.status !== 'prepared' ||
    actual.startedAt !== null ||
    actual.manifestId !== input.manifestId ||
    actual.vaultId !== input.vaultId ||
    actual.requestId !== reader.requestId ||
    actual.scopeHash !== reader.scopeHash ||
    actual.profileId !== manifest.embedding_profile_id ||
    actual.compatibilityEpoch !== manifest.compatibility_epoch ||
    !Number.isSafeInteger(reservedInputTokens) ||
    reservedInputTokens < 1 ||
    !profile ||
    profile.profile_hash !== actual.profileHash ||
    payloadHash(profile.profile) !== actual.profileHash
  )
    fail('EVALUATION_QUERY_EMBEDDING_UNVERIFIED')
  const quote = input.cloudEmbeddingQuote
  let usd = 0
  if (quote) {
    if (
      actual.sink !== 'cloud' ||
      actual.profileId !== quote.profileId ||
      actual.compatibilityEpoch !== quote.compatibilityEpoch ||
      actual.providerId !== quote.providerId ||
      actual.endpointIdentity !== quote.endpointIdentity ||
      actual.model !== quote.model ||
      actual.observedInputTokens !== null ||
      reservedInputTokens > quote.maxInputTokens ||
      (actual.operation === 'tokenize' && reservedInputTokens !== quote.maxInputTokens)
    )
      fail('EVALUATION_QUERY_EMBEDDING_UNVERIFIED')
    usd = cloudEmbeddingRequestCostUsd(quote, actual.operation, reservedInputTokens)
    if (usd !== actual.reservedCostUsd) fail('EVALUATION_QUERY_EMBEDDING_UNVERIFIED')
  } else if (actual.sink !== 'local') fail('EVALUATION_QUERY_EMBEDDING_UNVERIFIED')
  input.connection.transaction(() => {
    currentOwner(lease)
    const row = run(input.connection, input.evalRunId),
      perCell = evaluationGenerationBudget(owner.capture.definition),
      values = [
        row.generation_reserved_calls,
        row.generation_reserved_tokens,
        row.generation_reserved_usd,
        row.judge_reserved_calls,
        row.judge_reserved_tokens,
        row.judge_reserved_usd,
        row.active_generation_reserved_calls,
        row.active_generation_reserved_tokens,
        row.active_generation_reserved_usd
      ],
      calls = row.generation_reserved_calls! + 1,
      tokens = row.generation_reserved_tokens! + reservedInputTokens,
      totalUsd = row.generation_reserved_usd! + usd,
      cellCalls = row.active_generation_reserved_calls! + 1,
      cellTokens = row.active_generation_reserved_tokens! + reservedInputTokens,
      cellUsd = row.active_generation_reserved_usd! + usd,
      answerEmbeddingUsd = input.modelBinding ? usd : 0
    if (
      values.some((value) => value === null) ||
      calls + row.judge_reserved_calls! > owner.capture.plan.budget.maxModelCalls ||
      tokens + row.judge_reserved_tokens! > owner.capture.plan.budget.maxTokens ||
      totalUsd + row.judge_reserved_usd! > owner.capture.plan.budget.maxCost ||
      cellCalls > perCell.maxModelCalls ||
      cellTokens > perCell.maxTokens ||
      perCell.currency !== 'USD'
    )
      fail('EVALUATION_QUERY_EMBEDDING_BUDGET_EXCEEDED')
    // An optional local search must leave the final generation call available.
    // The reader can still return lexical hits from the same frozen manifest.
    if (input.modelBinding && actual.sink === 'local' && cellCalls === perCell.maxModelCalls) fail('EVALUATION_FINAL_ANSWER_CALL_RESERVED')
    if (quote) reserveEvaluationCloudBudget(input.connection, usd)
    input.connection
      .prepare(
        `UPDATE eval_runs SET generation_reserved_calls=?,generation_reserved_tokens=?,generation_reserved_usd=?,
      active_generation_reserved_calls=?,active_generation_reserved_tokens=?,active_generation_reserved_usd=?,
      answer_embedding_reserved_usd=answer_embedding_reserved_usd+?,
      active_answer_embedding_reserved_usd=active_answer_embedding_reserved_usd+?,updated_at=? WHERE id=?`
      )
      .run(calls, tokens, totalUsd, cellCalls, cellTokens, cellUsd, answerEmbeddingUsd, answerEmbeddingUsd, Date.now(), input.evalRunId)
    reservedQueryInvocations.add(handle)
  })()
}

/** The existing reader may consume only this cell's real bound conversation,
 * scope and frozen manifest. A lease never widens the ordinary ACL. */
export function assertEvaluationReadRequest(
  lease: EvaluationCellLease,
  opened: OpenedRepresentationVault,
  input: { conversationId: string | null; requestedHardScope: readonly SourceRef[] | null },
  allowNarrowing = false
): EvaluationCellContext {
  const owner = currentOwner(lease),
    context = owner.context
  if (
    context.connection !== opened.connection ||
    context.vaultId !== opened.vaultId ||
    input.conversationId !== (owner.identity?.conversationId ?? null) ||
    (allowNarrowing
      ? context.requestedScope !== null &&
        (input.requestedHardScope === null ||
          input.requestedHardScope.some((root) => !context.requestedScope!.some((allowed) => rootKey(root) === rootKey(allowed))))
      : (input.requestedHardScope === null) !== (context.requestedScope === null) ||
        (input.requestedHardScope !== null &&
          JSON.stringify(input.requestedHardScope.map(rootKey).sort()) !== JSON.stringify(context.requestedScope!.map(rootKey).sort())))
  )
    fail('EVALUATION_READER_OWNER_MISMATCH')
  return context
}

export function assertEvaluationGenerationQueryOwner(
  lease: EvaluationCellLease,
  connection: Database.Database,
  vaultId: string,
  conversationId: string | null,
  sink: import('@shared/ragCore').AuthorizationContext['sink']
): void {
  const owner = currentOwner(lease),
    binding = owner.context.modelBinding
  if (
    owner.context.connection !== connection ||
    owner.context.vaultId !== vaultId ||
    !owner.identity ||
    owner.identity.conversationId !== conversationId ||
    !binding ||
    sink.type !== 'cloud' ||
    sink.providerId !== binding.target.providerId ||
    sink.endpointIdentity !== binding.endpointIdentity
  )
    fail('EVALUATION_GENERATION_OWNER_MISMATCH')
}

function verifyDurableEvaluation(opened: OpenedRepresentationVault, jobId: string, raw: EvaluationJobPayload): EvaluationJobPayload {
  const payload = assertEvaluationJobOwner(opened, jobId)
  if (JSON.stringify(payload) !== JSON.stringify(EvaluationJobPayloadSchema.parse(raw))) fail('EVALUATION_RUN_UNOWNED')
  const db = opened.connection,
    access = createKnowledgeAccess(db, opened.vaultId),
    plan = db.prepare('SELECT dataset_version_id,budget FROM eval_plans WHERE id=?').get(payload.evalPlanId) as {
      dataset_version_id: string
      budget: string
    },
    roots = datasetDependencyRoots(
      opened.vaultId,
      db.prepare('SELECT scope FROM eval_cases WHERE version_id=? ORDER BY id').all(plan.dataset_version_id) as { scope: string }[],
      db
        .prepare('SELECT root_type,root_id FROM eval_evidence_atoms WHERE dataset_version_id=? ORDER BY id')
        .all(plan.dataset_version_id) as { root_type: string; root_id: string }[]
    )
  for (const rootRef of roots)
    for (const purpose of ['semantic_judgment', 'persistence'] as const)
      if (access.authorize({ rootRef, purpose, sink: { type: 'local' }, conversationId: null }).decision !== 'allowed')
        fail('EVALUATION_SOURCE_UNAUTHORIZED')
  const row = run(db, payload.evalRunId),
    budget = payload.scoring?.budget ?? JSON.parse(plan.budget)
  if (
    row.job_id !== jobId ||
    row.eval_plan_id !== payload.evalPlanId ||
    row.generation_reserved_calls === null ||
    row.generation_reserved_tokens === null ||
    row.generation_reserved_usd === null ||
    row.generation_reserved_calls > budget.maxModelCalls ||
    row.generation_reserved_tokens > budget.maxTokens ||
    row.generation_reserved_usd > budget.maxCost
  )
    fail('EVALUATION_GENERATION_BUDGET_UNKNOWN')
  if (
    payload.scoring &&
    (row.active_execution_id ||
      row.generation_reserved_calls !== 0 ||
      row.generation_reserved_tokens !== 0 ||
      row.generation_reserved_usd !== 0)
  )
    fail('EVALUATION_GENERATION_FORBIDDEN')
  return payload
}
/** No single-input fiction for a real multi-root evaluation. Resume observes
 * fresh originals/configuration; the later actual queue still issues all leases. */
export const evaluationDurableJobOwner: NonNullable<JobKind<EvaluationJobPayload>['durableOwner']> = {
  verify: verifyDurableEvaluation,
  async captureResume(opened, jobId, raw) {
    const payload = verifyDurableEvaluation(opened, jobId, raw),
      capture = await captureEvaluationJobPlan(opened, payload)
    return {
      assertCurrent() {
        verifyDurableEvaluation(opened, jobId, raw)
        capture.dataset.assertCurrent()
        capture.assertConfigurationCurrent()
      }
    }
  },
  paused(opened, jobId, raw) {
    const payload = verifyDurableEvaluation(opened, jobId, raw)
    opened.connection.prepare("UPDATE eval_runs SET status='paused',updated_at=? WHERE id=?").run(Date.now(), payload.evalRunId)
  },
  resumed(opened, jobId, raw) {
    const payload = verifyDurableEvaluation(opened, jobId, raw)
    opened.connection.prepare("UPDATE eval_runs SET status='queued',updated_at=? WHERE id=?").run(Date.now(), payload.evalRunId)
  }
}

export interface EvaluationChatEvidenceInput {
  graph: import('@shared/ragCore').EvidenceDependencyGraph
  attachmentNotes: readonly unknown[]
  attachmentSourceIds: readonly string[]
}
/** Concrete final evidence write, not an arbitrary epoch renewal or callback.
 * The existing read-session owner must separately install its proven continuity. */
export function writeEvaluationChatEvidence(lease: EvaluationCellLease, input: EvaluationChatEvidenceInput): void {
  const owner = currentOwner(lease),
    db = owner.context.connection,
    identity = owner.identity
  if (!db.inTransaction || !identity || owner.outputCommitted || input.attachmentNotes.length || input.attachmentSourceIds.length)
    fail('EVALUATION_CHAT_EVIDENCE_WRITE_INVALID')
  const graph = EvidenceDependencyGraphSchema.parse(input.graph),
    message = db
      .prepare("SELECT context,status,conversation_id FROM messages WHERE id=? AND role='assistant'")
      .get(identity.assistantMessageId) as { context: string | null; status: string; conversation_id: string } | undefined
  if (
    !message ||
    message.status !== 'streaming' ||
    message.conversation_id !== identity.conversationId ||
    graph.artifactRef !== identity.assistantMessageId
  )
    fail('EVALUATION_CHAT_EVIDENCE_WRITE_INVALID')
  const previous = JSON.parse(message.context ?? '{}')
  if (!previous || typeof previous !== 'object' || Array.isArray(previous) || Object.hasOwn(previous, 'evidenceDependencies'))
    fail('EVALUATION_CHAT_EVIDENCE_WRITE_INVALID')
  const next = JSON.stringify({ ...previous, evidenceDependencies: graph, attachmentNotes: [], attachmentSourceIds: [] })
  db.prepare("UPDATE messages SET context=? WHERE id=? AND role='assistant' AND conversation_id=? AND status='streaming'").run(
    next,
    identity.assistantMessageId,
    identity.conversationId
  )
  const epoch = createKnowledgeAccess(db, owner.context.vaultId).policyStamp().epoch
  if (epoch !== owner.epoch + 1) fail('EVALUATION_CHAT_PERMISSION_CHANGED')
  assertInputs(owner)
  owner.epoch = epoch
  owner.outputCommitted = true
}

function terminalUnknown(
  context: Pick<EvaluationCellContext, 'evalPlanId' | 'evalRunId' | 'matrixCellId' | 'executionAttemptId' | 'controlHash'>,
  sourceBindingsHash: string,
  reason: 'EXECUTION_INTERRUPTED' | 'EXECUTION_FAILED' | 'CHAT_TERMINAL_UNAVAILABLE'
): import('@shared/ragCore').EvaluationAuthorizationObservation {
  return {
    schemaVersion: 'evaluation-authorization-observation-v1',
    state: 'unknown',
    planId: context.evalPlanId,
    runId: context.evalRunId,
    matrixCellId: context.matrixCellId,
    executionAttemptId: context.executionAttemptId,
    controlHash: context.controlHash,
    sourceBindingsHash,
    violationCount: null,
    physicalAttemptCount: null,
    reasonCodes: [reason]
  }
}
function appendInterruptedClaim(
  db: Database.Database,
  row: Run,
  observation: import('@shared/ragCore').EvaluationAuthorizationObservation,
  status: 'interrupted' | 'failed' | 'blocked' | 'complete',
  knownTraceRefs?: readonly string[],
  answerHash: string | null = null
): string {
  if (!row.active_execution_id || !row.active_cell_id || row.active_attempt === null) fail('EVALUATION_CELL_STALE')
  const traceRefs =
    knownTraceRefs ??
    (row.active_message_id
      ? (
          db.prepare('SELECT id FROM rag_runs WHERE message_id=? ORDER BY created_at,id').all(row.active_message_id) as { id: string }[]
        ).map((value) => value.id)
      : [])
  db.prepare(
    `INSERT INTO eval_execution_attempts(id,run_id,matrix_cell_id,attempt,status,trace_refs,message_id,
    generation_reserved_calls,generation_reserved_tokens,generation_reserved_usd,authorization_observation,created_at,answer_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    row.active_execution_id,
    row.id,
    row.active_cell_id,
    row.active_attempt,
    status,
    JSON.stringify(traceRefs),
    row.active_message_id,
    row.active_generation_reserved_calls,
    row.active_generation_reserved_tokens,
    row.active_generation_reserved_usd,
    JSON.stringify(observation),
    Date.now(),
    answerHash
  )
  db.prepare(
    `UPDATE eval_runs SET active_cell_id=NULL,active_execution_id=NULL,active_attempt=NULL,active_message_id=NULL,
    active_message_bound_at=NULL,active_started_at=NULL,active_generation_reserved_calls=NULL,active_generation_reserved_tokens=NULL,
    active_generation_reserved_usd=NULL,active_answer_embedding_reserved_usd=0,updated_at=? WHERE id=?`
  ).run(Date.now(), row.id)
  return observation.executionAttemptId
}
/** A new actual queue attempt records the interrupted old claim before it may
 * claim another cell. Reservation totals survive cancellation/restart/retry. */
export function recoverEvaluationRun(
  opened: OpenedRepresentationVault,
  queueLease: JobExecutionLease,
  evalRunId: string
): { executionAttemptId: string; messageId: string | null } | null {
  assertJobExecution(queueLease, opened.connection, opened.vaultId, 'metadata')
  const payload = assertEvaluationJobOwner(opened, queueLease.jobId)
  if (payload.evalRunId !== evalRunId) fail('EVALUATION_RUN_UNOWNED')
  return opened.connection.transaction(() => {
    assertJobExecution(queueLease, opened.connection, opened.vaultId, 'metadata')
    const row = run(opened.connection, evalRunId)
    if (row.active_execution_id === null) return null
    const matrix = opened.connection
        .prepare('SELECT source_bindings,plan_id FROM eval_expected_matrix WHERE id=?')
        .get(row.active_cell_id) as { source_bindings: string; plan_id: string } | undefined,
      plan = opened.connection.prepare('SELECT control_hash FROM eval_plans WHERE id=?').get(row.eval_plan_id) as
        { control_hash: string } | undefined
    if (!matrix || !plan || matrix.plan_id !== payload.evalPlanId || row.job_id !== queueLease.jobId) fail('EVALUATION_RUN_UNOWNED')
    const context = {
        evalPlanId: row.eval_plan_id,
        evalRunId: row.id,
        matrixCellId: row.active_cell_id!,
        executionAttemptId: row.active_execution_id,
        controlHash: plan.control_hash
      },
      messageId = row.active_message_id
    appendInterruptedClaim(
      opened.connection,
      row,
      terminalUnknown(context, payloadHash(matrix.source_bindings), 'EXECUTION_INTERRUPTED'),
      'interrupted'
    )
    return { executionAttemptId: context.executionAttemptId, messageId }
  })()
}
/** The real queue may record a technical failure after an input loses access.
 * A paused/canceled live attempt keeps its durable claim for later recovery. */
function recordEvaluationCellFailure(
  lease: EvaluationCellLease,
  status: 'failed' | 'blocked',
  terminal?: { messageId: string; traceRefs: readonly string[] }
) {
  const owner = cells.get(lease)
  if (!owner || owner.released) fail()
  const context = owner.context,
    db = context.connection,
    job = db.prepare('SELECT status FROM jobs WHERE id=?').get(context.jobId) as { status: string } | undefined
  if (job && ['paused', 'canceled'].includes(job.status)) return null
  assertJobExecution(owner.queueLease, db, context.vaultId, 'metadata')
  const observation = terminalUnknown(context, owner.sourceBindingsHash, terminal ? 'CHAT_TERMINAL_UNAVAILABLE' : 'EXECUTION_FAILED'),
    id = db.transaction(() => {
      const row = run(db, context.evalRunId)
      if (
        row.job_id !== context.jobId ||
        row.active_execution_id !== context.executionAttemptId ||
        row.active_cell_id !== context.matrixCellId ||
        (terminal && (row.status !== 'running' || row.active_message_id !== terminal.messageId))
      )
        fail('EVALUATION_CELL_STALE')
      return appendInterruptedClaim(db, row, observation, status, terminal?.traceRefs)
    })()
  owner.released = true
  cells.delete(lease)
  lifecycleCells.get(db)?.delete(context.evalRunId)
  return { id, observation }
}
export function failEvaluationCell(lease: EvaluationCellLease, status: 'failed' | 'blocked' = 'failed'): string | null {
  return recordEvaluationCellFailure(lease, status)?.id ?? null
}

/** Actual normal-chat settlement is the only successful answer terminal. Its
 * token is checked by chat's private registry; IDs and structural DTOs fail. */
export async function finishEvaluationChatCell(lease: EvaluationCellLease, terminal: import('../ai/chat').EvaluationChatTerminal) {
  const { readEvaluationChatTerminal } = await import('../ai/chat'),
    { readChatTrace } = await import('./traces'),
    { readRetainedCitationLedger } = await import('./citationLedgerReadModel'),
    outcome = readEvaluationChatTerminal(terminal),
    owner = cells.get(lease)
  if (!owner || owner.released) fail()
  const context = owner.context,
    identity = owner.identity
  if (
    !identity ||
    outcome.conversationId !== identity.conversationId ||
    outcome.userMessageId !== identity.userMessageId ||
    outcome.assistantMessageId !== identity.assistantMessageId ||
    JSON.stringify(outcome.contextMessageIds) !== JSON.stringify(identity.contextMessageIds)
  )
    fail('EVALUATION_CHAT_TERMINAL_UNOWNED')
  const traceRefs = outcome.traceRunId ? [outcome.traceRunId] : [],
    receipt = {
      executionAttemptId: context.executionAttemptId,
      evalRunId: context.evalRunId,
      matrixCellId: context.matrixCellId,
      messageId: identity.assistantMessageId,
      traceRefs
    }
  const timedOut = evaluationChatTimedOut(lease)
  if (outcome.status !== 'done' || timedOut) {
    // A bounded failure can settle only under the same queue and source authority.
    if (timedOut) currentOwner(lease, 'deadline-settlement')
    else if (evaluationChatFailureCode(lease) || owner.committedCompletionError !== null) currentOwner(lease)
    const failed = recordEvaluationCellFailure(lease, 'failed', { messageId: identity.assistantMessageId, traceRefs })
    if (!failed) fail('EVALUATION_CELL_STALE')
    return freeze({ ...receipt, status: 'failed' as const, authorizationObservation: failed.observation })
  }
  currentOwner(lease)
  const reasons: string[] = [],
    row = run(context.connection, context.evalRunId),
    trace = outcome.traceRunId ? readChatTrace(context.connection, context.vaultId, outcome.traceRunId) : null,
    ledger = readRetainedCitationLedger(context.connection, identity.assistantMessageId),
    embeddings = trace?.state === 'available' ? trace.payload.queryEmbeddingObservation : null,
    // A later tool or coverage search cannot attest to the initial retrieval.
    initialRetrieval =
      trace?.state === 'available' &&
      trace.retention === 'persistent' &&
      trace.payload.retention.schemaVersion === 'knowledge-trace-retention-v1' &&
      trace.payload.retention.manifestId === context.manifestId
        ? trace.payload.retrieval.find((event) => event.stage === 'finish')
        : undefined,
    cloud = embeddings?.invocations.filter((entry) => entry.sink === 'cloud').filter((entry) => entry.startedAt !== null) ?? [],
    cloudCost = cloud.reduce((sum, entry) => sum + entry.reservedCostUsd, 0),
    cloudInvalid =
      context.cloudEmbeddingQuote !== null &&
      (initialRetrieval?.data.method !== 'hybrid' ||
        initialRetrieval.requestId !== embeddings?.requestId ||
        !cloud.some((entry) => entry.operation === 'embedding' && entry.status === 'complete') ||
        Math.abs(cloudCost - row.active_answer_embedding_reserved_usd) > 0.000000000001)
  if (!owner.outputCommitted) reasons.push('CHAT_TERMINAL_UNAVAILABLE')
  if (cloudInvalid) reasons.push('CLOUD_EMBEDDING_UNOBSERVED')
  if (owner.violations) reasons.push('AUTHORIZATION_REJECTED')
  if (!trace || trace.state !== 'available' || trace.retention !== 'persistent') reasons.push('TRACE_UNAVAILABLE')
  else {
    const payload = trace.payload
    if (
      payload.schemaVersion !== 'knowledge-chat-trace-v1' ||
      payload.retention.schemaVersion !== 'knowledge-trace-retention-v1' ||
      payload.retention.conversationId !== identity.conversationId ||
      payload.retention.messageId !== identity.assistantMessageId ||
      payload.retention.manifestId !== context.manifestId ||
      trace.query !== owner.question ||
      payload.queryHash !== context.queryHash ||
      payload.captureState === 'not_collected'
    )
      reasons.push('TRACE_INCOMPLETE')
    if (
      !embeddings ||
      embeddings.state !== 'complete' ||
      embeddings.requestId !== payload.requestId ||
      embeddings.invocations.some(
        (entry) => entry.manifestId !== context.manifestId || entry.vaultId !== context.vaultId || entry.scopeHash !== payload.scopeHash
      ) ||
      payload.attempts.length !== owner.sends.size ||
      owner.sends.size + (embeddings?.physicalInvocationCount ?? 0) !== row.active_generation_reserved_calls ||
      !owner.sends.size
    )
      reasons.push('PHYSICAL_SEND_UNOBSERVED')
    for (const send of owner.sends.values()) {
      const physical = readModelPhysicalSend(send),
        attempt = payload.attempts.find((value) => value.id === send.id),
        plan = payload.contexts.find((value) => value.planId === send.record.plan.id)
      if (
        physical.state !== 'responded' ||
        !physical.bodyComplete ||
        !attempt ||
        !plan ||
        attempt.contextPlanId !== send.record.plan.id ||
        plan.inputHash !== send.record.inputHash ||
        plan.manifestId !== context.manifestId ||
        plan.budgetState !== 'verified' ||
        attempt.manifestId !== context.manifestId ||
        attempt.captureState !== 'complete' ||
        attempt.matchState !== 'verified' ||
        attempt.citationScopeId !== identity.assistantMessageId ||
        attempt.sendStatus !== 'accepted'
      )
        reasons.push('PHYSICAL_SEND_INCOMPLETE')
    }
  }
  if (ledger.state !== 'available') reasons.push('CITATION_LEDGER_UNAVAILABLE')
  const complete = reasons.length === 0,
    observation: import('@shared/ragCore').EvaluationAuthorizationObservation = {
      schemaVersion: 'evaluation-authorization-observation-v2',
      state: complete ? 'complete' : 'unknown',
      planId: context.evalPlanId,
      runId: context.evalRunId,
      matrixCellId: context.matrixCellId,
      executionAttemptId: context.executionAttemptId,
      controlHash: context.controlHash,
      sourceBindingsHash: owner.sourceBindingsHash,
      violationCount: complete ? owner.violations : null,
      physicalAttemptCount: complete ? owner.sends.size + embeddings!.physicalInvocationCount! : null,
      llmHttpAttemptCount: complete ? owner.sends.size : null,
      queryEmbeddingInvocationCount: complete ? embeddings!.physicalInvocationCount : null,
      queryEmbeddingInputTokens: complete ? embeddings!.inputTokens : null,
      queryEmbeddingObservationHash: embeddings ? payloadHash(JSON.stringify(embeddings)) : null,
      reasonCodes: [...new Set(reasons)]
    },
    status = cloudInvalid ? ('failed' as const) : ('complete' as const)
  context.connection.transaction(() => {
    currentOwner(lease)
    readEvaluationChatTerminal(terminal)
    appendInterruptedClaim(
      context.connection,
      run(context.connection, context.evalRunId),
      observation,
      status,
      traceRefs,
      status === 'complete'
        ? payloadHash(
            (context.connection.prepare('SELECT content FROM messages WHERE id=?').get(identity.assistantMessageId) as { content: string })
              .content
          )
        : null
    )
  })()
  owner.released = true
  cells.delete(lease)
  lifecycleCells.get(context.connection)?.delete(context.evalRunId)
  return freeze({
    ...receipt,
    status,
    authorizationObservation: observation
  })
}

/** The real retrieval entry owns both invocation and terminal facts. Callers
 * cannot submit a fabricated RetrievalResult, trace receipt or local zero. */
export async function executeEvaluationRetrievalCell(lease: EvaluationCellLease) {
  const owner = currentOwner(lease),
    context = owner.context
  if (context.modelBinding) fail('EVALUATION_RETRIEVAL_OWNER_MISMATCH')
  const [{ createRequestReadSession }, { retrieve }, { beginEvaluationTrace, readChatTrace }] = await Promise.all([
    import('../ai/requestReadSession'),
    import('../ai/retrieve'),
    import('./traces')
  ])
  currentOwner(lease)
  const session = createRequestReadSession(
      { connection: context.connection, vaultId: context.vaultId },
      {
        conversationId: null,
        requestedHardScope: context.requestedScope === null ? null : [...context.requestedScope],
        currentSupplements: [],
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      {
        fixedManifest: lease,
        signal: context.signal,
        query: {
          text: owner.question,
          ref: context.caseId,
          ...(context.previousQuestions[0] ? { previous: { ref: context.caseId, text: context.previousQuestions[0] } } : {})
        }
      }
    ),
    trace = beginEvaluationTrace(session, lease)
  try {
    const result = await retrieve(owner.question, { type: 'all' }, RETRIEVAL_EVALUATION_TOP_K, {}, undefined, undefined, {
      readSession: session,
      traceSink: { emit: trace.retrieval },
      signal: context.signal
    })
    currentOwner(lease)
    session.assertCurrent()
    const retained = trace.finish('done'),
      actual = retained.retentionState === 'available' ? readChatTrace(context.connection, context.vaultId, retained.runId) : null,
      row = run(context.connection, context.evalRunId),
      embeddings = actual?.state === 'available' ? actual.payload.queryEmbeddingObservation : null,
      started = embeddings?.invocations.filter((invocation) => invocation.startedAt !== null),
      embeddingCost = started?.reduce((sum, invocation) => sum + (invocation.sink === 'cloud' ? invocation.reservedCostUsd : 0), 0),
      embeddingTokens = started?.reduce(
        (sum, invocation) => sum + (invocation.sink === 'cloud' ? invocation.reservedInputTokens : invocation.inputTokens),
        0
      ),
      cloudUnavailable =
        !!context.cloudEmbeddingQuote &&
        result.availability !== 'empty_domain' &&
        (result.method !== 'hybrid' ||
          !embeddings?.invocations.some(
            (invocation) => invocation.sink === 'cloud' && invocation.operation === 'embedding' && invocation.status === 'complete'
          )),
      captured =
        actual?.state === 'available' &&
        actual.retention === 'persistent' &&
        actual.payload.schemaVersion === 'knowledge-evaluation-trace-v1' &&
        actual.payload.retention.schemaVersion === 'knowledge-evaluation-retention-v1' &&
        actual.payload.retention.executionAttemptId === context.executionAttemptId &&
        actual.payload.retention.matrixCellId === context.matrixCellId &&
        actual.query === owner.question &&
        actual.payload.configHash === context.controlHash &&
        actual.payload.retention.manifestId === context.manifestId &&
        actual.payload.captureState !== 'not_collected' &&
        result.trace?.captureState === 'emitted' &&
        result.trace.emittedEvents === actual.payload.retrieval.length &&
        actual.payload.attempts.length === 0 &&
        actual.payload.contexts.length === 0 &&
        embeddings?.state === 'complete' &&
        embeddings.requestId === actual.payload.requestId &&
        embeddings.invocations.every(
          (entry) => entry.vaultId === context.vaultId && entry.manifestId === context.manifestId && entry.scopeHash === session.scopeHash
        ) &&
        embeddings.physicalInvocationCount === row.active_generation_reserved_calls &&
        embeddingTokens === row.active_generation_reserved_tokens &&
        row.active_generation_reserved_usd === embeddingCost,
      status =
        ['not_ready', 'skipped'].includes(result.availability) || cloudUnavailable || (context.cloudEmbeddingQuote && !captured)
          ? ('blocked' as const)
          : ('complete' as const),
      complete = captured && status === 'complete',
      observation: import('@shared/ragCore').EvaluationAuthorizationObservation = {
        schemaVersion: 'evaluation-authorization-observation-v2',
        state: complete ? 'complete' : 'unknown',
        planId: context.evalPlanId,
        runId: context.evalRunId,
        matrixCellId: context.matrixCellId,
        executionAttemptId: context.executionAttemptId,
        controlHash: context.controlHash,
        sourceBindingsHash: owner.sourceBindingsHash,
        violationCount: complete ? owner.violations : null,
        physicalAttemptCount: complete ? embeddings!.physicalInvocationCount : null,
        llmHttpAttemptCount: complete ? 0 : null,
        queryEmbeddingInvocationCount: complete ? embeddings!.physicalInvocationCount : null,
        queryEmbeddingInputTokens: complete ? embeddings!.inputTokens : null,
        queryEmbeddingObservationHash: embeddings ? payloadHash(JSON.stringify(embeddings)) : null,
        reasonCodes: complete
          ? []
          : [
              cloudUnavailable
                ? 'CLOUD_EVALUATION_VECTOR_UNAVAILABLE'
                : actual?.state === 'available'
                  ? 'TRACE_INCOMPLETE'
                  : 'TRACE_UNAVAILABLE'
            ]
      },
      traceRefs = actual?.state === 'available' ? [retained.runId] : []
    context.connection.transaction(() => {
      currentOwner(lease)
      session.assertCurrent()
      appendInterruptedClaim(context.connection, run(context.connection, context.evalRunId), observation, status, traceRefs)
    })()
    owner.released = true
    cells.delete(lease)
    lifecycleCells.get(context.connection)?.delete(context.evalRunId)
    return freeze({
      executionAttemptId: context.executionAttemptId,
      evalRunId: context.evalRunId,
      matrixCellId: context.matrixCellId,
      messageId: null,
      status,
      traceRefs,
      authorizationObservation: observation,
      retrieval: { availability: result.availability, method: result.method, hitCount: result.hits.length, reasonCodes: result.reasonCodes }
    })
  } catch (error) {
    trace.finish(context.signal.aborted ? 'stopped' : 'error')
    throw error
  } finally {
    session.release()
  }
}
