import type Database from 'better-sqlite3'
import { z } from 'zod'
import type { EvaluationModelBinding, EvaluationJudgeBinding, ResultKindSchema, SourceRef, GoldAtom } from '@shared/ragCore'
import type { EvalCase } from '@shared/knowledgeHealth'
import { v7 as uuidv7 } from 'uuid'
import { DomainIdSchema, EvaluationAuthorizationObservationSchema } from '@shared/ragCore'
import { canonicalGoldSourceBindings } from '@shared/ragEvidenceGold'
import { RETRIEVAL_EVALUATION_TOP_K } from '@shared/ragRetrievalEvaluation'
import type { DurableRequestReaderInput } from '../ai/requestReader'
import { getSqlite } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload } from '../../db/derivedPayloads'
import { assertJobExecution, type JobExecutionLease } from '../jobExecutionAuthority'
import { freeze } from '../ai/representationEncoding'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { assertPreparedContextPlan, tokenTotal } from '../ai/contextPlan'
import { readModelPhysicalSend, type ModelPhysicalSend } from '../ai/evidenceCapture'
import { historyEvidenceDependenciesReadable } from '../ai/evidenceDependencies'
import { checkBudget } from '../agent/usage'
import { priceFor } from '../agent/pricing'
import { getSettings } from '../settings'
import { captureEvaluationJobPlan } from './evaluation'
import { assertEvaluationJobOwner } from './evaluationExecution'
import { createKnowledgeAccess } from './access'
import { datasetDependencyRoots } from './datasetDependencies'
import { captureOriginal, originalRetentionBinding, assertOriginalRetentionBinding, type OriginalRetentionBinding } from './sourceInput'
import { assertRegisteredKnowledgeConnection } from './vault'
import { EvaluationScoringRetentionSchema, traceRetentionPolicy } from './retention'
import { evaluationSendCostUpperBoundUsd } from './evaluationSendPricing'

/** A real completed execution plus a new durable scoring claim. This authorizes
 * its local inputs and budget only; cloud purpose remains EvaluationJudgeSlot. */
declare const scoringBrand: unique symbol
export interface EvaluationScoringLease {
  readonly [scoringBrand]: true
}
export interface EvaluationScoringInput {
  connection: Database.Database
  vaultId: string
  actor: string
  jobId: string
  planId: string
  planHash: string
  ownerRunId: string
  executionRunId: string
  matrixCellId: string
  executionAttemptId: string
  scoringAttemptId: string
  scoringAttempt: number
  caseId: string
  configurationId: string
  repetition: number
  manifestId: string
  resultKind: z.infer<typeof ResultKindSchema>
  datasetVersionId: string
  datasetHash: string
  caseHash: string
  controlHash: string
  sourceBindingsHash: string
  rubricHash: string
  metricVersion: string
  judgePromptHash: string
  judgeParserHash: string
  dimension: string
  unit: string
  judgeType: 'deterministic' | 'model' | 'human'
  modelBinding: EvaluationModelBinding | null
  judgeBinding: EvaluationJudgeBinding | null
  budget: { maxModelCalls: number; maxTokens: number; maxDurationMs: number; maxCost: number; currency: string }
  question: string
  previousQuestion: string | null
  expectedAnswer: string
  rubric: EvalCase['rubric']
  goldAtoms: readonly GoldAtom[]
  questionDependencyRoots: readonly SourceRef[]
  messageId: string | null
  conversationId: string | null
  answer: string | null
  answerHash: string | null
  traceRefs: readonly string[]
  traceSnapshots: readonly unknown[]
  signal: AbortSignal
}
export const EvaluationScoringVerdictSchema = z
  .strictObject({
    status: z.enum(['complete', 'unscored']),
    rawScore: z.number().finite().nullable(),
    effectiveScore: z.number().finite().nullable(),
    caseVerdict: z.enum(['pass', 'fail', 'unscored']),
    reasonCode: z.string().min(1).max(128).nullable()
  })
  .superRefine((value, ctx) => {
    if (value.status === 'complete' && (value.rawScore === null || value.effectiveScore === null || value.caseVerdict === 'unscored'))
      ctx.addIssue({ code: 'custom', message: 'Complete scoring requires actual measured scores and a verdict' })
    if (value.status === 'unscored' && (value.effectiveScore !== null || value.caseVerdict !== 'unscored' || value.reasonCode === null))
      ctx.addIssue({ code: 'custom', message: 'Unmeasured scoring cannot become a zero or a passing result' })
  })
export type EvaluationScoringVerdict = z.infer<typeof EvaluationScoringVerdictSchema>

const measuredResult = z.strictObject({ verdict: EvaluationScoringVerdictSchema, rawJudgment: z.unknown() }),
  hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  rootKey = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId])
type Capture = Awaited<ReturnType<typeof captureEvaluationJobPlan>>
interface ScoringRun {
  id: string
  eval_plan_id: string
  job_id: string
  status: string
  active_execution_id: string | null
  active_scoring_id: string | null
  active_scoring_execution_id: string | null
  active_scoring_attempt: number | null
  active_scoring_started_at: number | null
  generation_reserved_calls: number | null
  generation_reserved_tokens: number | null
  generation_reserved_usd: number | null
  judge_reserved_calls: number | null
  judge_reserved_tokens: number | null
  judge_reserved_usd: number | null
  active_judge_reserved_calls: number | null
  active_judge_reserved_tokens: number | null
  active_judge_reserved_usd: number | null
}
interface Execution {
  id: string
  run_id: string
  matrix_cell_id: string
  status: string
  trace_refs: string
  message_id: string | null
  answer_hash: string | null
  authorization_observation: string | null
}
type ScoringOwner = {
  input: Readonly<EvaluationScoringInput>
  queue: JobExecutionLease
  capture: Capture
  executionHash: string
  messageHash: string | null
  originalReceipts: Awaited<ReturnType<typeof captureOriginal>>[]
  originalBindings: readonly OriginalRetentionBinding[]
  roots: SourceRef[]
  readTrace: typeof import('./traces').readChatTrace
  traceHash: string
  startedAt: number
  released: boolean
  sends: Map<string, ModelPhysicalSend>
}
const leases = new WeakMap<EvaluationScoringLease, ScoringOwner>(),
  reservedSends = new WeakSet<ModelPhysicalSend>()
function fail(code = 'EVALUATION_SCORING_UNOWNED'): never {
  throw new Error(code)
}
function run(db: Database.Database, id: string): ScoringRun {
  const row = db.prepare('SELECT * FROM eval_runs WHERE id=?').get(id) as ScoringRun | undefined
  if (!row) fail()
  return row
}
function execution(db: Database.Database, id: string): Execution {
  const row = db.prepare('SELECT * FROM eval_execution_attempts WHERE id=?').get(id) as Execution | undefined
  if (!row) fail('EVALUATION_EXECUTION_UNAVAILABLE')
  return row
}
function message(db: Database.Database, id: string | null) {
  return id
    ? (db
        .prepare(`SELECT m.*,c.deleted_at,c.incognito FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=?`)
        .get(id) as
        | {
            conversation_id: string
            content: string
            context: string | null
            role: string
            status: string
            deleted_at: number | null
            incognito: number
          }
        | undefined)
    : undefined
}
function assertInputs(owner: ScoringOwner): void {
  const input = owner.input,
    db = input.connection
  input.signal.throwIfAborted()
  if (getSqlite() !== db) fail('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(db, input.vaultId)
  owner.capture.dataset.assertCurrent()
  owner.capture.assertConfigurationCurrent()
  const e = execution(db, input.executionAttemptId)
  if (hash(e) !== owner.executionHash || e.status !== 'complete') fail('EVALUATION_EXECUTION_CHANGED')
  if (input.messageId) {
    const m = message(db, input.messageId)
    if (
      !m ||
      hash(m) !== owner.messageHash ||
      m.status !== 'done' ||
      m.deleted_at !== null ||
      m.incognito ||
      m.role !== 'assistant' ||
      payloadHash(m.content) !== input.answerHash ||
      !historyEvidenceDependenciesReadable(m.context, m.conversation_id, db)
    )
      fail('EVALUATION_ANSWER_CHANGED')
  }
  for (const original of owner.originalReceipts) {
    original.assertCurrent()
  }
  for (const binding of owner.originalBindings) assertOriginalRetentionBinding({ connection: db, vaultId: input.vaultId }, binding)
  const access = createKnowledgeAccess(db, input.vaultId)
  for (const rootRef of owner.roots) {
    for (const purpose of ['evaluation_judge', 'persistence'] as const) {
      const grant = access.authorize({ rootRef, purpose, sink: { type: 'local' }, conversationId: input.conversationId })
      if (grant.decision !== 'allowed' || grant.retention.class !== 'source' || grant.retention.bodyStorage !== 'persistent')
        fail('EVALUATION_SCORING_RESTRICTED')
    }
  }
  const traces = input.traceRefs.map((id) => owner.readTrace(db, input.vaultId, id))
  if (traces.some((trace) => trace.state !== 'available' || trace.retention !== 'persistent') || hash(traces) !== owner.traceHash)
    fail('EVALUATION_TRACE_CHANGED')
}
function current(lease: EvaluationScoringLease): ScoringOwner {
  const owner = leases.get(lease)
  if (!owner || owner.released) fail()
  const input = owner.input
  assertJobExecution(owner.queue, input.connection, input.vaultId, 'metadata')
  const payload = assertEvaluationJobOwner({ connection: input.connection, vaultId: input.vaultId }, input.jobId),
    row = run(input.connection, input.ownerRunId)
  if (
    payload.evalRunId !== input.ownerRunId ||
    payload.evalPlanId !== input.planId ||
    payload.actor !== input.actor ||
    row.status !== 'running' ||
    row.active_execution_id !== null ||
    row.active_scoring_id !== input.scoringAttemptId ||
    row.active_scoring_execution_id !== input.executionAttemptId ||
    row.active_scoring_attempt !== input.scoringAttempt
  )
    fail('EVALUATION_SCORING_STALE')
  assertInputs(owner)
  return owner
}
/** Neither a structural copy nor a raw execution/plan ID is scoring authority. */
export function assertEvaluationScoringLease(lease: EvaluationScoringLease): Readonly<EvaluationScoringInput> {
  return current(lease).input
}

/** The actual completed retrieval trace owns its selected keys. Neither an
 * arbitrary evidence array nor a manifest/key DTO grants a scoring read. */
export function captureEvaluationRetrievalSelection(lease: EvaluationScoringLease) {
  const owner = current(lease),
    input = owner.input,
    e = execution(input.connection, input.executionAttemptId),
    observation = EvaluationAuthorizationObservationSchema.safeParse(JSON.parse(e.authorization_observation ?? 'null')),
    traces = input.traceRefs.map((id) => owner.readTrace(input.connection, input.vaultId, id))
  if (
    owner.capture.plan.evaluationMode !== 'retrieval' ||
    input.modelBinding ||
    input.judgeBinding ||
    input.messageId ||
    input.judgeType !== 'deterministic' ||
    !observation.success ||
    observation.data.schemaVersion !== 'evaluation-authorization-observation-v2' ||
    observation.data.state !== 'complete' ||
    observation.data.executionAttemptId !== input.executionAttemptId ||
    observation.data.matrixCellId !== input.matrixCellId ||
    observation.data.runId !== input.executionRunId ||
    observation.data.planId !== input.planId ||
    observation.data.controlHash !== input.controlHash ||
    observation.data.sourceBindingsHash !== input.sourceBindingsHash ||
    traces.length !== 1
  )
    fail('EVALUATION_RETRIEVAL_OBSERVATION_UNAVAILABLE')
  const trace = traces[0]
  if (
    trace.state !== 'available' ||
    trace.retention !== 'persistent' ||
    trace.payload.schemaVersion !== 'knowledge-evaluation-trace-v1' ||
    trace.payload.retention.schemaVersion !== 'knowledge-evaluation-retention-v1' ||
    trace.payload.retention.evalPlanId !== input.planId ||
    trace.payload.retention.evalRunId !== input.executionRunId ||
    trace.payload.retention.matrixCellId !== input.matrixCellId ||
    trace.payload.retention.executionAttemptId !== input.executionAttemptId ||
    trace.payload.retention.manifestId !== input.manifestId ||
    trace.payload.configHash !== input.controlHash ||
    trace.payload.captureState === 'not_collected' ||
    trace.payload.attempts.length ||
    trace.payload.contexts.length ||
    !trace.payload.queryEmbeddingObservation ||
    trace.payload.queryEmbeddingObservation.state !== 'complete' ||
    payloadHash(JSON.stringify(trace.payload.queryEmbeddingObservation)) !== observation.data.queryEmbeddingObservationHash ||
    trace.payload.queryEmbeddingObservation.physicalInvocationCount !== observation.data.queryEmbeddingInvocationCount ||
    trace.payload.queryEmbeddingObservation.inputTokens !== observation.data.queryEmbeddingInputTokens ||
    observation.data.llmHttpAttemptCount !== 0
  )
    fail('EVALUATION_RETRIEVAL_OBSERVATION_UNAVAILABLE')
  const events = trace.payload.retrieval,
    finishes = events.filter((event) => event.stage === 'finish'),
    selections = events.filter((event) => event.stage === 'selection'),
    finish = finishes[0],
    selection = selections[0]
  if (
    events.some(
      (event, index) => event.sequence !== index + 1 || event.runId !== events[0].runId || event.requestId !== trace.payload.requestId
    ) ||
    finishes.length !== 1 ||
    finish.stage !== 'finish' ||
    !['completed', 'partial'].includes(finish.status) ||
    !['ready', 'partial', 'empty_domain'].includes(finish.data.availability ?? '') ||
    finish.data.returnedCount === null ||
    selections.length > 1 ||
    (selection &&
      (selection.stage !== 'selection' || selection.status !== 'completed' || selection.data.budget !== RETRIEVAL_EVALUATION_TOP_K)) ||
    (!selection && finish.data.returnedCount !== 0)
  )
    fail('EVALUATION_RETRIEVAL_SELECTION_UNAVAILABLE')
  const chosen = selection?.stage === 'selection' ? selection.data.selected : [],
    hydrated = new Set(
      events.flatMap((event) =>
        event.stage === 'read' && event.data.operation === 'hydrate' && ['completed', 'partial'].includes(event.status)
          ? (event.data.returnedKeys ?? [])
          : []
      )
    )
  if (
    chosen.length !== finish.data.returnedCount ||
    chosen.length > RETRIEVAL_EVALUATION_TOP_K ||
    new Set(chosen.map((item) => item.key)).size !== chosen.length ||
    chosen.some(
      (item, index) =>
        item.rank !== index + 1 ||
        !item.key.startsWith('chunk:') ||
        !DomainIdSchema.safeParse(item.key.slice(6)).success ||
        !hydrated.has(item.key)
    )
  )
    fail('EVALUATION_RETRIEVAL_SELECTION_UNAVAILABLE')
  const item = owner.capture.dataset.cases.find((item) => item.caseId === input.caseId)
  if (!item?.data) fail('EVALUATION_RETRIEVAL_SELECTION_UNAVAILABLE')
  return freeze({
    manifestId: input.manifestId,
    chunkIds: chosen.map((item) => item.key.slice(6)),
    readInput: {
      conversationId: null,
      requestedHardScope: item.data.scope === null ? null : [...item.data.scope],
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    } satisfies DurableRequestReaderInput,
    originals: owner.originalBindings.map((binding) => ({ rootRef: binding.proof.root, snapshotHash: binding.proof.snapshotHash }))
  })
}
/** Restricted to those observed returned chunks. The ordinary reader still
 * applies its live scope, ACL, stored-payload and reader-pin rules. */
export function assertEvaluationScoringReadRequest(
  lease: EvaluationScoringLease,
  opened: OpenedRepresentationVault,
  input: DurableRequestReaderInput
) {
  const actual = assertEvaluationScoringLease(lease),
    selected = captureEvaluationRetrievalSelection(lease)
  if (
    actual.connection !== opened.connection ||
    actual.vaultId !== opened.vaultId ||
    JSON.stringify(input) !== JSON.stringify(selected.readInput)
  )
    fail('EVALUATION_SCORING_READER_OWNER_MISMATCH')
  return selected
}

/** Score an existing actual answer or retrieval execution. Generation never
 * repeats merely because its judge was unavailable or malformed. */
export async function claimEvaluationScoring(
  opened: OpenedRepresentationVault,
  queue: JobExecutionLease,
  request: { evalRunId: string; executionAttemptId: string; signal: AbortSignal }
): Promise<EvaluationScoringLease> {
  DomainIdSchema.parse(request.executionAttemptId)
  assertJobExecution(queue, opened.connection, opened.vaultId, 'metadata')
  const payload = assertEvaluationJobOwner(opened, queue.jobId)
  if (payload.evalRunId !== request.evalRunId) fail()
  const capture = await captureEvaluationJobPlan(opened, payload),
    e = execution(opened.connection, request.executionAttemptId),
    er = run(opened.connection, e.run_id),
    cell = capture.cells.find((cell) => cell.id === e.matrix_cell_id),
    item = capture.dataset.cases.find((item) => item.caseId === cell?.case_id),
    configuration = capture.plan.configurations.find((value) => value.id === cell?.configuration_id)
  if (
    e.status !== 'complete' ||
    er.eval_plan_id !== capture.plan.id ||
    !er.job_id ||
    !cell ||
    !item?.data ||
    !item.caseHash ||
    !configuration
  )
    fail('EVALUATION_EXECUTION_UNAVAILABLE')
  if (
    payload.scoring &&
    (!payload.scoring.pendingExecutionIds.includes(e.id) ||
      !payload.scoring.executions.some((value) => value.matrixCellId === cell.id && value.executionAttemptId === e.id))
  )
    fail('EVALUATION_SCORING_UNOWNED')
  const scored = opened.connection
    .prepare(
      `SELECT v.status,EXISTS(SELECT 1 FROM eval_case_results a WHERE a.attribution_of=v.id) invalidated
    FROM eval_case_results v WHERE v.execution_attempt_id=? AND v.dimension=? AND v.attribution_of IS NULL AND v.status='complete' ORDER BY v.completion_sequence LIMIT 1`
    )
    .get(e.id, capture.definition.dimension) as { status: string; invalidated: number } | undefined
  if (scored) fail(scored.invalidated ? 'EVALUATION_SAMPLE_INVALIDATED' : 'EVALUATION_SAMPLE_ALREADY_SCORED')
  if (cell.source_bindings !== JSON.stringify(canonicalGoldSourceBindings(item.data.expectedEvidence)))
    fail('EVALUATION_SOURCE_BINDINGS_INVALID')
  const observation = EvaluationAuthorizationObservationSchema.parse(JSON.parse(e.authorization_observation ?? 'null'))
  if (
    observation.executionAttemptId !== e.id ||
    observation.runId !== e.run_id ||
    observation.planId !== capture.plan.id ||
    observation.matrixCellId !== cell.id ||
    observation.controlHash !== capture.plan.controlHash ||
    observation.sourceBindingsHash !== payloadHash(cell.source_bindings)
  )
    fail('EVALUATION_EXECUTION_UNAVAILABLE')
  const m = message(opened.connection, e.message_id)
  if (
    capture.plan.evaluationMode === 'answer' &&
    (!m ||
      m.role !== 'assistant' ||
      m.status !== 'done' ||
      m.deleted_at !== null ||
      m.incognito ||
      !e.answer_hash ||
      payloadHash(m.content) !== e.answer_hash ||
      !historyEvidenceDependenciesReadable(m.context, m.conversation_id, opened.connection))
  )
    fail('EVALUATION_ANSWER_CHANGED')
  if (capture.plan.evaluationMode !== 'answer' && (e.message_id || e.answer_hash)) fail('EVALUATION_EXECUTION_UNAVAILABLE')
  const { readChatTrace } = await import('./traces'),
    traceRefs = z.array(DomainIdSchema).min(1).parse(JSON.parse(e.trace_refs)),
    traces = traceRefs.map((id) => readChatTrace(opened.connection, opened.vaultId, id))
  if (traces.some((trace) => trace.state !== 'available' || trace.retention !== 'persistent')) fail('EVALUATION_TRACE_UNAVAILABLE')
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
    ),
    roots = [
      ...new Map(
        [
          ...questionDependencyRoots,
          ...traces.flatMap((trace) => (trace.state === 'available' ? trace.payload.retention.roots.map((entry) => entry.rootRef) : []))
        ].map((root) => [rootKey(root), root])
      ).values()
    ],
    originalReceipts: ScoringOwner['originalReceipts'] = []
  for (const root of roots) originalReceipts.push(await captureOriginal(opened, root, request.signal))
  const scoringAttemptId = uuidv7(),
    scoringAttempt = (
      opened.connection
        .prepare('SELECT coalesce(max(attempt),0)+1 n FROM eval_scoring_attempts WHERE execution_attempt_id=?')
        .get(e.id) as { n: number }
    ).n,
    input: Readonly<EvaluationScoringInput> = Object.freeze({
      connection: opened.connection,
      vaultId: opened.vaultId,
      actor: payload.actor,
      jobId: queue.jobId,
      planId: capture.plan.id,
      planHash: capture.plan.planHash,
      ownerRunId: payload.evalRunId,
      executionRunId: e.run_id,
      matrixCellId: cell.id,
      executionAttemptId: e.id,
      scoringAttemptId,
      scoringAttempt,
      caseId: cell.case_id,
      configurationId: cell.configuration_id,
      repetition: cell.repetition,
      manifestId: configuration.manifestId,
      resultKind: capture.plan.resultKind,
      datasetVersionId: capture.plan.datasetVersionId,
      datasetHash: capture.plan.datasetHash,
      caseHash: item.caseHash,
      controlHash: capture.plan.controlHash,
      sourceBindingsHash: payloadHash(cell.source_bindings),
      rubricHash: capture.plan.rubricHash!,
      metricVersion: capture.plan.metricVersion,
      judgePromptHash: capture.plan.judgePromptHash,
      judgeParserHash: capture.plan.judgeParserHash,
      dimension: capture.definition.dimension,
      unit: capture.definition.unit,
      judgeType: capture.definition.judgeType,
      modelBinding: capture.plan.judgeBinding?.modelBinding ?? null,
      judgeBinding: capture.plan.judgeBinding,
      budget: freeze(structuredClone(capture.plan.judgeBinding?.perCellBudget ?? capture.definition.perCellBudget)),
      question: item.data.question,
      previousQuestion: item.data.previousQuestion ?? null,
      expectedAnswer: item.data.expectedAnswer,
      rubric: item.data.rubric,
      goldAtoms: item.data.expectedEvidence,
      questionDependencyRoots: freeze(questionDependencyRoots),
      messageId: e.message_id,
      conversationId: m?.conversation_id ?? null,
      answer: m?.content ?? null,
      answerHash: e.answer_hash,
      traceRefs: freeze(traceRefs),
      traceSnapshots: freeze(traces),
      signal: request.signal
    }),
    owner: ScoringOwner = {
      input,
      queue,
      capture,
      executionHash: hash(e),
      messageHash: m ? hash(m) : null,
      originalReceipts,
      originalBindings: freeze(originalReceipts.map((original) => originalRetentionBinding(opened, original.proof))),
      roots,
      readTrace: readChatTrace,
      traceHash: hash(traces),
      startedAt: Date.now(),
      released: false,
      sends: new Map()
    }
  opened.connection.transaction(() => {
    assertJobExecution(queue, opened.connection, opened.vaultId, 'metadata')
    assertEvaluationJobOwner(opened, queue.jobId)
    assertInputs(owner)
    const row = run(opened.connection, payload.evalRunId)
    if (row.active_execution_id || row.active_scoring_id) fail('EVALUATION_RECOVERY_REQUIRED')
    opened.connection
      .prepare(
        `UPDATE eval_runs SET status='running',started_at=coalesce(started_at,?),active_scoring_id=?,active_scoring_execution_id=?,active_scoring_attempt=?,active_scoring_started_at=?,active_judge_reserved_calls=0,active_judge_reserved_tokens=0,active_judge_reserved_usd=0,updated_at=? WHERE id=?`
      )
      .run(owner.startedAt, scoringAttemptId, e.id, scoringAttempt, owner.startedAt, owner.startedAt, payload.evalRunId)
  })()
  const lease = Object.freeze(
    Object.defineProperty(Object.create(null), 'toJSON', {
      value() {
        return fail('EVALUATION_SCORING_NOT_SERIALIZABLE')
      }
    })
  ) as EvaluationScoringLease
  leases.set(lease, owner)
  current(lease)
  return lease
}

/** Independent judge reservation only. The purpose grant is separately owned
 * by EvaluationJudgeSlot and cannot be inferred from this local capability. */
export function consumeEvaluationJudgeSend(lease: EvaluationScoringLease, send: ModelPhysicalSend, serializedBody: string): void {
  const owner = current(lease),
    input = owner.input,
    binding = input.modelBinding,
    record = send.record
  if (
    input.judgeType !== 'model' ||
    !binding ||
    readModelPhysicalSend(send).state !== 'prepared' ||
    reservedSends.has(send) ||
    payloadHash(serializedBody) !== send.bodyHash ||
    send.method !== 'POST' ||
    !['openai', 'anthropic'].includes(send.protocol)
  )
    fail('EVALUATION_JUDGE_SEND_UNVERIFIED')
  assertPreparedContextPlan(record)
  const body = JSON.parse(serializedBody),
    provider = input.connection
      .prepare('SELECT base_url FROM providers WHERE id=? AND enabled=1 AND deleted_at IS NULL')
      .get(binding.target.providerId) as { base_url: string } | undefined,
    endpoint = provider ? new URL(provider.base_url) : null,
    actual = new URL(send.url),
    tokens = record.plan.inputTotal
      ? record.plan.inputTotal.state === 'exact'
        ? record.plan.inputTotal.tokens + record.budget.maxOutputTokens!
        : null
      : tokenTotal(record.plan.tokenLedger)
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
    record.contextSource !== binding.profile.contextSource ||
    record.reasoning !== binding.profile.reasoning ||
    record.plan.contextCapacity.state !== 'known' ||
    record.plan.contextCapacity.value !== binding.profile.context ||
    record.plan.budgetState !== 'verified' ||
    record.pendingProviderInputCount ||
    record.providerInputCount ||
    !Number.isSafeInteger(tokens) ||
    tokens === null ||
    tokens < 1 ||
    !Number.isSafeInteger(record.budget.maxOutputTokens) ||
    record.budget.maxOutputTokens! < 1 ||
    (body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens) !== record.budget.maxOutputTokens
  )
    fail('EVALUATION_JUDGE_SEND_UNVERIFIED')
  const price = priceFor(binding.target.providerId, binding.target.model),
    settings = getSettings(input.connection),
    usd = evaluationSendCostUpperBoundUsd({
      record,
      binding,
      wireOutputTokens: body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens,
      tokens,
      price: price?.price ?? null,
      money: settings.money
    })
  if (usd === null || !Number.isFinite(usd) || usd < 0) fail('EVALUATION_JUDGE_BUDGET_UNKNOWN')
  checkBudget()
  input.connection.transaction(() => {
    current(lease)
    const row = run(input.connection, input.ownerRunId),
      frozen = owner.capture.plan.judgeBinding
    if (
      !frozen ||
      [
        row.judge_reserved_calls,
        row.judge_reserved_tokens,
        row.judge_reserved_usd,
        row.active_judge_reserved_calls,
        row.active_judge_reserved_tokens,
        row.active_judge_reserved_usd,
        row.generation_reserved_calls,
        row.generation_reserved_tokens,
        row.generation_reserved_usd
      ].some((value) => value === null)
    )
      fail('EVALUATION_JUDGE_BUDGET_UNKNOWN')
    const runBudget = owner.capture.budget,
      calls = row.judge_reserved_calls! + 1,
      totalTokens = row.judge_reserved_tokens! + tokens,
      totalUsd = row.judge_reserved_usd! + usd,
      cellCalls = row.active_judge_reserved_calls! + 1,
      cellTokens = row.active_judge_reserved_tokens! + tokens,
      cellUsd = row.active_judge_reserved_usd! + usd
    if (
      calls > frozen.budget.maxModelCalls ||
      totalTokens > frozen.budget.maxTokens ||
      totalUsd > frozen.budget.maxCost ||
      cellCalls > input.budget.maxModelCalls ||
      cellTokens > input.budget.maxTokens ||
      cellUsd > Math.min(input.budget.maxCost, owner.capture.definition.perCellBudget.maxCost) ||
      calls + row.generation_reserved_calls! > runBudget.maxModelCalls ||
      totalTokens + row.generation_reserved_tokens! > runBudget.maxTokens ||
      totalUsd + row.generation_reserved_usd! > runBudget.maxCost ||
      Date.now() - owner.startedAt > input.budget.maxDurationMs
    )
      fail('EVALUATION_JUDGE_BUDGET_EXCEEDED')
    input.connection
      .prepare(
        'UPDATE eval_runs SET judge_reserved_calls=?,judge_reserved_tokens=?,judge_reserved_usd=?,active_judge_reserved_calls=?,active_judge_reserved_tokens=?,active_judge_reserved_usd=?,updated_at=? WHERE id=?'
      )
      .run(calls, totalTokens, totalUsd, cellCalls, cellTokens, cellUsd, Date.now(), input.ownerRunId)
  })()
  reservedSends.add(send)
  owner.sends.set(send.id, send)
}

function append(
  owner: ScoringOwner,
  verdict: EvaluationScoringVerdict,
  raw: unknown,
  status: 'complete' | 'unscored' | 'interrupted',
  retain: boolean
): string {
  const input = owner.input,
    db = input.connection,
    row = run(db, input.ownerRunId),
    now = Date.now(),
    policy = traceRetentionPolicy(db, input.vaultId)
  let rawId: string | null = null,
    rawHash: string | null = null,
    scopeKey: string | null = null
  if (retain && policy.enabled) {
    const access = createKnowledgeAccess(db, input.vaultId),
      retention = EvaluationScoringRetentionSchema.parse({
        schemaVersion: 'evaluation-scoring-retention-v1',
        vaultId: input.vaultId,
        actor: input.actor,
        jobId: input.jobId,
        planId: input.planId,
        planHash: input.planHash,
        ownerRunId: input.ownerRunId,
        executionRunId: input.executionRunId,
        matrixCellId: input.matrixCellId,
        executionAttemptId: input.executionAttemptId,
        scoringAttemptId: input.scoringAttemptId,
        messageId: input.messageId,
        answerHash: input.answerHash,
        datasetVersionId: input.datasetVersionId,
        datasetHash: input.datasetHash,
        caseId: input.caseId,
        caseMetadataHash: hash(db.prepare('SELECT * FROM eval_cases WHERE id=?').get(input.caseId)),
        sourceBindingsHash: input.sourceBindingsHash,
        traceRefs: input.traceRefs,
        createdAt: now,
        expiresAt: now + policy.maxAgeDays * 86400000,
        roots: owner.roots.map((rootRef) => ({
          rootRef,
          grant: access.authorize({ rootRef, purpose: 'persistence', sink: { type: 'local' }, conversationId: input.conversationId })
            .retention
        })),
        originals: owner.originalBindings.map(({ proof, assetIdentity }) => ({ ...proof, assetIdentity }))
      }),
      bytes = Buffer.from(JSON.stringify({ schemaVersion: 'evaluation-scoring-payload-v1', retention, verdict, rawJudgment: raw })),
      scope = { ownerType: 'run' as const, ownerId: input.scoringAttemptId, lifecycle: 'evaluation-scoring-v1' }
    if (bytes.length > 64 * 1024 * 1024) fail('EVALUATION_SCORING_PAYLOAD_LIMIT')
    rawId = putDerivedPayload(db, scope, bytes, now)
    rawHash = payloadHash(bytes)
    scopeKey = payloadScopeKey(scope)
  }
  db.prepare(
    `INSERT INTO eval_scoring_attempts(id,execution_attempt_id,attempt,judge_type,judge_profile,metric_version,rubric_hash,expires_at,status,owner_run_id,judge_reserved_calls,judge_reserved_tokens,judge_reserved_usd,raw_judgment_payload_id,raw_judgment_hash,payload_scope_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    input.scoringAttemptId,
    input.executionAttemptId,
    input.scoringAttempt,
    input.judgeType,
    JSON.stringify(
      input.modelBinding ?? { type: input.judgeType, judgePromptHash: input.judgePromptHash, judgeParserHash: input.judgeParserHash }
    ),
    input.metricVersion,
    input.rubricHash,
    rawId ? now + policy.maxAgeDays * 86400000 : null,
    status,
    input.ownerRunId,
    row.active_judge_reserved_calls,
    row.active_judge_reserved_tokens,
    row.active_judge_reserved_usd,
    rawId,
    rawHash,
    scopeKey,
    now
  )
  const resultId = uuidv7()
  db.prepare(
    `INSERT INTO eval_case_results(id,matrix_cell_id,run_id,execution_attempt_id,scoring_attempt_id,dimension,status,raw_score,effective_score,case_verdict,reason_code,trace_refs,judge_type,result_kind,control_hash,rubric_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    resultId,
    input.matrixCellId,
    input.executionRunId,
    input.executionAttemptId,
    input.scoringAttemptId,
    input.dimension,
    verdict.status,
    verdict.rawScore,
    verdict.effectiveScore,
    verdict.caseVerdict,
    verdict.reasonCode,
    JSON.stringify(input.traceRefs),
    input.judgeType,
    input.resultKind,
    input.controlHash,
    input.rubricHash,
    now
  )
  db.prepare(
    `UPDATE eval_runs SET active_scoring_id=NULL,active_scoring_execution_id=NULL,active_scoring_attempt=NULL,active_scoring_started_at=NULL,active_judge_reserved_calls=NULL,active_judge_reserved_tokens=NULL,active_judge_reserved_usd=NULL,updated_at=? WHERE id=?`
  ).run(now, input.ownerRunId)
  return resultId
}
const unscored = (reasonCode: string): EvaluationScoringVerdict => ({
  status: 'unscored',
  rawScore: null,
  effectiveScore: null,
  caseVerdict: 'unscored',
  reasonCode
})
/** Only invocation of the registered Main scorer can produce a local result.
 * A model result additionally resolves the judge owner's opaque terminal. */
export async function executeEvaluationScoring(lease: EvaluationScoringLease) {
  const owner = current(lease),
    input = owner.input
  let measured: z.infer<typeof measuredResult>
  try {
    if (input.judgeType === 'human') measured = { verdict: unscored('EVALUATION_HUMAN_JUDGMENT_REQUIRED'), rawJudgment: null }
    else {
      const actual = await owner.capture.definition.evaluate(lease)
      current(lease)
      if (input.judgeType === 'model') {
        const judge = await import('./judge')
        if (!actual || typeof actual !== 'object') fail('EVALUATION_JUDGE_TERMINAL_UNOWNED')
        measured = measuredResult.parse(judge.readEvaluationJudgeScoringTerminal(actual, lease))
        const row = run(input.connection, input.ownerRunId)
        if (
          measured.verdict.status === 'complete' &&
          (!owner.sends.size ||
            row.active_judge_reserved_calls !== owner.sends.size ||
            [...owner.sends.values()].some((send) => {
              const state = readModelPhysicalSend(send)
              return (
                state.state !== 'responded' ||
                !state.bodyComplete ||
                state.httpStatus === null ||
                state.httpStatus < 200 ||
                state.httpStatus >= 300
              )
            }))
        )
          fail('EVALUATION_JUDGE_TERMINAL_UNVERIFIED')
      } else {
        if (owner.sends.size) fail('EVALUATION_DETERMINISTIC_SEND_FORBIDDEN')
        measured = measuredResult.parse(actual)
      }
    }
    current(lease)
    if (Date.now() - owner.startedAt > input.budget.maxDurationMs)
      measured = { ...measured, verdict: unscored('EVALUATION_SCORING_DURATION_EXCEEDED') }
    if (!traceRetentionPolicy(input.connection, input.vaultId).enabled)
      measured = { verdict: unscored('EVALUATION_SCORING_RETENTION_DISABLED'), rawJudgment: null }
    const resultId = input.connection.transaction(() => {
      current(lease)
      return append(owner, measured.verdict, measured.rawJudgment, measured.verdict.status, true)
    })()
    owner.released = true
    leases.delete(lease)
    return freeze({ scoringAttemptId: input.scoringAttemptId, resultId, verdict: measured.verdict })
  } catch (error) {
    const resultId = failEvaluationScoring(lease)
    if (resultId) return freeze({ scoringAttemptId: input.scoringAttemptId, resultId, verdict: unscored('EVALUATION_SCORING_FAILED') })
    throw error
  }
}
/** Failure writes metadata only after a loss of local input authority. Pause
 * keeps the real active claim; a later actual queue recovers it without refund. */
export function failEvaluationScoring(lease: EvaluationScoringLease): string | null {
  const owner = leases.get(lease)
  if (!owner || owner.released) fail()
  const input = owner.input,
    job = input.connection.prepare('SELECT status FROM jobs WHERE id=?').get(input.jobId) as { status: string } | undefined
  if (!job || job.status !== 'running' || input.signal.aborted) return null
  assertJobExecution(owner.queue, input.connection, input.vaultId, 'metadata')
  const row = run(input.connection, input.ownerRunId)
  if (row.active_scoring_id !== input.scoringAttemptId) fail('EVALUATION_SCORING_STALE')
  const result = input.connection.transaction(() => append(owner, unscored('EVALUATION_SCORING_FAILED'), null, 'unscored', false))()
  owner.released = true
  leases.delete(lease)
  return result
}

/** A new live queue attempt closes its orphaned scoring claim. These facts
 * record interruption, never an invented judge result or a budget refund. */
export function recoverEvaluationScoringRun(opened: OpenedRepresentationVault, queue: JobExecutionLease, evalRunId: string): string | null {
  assertJobExecution(queue, opened.connection, opened.vaultId, 'metadata')
  const payload = assertEvaluationJobOwner(opened, queue.jobId)
  if (payload.evalRunId !== evalRunId) fail()
  return opened.connection.transaction(() => {
    assertJobExecution(queue, opened.connection, opened.vaultId, 'metadata')
    const row = run(opened.connection, evalRunId)
    if (!row.active_scoring_id) return null
    const e = execution(opened.connection, row.active_scoring_execution_id!),
      plan = opened.connection
        .prepare('SELECT metric_version,rubric_hash,result_kind,control_hash,judge_binding FROM eval_plans WHERE id=?')
        .get(payload.evalPlanId) as {
        metric_version: string
        rubric_hash: string
        result_kind: string
        control_hash: string
        judge_binding: string | null
      },
      now = Date.now(),
      scoringId = row.active_scoring_id
    opened.connection
      .prepare(
        `INSERT INTO eval_scoring_attempts(id,execution_attempt_id,attempt,judge_type,judge_profile,metric_version,rubric_hash,status,owner_run_id,judge_reserved_calls,judge_reserved_tokens,judge_reserved_usd,created_at) VALUES(?,?,?,?,?,?,?,'interrupted',?,?,?,?,?)`
      )
      .run(
        scoringId,
        e.id,
        row.active_scoring_attempt,
        plan.judge_binding ? 'model' : 'unknown',
        plan.judge_binding ?? JSON.stringify({ type: 'unknown', reasonCode: 'SCORING_INTERRUPTED' }),
        plan.metric_version,
        plan.rubric_hash,
        evalRunId,
        row.active_judge_reserved_calls,
        row.active_judge_reserved_tokens,
        row.active_judge_reserved_usd,
        now
      )
    // There may be no registered scorer at recovery time. The real interrupted
    // scoring attempt is sufficient evidence; no dimension is fabricated.
    opened.connection
      .prepare(
        `UPDATE eval_runs SET active_scoring_id=NULL,active_scoring_execution_id=NULL,active_scoring_attempt=NULL,active_scoring_started_at=NULL,active_judge_reserved_calls=NULL,active_judge_reserved_tokens=NULL,active_judge_reserved_usd=NULL,updated_at=? WHERE id=?`
      )
      .run(now, evalRunId)
    return scoringId
  })()
}
