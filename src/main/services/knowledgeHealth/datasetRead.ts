import type Database from 'better-sqlite3'
import { z } from 'zod'
import type { DatasetSummary, DatasetCaseDraft, DatasetCaseView, DatasetConfirmation, EvalCase } from '@shared/knowledgeHealth'
import { EvalCaseSchema } from '@shared/knowledgeHealthSchemas'
import { DomainIdSchema, Sha256Schema } from '@shared/ragCore'
import { payloadHash, payloadScopeKey } from '../../db/derivedPayloads'
import { freeze } from '../ai/representationEncoding'
import type { SourceOriginalReadRuntime } from './evaluationReadRuntime'
import { validateGoldEvidenceBindingsIn } from './goldBindingRead'
import { datasetDependencyRoots } from './datasetDependencies'
import {
  datasetCaseScope,
  datasetCollectionHash,
  datasetCaseHash,
  datasetRubricHash,
  decodeDatasetCase,
  datasetCaseRoots,
  type DatasetCaseRow,
  type DatasetGoldRow
} from './datasetCaseRead'

export interface DatasetReadRuntime extends SourceOriginalReadRuntime {
  /** Main-only adapter for the existing unconfirmed feedback draft format. */
  readLegacyCase?(version: VersionRow, row: DatasetCaseRow): DatasetCaseDraft | null
}
function datasetReadOwner(opened: SourceOriginalReadRuntime) {
  opened.assertNamespace()
  return opened.createAccess()
}
export type VersionRow = {
  id: string
  dataset_id: string
  name: string
  version: number
  collection_hash: string
  state: 'draft' | 'frozen'
  frozen_at: number | null
  annotation_provenance: string
}
export const provenanceOf = (row: VersionRow): DatasetSummary['annotationProvenance'] => {
  const value: unknown = JSON.parse(row.annotation_provenance)
  return value === 'human_confirmed' || value === 'machine_suggested' ? value : 'user_draft'
}
export function datasetVersionIn(opened: SourceOriginalReadRuntime, versionId: string): VersionRow {
  opened.assertNamespace()
  DomainIdSchema.parse(versionId)
  const row = opened.connection
    .prepare(
      `SELECT v.*,d.name FROM eval_dataset_versions v JOIN eval_datasets d ON d.id=v.dataset_id WHERE v.id=? AND d.deleted_at IS NULL`
    )
    .get(versionId) as VersionRow | undefined
  if (!row) throw new Error('NOT_FOUND')
  Sha256Schema.parse(row.collection_hash)
  return row
}
export function caseRows(db: Database.Database, versionId: string) {
  const rows = db.prepare('SELECT * FROM eval_cases WHERE version_id=? ORDER BY id LIMIT 10001').all(versionId) as DatasetCaseRow[]
  if (rows.length > 10000) throw new Error('RESOURCE_LIMIT')
  return rows
}
export function caseAtoms(db: Database.Database, row: DatasetCaseRow): DatasetGoldRow[] {
  const ids = z.array(DomainIdSchema).max(1000).parse(JSON.parse(row.expected_atom_refs))
  if (new Set(ids).size !== ids.length) throw new Error('INVALID_INPUT')
  return ids.map((id) => {
    const atom = db.prepare('SELECT * FROM eval_evidence_atoms WHERE id=? AND dataset_version_id=?').get(id, row.version_id) as
      DatasetGoldRow | undefined
    if (!atom) throw new Error('NO_PAYLOAD')
    return atom
  })
}
export function authorizeDatasetCaseIn(opened: SourceOriginalReadRuntime, row: DatasetCaseRow, atoms: DatasetGoldRow[]): void {
  const access = datasetReadOwner(opened)
  for (const rootRef of datasetCaseRoots(opened.vaultId, row, atoms))
    for (const purpose of ['semantic_judgment', 'persistence'] as const)
      if (access.authorize({ rootRef, purpose, sink: { type: 'local' }, conversationId: null }).decision !== 'allowed')
        throw new Error('RESTRICTED')
}
async function readCase(
  opened: DatasetReadRuntime,
  version: VersionRow,
  row: DatasetCaseRow,
  confirmationFailure: string | null = null
): Promise<{ view: DatasetCaseView; confirmation: DatasetConfirmation | null; assertCurrent?: () => void }> {
  try {
    if (confirmationFailure) throw new Error(confirmationFailure)
    const atoms = caseAtoms(opened.connection, row)
    authorizeDatasetCaseIn(opened, row, atoms)
    if (row.availability !== 'available') throw new Error(row.availability === 'restricted' ? 'RESTRICTED' : 'NO_PAYLOAD')
    if (opened.readLegacyCase && row.payload_scope_key !== payloadScopeKey(datasetCaseScope(row.version_id, row.id))) {
      const value = opened.readLegacyCase(version, row)
      if (value) return { view: { caseId: row.id, availability: 'available', reasonCode: null, value }, confirmation: null }
    }
    const decoded = decodeDatasetCase(opened.connection, opened.vaultId, row, atoms)
    const original = await validateGoldEvidenceBindingsIn(opened, decoded.value.expectedEvidence)
    original.assertCurrent()
    authorizeDatasetCaseIn(opened, row, atoms)
    return {
      view: { caseId: row.id, availability: 'available', reasonCode: null, value: decoded.value },
      confirmation: decoded.confirmation,
      assertCurrent: () => {
        original.assertCurrent()
        authorizeDatasetCaseIn(opened, row, atoms)
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'NO_PAYLOAD'
    return {
      view: {
        caseId: row.id,
        availability: /RESTRICTED|PERMISSION/.test(reason) ? 'restricted' : 'unavailable',
        reasonCode: /RESTRICTED|PERMISSION/.test(reason) ? 'RESTRICTED' : 'NO_PAYLOAD',
        value: null
      },
      confirmation: null
    }
  }
}
export async function fullDatasetIn(opened: DatasetReadRuntime, versionId: string) {
  const access = datasetReadOwner(opened),
    epoch = access.policyStamp().epoch
  const version = datasetVersionIn(opened, versionId),
    rows = caseRows(opened.connection, versionId)
  const before = payloadHash(JSON.stringify({ version, rows }))
  let confirmationFailure: string | null = null
  if (
    provenanceOf(version) === 'human_confirmed' &&
    rows.every((row) => row.payload_scope_key === payloadScopeKey(datasetCaseScope(versionId, row.id)))
  ) {
    try {
      const roots = datasetDependencyRoots(
        opened.vaultId,
        rows,
        rows.flatMap((row) => caseAtoms(opened.connection, row))
      )
      if (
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
        confirmationFailure = 'RESTRICTED'
    } catch {
      confirmationFailure = 'NO_PAYLOAD'
    }
  }
  const cases = [] as Awaited<ReturnType<typeof readCase>>[]
  for (const row of rows) cases.push(await readCase(opened, version, row, confirmationFailure))
  if (
    datasetReadOwner(opened).policyStamp().epoch !== epoch ||
    payloadHash(JSON.stringify({ version: datasetVersionIn(opened, versionId), rows: caseRows(opened.connection, versionId) })) !== before
  )
    throw new Error('STALE_INPUT')
  const values = cases.map((item) => item.view.value)
  const confirmations = cases.map((item) => item.confirmation)
  const confirmation = confirmations[0] ?? null
  if (
    values.every((value): value is DatasetCaseDraft => value !== null) &&
    rows.every((row) => row.payload_scope_key === payloadScopeKey(datasetCaseScope(versionId, row.id)))
  ) {
    if (
      confirmations.some((value) => JSON.stringify(value) !== JSON.stringify(confirmation)) ||
      datasetCollectionHash(values, confirmation) !== version.collection_hash
    )
      throw new Error('NO_PAYLOAD')
  }
  return {
    version,
    rows,
    cases,
    confirmation: values.every((value) => value !== null) ? confirmation : null,
    assertCurrent() {
      datasetReadOwner(opened)
      if (
        datasetReadOwner(opened).policyStamp().epoch !== epoch ||
        payloadHash(JSON.stringify({ version: datasetVersionIn(opened, versionId), rows: caseRows(opened.connection, versionId) })) !==
          before
      )
        throw new Error('STALE_INPUT')
      cases.forEach((item) => item.assertCurrent?.())
    }
  }
}
export interface FrozenDatasetSnapshot {
  readonly datasetId: string
  readonly versionId: string
  readonly versionHash: string
  readonly caseIds: readonly string[]
  readonly cases: readonly {
    caseId: string
    scenario: string
    format: string
    mustPass: boolean
    availability: DatasetCaseView['availability']
    reasonCode: string | null
    data: EvalCase | null
    caseHash: string | null
  }[]
  readonly rubricHash: string | null
  assertCurrent(): void
}
export async function readFrozenDatasetIn(opened: DatasetReadRuntime, input: { versionId: string }): Promise<FrozenDatasetSnapshot> {
  const data = await fullDatasetIn(opened, input.versionId)
  if (data.version.state !== 'frozen' || data.version.frozen_at === null || provenanceOf(data.version) !== 'human_confirmed')
    throw new Error('INVALID_INPUT')
  const cases = data.cases.map((item, index) => {
    let value: EvalCase | null = null
    if (item.view.value) {
      const { requiresEvidence: _requiresEvidence, pendingEvidence: _pendingEvidence, ...formal } = item.view.value
      value = EvalCaseSchema.parse(formal)
    }
    return {
      caseId: data.rows[index].id,
      scenario: data.rows[index].scenario,
      format: data.rows[index].format,
      mustPass: data.rows[index].must_pass === 1,
      availability: item.view.availability,
      reasonCode: item.view.reasonCode,
      data: value,
      caseHash: value ? datasetCaseHash(value) : null
    }
  })
  const rubricHash = datasetRubricHash(cases)
  return freeze({
    datasetId: data.version.dataset_id,
    versionId: data.version.id,
    versionHash: data.version.collection_hash,
    caseIds: cases.map((item) => item.caseId),
    cases,
    rubricHash,
    assertCurrent: data.assertCurrent
  })
}
