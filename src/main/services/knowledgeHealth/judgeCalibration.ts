import type Database from 'better-sqlite3'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { DomainIdSchema, SourceRefSchema, Sha256Schema, type SourceRef } from '@shared/ragCore'
import {
  JudgeStudyCreateSchema,
  JudgeStudyListSchema,
  JudgeHumanReviewPrepareSchema,
  JudgeHumanReviewSchema,
  JudgeHumanReviewHistorySchema,
  type JudgeHumanReviewHistoryItem,
  type JudgeHumanReviewReceipt,
  type JudgeHumanReviewTarget,
  type JudgeStudyReport,
  type JudgeStudySummary,
  type JudgeStudyAssessment,
  type JudgeStudyPartitionResult
} from '@shared/knowledgeJudgeCalibration'
import { getSqlite, onDatabaseClosing } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { captureConfiguredJudge } from './evaluationDefinitions'
import { readFrozenDataset } from './datasets'
import { captureManualDatasetOwner } from './datasets'
import { assertEvaluationJobOwner } from './evaluationExecution'
import { createKnowledgeAccess, authorizedPayloadScope } from './access'
import { captureOriginal, originalRetentionBinding, assertOriginalRetentionBinding, type OriginalRetentionBinding } from './sourceInput'
import { assertRegisteredKnowledgeConnection } from './vault'
import { readEvaluation } from './evaluation'
import { enforceEvaluationScoringRetention, tracePinned, traceRetentionPolicy } from './retention'
import { readChatTrace } from './traces'
import { chatStorage } from '../ai/chatStorage'
import { historyEvidenceDependenciesReadable } from '../ai/evidenceDependencies'
import { readIndependentJudgeReferences } from './judgeReferences'
import type { Q0JudgeCitation } from './judgeProtocol'
import type { PageResult } from '@shared/knowledgeHealth'

const VERSION = 'evaluation-judge-study-v1',
  key = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId])
const bindingsSchema = z
  .array(
    z.strictObject({
      proof: z.strictObject({
        root: SourceRefSchema,
        sourceEpoch: z.number().int().nonnegative(),
        snapshotHash: Sha256Schema,
        inputHash: Sha256Schema
      }),
      assetIdentity: z.string().nullable()
    })
  )
  .max(10000)
const attestationSchema = z.strictObject({
  version: z.literal(VERSION),
  confirmedUntunedHoldout: z.literal(true),
  basis: z.string().trim().min(1).max(8000)
})
interface StudyRow {
  id: string
  dataset_version_id: string
  dataset_hash: string
  metric_version: string
  judge_identity_hash: string
  judge_prompt_hash: string
  judge_parser_hash: string
  calibration_case_ids: string
  holdout_case_ids: string
  minimum_calibration_cases: number
  minimum_holdout_cases: number
  score_tolerance: number
  original_bindings: string
  author_ref: string
  attestation_payload_id: string | null
  attestation_hash: string
  payload_scope_key: string
  availability: string
  created_at: number
}
interface ExecutionRow {
  id: string
  run_id: string
  matrix_cell_id: string
  status: string
  message_id: string | null
  answer_hash: string | null
  trace_refs: string
  created_at: number
  plan_id: string
  case_id: string
  result_kind: string
  confirmation_actor: string
  job_id: string
}
interface ReviewRow {
  id: string
  study_id: string
  execution_attempt_id: string
  answer_hash: string
  version: number
  human_score: number | null
  human_verdict: 'pass' | 'fail' | 'unscored'
  author_ref: string
  basis_payload_id: string | null
  basis_hash: string
  payload_scope_key: string
  availability: string
  idempotency_key: string
  request_hash: string
  created_at: number
}
const REVIEW_VERSION = 'evaluation-judge-human-review-v1'
const reviewScope = (datasetVersionId: string, id: string) => ({
  ownerType: 'dataset_version' as const,
  ownerId: datasetVersionId,
  lifecycle: REVIEW_VERSION + ':' + id
})
const reviewBodySchema = z.strictObject({
  version: z.literal(REVIEW_VERSION),
  basis: z.string().trim().min(1).max(8000),
  bindings: bindingsSchema,
  messageId: z.string().min(1),
  conversationId: z.string().min(1),
  answerHash: Sha256Schema,
  contextHash: Sha256Schema,
  traceRefs: z.array(DomainIdSchema).max(100),
  confirmedIndependentReview: z.literal(true)
})
const reviewTokens = new Map<
  string,
  {
    opened: OpenedRepresentationVault
    author: string
    study: Awaited<ReturnType<typeof loadStudyStorage>>
    execution: ExecutionRow
    messageId: string
    conversationId: string
    answerHash: string
    contextHash: string
    bindings: OriginalRetentionBinding[]
    expectedVersion: number
    expiresAt: number
    assertCurrent(): void
  }
>()
let reviewCloseBound = false
function bindReviewClose() {
  if (reviewCloseBound) return
  onDatabaseClosing((connection) => {
    for (const [token, owner] of reviewTokens) if (owner.opened.connection === connection) reviewTokens.delete(token)
  })
  reviewCloseBound = true
}
function namespace(opened: OpenedRepresentationVault) {
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
}
function actor(value: string) {
  return z.string().trim().min(1).max(128).parse(value)
}
const studyScope = (datasetVersionId: string, studyId: string) => ({
  ownerType: 'dataset_version' as const,
  ownerId: datasetVersionId,
  lifecycle: VERSION + ':' + studyId
})
const summary = (row: StudyRow): JudgeStudySummary => ({
  id: row.id,
  datasetVersionId: row.dataset_version_id,
  datasetHash: row.dataset_hash,
  metricVersion: row.metric_version,
  judgeIdentityHash: row.judge_identity_hash,
  calibrationCaseIds: z.array(DomainIdSchema).parse(JSON.parse(row.calibration_case_ids)),
  holdoutCaseIds: z.array(DomainIdSchema).parse(JSON.parse(row.holdout_case_ids)),
  minimumCalibrationCases: row.minimum_calibration_cases,
  minimumHoldoutCases: row.minimum_holdout_cases,
  scoreTolerance: row.score_tolerance,
  authorRef: row.author_ref,
  createdAt: row.created_at
})
function readRow(opened: OpenedRepresentationVault, id: string): StudyRow {
  namespace(opened)
  DomainIdSchema.parse(id)
  const row = opened.connection.prepare('SELECT * FROM eval_judge_studies WHERE id=?').get(id) as StudyRow | undefined
  if (!row) throw new Error('JUDGE_STUDY_UNAVAILABLE')
  return row
}
function assertBindings(opened: OpenedRepresentationVault, bindings: readonly OriginalRetentionBinding[]) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  const access = createKnowledgeAccess(opened.connection, opened.vaultId)
  for (const binding of bindings) {
    if (binding.proof.root.vaultId !== opened.vaultId) throw new Error('JUDGE_STUDY_RESTRICTED')
    for (const purpose of ['evaluation_judge', 'persistence'] as const) {
      const grant = access.authorize({ rootRef: binding.proof.root, purpose, sink: { type: 'local' } })
      if (grant.decision !== 'allowed' || grant.retention.class !== 'source' || grant.retention.bodyStorage !== 'persistent')
        throw new Error('JUDGE_STUDY_RESTRICTED')
    }
    assertOriginalRetentionBinding(opened, binding)
  }
}
function startedModelScoring(db: Database.Database, datasetVersionId: string) {
  return !!db
    .prepare(
      `SELECT 1 FROM eval_scoring_attempts s JOIN eval_execution_attempts e ON e.id=s.execution_attempt_id JOIN eval_runs r ON r.id=e.run_id JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.dataset_version_id=? AND s.judge_type='model' AND (s.judge_reserved_calls IS NULL OR s.judge_reserved_calls>0 OR s.status='complete')
  UNION ALL SELECT 1 FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.dataset_version_id=? AND p.judge_binding IS NOT NULL AND r.active_scoring_id IS NOT NULL AND (r.active_judge_reserved_calls IS NULL OR r.active_judge_reserved_calls>0) LIMIT 1`
    )
    .get(datasetVersionId, datasetVersionId)
}

/** Actual user attestation plus an immutable split, created before any model
 * scoring of this dataset. Human-confirmed gold is not judge calibration. */
export async function createJudgeStudy(opened: OpenedRepresentationVault, author: string, raw: unknown): Promise<JudgeStudySummary> {
  namespace(opened)
  author = actor(author)
  const input = JudgeStudyCreateSchema.parse(raw),
    dataset = await readFrozenDataset(opened, { versionId: input.datasetVersionId }),
    configured = captureConfiguredJudge(opened, input.metricVersion)
  if (!dataset.rubricHash || dataset.cases.some((item) => !item.data || item.availability !== 'available'))
    throw new Error('JUDGE_STUDY_DATASET_UNAVAILABLE')
  const calibration = [...input.calibrationCaseIds].sort(),
    holdout = [...input.holdoutCaseIds].sort(),
    assigned = [...calibration, ...holdout].sort()
  if (JSON.stringify(assigned) !== JSON.stringify([...dataset.caseIds].sort())) throw new Error('JUDGE_STUDY_PARTITION_INCOMPLETE')
  const bytes = Buffer.from(
      JSON.stringify(attestationSchema.parse({ version: VERSION, confirmedUntunedHoldout: true, basis: input.basis }))
    ),
    attestationHash = payloadHash(bytes)
  const findPrior = () =>
    opened.connection
      .prepare(
        `SELECT * FROM eval_judge_studies WHERE dataset_version_id=? AND metric_version=? AND judge_identity_hash=? AND author_ref=? AND attestation_hash=? AND calibration_case_ids=? AND holdout_case_ids=? AND minimum_calibration_cases=? AND minimum_holdout_cases=? AND score_tolerance=? AND availability='available' ORDER BY created_at,id LIMIT 1`
      )
      .get(
        dataset.versionId,
        input.metricVersion,
        configured.judgeIdentityHash,
        author,
        attestationHash,
        JSON.stringify(calibration),
        JSON.stringify(holdout),
        input.minimumCalibrationCases,
        input.minimumHoldoutCases,
        input.scoreTolerance
      ) as StudyRow | undefined
  const existing = findPrior()
  if (existing) {
    const prior = await loadStudy(opened, existing.id)
    prior.assertCurrent()
    return freeze(prior.summary)
  }
  const alreadyFrozen = () =>
    !!opened.connection
      .prepare('SELECT 1 FROM eval_judge_studies WHERE dataset_version_id=? AND metric_version=? AND judge_identity_hash=? LIMIT 1')
      .get(dataset.versionId, input.metricVersion, configured.judgeIdentityHash)
  if (startedModelScoring(opened.connection, dataset.versionId)) throw new Error('JUDGE_STUDY_HOLDOUT_ALREADY_OBSERVED')
  if (alreadyFrozen()) throw new Error('JUDGE_STUDY_ALREADY_FROZEN')
  const roots = new Map<string, SourceRef>()
  for (const item of dataset.cases) {
    for (const root of item.data!.scope ?? []) roots.set(key(root), root)
    for (const atom of item.data!.expectedEvidence) roots.set(key(atom.rootRef), atom.rootRef)
  }
  if (roots.size > 10000) throw new Error('JUDGE_STUDY_RESOURCE_LIMIT')
  const originals: Awaited<ReturnType<typeof captureOriginal>>[] = [],
    bindings: OriginalRetentionBinding[] = []
  for (const root of roots.values()) {
    const original = await captureOriginal(opened, root)
    originals.push(original)
    bindings.push(originalRetentionBinding(opened, original.proof))
  }
  return opened.connection.transaction(() => {
    namespace(opened)
    dataset.assertCurrent()
    configured.assertCurrent()
    for (const original of originals) original.assertCurrent()
    assertBindings(opened, bindings)
    const prior = findPrior()
    if (prior) {
      assertBindings(opened, bindingsSchema.parse(JSON.parse(prior.original_bindings)))
      const stored =
        prior.attestation_payload_id &&
        readDerivedPayload(opened.connection, prior.attestation_payload_id, studyScope(prior.dataset_version_id, prior.id))
      if (!stored || payloadHash(stored) !== attestationHash) throw new Error('JUDGE_STUDY_UNAVAILABLE')
      return freeze(summary(prior))
    }
    if (startedModelScoring(opened.connection, dataset.versionId)) throw new Error('JUDGE_STUDY_HOLDOUT_ALREADY_OBSERVED')
    if (alreadyFrozen()) throw new Error('JUDGE_STUDY_ALREADY_FROZEN')
    const id = uuidv7(),
      scope = studyScope(dataset.versionId, id),
      payloadId = putDerivedPayload(opened.connection, scope, bytes),
      now = Date.now()
    opened.connection
      .prepare(
        `INSERT INTO eval_judge_studies(id,dataset_version_id,dataset_hash,metric_version,judge_identity_hash,judge_prompt_hash,judge_parser_hash,calibration_case_ids,holdout_case_ids,minimum_calibration_cases,minimum_holdout_cases,score_tolerance,original_bindings,author_ref,attestation_payload_id,attestation_hash,payload_scope_key,availability,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'available',?)`
      )
      .run(
        id,
        dataset.versionId,
        dataset.versionHash,
        input.metricVersion,
        configured.judgeIdentityHash,
        configured.configuration.judgePromptHash,
        configured.configuration.judgeParserHash,
        JSON.stringify(calibration),
        JSON.stringify(holdout),
        input.minimumCalibrationCases,
        input.minimumHoldoutCases,
        input.scoreTolerance,
        JSON.stringify(bindings),
        author,
        payloadId,
        attestationHash,
        payloadScopeKey(scope),
        now
      )
    return freeze(summary(readRow(opened, id)))
  })()
}

async function loadStudyStorage(opened: OpenedRepresentationVault, id: string) {
  const row = readRow(opened, id),
    bindings = bindingsSchema.parse(JSON.parse(row.original_bindings)),
    scope = studyScope(row.dataset_version_id, row.id)
  if (row.availability !== 'available' || !row.attestation_payload_id || row.payload_scope_key !== payloadScopeKey(scope))
    throw new Error('JUDGE_STUDY_UNAVAILABLE')
  assertBindings(opened, bindings)
  const dataset = await readFrozenDataset(opened, { versionId: row.dataset_version_id }),
    bytes = readDerivedPayload(opened.connection, row.attestation_payload_id, scope)
  if (!bytes || bytes.length > 4 * 1024 * 1024 || payloadHash(bytes) !== row.attestation_hash || dataset.versionHash !== row.dataset_hash)
    throw new Error('JUDGE_STUDY_CONTROL_CHANGED')
  const attestation = attestationSchema.parse(JSON.parse(bytes.toString('utf8'))),
    fingerprint = payloadHash(JSON.stringify(row)),
    value = summary(row)
  if (JSON.stringify([...value.calibrationCaseIds, ...value.holdoutCaseIds].sort()) !== JSON.stringify([...dataset.caseIds].sort()))
    throw new Error('JUDGE_STUDY_PARTITION_INCOMPLETE')
  const assertCurrent = () => {
    namespace(opened)
    dataset.assertCurrent()
    assertBindings(opened, bindings)
    if (payloadHash(JSON.stringify(readRow(opened, id))) !== fingerprint) throw new Error('JUDGE_STUDY_CHANGED')
  }
  assertCurrent()
  return { row, summary: value, dataset, attestation, assertCurrent, bindings }
}
async function loadStudy(opened: OpenedRepresentationVault, id: string) {
  const storage = await loadStudyStorage(opened, id),
    configured = captureConfiguredJudge(opened, storage.row.metric_version)
  if (
    configured.judgeIdentityHash !== storage.row.judge_identity_hash ||
    configured.configuration.judgePromptHash !== storage.row.judge_prompt_hash ||
    configured.configuration.judgeParserHash !== storage.row.judge_parser_hash
  )
    throw new Error('JUDGE_STUDY_CONTROL_CHANGED')
  const assertCurrent = () => {
    storage.assertCurrent()
    configured.assertCurrent()
  }
  assertCurrent()
  return { ...storage, configured, assertCurrent }
}

/** Main-only destruction preflight. Stored history requires current originals
 * and dataset authority; current judge availability still gates new execution. */
export async function captureJudgeStudyRetentionOwner(opened: OpenedRepresentationVault, id: string) {
  const owner = await loadStudyStorage(opened, id),
    access = createKnowledgeAccess(opened.connection, opened.vaultId),
    roots = owner.bindings.map(({ proof }) => {
      const scope = authorizedPayloadScope(access.authorize({ rootRef: proof.root, purpose: 'persistence', sink: { type: 'local' } }))
      if (!scope) throw new Error('JUDGE_STUDY_RESTRICTED')
      return scope
    })
  owner.assertCurrent()
  return { rowHash: payloadHash(JSON.stringify(owner.row)), bindings: owner.bindings, roots, assertCurrent: owner.assertCurrent }
}

export async function listJudgeStudies(
  opened: OpenedRepresentationVault,
  author: string,
  raw: unknown
): Promise<PageResult<JudgeStudySummary & { availability: 'available' | 'unavailable' }>> {
  namespace(opened)
  author = actor(author)
  const input = JudgeStudyListSchema.parse(raw),
    dataset = await readFrozenDataset(opened, { versionId: input.datasetVersionId })
  if (dataset.cases.some((item) => item.availability !== 'available' || !item.data)) throw new Error('JUDGE_STUDY_RESTRICTED')
  if (!opened.connection.readonly) enforceJudgeCalibrationLifetime(opened.connection, opened.vaultId)
  const size = opened.connection
    .prepare(
      'SELECT count(*) n,coalesce(sum(length(original_bindings)+length(calibration_case_ids)+length(holdout_case_ids)),0) bytes FROM eval_judge_studies WHERE dataset_version_id=? AND metric_version=? AND author_ref=?'
    )
    .get(input.datasetVersionId, input.metricVersion, author) as { n: number; bytes: number }
  if (size.n > 10000 || size.bytes > 16 * 1024 * 1024) throw new Error('JUDGE_STUDY_RESOURCE_LIMIT')
  const rows = opened.connection
    .prepare(
      'SELECT * FROM eval_judge_studies WHERE dataset_version_id=? AND metric_version=? AND author_ref=? ORDER BY created_at,id LIMIT 10001'
    )
    .all(input.datasetVersionId, input.metricVersion, author) as StudyRow[]
  if (rows.length > 10000) throw new Error('JUDGE_STUDY_RESOURCE_LIMIT')
  const fingerprint = payloadHash(
      JSON.stringify(rows.map((row) => [row.id, row.availability, row.attestation_payload_id, row.original_bindings]))
    ),
    identity = {
      vaultId: opened.vaultId,
      author,
      datasetHash: dataset.versionHash,
      metricVersion: input.metricVersion,
      pageSize: input.pageSize,
      fingerprint
    }
  let offset = 0
  if (input.cursor) {
    try {
      const cursor = z
        .strictObject({ identity: z.unknown(), offset: z.number().int().nonnegative() })
        .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')))
      if (JSON.stringify(cursor.identity) !== JSON.stringify(identity) || cursor.offset > rows.length) throw new Error()
      offset = cursor.offset
    } catch {
      throw new Error('JUDGE_STUDY_CURSOR_STALE')
    }
  }
  dataset.assertCurrent()
  return freeze({
    items: rows.slice(offset, offset + input.pageSize).map((row) => ({
      ...summary(row),
      availability: row.availability === 'available' ? ('available' as const) : ('unavailable' as const)
    })),
    nextCursor:
      offset + input.pageSize < rows.length
        ? Buffer.from(JSON.stringify({ identity, offset: offset + input.pageSize })).toString('base64url')
        : null,
    total: { state: 'known', value: rows.length, unit: 'studies' }
  })
}

/** Independent paired observations supplied by the actual dataset/execution/
 * result/human owners. Missing evidence never enters a measured denominator. */
export interface JudgeCalibrationObservation {
  caseId: string
  humanScore: number | null
  humanVerdict: 'pass' | 'fail' | 'unscored'
  modelScore: number | null
  modelVerdict: 'pass' | 'fail' | 'unscored'
  formal: boolean
}
export function assessJudgeStudy(
  study: Pick<
    JudgeStudySummary,
    'calibrationCaseIds' | 'holdoutCaseIds' | 'minimumCalibrationCases' | 'minimumHoldoutCases' | 'scoreTolerance'
  >,
  observations: readonly JudgeCalibrationObservation[]
): JudgeStudyAssessment {
  const reasons = new Set<string>(),
    all = new Set([...study.calibrationCaseIds, ...study.holdoutCaseIds]),
    index = new Map<string, JudgeCalibrationObservation>()
  for (const item of observations) {
    if (!all.has(item.caseId) || index.has(item.caseId)) {
      reasons.add('JUDGE_STUDY_OBSERVATION_INVALID')
      continue
    }
    index.set(item.caseId, item)
  }
  const group = (ids: string[], minimum: number): JudgeStudyPartitionResult => {
    const result = { assigned: ids.length, minimum, reviewed: 0, scored: 0, agreements: 0, disagreements: 0, unknown: 0 }
    for (const id of ids) {
      const value = index.get(id)
      if (!value) {
        result.unknown++
        continue
      }
      const human =
          value.humanVerdict !== 'unscored' &&
          typeof value.humanScore === 'number' &&
          Number.isFinite(value.humanScore) &&
          value.humanScore >= 0 &&
          value.humanScore <= 1,
        model =
          value.modelVerdict !== 'unscored' &&
          typeof value.modelScore === 'number' &&
          Number.isFinite(value.modelScore) &&
          value.modelScore >= 0 &&
          value.modelScore <= 1
      if (human) result.reviewed++
      if (model) result.scored++
      if (!value.formal) reasons.add('JUDGE_STUDY_NONFORMAL_RESULT')
      if (!human || !model) {
        result.unknown++
        continue
      }
      if (value.humanVerdict !== value.modelVerdict || Math.abs(value.humanScore! - value.modelScore!) > study.scoreTolerance)
        result.disagreements++
      else result.agreements++
    }
    if (result.assigned < minimum || result.reviewed < result.assigned || result.scored < result.assigned || result.unknown)
      reasons.add('JUDGE_STUDY_INCOMPLETE')
    if (result.disagreements) reasons.add('JUDGE_STUDY_HUMAN_DISAGREEMENT')
    return result
  }
  const calibration = group(study.calibrationCaseIds, study.minimumCalibrationCases),
    holdout = group(study.holdoutCaseIds, study.minimumHoldoutCases)
  const invalid = [...reasons].some((code) => ['JUDGE_STUDY_OBSERVATION_INVALID', 'JUDGE_STUDY_NONFORMAL_RESULT'].includes(code))
  return {
    state: invalid
      ? 'unconfigured'
      : calibration.disagreements + holdout.disagreements
        ? 'needs_review'
        : reasons.size
          ? 'incomplete'
          : 'ready',
    reasons: [...reasons].sort(),
    calibration,
    holdout
  }
}

function executionForStudy(opened: OpenedRepresentationVault, study: StudyRow, id: string): ExecutionRow {
  DomainIdSchema.parse(id)
  const row = opened.connection
    .prepare(
      `SELECT e.*,p.id plan_id,m.case_id,p.result_kind,p.confirmation_actor,r.job_id FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id JOIN eval_plans p ON p.id=r.eval_plan_id JOIN eval_expected_matrix m ON m.id=e.matrix_cell_id WHERE e.id=? AND p.dataset_version_id=? AND p.dataset_hash=? AND p.metric_version=? AND p.judge_prompt_hash=? AND p.judge_parser_hash=?`
    )
    .get(id, study.dataset_version_id, study.dataset_hash, study.metric_version, study.judge_prompt_hash, study.judge_parser_hash) as
    ExecutionRow | undefined
  if (!row || row.status !== 'complete' || !row.message_id || !row.answer_hash) throw new Error('JUDGE_REVIEW_EXECUTION_UNAVAILABLE')
  // Frozen first-completed execution policy. A later prettier answer or higher
  // score cannot replace an earlier sample for the same study case.
  const first = opened.connection
    .prepare(
      `SELECT e.id FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id JOIN eval_plans p ON p.id=r.eval_plan_id JOIN eval_expected_matrix m ON m.id=e.matrix_cell_id WHERE p.dataset_version_id=? AND p.metric_version=? AND m.case_id=? AND e.status='complete' ORDER BY e.rowid,e.id LIMIT 1`
    )
    .get(study.dataset_version_id, study.metric_version, row.case_id) as { id: string } | undefined
  if (first?.id !== row.id) throw new Error('JUDGE_REVIEW_NONCANONICAL_SAMPLE')
  return row
}
function assertReviewMessage(
  opened: OpenedRepresentationVault,
  id: string,
  conversationId: string,
  answerHash: string,
  contextHash: string
) {
  const message = chatStorage(opened.connection).message(id),
    owner = chatStorage(opened.connection).conversation(conversationId)
  if (
    !message ||
    message.role !== 'assistant' ||
    message.status !== 'done' ||
    message.conversationId !== conversationId ||
    !owner ||
    owner.incognito ||
    payloadHash(message.content) !== answerHash ||
    payloadHash(message.context ?? '') !== contextHash ||
    !historyEvidenceDependenciesReadable(message.context, conversationId, opened.connection)
  )
    throw new Error('JUDGE_REVIEW_ANSWER_CHANGED')
  return message
}
const reviewReceipt = (row: ReviewRow): JudgeHumanReviewReceipt => ({
  id: row.id,
  studyId: row.study_id,
  executionAttemptId: row.execution_attempt_id,
  version: row.version,
  humanScore: row.human_score,
  humanVerdict: row.human_verdict,
  authorRef: row.author_ref,
  createdAt: row.created_at
})
function readReviewBody(opened: OpenedRepresentationVault, study: StudyRow, row: ReviewRow) {
  const scope = reviewScope(study.dataset_version_id, row.id)
  if (row.availability !== 'available' || !row.basis_payload_id || row.payload_scope_key !== payloadScopeKey(scope))
    throw new Error('JUDGE_REVIEW_UNAVAILABLE')
  const bytes = readDerivedPayload(opened.connection, row.basis_payload_id, scope)
  if (!bytes || bytes.length > 4 * 1024 * 1024 || payloadHash(bytes) !== row.basis_hash) throw new Error('JUDGE_REVIEW_UNAVAILABLE')
  const body = reviewBodySchema.parse(JSON.parse(bytes.toString('utf8')))
  if (body.answerHash !== row.answer_hash) throw new Error('JUDGE_REVIEW_ANSWER_CHANGED')
  assertBindings(opened, body.bindings)
  assertReviewMessage(opened, body.messageId, body.conversationId, body.answerHash, body.contextHash)
  for (const ref of body.traceRefs) {
    const trace = readChatTrace(opened.connection, opened.vaultId, ref)
    if (trace.state !== 'available' || trace.retention !== 'persistent') throw new Error('JUDGE_REVIEW_TRACE_UNAVAILABLE')
  }
  return body
}

/** Pure target authority shared with the real human-review owner. Preparing a
 * new review token and latest-version CAS remain explicit user actions. */
export async function captureManualJudgeReviewOwner(
  opened: OpenedRepresentationVault,
  author: string,
  studyId: string,
  executionId: string
) {
  namespace(opened)
  author = actor(author)
  const study = await loadStudyStorage(opened, studyId)
  if (study.row.author_ref !== author) throw new Error('RESTRICTED')
  const execution = executionForStudy(opened, study.row, executionId)
  if (execution.confirmation_actor !== author) throw new Error('RESTRICTED')
  const job = assertEvaluationJobOwner(opened, execution.job_id)
  if (job.actor !== author || job.evalPlanId !== execution.plan_id || job.evalRunId !== execution.run_id) throw new Error('RESTRICTED')
  const dataset = await captureManualDatasetOwner(opened, study.row.dataset_version_id),
    message = chatStorage(opened.connection).message(execution.message_id!)
  if (!message) throw new Error('RESTRICTED')
  const answerHash = execution.answer_hash!,
    contextHash = payloadHash(message.context ?? ''),
    traceRefs = z.array(DomainIdSchema).min(1).max(100).parse(JSON.parse(execution.trace_refs)),
    traces = traceRefs.map((id) => {
      const trace = readChatTrace(opened.connection, opened.vaultId, id)
      if (trace.state !== 'available' || trace.retention !== 'persistent') throw new Error('RESTRICTED')
      const row = opened.connection
        .prepare('SELECT query_payload_id,trace_payload_id,trace_hash,payload_scope_key FROM rag_runs WHERE id=?')
        .get(id) as { query_payload_id: string; trace_payload_id: string; trace_hash: string; payload_scope_key: string } | undefined
      if (!row?.query_payload_id || !row.trace_payload_id) throw new Error('RESTRICTED')
      return { id, ...row }
    }),
    assertCurrent = () => {
      namespace(opened)
      study.assertCurrent()
      dataset.assertCurrent()
      assertReviewMessage(opened, message.id, message.conversationId, answerHash, contextHash)
      const current = executionForStudy(opened, study.row, executionId),
        owner = assertEvaluationJobOwner(opened, current.job_id)
      if (
        payloadHash(JSON.stringify(current)) !== payloadHash(JSON.stringify(execution)) ||
        owner.actor !== author ||
        owner.evalRunId !== execution.run_id
      )
        throw new Error('STALE_INPUT')
      for (const trace of traces) {
        const current = readChatTrace(opened.connection, opened.vaultId, trace.id)
        if (current.state !== 'available' || current.retention !== 'persistent') throw new Error('RESTRICTED')
        const row = opened.connection
          .prepare('SELECT query_payload_id,trace_payload_id,trace_hash,payload_scope_key FROM rag_runs WHERE id=?')
          .get(trace.id)
        if (
          JSON.stringify(row) !==
          JSON.stringify({
            query_payload_id: trace.query_payload_id,
            trace_payload_id: trace.trace_payload_id,
            trace_hash: trace.trace_hash,
            payload_scope_key: trace.payload_scope_key
          })
        )
          throw new Error('STALE_INPUT')
      }
    }
  assertCurrent()
  return {
    identity: {
      study: study.row,
      execution,
      messageId: message.id,
      conversationId: message.conversationId,
      answerHash,
      contextHash,
      traces,
      dataset: dataset.identity
    },
    lifetime: {
      studyId: study.row.id,
      executionAttemptId: execution.id,
      studyHash: payloadHash(JSON.stringify(study.row)),
      executionHash: payloadHash(JSON.stringify(execution)),
      messageId: message.id,
      conversationId: message.conversationId,
      answerHash,
      contextHash,
      traceRefs
    },
    parentIds: [
      ...new Set([
        study.row.attestation_payload_id!,
        ...dataset.parentIds,
        ...traces.flatMap((trace) => [trace.query_payload_id, trace.trace_payload_id])
      ])
    ].sort(),
    assertCurrent
  }
}
export const ManualJudgeReviewLifetimeSchema = z.strictObject({
  studyId: DomainIdSchema,
  executionAttemptId: DomainIdSchema,
  studyHash: Sha256Schema,
  executionHash: Sha256Schema,
  messageId: DomainIdSchema,
  conversationId: DomainIdSchema,
  answerHash: Sha256Schema,
  contextHash: Sha256Schema,
  traceRefs: z.array(DomainIdSchema).min(1).max(100)
})
export function assertManualJudgeReviewLifetime(opened: OpenedRepresentationVault, author: string, raw: unknown): void {
  const proof = ManualJudgeReviewLifetimeSchema.parse(raw),
    study = readRow(opened, proof.studyId)
  if (
    study.author_ref !== author ||
    study.availability !== 'available' ||
    !study.attestation_payload_id ||
    payloadHash(JSON.stringify(study)) !== proof.studyHash
  )
    throw new Error('RESTRICTED')
  assertBindings(opened, bindingsSchema.parse(JSON.parse(study.original_bindings)))
  const execution = executionForStudy(opened, study, proof.executionAttemptId),
    owner = assertEvaluationJobOwner(opened, execution.job_id)
  if (
    execution.confirmation_actor !== author ||
    owner.actor !== author ||
    owner.evalRunId !== execution.run_id ||
    payloadHash(JSON.stringify(execution)) !== proof.executionHash
  )
    throw new Error('RESTRICTED')
  assertReviewMessage(opened, proof.messageId, proof.conversationId, proof.answerHash, proof.contextHash)
  for (const id of proof.traceRefs) {
    const trace = readChatTrace(opened.connection, opened.vaultId, id)
    if (trace.state !== 'available' || trace.retention !== 'persistent') throw new Error('RESTRICTED')
  }
}

/** Main-only historical retention owner. Existing stored study, execution,
 * answer and review owners prove the basis without admitting a new model call
 * or treating a current judge configuration as permission to retain history. */
export async function captureJudgeHumanReviewRetentionOwner(opened: OpenedRepresentationVault, id: string) {
  namespace(opened)
  DomainIdSchema.parse(id)
  const initial = opened.connection.prepare('SELECT * FROM eval_judge_human_reviews WHERE id=?').get(id) as ReviewRow | undefined
  if (!initial) throw new Error('JUDGE_REVIEW_UNAVAILABLE')
  const storage = await loadStudyStorage(opened, initial.study_id),
    { row: study, dataset } = storage
  if (dataset.cases.some((item) => item.availability !== 'available' || !item.data)) throw new Error('JUDGE_STUDY_DATASET_UNAVAILABLE')
  const captureCurrent = () => {
    namespace(opened)
    storage.assertCurrent()
    const row = opened.connection.prepare('SELECT * FROM eval_judge_human_reviews WHERE id=?').get(id) as ReviewRow | undefined
    if (!row || row.study_id !== study.id) throw new Error('JUDGE_REVIEW_UNAVAILABLE')
    const scope = studyScope(study.dataset_version_id, study.id),
      attestation = study.attestation_payload_id && readDerivedPayload(opened.connection, study.attestation_payload_id, scope)
    if (!attestation || attestation.length > 4 * 1024 * 1024 || payloadHash(attestation) !== study.attestation_hash)
      throw new Error('JUDGE_STUDY_UNAVAILABLE')
    const execution = executionForStudy(opened, study, row.execution_attempt_id),
      body = readReviewBody(opened, study, row),
      traceRefs = z.array(DomainIdSchema).min(1).max(100).parse(JSON.parse(execution.trace_refs))
    if (
      row.author_ref !== study.author_ref ||
      execution.confirmation_actor !== row.author_ref ||
      execution.message_id !== body.messageId ||
      execution.answer_hash !== body.answerHash ||
      JSON.stringify(traceRefs) !== JSON.stringify(body.traceRefs)
    )
      throw new Error('JUDGE_REVIEW_ANSWER_CHANGED')
    const access = createKnowledgeAccess(opened.connection, opened.vaultId),
      bindings = [...storage.bindings, ...body.bindings],
      roots = [...new Map(bindings.map(({ proof }) => [key(proof.root), proof.root])).values()].map((root) => {
        const decision = access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } }),
          scope = authorizedPayloadScope(decision)
        if (!scope) throw new Error('JUDGE_REVIEW_RESTRICTED')
        return scope
      }),
      policy = traceRetentionPolicy(opened.connection, opened.vaultId),
      deadlines: number[] = []
    for (const { proof } of bindings)
      for (const purpose of ['evaluation_judge', 'persistence'] as const) {
        const decision = access.authorize({ rootRef: proof.root, purpose, sink: { type: 'local' } })
        if (decision.decision !== 'allowed') throw new Error('JUDGE_REVIEW_RESTRICTED')
        if (decision.retention.expiresAt !== null) deadlines.push(decision.retention.expiresAt)
      }
    for (const ref of traceRefs) {
      const trace = readChatTrace(opened.connection, opened.vaultId, ref)
      if (trace.state !== 'available' || trace.retention !== 'persistent') throw new Error('JUDGE_REVIEW_TRACE_UNAVAILABLE')
      const retention = trace.payload.retention
      if (!tracePinned(opened.connection, ref)) deadlines.push(retention.expiresAt, retention.createdAt + policy.maxAgeDays * 86400000)
      for (const { grant } of retention.roots) if (grant.expiresAt !== null) deadlines.push(grant.expiresAt)
    }
    return {
      rowHash: payloadHash(JSON.stringify(row)),
      studyHash: payloadHash(JSON.stringify(study)),
      parentHash: payloadHash(
        JSON.stringify({
          execution,
          plan: opened.connection.prepare('SELECT * FROM eval_plans WHERE id=?').get(execution.plan_id),
          run: opened.connection.prepare('SELECT id,eval_plan_id,job_id FROM eval_runs WHERE id=?').get(execution.run_id),
          matrix: opened.connection.prepare('SELECT * FROM eval_expected_matrix WHERE id=?').get(execution.matrix_cell_id),
          case: opened.connection.prepare('SELECT * FROM eval_cases WHERE id=?').get(execution.case_id),
          traces: traceRefs.map((id) =>
            opened.connection
              .prepare(
                'SELECT id,query_payload_id,trace_payload_id,original_query_hash,trace_hash,retention,payload_scope_key FROM rag_runs WHERE id=?'
              )
              .get(id)
          )
        })
      ),
      studyId: study.id,
      datasetVersionId: study.dataset_version_id,
      datasetHash: study.dataset_hash,
      executionAttemptId: execution.id,
      runId: execution.run_id,
      planId: execution.plan_id,
      matrixCellId: execution.matrix_cell_id,
      caseId: execution.case_id,
      messageId: body.messageId,
      conversationId: body.conversationId,
      answerHash: body.answerHash,
      contextHash: body.contextHash,
      traceRefs,
      bindings,
      roots,
      validUntil: deadlines.length ? Math.min(...deadlines) : null
    }
  }
  const value = captureCurrent()
  return {
    ...value,
    assertCurrent(): void {
      const current = captureCurrent()
      if (current.rowHash !== value.rowHash || current.studyHash !== value.studyHash || current.parentHash !== value.parentHash)
        throw new Error('JUDGE_REVIEW_CHANGED')
    }
  }
}

/** Bounded, authority-checked history of independent human conclusions. The
 * model's original result stays with its scoring owner. Erased review bodies
 * leave only identity/version tombstones, never a restored score or basis. */
export async function listJudgeHumanReviews(
  opened: OpenedRepresentationVault,
  author: string,
  raw: unknown
): Promise<PageResult<JudgeHumanReviewHistoryItem>> {
  namespace(opened)
  author = actor(author)
  const input = JudgeHumanReviewHistorySchema.parse(raw)
  if (!opened.connection.readonly) enforceJudgeCalibrationLifetime(opened.connection, opened.vaultId)
  const study = await loadStudy(opened, input.studyId)
  if (study.row.author_ref !== author) throw new Error('JUDGE_STUDY_RESTRICTED')
  const execution = executionForStudy(opened, study.row, input.executionAttemptId)
  if (execution.confirmation_actor !== author) throw new Error('JUDGE_REVIEW_RESTRICTED')
  const state = opened.connection
      .prepare(
        `SELECT count(*) n,coalesce(max(version),0) latest,coalesce(sum(availability='available'),0) available,coalesce(sum(basis_payload_id IS NOT NULL),0) retained FROM eval_judge_human_reviews WHERE study_id=? AND execution_attempt_id=? AND author_ref=?`
      )
      .get(study.row.id, execution.id, author) as { n: number; latest: number; available: number; retained: number },
    identity = payloadHash(
      JSON.stringify({
        vaultId: opened.vaultId,
        author,
        studyId: study.row.id,
        datasetHash: study.row.dataset_hash,
        executionId: execution.id,
        answerHash: execution.answer_hash,
        pageSize: input.pageSize,
        state
      })
    )
  let beforeVersion = state.latest + 1
  if (input.cursor) {
    try {
      const cursor = z
        .strictObject({ identity: Sha256Schema, beforeVersion: z.number().int().positive() })
        .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')))
      if (cursor.identity !== identity || cursor.beforeVersion > state.latest) throw new Error()
      beforeVersion = cursor.beforeVersion
    } catch {
      throw new Error('JUDGE_REVIEW_CURSOR_STALE')
    }
  }
  const rows = opened.connection
      .prepare(
        'SELECT * FROM eval_judge_human_reviews WHERE study_id=? AND execution_attempt_id=? AND author_ref=? AND version<? ORDER BY version DESC LIMIT ?'
      )
      .all(study.row.id, execution.id, author, beforeVersion, input.pageSize + 1) as ReviewRow[],
    items: JudgeHumanReviewHistoryItem[] = rows.slice(0, input.pageSize).map((row) => {
      let value: JudgeHumanReviewHistoryItem['value'] = null
      try {
        const body = readReviewBody(opened, study.row, row)
        value = {
          humanScore: row.human_score,
          humanVerdict: row.human_verdict,
          basis: body.basis,
          answerHash: body.answerHash,
          confirmedIndependentReview: body.confirmedIndependentReview
        }
      } catch {
        /* Missing/restricted inputs never restore the retained judgment. */
      }
      return {
        id: row.id,
        studyId: row.study_id,
        executionAttemptId: row.execution_attempt_id,
        version: row.version,
        authorRef: row.author_ref,
        createdAt: row.created_at,
        availability: value ? 'available' : 'restricted',
        value
      }
    })
  study.assertCurrent()
  return freeze({
    items,
    nextCursor:
      rows.length > input.pageSize
        ? Buffer.from(JSON.stringify({ identity, beforeVersion: items.at(-1)!.version })).toString('base64url')
        : null,
    total: { state: 'known', value: state.n, unit: 'reviews' }
  })
}

/** A blind review surface exposes actual answer/originals and frozen human
 * rubric, without the model score. The token binds every submitted judgment to
 * these exact still-authorized inputs; no caller supplies an answer or score ID. */
export async function prepareJudgeHumanReview(
  opened: OpenedRepresentationVault,
  author: string,
  raw: unknown
): Promise<JudgeHumanReviewTarget> {
  namespace(opened)
  author = actor(author)
  const input = JudgeHumanReviewPrepareSchema.parse(raw),
    study = await loadStudyStorage(opened, input.studyId)
  if (study.row.author_ref !== author) throw new Error('JUDGE_STUDY_RESTRICTED')
  const execution = executionForStudy(opened, study.row, input.executionAttemptId)
  if (execution.confirmation_actor !== author) throw new Error('JUDGE_REVIEW_RESTRICTED')
  // A completed answer is historical evidence. Reauthorize its actual storage
  // owners without granting execution or requiring today's generation build.
  const capture = await captureManualJudgeReviewOwner(opened, author, study.row.id, execution.id),
    item = study.dataset.cases.find((item) => item.caseId === execution.case_id)
  if (!item?.data || item.availability !== 'available') throw new Error('JUDGE_REVIEW_CASE_UNAVAILABLE')
  const message = chatStorage(opened.connection).message(execution.message_id!)
  if (!message || payloadHash(message.content) !== execution.answer_hash) throw new Error('JUDGE_REVIEW_ANSWER_CHANGED')
  const conversationId = message.conversationId,
    answerHash = execution.answer_hash!,
    contextHash = payloadHash(message.context ?? '')
  assertReviewMessage(opened, message.id, conversationId, answerHash, contextHash)
  const traceRefs = z.array(DomainIdSchema).min(1).max(100).parse(JSON.parse(execution.trace_refs)),
    roots = new Map(study.bindings.map((binding) => [key(binding.proof.root), binding.proof.root]))
  for (const ref of traceRefs) {
    const trace = readChatTrace(opened.connection, opened.vaultId, ref)
    if (trace.state !== 'available' || trace.retention !== 'persistent') throw new Error('JUDGE_REVIEW_TRACE_UNAVAILABLE')
    for (const entry of trace.payload.retention.roots) roots.set(key(entry.rootRef), entry.rootRef)
  }
  const originals: Awaited<ReturnType<typeof captureOriginal>>[] = [],
    bindings: OriginalRetentionBinding[] = []
  for (const root of roots.values()) {
    const original = await captureOriginal(opened, root)
    originals.push(original)
    bindings.push(originalRetentionBinding(opened, original.proof))
  }
  const citations = z
    .array(
      z.object({
        n: z.number().int().positive(),
        parentType: z.enum(['source', 'note']),
        parentId: z.string(),
        title: z.string(),
        snippet: z.string(),
        locator: z.string().nullable().optional()
      })
    )
    .max(10000)
    .parse(JSON.parse(message.citations ?? '[]')) as Q0JudgeCitation[]
  const references = await readIndependentJudgeReferences(opened, item.data.expectedEvidence, citations, new AbortController().signal)
  const latest = opened.connection
    .prepare('SELECT coalesce(max(version),0) version FROM eval_judge_human_reviews WHERE study_id=? AND execution_attempt_id=?')
    .get(study.row.id, execution.id) as { version: number }
  const assertCurrent = () => {
    namespace(opened)
    study.assertCurrent()
    capture.assertCurrent()
    assertBindings(opened, bindings)
    for (const original of originals) original.assertCurrent()
    references.assertCurrent()
    assertReviewMessage(opened, message.id, conversationId, answerHash, contextHash)
    if (executionForStudy(opened, study.row, execution.id).answer_hash !== answerHash) throw new Error('JUDGE_REVIEW_ANSWER_CHANGED')
  }
  bindReviewClose()
  assertCurrent()
  for (const [token, owner] of reviewTokens)
    if (owner.expiresAt <= Date.now() || (owner.opened.connection === opened.connection && owner.author === author))
      reviewTokens.delete(token)
  if (reviewTokens.size >= 8) throw new Error('JUDGE_REVIEW_RESOURCE_LIMIT')
  const reviewToken = uuidv7(),
    expiresAt = Date.now() + 600000
  reviewTokens.set(reviewToken, {
    opened,
    author,
    study,
    execution,
    messageId: message.id,
    conversationId,
    answerHash,
    contextHash,
    bindings,
    expectedVersion: latest.version,
    expiresAt,
    assertCurrent
  })
  return freeze({
    reviewToken,
    expiresAt,
    studyId: study.row.id,
    executionAttemptId: execution.id,
    caseId: execution.case_id,
    expectedVersion: latest.version,
    answerHash,
    question: item.data.question,
    previousQuestion: item.data.previousQuestion ?? null,
    answer: message.content,
    expectedAnswer: item.data.expectedAnswer,
    rubric: item.data.rubric,
    gold: references.gold,
    references: references.references,
    group: study.summary.calibrationCaseIds.includes(execution.case_id) ? ('calibration' as const) : ('holdout' as const)
  })
}

export function submitJudgeHumanReview(opened: OpenedRepresentationVault, author: string, raw: unknown): JudgeHumanReviewReceipt {
  namespace(opened)
  author = actor(author)
  const input = JudgeHumanReviewSchema.parse(raw),
    requestHash = payloadHash(JSON.stringify({ author, ...input })),
    prior = opened.connection
      .prepare('SELECT * FROM eval_judge_human_reviews WHERE author_ref=? AND idempotency_key=?')
      .get(author, input.idempotencyKey) as ReviewRow | undefined
  if (prior) {
    if (prior.request_hash !== requestHash) throw new Error('JUDGE_REVIEW_IDEMPOTENCY_CONFLICT')
    const study = readRow(opened, prior.study_id)
    readReviewBody(opened, study, prior)
    return freeze(reviewReceipt(prior))
  }
  const owner = reviewTokens.get(input.reviewToken)
  if (
    !owner ||
    owner.opened.connection !== opened.connection ||
    owner.opened.vaultId !== opened.vaultId ||
    owner.author !== author ||
    owner.expiresAt <= Date.now()
  )
    throw new Error('JUDGE_REVIEW_TOKEN_EXPIRED')
  if (input.expectedVersion !== owner.expectedVersion) throw new Error('JUDGE_REVIEW_VERSION_CONFLICT')
  return opened.connection.transaction(() => {
    owner.assertCurrent()
    const current = opened.connection
      .prepare('SELECT coalesce(max(version),0) version FROM eval_judge_human_reviews WHERE study_id=? AND execution_attempt_id=?')
      .get(owner.study.row.id, owner.execution.id) as { version: number }
    if (current.version !== input.expectedVersion) throw new Error('JUDGE_REVIEW_VERSION_CONFLICT')
    const id = uuidv7(),
      scope = reviewScope(owner.study.row.dataset_version_id, id),
      bytes = Buffer.from(
        JSON.stringify(
          reviewBodySchema.parse({
            version: REVIEW_VERSION,
            basis: input.basis,
            bindings: owner.bindings,
            messageId: owner.messageId,
            conversationId: owner.conversationId,
            answerHash: owner.answerHash,
            contextHash: owner.contextHash,
            traceRefs: JSON.parse(owner.execution.trace_refs),
            confirmedIndependentReview: true
          })
        )
      ),
      payloadId = putDerivedPayload(opened.connection, scope, bytes),
      now = Date.now()
    opened.connection
      .prepare(
        `INSERT INTO eval_judge_human_reviews(id,study_id,execution_attempt_id,answer_hash,version,human_score,human_verdict,author_ref,basis_payload_id,basis_hash,payload_scope_key,availability,idempotency_key,request_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'available',?,?,?)`
      )
      .run(
        id,
        owner.study.row.id,
        owner.execution.id,
        owner.answerHash,
        current.version + 1,
        input.humanScore,
        input.humanVerdict,
        author,
        payloadId,
        payloadHash(bytes),
        payloadScopeKey(scope),
        input.idempotencyKey,
        requestHash,
        now
      )
    return freeze(reviewReceipt(opened.connection.prepare('SELECT * FROM eval_judge_human_reviews WHERE id=?').get(id) as ReviewRow))
  })()
}

/** Erasure wins over study/review identity. Metadata survives as a tombstone;
 * regrant cannot restore a deleted attestation or independent review basis. */
export function enforceJudgeCalibrationLifetime(connection: Database.Database, vaultId: string): void {
  const opened = { connection, vaultId }
  for (const row of liveRows<StudyRow>(connection, 'eval_judge_studies')) {
    try {
      assertBindings(opened, bindingsSchema.parse(JSON.parse(row.original_bindings)))
      const version = connection
        .prepare(
          'SELECT v.collection_hash,v.state,d.deleted_at FROM eval_dataset_versions v JOIN eval_datasets d ON d.id=v.dataset_id WHERE v.id=?'
        )
        .get(row.dataset_version_id) as { collection_hash: string; state: string; deleted_at: number | null } | undefined
      if (
        !version ||
        version.deleted_at !== null ||
        version.state !== 'frozen' ||
        version.collection_hash !== row.dataset_hash ||
        !row.attestation_payload_id ||
        !readDerivedPayload(connection, row.attestation_payload_id, studyScope(row.dataset_version_id, row.id))
      )
        throw new Error('JUDGE_STUDY_UNAVAILABLE')
    } catch {
      purgeDerivedScope(connection, studyScope(row.dataset_version_id, row.id))
      connection.prepare("UPDATE eval_judge_studies SET availability='restricted' WHERE id=?").run(row.id)
    }
  }
  for (const row of liveRows<ReviewRow>(connection, 'eval_judge_human_reviews')) {
    const study = connection.prepare('SELECT * FROM eval_judge_studies WHERE id=?').get(row.study_id) as StudyRow | undefined
    if (!study) continue
    try {
      if (study.availability !== 'available') throw new Error('JUDGE_STUDY_UNAVAILABLE')
      executionForStudy(opened, study, row.execution_attempt_id)
      readReviewBody(opened, study, row)
    } catch {
      purgeDerivedScope(connection, reviewScope(study.dataset_version_id, row.id))
      connection.prepare("UPDATE eval_judge_human_reviews SET availability='restricted' WHERE id=?").run(row.id)
    }
  }
  for (const [token, owner] of reviewTokens)
    if (owner.opened.connection === connection) {
      try {
        owner.assertCurrent()
        if (owner.expiresAt <= Date.now()) reviewTokens.delete(token)
      } catch {
        reviewTokens.delete(token)
      }
    }
}
function* liveRows<T extends { id: string }>(
  connection: Database.Database,
  table: 'eval_judge_studies' | 'eval_judge_human_reviews'
): Generator<T> {
  let cursor = ''
  for (;;) {
    const rows = connection
      .prepare(`SELECT * FROM ${table} WHERE availability='available' AND id>? ORDER BY id LIMIT 25`)
      .all(cursor) as T[]
    if (!rows.length) return
    cursor = rows.at(-1)!.id
    yield* rows
  }
}

export async function readJudgeStudy(opened: OpenedRepresentationVault, author: string, id: string): Promise<JudgeStudyReport> {
  namespace(opened)
  author = actor(author)
  if (!opened.connection.readonly) {
    enforceEvaluationScoringRetention(opened.connection, opened.vaultId)
    enforceJudgeCalibrationLifetime(opened.connection, opened.vaultId)
  }
  const owner = await loadStudy(opened, id)
  if (owner.row.author_ref !== author) throw new Error('JUDGE_STUDY_RESTRICTED')
  const observations: JudgeCalibrationObservation[] = [],
    samples: { caseId: string; executionAttemptId: string | null; review: JudgeHumanReviewReceipt | null; modelResultId: string | null }[] =
      [],
    reports = new Map<string, Awaited<ReturnType<typeof readEvaluation>>>()
  for (const caseId of [...owner.summary.calibrationCaseIds, ...owner.summary.holdoutCaseIds]) {
    const first = opened.connection
      .prepare(
        `SELECT e.id FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id JOIN eval_plans p ON p.id=r.eval_plan_id JOIN eval_expected_matrix m ON m.id=e.matrix_cell_id WHERE p.dataset_version_id=? AND p.metric_version=? AND m.case_id=? AND e.status='complete' ORDER BY e.rowid,e.id LIMIT 1`
      )
      .get(owner.row.dataset_version_id, owner.row.metric_version, caseId) as { id: string } | undefined
    if (!first) {
      samples.push({ caseId, executionAttemptId: null, review: null, modelResultId: null })
      continue
    }
    const execution = executionForStudy(opened, owner.row, first.id)
    if (execution.confirmation_actor !== author) throw new Error('JUDGE_REVIEW_RESTRICTED')
    let report = reports.get(execution.plan_id)
    if (!report) {
      report = await readEvaluation(opened, { planId: execution.plan_id })
      reports.set(execution.plan_id, report)
    }
    const model = report.outcomes?.find((item) => 'executionAttemptId' in item && item.executionAttemptId === execution.id),
      review = opened.connection
        .prepare('SELECT * FROM eval_judge_human_reviews WHERE study_id=? AND execution_attempt_id=? ORDER BY version DESC LIMIT 1')
        .get(owner.row.id, execution.id) as ReviewRow | undefined
    let human: ReviewRow | null = null
    if (review && review.author_ref === author) {
      try {
        readReviewBody(opened, owner.row, review)
        human = review
      } catch {
        /* Erased/changed reviews remain unknown, never a restored score. */
      }
    }
    const measured =
      model?.status === 'complete' && model.caseVerdict !== 'unscored' && model.caseVerdict !== 'invalidated' && model.judgeType === 'model'
    observations.push({
      caseId,
      humanScore: human?.human_score ?? null,
      humanVerdict: human?.human_verdict ?? 'unscored',
      modelScore: measured ? model.effectiveScore : null,
      modelVerdict: measured && ['pass', 'fail'].includes(model.caseVerdict) ? (model.caseVerdict as 'pass' | 'fail') : 'unscored',
      formal: execution.result_kind === 'normal_chain_answer' && (!model || model.resultKind === 'normal_chain_answer')
    })
    samples.push({
      caseId,
      executionAttemptId: execution.id,
      review: human ? reviewReceipt(human) : null,
      modelResultId: model && 'resultId' in model ? model.resultId : null
    })
  }
  const assessment = assessJudgeStudy(owner.summary, observations)
  owner.assertCurrent()
  return freeze({ study: owner.summary, assessment, attestation: owner.attestation, samples })
}

/** The first matching study is the fixed admission owner. Later studies or
 * reviews cannot be selected because they yield a higher agreement score. */
export async function captureJudgeStudyAdmission(
  opened: OpenedRepresentationVault,
  author: string,
  input: { datasetVersionId: string; metricVersion: string }
) {
  namespace(opened)
  author = actor(author)
  const configured = captureConfiguredJudge(opened, input.metricVersion),
    row = opened.connection
      .prepare(
        'SELECT id FROM eval_judge_studies WHERE dataset_version_id=? AND metric_version=? AND judge_identity_hash=? ORDER BY rowid LIMIT 1'
      )
      .get(input.datasetVersionId, input.metricVersion, configured.judgeIdentityHash) as { id: string } | undefined
  if (!row) return null
  const owner = await loadStudy(opened, row.id)
  if (owner.row.author_ref !== author) throw new Error('JUDGE_STUDY_RESTRICTED')
  const report = await readJudgeStudy(opened, author, row.id),
    db = opened.connection
  const stamp = () =>
    payloadHash(
      JSON.stringify({
        reviews: db
          .prepare(
            "SELECT count(*) n,max(rowid) seq,sum(availability='available') available,sum(basis_payload_id IS NOT NULL) retained FROM eval_judge_human_reviews WHERE study_id=?"
          )
          .get(row.id),
        scores: db
          .prepare(
            `SELECT count(*) n,max(s.rowid) seq,sum(s.raw_judgment_payload_id IS NOT NULL) retained FROM eval_scoring_attempts s JOIN eval_execution_attempts e ON e.id=s.execution_attempt_id JOIN eval_runs r ON r.id=e.run_id JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.dataset_version_id=? AND p.metric_version=?`
          )
          .get(input.datasetVersionId, input.metricVersion),
        results: db
          .prepare(
            `SELECT count(*) n,max(v.completion_sequence) seq FROM eval_case_results v JOIN eval_runs r ON r.id=v.run_id JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.dataset_version_id=? AND p.metric_version=?`
          )
          .get(input.datasetVersionId, input.metricVersion),
        runs: db
          .prepare(
            "SELECT count(*) n,sum(r.status='invalidated') invalidated,max(r.updated_at) updated FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.dataset_version_id=? AND p.metric_version=?"
          )
          .get(input.datasetVersionId, input.metricVersion)
      })
    )
  const fingerprint = stamp()
  return Object.freeze({
    studyId: row.id,
    assessment: report.assessment,
    assertCurrent() {
      owner.assertCurrent()
      configured.assertCurrent()
      if (!db.readonly) {
        enforceEvaluationScoringRetention(db, opened.vaultId)
        enforceJudgeCalibrationLifetime(db, opened.vaultId)
      }
      if (stamp() !== fingerprint) throw new Error('JUDGE_STUDY_CHANGED')
    }
  })
}
