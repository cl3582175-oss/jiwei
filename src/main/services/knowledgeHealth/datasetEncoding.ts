import { z } from 'zod'
import type Database from 'better-sqlite3'
import type { DatasetCaseDraft, DatasetConfirmation } from '@shared/knowledgeHealth'
import { GoldAtomSchema } from '@shared/ragCore'
import { putDerivedPayload, payloadScopeKey } from '../../db/derivedPayloads'
import { encodeGoldEvidenceAtom, encodeGoldEvidenceFields } from './goldEvidenceEncoding'
import { DATASET_CASE_ENCODING, datasetCaseScope, datasetGoldScope, caseBody } from './datasetCaseRead'
export * from './datasetCaseRead'

/** This namespace distinguishes generic cases from the existing feedback and
 * prose-label formats. Existing payload ownership/erasure remains authoritative. */
export function writeDatasetCases(
  db: Database.Database,
  versionId: string,
  cases: readonly DatasetCaseDraft[],
  confirmation: DatasetConfirmation | null,
  now: number
): void {
  const atoms = new Map<string, DatasetCaseDraft['expectedEvidence'][number]>()
  for (const value of cases)
    for (const atom of value.expectedEvidence) {
      const prior = atoms.get(atom.id)
      if (prior && JSON.stringify(prior) !== JSON.stringify(atom)) throw new Error('INVALID_INPUT')
      atoms.set(atom.id, atom)
    }
  for (const atom of atoms.values()) {
    const fields = encodeGoldEvidenceFields(atom)
    const encoded = atom.humanOrigin
      ? encodeGoldEvidenceAtom(atom as z.infer<typeof GoldAtomSchema>)
      : {
          ...fields,
          metadata: { ...fields.metadata, human_origin: 'null' },
          payloads: { ...fields.payloads, humanBasis: null }
        }
    const owner = datasetGoldScope(versionId, atom.id)
    const row = {
      id: atom.id,
      dataset_version_id: versionId,
      payload_scope_key: payloadScopeKey(owner),
      ...encoded.metadata,
      assertion_payload_id: putDerivedPayload(db, owner, encoded.payloads.assertion, now),
      required_context_payload_id: putDerivedPayload(db, owner, encoded.payloads.requiredContext, now),
      equivalence_payload_id: putDerivedPayload(db, owner, encoded.payloads.equivalence, now),
      human_basis_payload_id: encoded.payloads.humanBasis ? putDerivedPayload(db, owner, encoded.payloads.humanBasis, now) : null,
      availability: 'available',
      created_at: now
    }
    db.prepare(
      `INSERT INTO eval_evidence_atoms(${Object.keys(row).join(',')}) VALUES(${Object.keys(row)
        .map(() => '?')
        .join(',')})`
    ).run(...Object.values(row))
  }
  for (const value of cases) {
    const owner = datasetCaseScope(versionId, value.id)
    const body = caseBody.parse({
      encoding: DATASET_CASE_ENCODING,
      expectedAnswer: value.expectedAnswer,
      previousQuestion: value.previousQuestion,
      rubric: value.rubric,
      requiresEvidence: value.requiresEvidence,
      pendingEvidence: value.pendingEvidence,
      confirmation
    })
    db.prepare(
      `INSERT INTO eval_cases(id,payload_scope_key,version_id,question_payload_id,scenario,format,scope,expected_atom_refs,expected_answer_payload_id,must_pass,author,status,availability,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'available',?)`
    ).run(
      value.id,
      payloadScopeKey(owner),
      versionId,
      putDerivedPayload(db, owner, Buffer.from(JSON.stringify(value.question)), now),
      value.scenario,
      value.format,
      JSON.stringify(value.scope),
      JSON.stringify(value.expectedEvidence.map((atom) => atom.id)),
      putDerivedPayload(db, owner, Buffer.from(JSON.stringify(body)), now),
      value.mustPass ? 1 : 0,
      value.authorRef,
      value.annotationStatus,
      now
    )
  }
}
