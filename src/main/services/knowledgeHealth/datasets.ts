import type Database from 'better-sqlite3'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import type {
  FeedbackEvaluationDraft,
  FeedbackEvaluationDraftView,
  DatasetSummary,
  DraftDataset,
  FrozenDataset,
  DatasetDetail,
  DatasetCaseDraft,
  DatasetConfirmation,
  PageResult
} from '@shared/knowledgeHealth'
import { healthInputs, DatasetCaseDraftSchema, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { DomainIdSchema, LegacyIdSchema, Sha256Schema, SourceRefSchema, sameSource } from '@shared/ragCore'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { authorizeFeedbackReferences, feedbackMessageOwner, readAnswerFeedback } from './feedback'
import { readAnswerEvidence } from './answerEvidence'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess } from './access'
import { canonicalGoldBindingReferences } from '@shared/ragEvidenceGold'
import { validateGoldEvidenceBindings, readGoldEvidence } from './goldEvidence'
import { datasetDependencyRoots } from './datasetDependencies'
import { captureOriginal, originalRetentionBinding } from './sourceInput'
import {
  DATASET_CASE_ENCODING,
  datasetCaseScope,
  datasetGoldScope,
  datasetCollectionHash,
  datasetCaseRoots,
  writeDatasetCases,
  type DatasetCaseRow,
  type DatasetGoldRow
} from './datasetEncoding'

import {
  fullDatasetIn,
  readFrozenDatasetIn,
  datasetVersionIn,
  provenanceOf,
  caseRows,
  caseAtoms,
  authorizeDatasetCaseIn,
  type VersionRow,
  type DatasetReadRuntime
} from './datasetRead'

const VERSION = 'feedback-evaluation-draft-v1'
const originSchema = z.strictObject({
  version: z.literal(VERSION),
  vaultId: LegacyIdSchema,
  messageId: LegacyIdSchema,
  feedbackId: DomainIdSchema,
  caseId: DomainIdSchema,
  authorRef: LegacyIdSchema,
  requestHash: Sha256Schema,
  evidenceRefs: z.array(DomainIdSchema).min(1).max(50),
  annotationStatus: z.literal('user_draft'),
  confirmation: z.literal('pending')
})
type Origin = z.infer<typeof originSchema>
type Row = {
  dataset_id: string
  dataset_deleted_at: number | null
  version_id: string
  version: number
  collection_hash: string
  state: string
  frozen_at: number | null
  annotation_provenance: string
  id: string
  payload_scope_key: string | null
  question_payload_id: string | null
  expected_answer_payload_id: string | null
  scope: string
  status: string
  availability: string
}
const scope = (versionId: string): PayloadScope => ({ ownerType: 'dataset_version', ownerId: versionId, lifecycle: VERSION })
const select = `SELECT v.dataset_id,d.deleted_at dataset_deleted_at,v.id version_id,v.version,v.collection_hash,v.state,v.frozen_at,
  v.annotation_provenance,c.* FROM eval_dataset_versions v JOIN eval_datasets d ON d.id=v.dataset_id
  JOIN eval_cases c ON c.version_id=v.id WHERE 1=1`
const provenance = (row: Row): Origin => originSchema.parse(JSON.parse(row.annotation_provenance))
const contentHash = (value: { question: string; expectedAnswer: string; evidenceRefs: string[]; scope: unknown }) =>
  payloadHash(JSON.stringify({ version: VERSION, ...value }))

/** Draft text is supplied by the user. Feedback, model answers and source text
 * are not copied into a case, and candidate references are not original gold. */
function authority(connection: Database.Database, input: HealthInput<'feedbackEvaluationDraft'>, refs: string[], settled = false) {
  const message = feedbackMessageOwner(connection, input.messageId, settled),
    report = readAnswerFeedback(connection, input.vaultId, input.messageId).find((item) => item.feedbackId === input.feedbackId)
  if (!report) throw new Error('NOT_FOUND')
  if (report.state !== 'available' || report.persistence !== 'local') throw new Error('RESTRICTED')
  if (readAnswerEvidence(connection, input.vaultId, input.messageId).state === 'restricted') throw new Error('RESTRICTED')
  const authorization = authorizeFeedbackReferences(connection, input.vaultId, message, refs)
  if (!authorization.persistent) throw new Error('RESTRICTED')
  return { report, roots: authorization.roots }
}

function rowsFor(connection: Database.Database, input: HealthInput<'feedbackEvaluationDraft'>): Row[] {
  return connection
    .prepare(
      select +
        ` AND d.deleted_at IS NULL AND json_extract(CASE WHEN json_valid(v.annotation_provenance) THEN v.annotation_provenance ELSE '{}' END,'$.version')=?
      AND json_extract(v.annotation_provenance,'$.vaultId')=? AND json_extract(v.annotation_provenance,'$.messageId')=?
      AND json_extract(v.annotation_provenance,'$.feedbackId')=? ORDER BY v.version DESC,v.created_at DESC,v.id DESC`
    )
    .all(VERSION, input.vaultId, input.messageId, input.feedbackId) as Row[]
}

function readRow(connection: Database.Database, input: HealthInput<'feedbackEvaluationDraft'>, row: Row): FeedbackEvaluationDraft {
  const origin = provenance(row)
  if (
    origin.vaultId !== input.vaultId ||
    origin.messageId !== input.messageId ||
    origin.feedbackId !== input.feedbackId ||
    origin.caseId !== row.id ||
    row.state !== 'draft' ||
    row.frozen_at !== null ||
    row.status !== 'user_draft' ||
    row.availability !== 'available' ||
    row.payload_scope_key !== payloadScopeKey(scope(row.version_id))
  )
    throw new Error('STALE_INPUT')
  const authorized = authority(connection, input, origin.evidenceRefs),
    roots = z.array(SourceRefSchema).max(200).parse(JSON.parse(row.scope))
  if (JSON.stringify(roots) !== JSON.stringify(authorized.roots)) throw new Error('RESTRICTED')
  const text = (id: string | null) => {
    if (!id) throw new Error('NO_PAYLOAD')
    const bytes = readDerivedPayload(connection, id, scope(row.version_id))
    if (!bytes) throw new Error('NO_PAYLOAD')
    return z
      .string()
      .max(8000)
      .parse(JSON.parse(bytes.toString('utf8')))
  }
  const question = text(row.question_payload_id),
    expectedAnswer = text(row.expected_answer_payload_id)
  if (contentHash({ question, expectedAnswer, evidenceRefs: origin.evidenceRefs, scope: roots }) !== row.collection_hash)
    throw new Error('NO_PAYLOAD')
  authority(connection, input, origin.evidenceRefs)
  return {
    datasetId: row.dataset_id,
    versionId: row.version_id,
    caseId: row.id,
    feedbackId: origin.feedbackId,
    version: row.version,
    state: 'draft',
    annotationProvenance: 'user_draft',
    confirmation: 'pending',
    question,
    expectedAnswer,
    evidenceRefs: origin.evidenceRefs,
    scope: roots,
    contentHash: row.collection_hash
  }
}

export function readFeedbackEvaluationDraft(
  connection: Database.Database,
  vaultId: string,
  raw: HealthInput<'feedbackEvaluationDraft'>
): FeedbackEvaluationDraftView {
  const input = healthInputs.feedbackEvaluationDraft.parse(raw)
  if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  return connection.transaction((): FeedbackEvaluationDraftView => {
    try {
      authority(connection, input, [])
      const row = rowsFor(connection, input)[0]
      return row ? { state: 'available', draft: readRow(connection, input, row) } : { state: 'none', draft: null }
    } catch (error) {
      if (error instanceof Error && ['NOT_FOUND', 'RESTRICTED'].includes(error.message)) return { state: 'restricted', draft: null }
      return { state: 'unavailable', draft: null }
    }
  })()
}

/** Exact seed of a feedback editor, not whichever version is latest later. */
export function captureManualFeedbackCaseSeed(
  connection: Database.Database,
  vaultId: string,
  input: { messageId: string; feedbackId: string; versionId: string; contentHash: string }
) {
  const request = { vaultId, messageId: input.messageId, feedbackId: input.feedbackId },
    read = () => {
      const rows = rowsFor(connection, request)
      if (rows.length > 10000) throw new Error('RESOURCE_LIMIT')
      const row = rows.find((row) => row.version_id === input.versionId)
      if (!row) throw new Error('NOT_FOUND')
      const value = readRow(connection, request, row)
      if (value.contentHash !== input.contentHash) throw new Error('RESTRICTED')
      return { row, value }
    },
    initial = read(),
    fingerprint = payloadHash(JSON.stringify(initial.row)),
    assertCurrent = () => {
      if (payloadHash(JSON.stringify(read().row)) !== fingerprint) throw new Error('STALE_INPUT')
    }
  assertCurrent()
  return {
    identity: { versionId: initial.value.versionId, contentHash: initial.value.contentHash, feedbackId: input.feedbackId },
    parentIds: [initial.row.question_payload_id!, initial.row.expected_answer_payload_id!],
    assertCurrent
  }
}

export function saveFeedbackEvaluationDraft(
  connection: Database.Database,
  vaultId: string,
  author: string,
  raw: HealthInput<'saveFeedbackEvaluationDraft'>
): { value: FeedbackEvaluationDraftView; changed: boolean } {
  const input = healthInputs.saveFeedbackEvaluationDraft.parse(raw)
  if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  if (!author) throw new Error('RESTRICTED')
  return connection
    .transaction(() => {
      const refs = [...new Set(input.evidenceRefs)].sort(),
        authorized = authority(connection, input, refs, true),
        requestHash = payloadHash(
          JSON.stringify({
            messageId: input.messageId,
            feedbackId: input.feedbackId,
            author,
            question: input.question,
            expectedAnswer: input.expectedAnswer,
            evidenceRefs: refs
          })
        ),
        previous = rowsFor(connection, input),
        repeated = previous.find((row) => provenance(row).requestHash === requestHash)
      if (repeated) return { value: { state: 'available' as const, draft: readRow(connection, input, repeated) }, changed: false }
      const datasetId = previous[0]?.dataset_id ?? uuidv7(),
        versionId = uuidv7(),
        caseId = uuidv7(),
        now = Date.now(),
        version = previous.length
          ? (connection.prepare('SELECT max(version) n FROM eval_dataset_versions WHERE dataset_id=?').get(datasetId) as { n: number }).n +
            1
          : 1,
        origin: Origin = {
          version: VERSION,
          vaultId,
          messageId: input.messageId,
          feedbackId: input.feedbackId,
          caseId,
          authorRef: author,
          requestHash,
          evidenceRefs: refs,
          annotationStatus: 'user_draft',
          confirmation: 'pending'
        },
        hash = contentHash({ question: input.question, expectedAnswer: input.expectedAnswer, evidenceRefs: refs, scope: authorized.roots })
      if (!previous.length)
        connection
          .prepare('INSERT INTO eval_datasets(id,name,created_at,updated_at,updated_by) VALUES(?,?,?,?,?)')
          .run(datasetId, 'Answer feedback', now, now, author)
      connection
        .prepare(
          `INSERT INTO eval_dataset_versions(id,dataset_id,version,collection_hash,state,frozen_at,annotation_provenance,created_at)
      VALUES(?,?,?,?,'draft',NULL,?,?)`
        )
        .run(versionId, datasetId, version, hash, JSON.stringify(origin), now)
      const owner = scope(versionId),
        questionId = putDerivedPayload(connection, owner, Buffer.from(JSON.stringify(input.question)), now),
        expectedId = putDerivedPayload(connection, owner, Buffer.from(JSON.stringify(input.expectedAnswer)), now)
      connection
        .prepare(
          `INSERT INTO eval_cases(id,payload_scope_key,version_id,question_payload_id,scenario,format,scope,
      expected_atom_refs,expected_answer_payload_id,must_pass,author,status,availability,created_at)
      VALUES(?,?,?,?,?,?,?,'[]',?,0,?,'user_draft','available',?)`
        )
        .run(
          caseId,
          payloadScopeKey(owner),
          versionId,
          questionId,
          authorized.report.type,
          'unknown',
          JSON.stringify(authorized.roots),
          expectedId,
          author,
          now
        )
      // Reauthorize after all writes; triggers or a nested owner mutation cannot
      // leave draft bytes behind if any grant changed during this transaction.
      authority(connection, input, refs, true)
      const row = rowsFor(connection, input).find((item) => item.version_id === versionId)
      if (!row) throw new Error('STALE_INPUT')
      return { value: { state: 'available' as const, draft: readRow(connection, input, row) }, changed: true }
    })
    .immediate()
}

/** Existing lifecycle notifications own erasure. Only this producer's known
 * draft scopes are touched; frozen/foreign dataset encodings are left alone. */
export function enforceFeedbackEvaluationDraftLifetime(connection: Database.Database, vaultId: string): void {
  enforceDatasetLifetime(connection, vaultId)
  const rows = connection
    .prepare(
      select +
        ` AND v.state='draft' AND v.frozen_at IS NULL AND c.availability='available'
    AND json_extract(CASE WHEN json_valid(v.annotation_provenance) THEN v.annotation_provenance ELSE '{}' END,'$.version')=?`
    )
    .all(VERSION) as Row[]
  for (const row of rows) {
    const parsed = originSchema.safeParse(JSON.parse(row.annotation_provenance))
    if (!parsed.success || parsed.data.vaultId !== vaultId) continue
    const origin = parsed.data
    try {
      if (row.dataset_deleted_at !== null) throw new Error('NOT_FOUND')
      authority(connection, origin, origin.evidenceRefs)
    } catch (error) {
      if (!(error instanceof Error) || !['NOT_FOUND', 'RESTRICTED'].includes(error.message)) throw error
      purgeDerivedScope(connection, scope(row.version_id))
      connection.prepare("UPDATE eval_cases SET availability='restricted' WHERE id=? AND version_id=?").run(row.id, row.version_id)
    }
  }
}

function datasetReadRuntime(opened: OpenedRepresentationVault): DatasetReadRuntime {
  return {
    ...opened,
    assertNamespace: () => assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId),
    createAccess: () => createKnowledgeAccess(opened.connection, opened.vaultId),
    readLegacyCase(version, row) {
      if (row.payload_scope_key === payloadScopeKey(scope(row.version_id))) {
        const origin = originSchema.parse(JSON.parse(version.annotation_provenance))
        const result = readFeedbackEvaluationDraft(opened.connection, opened.vaultId, {
          vaultId: opened.vaultId,
          messageId: origin.messageId,
          feedbackId: origin.feedbackId
        })
        if (result.state !== 'available') throw new Error('RESTRICTED')
        const draft = result.draft
        const value = DatasetCaseDraftSchema.parse({
          id: row.id,
          question: draft.question,
          expectedAnswer: draft.expectedAnswer,
          scenario: row.scenario,
          format: row.format,
          scope: draft.scope,
          mustPass: false,
          authorRef: row.author,
          annotationStatus: 'user_draft',
          expectedEvidence: [],
          requiresEvidence: true,
          pendingEvidence: draft.evidenceRefs.map((ref) => ({ sourceKey: 'feedback-candidate', fact: '', reference: ref })),
          rubric: { version: 'pending-human-rubric', criteria: [] }
        })
        return value
      }
      return null
    }
  }
}
function datasetVersion(opened: OpenedRepresentationVault, versionId: string): VersionRow {
  return datasetVersionIn(datasetReadRuntime(opened), versionId)
}
function authorizeDatasetCase(opened: OpenedRepresentationVault, row: DatasetCaseRow, atoms: DatasetGoldRow[]): void {
  authorizeDatasetCaseIn(datasetReadRuntime(opened), row, atoms)
}
function fullDataset(opened: OpenedRepresentationVault, versionId: string) {
  return fullDatasetIn(datasetReadRuntime(opened), versionId)
}
function datasetOwner(opened: OpenedRepresentationVault, requested = opened.vaultId) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (requested !== opened.vaultId) throw new Error('WRONG_VAULT')
  return createKnowledgeAccess(opened.connection, opened.vaultId)
}
function latestDatasetVersion(db: Database.Database, datasetId: string): VersionRow | undefined {
  return db
    .prepare(
      `SELECT v.*,d.name FROM eval_dataset_versions v JOIN eval_datasets d ON d.id=v.dataset_id WHERE v.dataset_id=? AND d.deleted_at IS NULL ORDER BY v.version DESC LIMIT 1`
    )
    .get(datasetId) as VersionRow | undefined
}
function summaryOf(db: Database.Database, row: VersionRow): DatasetSummary {
  const count = (db.prepare('SELECT count(*) n FROM eval_cases WHERE version_id=?').get(row.id) as { n: number }).n
  return {
    datasetId: row.dataset_id,
    versionId: row.id,
    name: row.name,
    version: row.version,
    state: row.state,
    caseCount: count,
    contentHash: row.collection_hash,
    annotationProvenance: provenanceOf(row)
  }
}
function cursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}
function parseCursor(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString())
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    /* no authority in cursors */
  }
  throw new Error('INVALID_INPUT')
}
export function listDatasetVersions(opened: OpenedRepresentationVault, raw: HealthInput<'listDatasets'>): PageResult<DatasetSummary> {
  const input = healthInputs.listDatasets.parse(raw)
  datasetOwner(opened, input.vaultId)
  const page = input.cursor ? parseCursor(input.cursor) : null
  if (page && (page.kind !== 'dataset-list-v1' || page.vaultId !== opened.vaultId || typeof page.lastId !== 'string'))
    throw new Error('INVALID_INPUT')
  const rows = opened.connection
    .prepare(
      `SELECT v.*,d.name FROM eval_datasets d JOIN eval_dataset_versions v ON v.dataset_id=d.id AND v.version=(SELECT max(x.version) FROM eval_dataset_versions x WHERE x.dataset_id=d.id) WHERE d.deleted_at IS NULL AND d.id>? ORDER BY d.id LIMIT ?`
    )
    .all(page?.lastId ?? '', input.pageSize + 1) as VersionRow[]
  const total = (opened.connection.prepare('SELECT count(*) n FROM eval_datasets WHERE deleted_at IS NULL').get() as { n: number }).n
  const selected = rows.slice(0, input.pageSize)
  return {
    items: selected.map((row) => summaryOf(opened.connection, row)),
    nextCursor:
      rows.length > input.pageSize
        ? cursor({ kind: 'dataset-list-v1', vaultId: opened.vaultId, lastId: selected.at(-1)!.dataset_id })
        : null,
    total: { state: 'known', value: total, unit: 'dataset' }
  }
}
function uniqueDraftAtoms(cases: readonly Pick<DatasetCaseDraft, 'expectedEvidence'>[]) {
  const atoms = new Map<string, DatasetCaseDraft['expectedEvidence'][number]>()
  for (const value of cases)
    for (const atom of value.expectedEvidence) {
      const previous = atoms.get(atom.id)
      if (previous && JSON.stringify(previous) !== JSON.stringify(atom)) throw new Error('INVALID_INPUT')
      atoms.set(atom.id, atom)
    }
  canonicalGoldBindingReferences([...atoms.values()])
  return [...atoms.values()]
}
export async function readDatasetDetail(opened: OpenedRepresentationVault, raw: HealthInput<'datasetDetail'>): Promise<DatasetDetail> {
  const input = healthInputs.datasetDetail.parse(raw)
  datasetOwner(opened, input.vaultId)
  const current = input.versionId ? datasetVersion(opened, input.versionId) : latestDatasetVersion(opened.connection, input.datasetId)
  if (!current || current.dataset_id !== input.datasetId) throw new Error('NOT_FOUND')
  const data = await fullDataset(opened, current.id)
  const page = input.cursor ? parseCursor(input.cursor) : null
  if (
    page &&
    (page.versionId !== current.id ||
      page.hash !== current.collection_hash ||
      typeof page.offset !== 'number' ||
      !Number.isSafeInteger(page.offset) ||
      page.offset < 0)
  )
    throw new Error('INVALID_INPUT')
  const offset = (page?.offset as number | undefined) ?? 0,
    items = data.cases.map((item) => item.view)
  if (input.purpose === 'edit' && input.cursor) throw new Error('INVALID_INPUT')
  const pageSize = input.purpose === 'edit' ? items.length : input.pageSize
  const versions = opened.connection
    .prepare('SELECT id versionId,version,state FROM eval_dataset_versions WHERE dataset_id=? ORDER BY version DESC')
    .all(current.dataset_id) as DatasetDetail['versions']
  return {
    ...summaryOf(opened.connection, current),
    cases: {
      items: items.slice(offset, offset + pageSize),
      nextCursor:
        offset + pageSize < items.length
          ? cursor({ versionId: current.id, hash: current.collection_hash, offset: offset + pageSize })
          : null,
      total: { state: 'known', value: items.length, unit: 'case' }
    },
    metricDefinitionVersions: [...new Set(items.flatMap((item) => (item.value ? [item.value.rubric.version] : [])))],
    frozenAt: current.frozen_at,
    confirmation: data.confirmation,
    latestVersion: versions[0]?.version ?? current.version,
    versions
  }
}
function checkCaseInput(opened: OpenedRepresentationVault, cases: readonly Pick<DatasetCaseDraft, 'scope' | 'expectedEvidence'>[]) {
  datasetOwner(opened)
  for (const value of cases) {
    if (value.scope?.some((root) => root.vaultId !== opened.vaultId)) throw new Error('WRONG_VAULT')
    const atoms = value.expectedEvidence
    for (const atom of atoms)
      if (atom.rootRef.vaultId !== opened.vaultId || (value.scope !== null && !value.scope.some((root) => sameSource(root, atom.rootRef))))
        throw new Error('INVALID_INPUT')
    const access = datasetOwner(opened)
    for (const rootRef of [...(value.scope ?? []), ...atoms.map((atom) => atom.rootRef)])
      for (const purpose of ['semantic_judgment', 'persistence'] as const)
        if (access.authorize({ rootRef, purpose, sink: { type: 'local' }, conversationId: null }).decision !== 'allowed')
          throw new Error('RESTRICTED')
  }
  return uniqueDraftAtoms(cases)
}

/** Pure authority for retaining an unfinished editor. It does not append a
 * dataset version, stamp human provenance or replace the submit-time CAS. */
export async function captureManualDatasetOwner(opened: OpenedRepresentationVault, versionId: string) {
  const data = await fullDataset(opened, versionId)
  if (data.cases.some((item) => item.view.availability === 'restricted')) throw new Error('RESTRICTED')
  if (data.cases.some((item) => item.view.availability !== 'available' || !item.view.value)) throw new Error('NO_PAYLOAD')
  const atoms = data.rows.flatMap((row) => caseAtoms(opened.connection, row)),
    roots = datasetDependencyRoots(opened.vaultId, data.rows, atoms),
    originals = [] as Awaited<ReturnType<typeof captureOriginal>>[]
  for (const root of roots) originals.push(await captureOriginal(opened, root))
  const bindings = originals.map((original) => originalRetentionBinding(opened, original.proof)),
    parentIds = [
      ...new Set(
        [
          ...data.rows.flatMap((row) => [row.question_payload_id, row.expected_answer_payload_id]),
          ...atoms.flatMap((row) => [
            row.assertion_payload_id,
            row.required_context_payload_id,
            row.equivalence_payload_id,
            row.human_basis_payload_id
          ])
        ].filter((id): id is string => !!id)
      )
    ].sort()
  data.assertCurrent()
  const assertCurrent = () => {
    data.assertCurrent()
    for (const original of originals) original.assertCurrent()
  }
  assertCurrent()
  return {
    datasetId: data.version.dataset_id,
    versionId: data.version.id,
    version: data.version.version,
    contentHash: data.version.collection_hash,
    caseIds: data.rows.map((row) => row.id),
    parentIds,
    identity: {
      datasetId: data.version.dataset_id,
      versionId: data.version.id,
      version: data.version.version,
      contentHash: data.version.collection_hash,
      parentIds,
      bindings
    },
    roots,
    bindings,
    lifetime: {
      datasetId: data.version.dataset_id,
      versionId: data.version.id,
      version: data.version.version,
      contentHash: data.version.collection_hash,
      caseIds: data.rows.map((row) => row.id)
    },
    assertCurrent
  }
}
export const ManualDatasetLifetimeSchema = z.strictObject({
  datasetId: DomainIdSchema,
  versionId: DomainIdSchema,
  version: z.number().int().nonnegative().safe(),
  contentHash: Sha256Schema,
  caseIds: z.array(DomainIdSchema).max(10000)
})
export function assertManualDatasetLifetime(opened: OpenedRepresentationVault, raw: unknown): void {
  const proof = ManualDatasetLifetimeSchema.parse(raw),
    version = datasetVersion(opened, proof.versionId),
    rows = caseRows(opened.connection, proof.versionId)
  if (
    version.dataset_id !== proof.datasetId ||
    version.version !== proof.version ||
    version.collection_hash !== proof.contentHash ||
    JSON.stringify(rows.map((row) => row.id)) !== JSON.stringify(proof.caseIds)
  )
    throw new Error('RESTRICTED')
  for (const row of rows) {
    if (row.availability !== 'available') throw new Error(row.availability === 'restricted' ? 'RESTRICTED' : 'NO_PAYLOAD')
    authorizeDatasetCase(opened, row, caseAtoms(opened.connection, row))
  }
}
export async function captureManualDatasetEdits(
  opened: OpenedRepresentationVault,
  cases: readonly Pick<DatasetCaseDraft, 'scope' | 'expectedEvidence'>[]
) {
  const atoms = checkCaseInput(opened, cases),
    gold = await validateGoldEvidenceBindings(opened, atoms),
    roots = [
      ...new Map(
        cases
          .flatMap((value) => [...(value.scope ?? []), ...value.expectedEvidence.map((atom) => atom.rootRef)])
          .map((root) => [JSON.stringify(root), root])
      ).values()
    ]
  if (roots.length > 1000) throw new Error('RESOURCE_LIMIT')
  const originals = [] as Awaited<ReturnType<typeof captureOriginal>>[]
  for (const root of roots) originals.push(await captureOriginal(opened, root))
  const bindings = originals.map((original) => originalRetentionBinding(opened, original.proof)),
    assertCurrent = () => {
      datasetOwner(opened)
      checkCaseInput(opened, cases)
      gold.assertCurrent()
      for (const original of originals) original.assertCurrent()
    }
  assertCurrent()
  return { identity: { gold: gold.bindings, bindings }, roots, bindings, parentIds: [] as string[], assertCurrent }
}
function remapCases(cases: readonly DatasetCaseDraft[], actor: string, confirmation: DatasetConfirmation | null) {
  const ids = new Map(uniqueDraftAtoms(cases).map((atom) => [atom.id, uuidv7()]))
  return cases
    .map((value) =>
      DatasetCaseDraftSchema.parse({
        ...value,
        id: uuidv7(),
        authorRef: actor,
        annotationStatus: confirmation ? 'human_confirmed' : 'user_draft',
        expectedEvidence: value.expectedEvidence.map((atom) => ({
          ...atom,
          id: ids.get(atom.id)!,
          humanOrigin: confirmation
            ? { authorRef: confirmation.actor, confirmedAt: confirmation.confirmedAt, basis: confirmation.basis }
            : null
        }))
      })
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}
async function appendDataset(
  opened: OpenedRepresentationVault,
  actor: string,
  input: z.output<typeof healthInputs.saveDataset>,
  confirmation: DatasetConfirmation | null
): Promise<DraftDataset> {
  if (!actor.trim()) throw new Error('RESTRICTED')
  datasetOwner(opened, input.vaultId)
  const atoms = checkCaseInput(opened, input.cases)
  const original = await validateGoldEvidenceBindings(opened, atoms)
  const values = remapCases(input.cases, actor, confirmation)
  const hash = datasetCollectionHash(values, confirmation),
    db = opened.connection
  return db
    .transaction(() => {
      datasetOwner(opened, input.vaultId)
      const previous = input.datasetId ? latestDatasetVersion(db, input.datasetId) : null
      if (input.datasetId && (!previous || previous.id !== input.baseVersionId || previous.version !== input.expectedVersion))
        throw new Error('DRAFT_CONFLICT')
      original.assertCurrent()
      checkCaseInput(opened, input.cases)
      const datasetId = previous?.dataset_id ?? uuidv7(),
        versionId = uuidv7(),
        version = (previous?.version ?? 0) + 1,
        now = Date.now()
      if (!previous)
        db.prepare('INSERT INTO eval_datasets(id,name,created_at,updated_at,updated_by) VALUES(?,?,?,?,?)').run(
          datasetId,
          input.name,
          now,
          now,
          actor
        )
      // The master row's creator identity is immutable; each appended version
      // retains its own actual editor/confirmation actor in the case owner.
      else db.prepare('UPDATE eval_datasets SET name=?,updated_at=? WHERE id=?').run(input.name, now, datasetId)
      db.prepare(
        "INSERT INTO eval_dataset_versions(id,dataset_id,version,collection_hash,state,annotation_provenance,created_at) VALUES(?,?,?,?,'draft',?,?)"
      ).run(versionId, datasetId, version, hash, JSON.stringify(confirmation ? 'human_confirmed' : 'user_draft'), now)
      writeDatasetCases(db, versionId, values, confirmation, now)
      checkCaseInput(opened, values)
      return { ...summaryOf(db, datasetVersion(opened, versionId)), state: 'draft' as const, editSequence: version }
    })
    .immediate()
}
export async function saveDatasetDraft(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: HealthInput<'saveDataset'>
): Promise<DraftDataset> {
  return appendDataset(opened, actor, healthInputs.saveDataset.parse(raw), null)
}
export async function confirmDatasetDraft(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: HealthInput<'confirmDataset'>
): Promise<DraftDataset> {
  const input = healthInputs.confirmDataset.parse(raw)
  datasetOwner(opened, input.vaultId)
  const data = await fullDataset(opened, input.draftVersionId)
  if (data.version.collection_hash !== input.contentHash) throw new Error('STALE_INPUT')
  if (data.version.state !== 'draft' || !data.cases.length || data.cases.some((item) => !item.view.value)) throw new Error('INVALID_INPUT')
  const cases = data.cases.map((item) => item.view.value!)
  if (
    cases.some(
      (value) =>
        !value.question.trim() ||
        value.pendingEvidence.length ||
        !value.rubric.criteria.length ||
        (value.requiresEvidence && !value.expectedEvidence.length)
    )
  )
    throw new Error('INVALID_INPUT')
  data.assertCurrent()
  return appendDataset(
    opened,
    actor,
    {
      vaultId: opened.vaultId,
      datasetId: data.version.dataset_id,
      baseVersionId: data.version.id,
      expectedVersion: data.version.version,
      name: data.version.name,
      cases
    },
    { actor, confirmedAt: Date.now(), basis: input.basis }
  )
}
export async function freezeDatasetVersion(opened: OpenedRepresentationVault, raw: HealthInput<'freezeDataset'>): Promise<FrozenDataset> {
  const input = healthInputs.freezeDataset.parse(raw)
  datasetOwner(opened, input.vaultId)
  const data = await fullDataset(opened, input.draftVersionId)
  if (data.version.collection_hash !== input.contentHash) throw new Error('STALE_INPUT')
  if (data.version.state === 'frozen')
    return {
      ...summaryOf(opened.connection, data.version),
      state: 'frozen',
      frozenAt: data.version.frozen_at!,
      annotationProvenance: 'human_confirmed'
    }
  if (
    provenanceOf(data.version) !== 'human_confirmed' ||
    !data.confirmation ||
    !data.cases.length ||
    data.cases.some(
      (item) =>
        !item.view.value ||
        item.view.value.annotationStatus !== 'human_confirmed' ||
        item.view.value.pendingEvidence.length ||
        item.view.value.expectedEvidence.some((atom) => !atom.humanOrigin)
    )
  )
    throw new Error('INVALID_INPUT')
  const atoms = checkCaseInput(
    opened,
    data.cases.map((item) => item.view.value!)
  )
  const original = await validateGoldEvidenceBindings(opened, atoms)
  opened.connection
    .transaction(() => {
      if (latestDatasetVersion(opened.connection, data.version.dataset_id)?.id !== data.version.id) throw new Error('DRAFT_CONFLICT')
      data.assertCurrent()
      original.assertCurrent()
      const now = Math.max(Date.now(), data.confirmation!.confirmedAt)
      const frozen = opened.connection
        .prepare("UPDATE eval_dataset_versions SET state='frozen',frozen_at=? WHERE id=? AND state='draft' AND frozen_at IS NULL")
        .run(now, data.version.id)
      if (frozen.changes !== 1) throw new Error('DRAFT_CONFLICT')
    })
    .immediate()
  // Own writes invalidate pre-freeze leases. Reconstruct from the actual frozen
  // table/payload/original owner rather than reviving an old authorization.
  await readGoldEvidence(opened, data.version.id)
  const row = datasetVersion(opened, data.version.id)
  return { ...summaryOf(opened.connection, row), state: 'frozen', frozenAt: row.frozen_at!, annotationProvenance: 'human_confirmed' }
}
export async function cloneDatasetVersion(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: HealthInput<'cloneDataset'>
): Promise<DraftDataset> {
  const input = healthInputs.cloneDataset.parse(raw)
  datasetOwner(opened, input.vaultId)
  const data = await fullDataset(opened, input.versionId)
  if (data.cases.some((item) => !item.view.value)) throw new Error('NO_PAYLOAD')
  data.assertCurrent()
  const latest = latestDatasetVersion(opened.connection, data.version.dataset_id)
  if (latest?.version !== input.expectedVersion) throw new Error('DRAFT_CONFLICT')
  return appendDataset(
    opened,
    actor,
    {
      vaultId: opened.vaultId,
      datasetId: data.version.dataset_id,
      baseVersionId: latest.id,
      expectedVersion: input.expectedVersion,
      name: data.version.name,
      cases: data.cases.map((item) => item.view.value!)
    },
    null
  )
}

/** Metadata survives revocation; unavailable payloads never shrink the frozen
 * collection or acquire hashes reconstructed from a readable subset. */
export { type FrozenDatasetSnapshot } from './datasetRead'
export function readFrozenDataset(opened: OpenedRepresentationVault, input: { versionId: string }) {
  return readFrozenDatasetIn(datasetReadRuntime(opened), input)
}

export function enforceDatasetLifetime(connection: Database.Database, vaultId: string): void {
  const opened = { connection, vaultId },
    access = datasetOwner(opened)
  const rows = connection
    .prepare("SELECT * FROM eval_cases WHERE availability='available' AND json_extract(payload_scope_key,'$[2]') LIKE ?")
    .all(DATASET_CASE_ENCODING + ':%') as DatasetCaseRow[]
  const collectionDenied = new Map<string, boolean>()
  for (const row of rows) {
    const atoms = caseAtoms(connection, row)
    if (!collectionDenied.has(row.version_id)) {
      const version = connection.prepare('SELECT annotation_provenance FROM eval_dataset_versions WHERE id=?').get(row.version_id) as {
        annotation_provenance: string
      }
      const members = caseRows(connection, row.version_id)
      const confirmed =
        JSON.parse(version.annotation_provenance) === 'human_confirmed' &&
        members.every((member) => member.payload_scope_key === payloadScopeKey(datasetCaseScope(row.version_id, member.id)))
      const roots = confirmed
        ? datasetDependencyRoots(
            vaultId,
            members,
            members.flatMap((member) => caseAtoms(connection, member))
          )
        : []
      collectionDenied.set(
        row.version_id,
        roots.some((rootRef) =>
          ['semantic_judgment', 'persistence'].some(
            (purpose) =>
              access.authorize({
                rootRef,
                purpose: purpose as 'semantic_judgment' | 'persistence',
                sink: { type: 'local' },
                conversationId: null
              }).decision !== 'allowed'
          )
        )
      )
    }
    const reviewDenied = collectionDenied.get(row.version_id)!
    const denied =
      reviewDenied ||
      datasetCaseRoots(vaultId, row, atoms).some((rootRef) =>
        ['semantic_judgment', 'persistence'].some(
          (purpose) =>
            access.authorize({
              rootRef,
              purpose: purpose as 'semantic_judgment' | 'persistence',
              sink: { type: 'local' },
              conversationId: null
            }).decision !== 'allowed'
        )
      )
    if (!denied) continue
    connection.transaction(() => {
      purgeDerivedScope(connection, datasetCaseScope(row.version_id, row.id))
      connection.prepare("UPDATE eval_cases SET availability='restricted' WHERE id=?").run(row.id)
      for (const atom of atoms)
        if (
          reviewDenied ||
          access.authorize({
            rootRef: SourceRefSchema.parse({ vaultId, entityType: atom.root_type, entityId: atom.root_id }),
            purpose: 'semantic_judgment',
            sink: { type: 'local' },
            conversationId: null
          }).decision !== 'allowed'
        ) {
          purgeDerivedScope(connection, datasetGoldScope(row.version_id, atom.id))
          connection.prepare("UPDATE eval_evidence_atoms SET availability='restricted' WHERE id=?").run(atom.id)
        }
    })()
  }
}
