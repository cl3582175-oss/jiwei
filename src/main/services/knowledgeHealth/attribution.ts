import type Database from 'better-sqlite3'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import type { AttributionResult } from '@shared/knowledgeHealth'
import { SourceRefSchema, DomainIdSchema, Sha256Schema, RetentionGrantSchema } from '@shared/ragCore'
import { canonicalGoldSourceBindings } from '@shared/ragEvidenceGold'
import { AttributionReviewSchema } from '@shared/ragEvaluationAnalysis'
import { getSqlite } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { historyEvidenceDependenciesReadable, messageEvidenceDependencies, graphEvidenceRoots } from '../ai/evidenceDependencies'
import { assertRegisteredKnowledgeConnection } from './vault'
import { assertEvaluationJobOwner } from './evaluationExecution'
import { createKnowledgeAccess } from './access'
import { readFrozenDataset } from './datasets'
import { datasetDependencyRoots } from './datasetDependencies'
import { captureOriginal, originalRetentionBinding, assertOriginalRetentionBinding } from './sourceInput'

const schemaVersion = 'evaluation-attribution-review-v1',
  hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  originalSchema = z.strictObject({
    proof: z.strictObject({
      root: SourceRefSchema,
      sourceEpoch: z.number().int().nonnegative().safe(),
      snapshotHash: Sha256Schema,
      inputHash: Sha256Schema
    }),
    assetIdentity: z.string().nullable()
  }),
  retentionSchema = z.strictObject({
    vaultId: z.string().min(1),
    jobId: DomainIdSchema,
    planId: DomainIdSchema,
    runId: DomainIdSchema,
    executionAttemptId: DomainIdSchema,
    matrixCellId: DomainIdSchema,
    datasetVersionId: DomainIdSchema,
    datasetHash: Sha256Schema,
    caseId: DomainIdSchema,
    resultHash: Sha256Schema,
    caseMetadataHash: Sha256Schema,
    sourceBindingsHash: Sha256Schema,
    messageId: z.string().nullable(),
    answerHash: Sha256Schema.nullable(),
    conversationId: z.string().nullable(),
    messageHash: Sha256Schema.nullable(),
    roots: z.array(z.strictObject({ rootRef: SourceRefSchema, grant: RetentionGrantSchema })).max(20000),
    originals: z.array(originalSchema).max(20000)
  }),
  payloadSchema = z.strictObject({
    schemaVersion: z.literal(schemaVersion),
    reviewId: DomainIdSchema,
    resultId: DomainIdSchema,
    version: z.number().int().positive().safe(),
    actor: z.string().min(1).max(128),
    category: AttributionReviewSchema.shape.category,
    note: z.string().max(8000),
    auditId: DomainIdSchema,
    retention: retentionSchema
  })
interface Target {
  id: string
  run_id: string
  execution_attempt_id: string
  matrix_cell_id: string
  eval_plan_id: string
  job_id: string
  dataset_version_id: string
  dataset_hash: string
  confirmation_actor: string
  case_id: string
  source_bindings: string
  message_id: string | null
  answer_hash: string | null
  evaluation_mode: string
}
interface Review {
  id: string
  result_id: string
  version: number
  category: AttributionResult['category']
  actor: string
  note_payload_id: string | null
  note_hash: string
  payload_scope_key: string
  audit_id: string
  created_at: number
}
const scope = (id: string) => ({ ownerType: 'run' as const, ownerId: id, lifecycle: schemaVersion })
function namespace(opened: OpenedRepresentationVault): void {
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
}
function target(opened: OpenedRepresentationVault, actor: string, resultId: string): Target {
  namespace(opened)
  DomainIdSchema.parse(resultId)
  const row = opened.connection
    .prepare(
      `SELECT v.id,v.run_id,v.execution_attempt_id,v.matrix_cell_id,r.eval_plan_id,r.job_id,
    p.dataset_version_id,p.dataset_hash,p.confirmation_actor,p.evaluation_mode,m.case_id,m.source_bindings,e.message_id,e.answer_hash
    FROM eval_case_results v JOIN eval_execution_attempts e ON e.id=v.execution_attempt_id AND e.run_id=v.run_id AND e.matrix_cell_id=v.matrix_cell_id
    JOIN eval_runs r ON r.id=v.run_id JOIN eval_plans p ON p.id=r.eval_plan_id JOIN eval_expected_matrix m ON m.id=v.matrix_cell_id AND m.plan_id=p.id
    WHERE v.id=? AND v.attribution_of IS NULL`
    )
    .get(resultId) as Target | undefined
  if (!row || !row.job_id) throw new Error('NOT_FOUND')
  if (row.confirmation_actor !== actor) throw new Error('RESTRICTED')
  const owner = assertEvaluationJobOwner(opened, row.job_id)
  if (owner.actor !== actor || owner.evalPlanId !== row.eval_plan_id || owner.evalRunId !== row.run_id) throw new Error('RESTRICTED')
  return row
}
function message(opened: OpenedRepresentationVault, id: string | null) {
  return id
    ? (opened.connection
        .prepare(
          `SELECT m.id,m.role,m.status,m.content,m.context,m.conversation_id,c.incognito,c.deleted_at
    FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=?`
        )
        .get(id) as
        | {
            id: string
            role: string
            status: string
            content: string
            context: string | null
            conversation_id: string
            incognito: number
            deleted_at: number | null
          }
        | undefined)
    : undefined
}
function messageIdentity(opened: OpenedRepresentationVault, row: Target) {
  const m = message(opened, row.message_id)
  if (row.evaluation_mode === 'answer' && (!m || !row.answer_hash)) throw new Error('STALE_INPUT')
  if (
    m &&
    (m.role !== 'assistant' ||
      m.status !== 'done' ||
      m.incognito ||
      m.deleted_at !== null ||
      payloadHash(m.content) !== row.answer_hash ||
      !historyEvidenceDependenciesReadable(m.context, m.conversation_id, opened.connection))
  )
    throw new Error('RESTRICTED')
  return m
}
async function captureTarget(opened: OpenedRepresentationVault, actor: string, resultId: string) {
  const row = target(opened, actor, resultId),
    dataset = await readFrozenDataset(opened, { versionId: row.dataset_version_id }),
    item = dataset.cases.find((item) => item.caseId === row.case_id),
    m = messageIdentity(opened, row)
  if (dataset.versionHash !== row.dataset_hash || !item?.data || item.availability !== 'available') throw new Error('RESTRICTED')
  if (JSON.stringify(canonicalGoldSourceBindings(item.data.expectedEvidence)) !== row.source_bindings) throw new Error('STALE_INPUT')
  const graph = m ? messageEvidenceDependencies(m.context, m.id, opened.connection) : null,
    roots = [
      ...new Map(
        [
          ...datasetDependencyRoots(
            opened.vaultId,
            opened.connection.prepare('SELECT scope FROM eval_cases WHERE version_id=? ORDER BY id').all(dataset.versionId) as {
              scope: string
            }[],
            opened.connection
              .prepare('SELECT root_type,root_id FROM eval_evidence_atoms WHERE dataset_version_id=? ORDER BY id')
              .all(dataset.versionId) as { root_type: string; root_id: string }[]
          ),
          ...(graph ? graphEvidenceRoots(graph).map((root) => SourceRefSchema.parse(root)) : [])
        ].map((root) => [JSON.stringify(root), root])
      ).values()
    ],
    access = createKnowledgeAccess(opened.connection, opened.vaultId),
    grants = roots.map((rootRef) => {
      const grant = access.authorize({
        rootRef,
        purpose: 'persistence',
        sink: { type: 'local' },
        conversationId: m?.conversation_id ?? null
      })
      if (grant.decision !== 'allowed' || grant.retention.class !== 'source' || grant.retention.bodyStorage !== 'persistent')
        throw new Error('RESTRICTED')
      return { rootRef, grant: grant.retention }
    }),
    originals: Awaited<ReturnType<typeof captureOriginal>>[] = []
  for (const root of roots) originals.push(await captureOriginal(opened, root))
  const descriptor = retentionSchema.parse({
    vaultId: opened.vaultId,
    jobId: row.job_id,
    planId: row.eval_plan_id,
    runId: row.run_id,
    executionAttemptId: row.execution_attempt_id,
    matrixCellId: row.matrix_cell_id,
    datasetVersionId: dataset.versionId,
    datasetHash: dataset.versionHash,
    caseId: row.case_id,
    resultHash: hash(opened.connection.prepare('SELECT * FROM eval_case_results WHERE id=?').get(resultId)),
    caseMetadataHash: hash(opened.connection.prepare('SELECT * FROM eval_cases WHERE id=?').get(row.case_id)),
    sourceBindingsHash: payloadHash(row.source_bindings),
    messageId: row.message_id,
    answerHash: row.answer_hash,
    conversationId: m?.conversation_id ?? null,
    messageHash: m ? hash(m) : null,
    roots: grants,
    originals: originals.map((original) => originalRetentionBinding(opened, original.proof))
  })
  const assertCurrent = () => {
    namespace(opened)
    dataset.assertCurrent()
    if (
      hash(target(opened, actor, resultId)) !== hash(row) ||
      hash(opened.connection.prepare('SELECT * FROM eval_case_results WHERE id=?').get(resultId)) !== descriptor.resultHash
    )
      throw new Error('STALE_INPUT')
    const current = messageIdentity(opened, row)
    if ((current ? hash(current) : null) !== descriptor.messageHash) throw new Error('STALE_INPUT')
    for (const original of originals) original.assertCurrent()
    assertRetention(opened, descriptor, actor, resultId)
  }
  assertCurrent()
  return { descriptor, assertCurrent }
}
function assertRetention(
  opened: OpenedRepresentationVault,
  retention: z.infer<typeof retentionSchema>,
  actor: string,
  resultId: string
): void {
  namespace(opened)
  const row = target(opened, actor, resultId)
  if (
    retention.vaultId !== opened.vaultId ||
    retention.jobId !== row.job_id ||
    retention.planId !== row.eval_plan_id ||
    retention.runId !== row.run_id ||
    retention.executionAttemptId !== row.execution_attempt_id ||
    retention.matrixCellId !== row.matrix_cell_id ||
    retention.datasetVersionId !== row.dataset_version_id ||
    retention.datasetHash !== row.dataset_hash ||
    retention.caseId !== row.case_id ||
    retention.sourceBindingsHash !== payloadHash(row.source_bindings) ||
    retention.messageId !== row.message_id ||
    retention.answerHash !== row.answer_hash ||
    hash(opened.connection.prepare('SELECT * FROM eval_case_results WHERE id=?').get(resultId)) !== retention.resultHash
  )
    throw new Error('STALE_INPUT')
  const caseRow = opened.connection
    .prepare('SELECT * FROM eval_cases WHERE id=? AND version_id=?')
    .get(row.case_id, row.dataset_version_id) as { availability: string } | undefined
  if (!caseRow || caseRow.availability !== 'available' || hash(caseRow) !== retention.caseMetadataHash) throw new Error('RESTRICTED')
  const m = messageIdentity(opened, row)
  if ((m ? hash(m) : null) !== retention.messageHash || (m?.conversation_id ?? null) !== retention.conversationId)
    throw new Error('RESTRICTED')
  const access = createKnowledgeAccess(opened.connection, opened.vaultId)
  for (const item of retention.roots) {
    const grant = access.authorize({
      rootRef: item.rootRef,
      purpose: 'persistence',
      sink: { type: 'local' },
      conversationId: retention.conversationId
    })
    // A restore or an unrelated turn advances the global policy epoch. Recheck
    // the actual current terms; the old epoch is an observation, never a grant.
    if (
      grant.decision !== 'allowed' ||
      grant.retention.class !== item.grant.class ||
      grant.retention.grantRef !== item.grant.grantRef ||
      grant.retention.bodyStorage !== item.grant.bodyStorage ||
      grant.retention.expiresAt !== item.grant.expiresAt
    )
      throw new Error('RESTRICTED')
  }
  for (const original of retention.originals) assertOriginalRetentionBinding(opened, original)
}
function payload(opened: OpenedRepresentationVault, row: Review) {
  if (!row.note_payload_id || row.payload_scope_key !== payloadScopeKey(scope(row.id))) throw new Error('NO_PAYLOAD')
  const bytes = readDerivedPayload(opened.connection, row.note_payload_id, scope(row.id))
  if (!bytes || payloadHash(bytes) !== row.note_hash) throw new Error('NO_PAYLOAD')
  const value = payloadSchema.parse(JSON.parse(bytes.toString()))
  if (
    value.reviewId !== row.id ||
    value.resultId !== row.result_id ||
    value.version !== row.version ||
    value.actor !== row.actor ||
    value.category !== row.category ||
    value.auditId !== row.audit_id
  )
    throw new Error('NO_PAYLOAD')
  assertRetention(opened, value.retention, row.actor, row.result_id)
  return value
}

/** Main-only destruction preflight. Existing note/target/source authority owns
 * the check; only immutable metadata and dependency identities leave it. */
export function captureAttributionRetentionOwner(opened: OpenedRepresentationVault, id: string) {
  namespace(opened)
  DomainIdSchema.parse(id)
  const row = opened.connection.prepare('SELECT * FROM eval_attribution_reviews WHERE id=?').get(id) as Review | undefined
  if (!row) throw new Error('NO_PAYLOAD')
  const value = payload(opened, row),
    rowHash = payloadHash(JSON.stringify(row)),
    deadlines = value.retention.roots.flatMap(({ grant }) => (grant.expiresAt === null ? [] : [grant.expiresAt]))
  return {
    rowHash,
    retention: value.retention,
    validUntil: deadlines.length ? Math.min(...deadlines) : null,
    assertCurrent(): void {
      const current = captureAttributionRetentionOwner(opened, id)
      if (current.rowHash !== rowHash) throw new Error('STALE_INPUT')
    }
  }
}
/** A human note has its own local source-bound lifetime. Loss erases only its
 * scoped body; immutable review/version/audit facts survive and never revive. */
export function enforceAttributionReviewLifetime(connection: Database.Database, vaultId: string): void {
  namespace({ connection, vaultId })
  if (!connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='eval_attribution_reviews'").get()) return
  const rows = connection.prepare('SELECT * FROM eval_attribution_reviews WHERE note_payload_id IS NOT NULL').all() as Review[]
  for (const row of rows) {
    try {
      payload({ connection, vaultId }, row)
    } catch {
      purgeDerivedScope(connection, scope(row.id))
    }
  }
}
export async function reviewEvaluationAttribution(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown
): Promise<AttributionResult> {
  const input = AttributionReviewSchema.parse(raw)
  z.string()
    .min(1)
    .max(128)
    .refine((value) => !!value.trim())
    .parse(actor)
  namespace(opened)
  if (opened.connection.inTransaction) throw new Error('INVALID_INPUT')
  enforceAttributionReviewLifetime(opened.connection, opened.vaultId)
  const capture = await captureTarget(opened, actor, input.resultId)
  return opened.connection.transaction(() => {
    capture.assertCurrent()
    const previous = opened.connection
      .prepare('SELECT max(version) n FROM eval_attribution_reviews WHERE result_id=?')
      .get(input.resultId) as { n: number | null }
    if ((previous.n ?? 0) !== input.expectedVersion) throw new Error('DRAFT_CONFLICT')
    const id = uuidv7(),
      auditId = uuidv7(),
      version = input.expectedVersion + 1,
      now = Date.now(),
      bytes = Buffer.from(
        JSON.stringify(
          payloadSchema.parse({
            schemaVersion,
            reviewId: id,
            resultId: input.resultId,
            version,
            actor,
            category: input.category,
            note: input.note,
            auditId,
            retention: capture.descriptor
          })
        )
      ),
      noteId = putDerivedPayload(opened.connection, scope(id), bytes, now)
    opened.connection
      .prepare(
        `INSERT INTO safe_audit_payloads(id,schema_version,action,result,count,safe_ref,created_at) VALUES(?,?,'review_attribution','complete',1,?,?)`
      )
      .run(auditId, schemaVersion, JSON.stringify({ reviewId: id, resultId: input.resultId, version }), now)
    opened.connection
      .prepare(
        `INSERT INTO eval_attribution_reviews(id,result_id,version,category,actor,note_payload_id,note_hash,payload_scope_key,audit_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`
      )
      .run(id, input.resultId, version, input.category, actor, noteId, payloadHash(bytes), payloadScopeKey(scope(id)), auditId, now)
    capture.assertCurrent()
    return { resultId: input.resultId, category: input.category, note: input.note, version, author: 'human' as const, auditId }
  })()
}
export async function readEvaluationAttribution(opened: OpenedRepresentationVault, actor: string, resultId: string) {
  target(opened, actor, resultId)
  enforceAttributionReviewLifetime(opened.connection, opened.vaultId)
  const row = opened.connection
    .prepare('SELECT * FROM eval_attribution_reviews WHERE result_id=? ORDER BY version DESC LIMIT 1')
    .get(resultId) as Review | undefined
  if (!row) return freeze({ state: 'none' as const, version: 0, review: null })
  if (!row.note_payload_id) return freeze({ state: 'unavailable' as const, version: row.version, review: null })
  try {
    const capture = await captureTarget(opened, actor, resultId),
      value = payload(opened, row)
    capture.assertCurrent()
    return freeze({
      state: 'available' as const,
      version: row.version,
      review: { resultId, category: row.category, note: value.note, version: row.version, author: 'human' as const, auditId: row.audit_id }
    })
  } catch {
    if (getSqlite() !== opened.connection || !opened.connection.open) throw new Error('WRONG_VAULT')
    purgeDerivedScope(opened.connection, scope(row.id))
    return freeze({ state: 'unavailable' as const, version: row.version, review: null })
  }
}

/** The same source/queue/message authority as a real review, without cleanup,
 * a new review or a changed expectedVersion. Latest-version CAS stays at save. */
export async function captureManualAttributionOwner(opened: OpenedRepresentationVault, actor: string, runId: string, resultId: string) {
  const row = target(opened, actor, resultId)
  if (row.run_id !== runId) throw new Error('RESTRICTED')
  const capture = await captureTarget(opened, actor, resultId)
  capture.assertCurrent()
  return {
    identity: capture.descriptor,
    datasetVersionId: row.dataset_version_id,
    lifetime: { resultId, retention: capture.descriptor },
    parentIds: [] as string[],
    assertCurrent: capture.assertCurrent
  }
}
export const ManualAttributionLifetimeSchema = z.strictObject({ resultId: DomainIdSchema, retention: retentionSchema })
export function assertManualAttributionLifetime(opened: OpenedRepresentationVault, actor: string, raw: unknown): void {
  const proof = ManualAttributionLifetimeSchema.parse(raw),
    epoch = createKnowledgeAccess(opened.connection, opened.vaultId).policyStamp().epoch
  // The current owner still freshly authorizes every source. Only the global
  // observation stamp is renewed; source/ref/storage/lifetime facts stay exact.
  assertRetention(
    opened,
    { ...proof.retention, roots: proof.retention.roots.map((item) => ({ ...item, grant: { ...item.grant, policyEpoch: epoch } })) },
    actor,
    proof.resultId
  )
}
