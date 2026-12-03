import { z } from 'zod'
import { DatasetCaseDraftSchema, DatasetConfirmationSchema, DatasetGoldDraftSchema, EvalCaseSchema } from '@shared/knowledgeHealthSchemas'
import { GoldAtomSchema } from '@shared/ragCore'
import type { DatasetCaseDraft, DatasetConfirmation, EvalCase } from '@shared/knowledgeHealth'
import type Database from 'better-sqlite3'
import { parsePayloadScopeKey, payloadHash, readDerivedPayload, payloadScopeKey, type PayloadScope } from '../../db/derivedPayloads'
import { encodeGoldEvidenceFields, GOLD_EVIDENCE_ENCODING } from './goldEvidenceEncoding'
import { datasetDependencyRoots } from './datasetDependencies'

export const DATASET_CASE_ENCODING = 'dataset-case-v1'
export const datasetCaseScope = (versionId: string, caseId: string): PayloadScope => ({
  ownerType: 'dataset_version',
  ownerId: versionId,
  lifecycle: DATASET_CASE_ENCODING + ':' + caseId
})
export const datasetGoldScope = (versionId: string, atomId: string): PayloadScope => ({
  ownerType: 'dataset_version',
  ownerId: versionId,
  lifecycle: GOLD_EVIDENCE_ENCODING + ':' + atomId
})
export const caseBody = z.strictObject({
  encoding: z.literal(DATASET_CASE_ENCODING),
  expectedAnswer: DatasetCaseDraftSchema.shape.expectedAnswer,
  previousQuestion: DatasetCaseDraftSchema.shape.previousQuestion,
  rubric: DatasetCaseDraftSchema.shape.rubric,
  requiresEvidence: DatasetCaseDraftSchema.shape.requiresEvidence,
  pendingEvidence: DatasetCaseDraftSchema.shape.pendingEvidence,
  confirmation: DatasetConfirmationSchema.nullable()
})

export const datasetCollectionHash = (cases: readonly DatasetCaseDraft[], confirmation: DatasetConfirmation | null) =>
  payloadHash(
    JSON.stringify({
      encoding: DATASET_CASE_ENCODING,
      cases: [...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      confirmation
    })
  )
export const datasetCaseHash = (value: EvalCase): string => payloadHash(JSON.stringify(EvalCaseSchema.parse(value)))
export const datasetRubricHash = (cases: readonly { caseId: string; data: EvalCase | null }[]): string | null =>
  cases.every((item) => item.data !== null)
    ? payloadHash(
        JSON.stringify(
          [...cases]
            .sort((a, b) => (a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0))
            .map((item) => ({ caseId: item.caseId, rubric: item.data!.rubric }))
        )
      )
    : null

export type DatasetCaseRow = {
  id: string
  version_id: string
  payload_scope_key: string | null
  question_payload_id: string | null
  expected_answer_payload_id: string | null
  scenario: string
  format: string
  scope: string
  expected_atom_refs: string
  must_pass: number
  author: string
  status: string
  availability: string
}
export type DatasetGoldRow = {
  id: string
  dataset_version_id: string
  payload_scope_key: string | null
  source_key: string
  root_type: string
  root_id: string
  original_hash: string
  native_spans: string
  assertion_payload_id: string | null
  required_context_payload_id: string | null
  equivalence_payload_id: string | null
  human_basis_payload_id: string | null
  units: string
  equivalence_policy: string
  human_origin: string
  availability: string
}

/** Caller authorizes all scope/atom roots before invoking this byte reader. */
export function decodeDatasetCase(db: Database.Database, vaultId: string, row: DatasetCaseRow, atoms: DatasetGoldRow[]) {
  let bytes = 0
  const text = (id: string | null, owner: PayloadScope) => {
    if (!id) throw new Error('NO_PAYLOAD')
    const size = db.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=? AND scope_key=?').get(id, payloadScopeKey(owner)) as
      { n: number } | undefined
    if (!size) throw new Error('NO_PAYLOAD')
    bytes += size.n
    if (size.n > 16 * 1024 * 1024 || bytes > 32 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
    const value = readDerivedPayload(db, id, owner)
    if (!value) throw new Error('NO_PAYLOAD')
    return value.toString('utf8')
  }
  const owner = datasetCaseScope(row.version_id, row.id)
  if (row.payload_scope_key !== payloadScopeKey(owner) || row.availability !== 'available') throw new Error('NO_PAYLOAD')
  const body = caseBody.parse(JSON.parse(text(row.expected_answer_payload_id, owner)))
  const expectedEvidence = atoms.map((atom) => {
    const scope = datasetGoldScope(row.version_id, atom.id)
    if (atom.availability !== 'available' || atom.payload_scope_key !== payloadScopeKey(scope)) throw new Error('NO_PAYLOAD')
    parsePayloadScopeKey(atom.payload_scope_key)
    const assertion = z
      .strictObject({
        encoding: z.literal(GOLD_EVIDENCE_ENCODING),
        fact: GoldAtomSchema.shape.fact,
        fieldAssertions: GoldAtomSchema.shape.fieldAssertions
      })
      .parse(JSON.parse(text(atom.assertion_payload_id, scope)))
    const origin = JSON.parse(atom.human_origin)
    const value = DatasetGoldDraftSchema.parse({
      id: atom.id,
      datasetSourceKey: atom.source_key,
      rootRef: { vaultId, entityType: atom.root_type, entityId: atom.root_id },
      originalHash: atom.original_hash,
      nativeSpans: JSON.parse(atom.native_spans),
      fact: assertion.fact,
      fieldAssertions: assertion.fieldAssertions,
      requiredContext: JSON.parse(text(atom.required_context_payload_id, scope)),
      equivalencePolicy: JSON.parse(text(atom.equivalence_payload_id, scope)),
      humanOrigin: origin === null ? null : { ...origin, basis: text(atom.human_basis_payload_id, scope) }
    })
    const metadata = encodeGoldEvidenceFields(value).metadata
    for (const key of ['source_key', 'root_type', 'root_id', 'original_hash', 'native_spans', 'units', 'equivalence_policy'] as const)
      if (metadata[key] !== atom[key]) throw new Error('NO_PAYLOAD')
    return value
  })
  const value = DatasetCaseDraftSchema.parse({
    id: row.id,
    question: JSON.parse(text(row.question_payload_id, owner)),
    scenario: row.scenario,
    format: row.format,
    scope: JSON.parse(row.scope),
    expectedEvidence,
    expectedAnswer: body.expectedAnswer,
    previousQuestion: body.previousQuestion,
    mustPass: row.must_pass === 1,
    authorRef: row.author,
    annotationStatus: row.status,
    rubric: body.rubric,
    requiresEvidence: body.requiresEvidence,
    pendingEvidence: body.pendingEvidence
  })
  return { value, confirmation: body.confirmation }
}

export function datasetCaseRoots(vaultId: string, row: DatasetCaseRow, atoms: DatasetGoldRow[]) {
  return datasetDependencyRoots(vaultId, [row], atoms)
}
