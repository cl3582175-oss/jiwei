import { z } from 'zod'
import { DomainIdSchema, SourceRefSchema, type GoldAtom, type OriginalAnchor, type SourceRef } from '@shared/ragCore'
import { matchGoldEvidence, type GoldSourceBinding, type GoldBindingReference } from '@shared/ragEvidenceGold'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { parsePayloadScopeKey, payloadHash, readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess } from './access'
import { datasetDependencyRoots } from './datasetDependencies'

export { GOLD_EVIDENCE_ENCODING, encodeGoldEvidenceAtom, encodeGoldEvidenceFields } from './goldEvidenceEncoding'
import { assertionSchema, originSchema, equivalenceMetadata, checkedGold, units } from './goldEvidenceEncoding'
import { validateGoldEvidenceBindingsIn } from './goldBindingRead'
const rootKey = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId])

/** Source verification for the canonical dataset producer before freezing. A
 * valid original is not evidence that any machine annotation was human-reviewed.
 * The live lease neither owns a second fact store nor authorizes model sends. */
export async function validateGoldEvidenceOriginals(
  opened: OpenedRepresentationVault,
  input: readonly GoldAtom[],
  signal?: AbortSignal
): Promise<{ readonly bindings: readonly GoldSourceBinding[]; assertCurrent(): void }> {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  const atoms = input.map(checkedGold)
  return validateGoldEvidenceBindings(opened, atoms, signal)
}

/** Verify original references without granting human provenance to drafts. */
export async function validateGoldEvidenceBindings(
  opened: OpenedRepresentationVault,
  input: readonly GoldBindingReference[],
  signal?: AbortSignal
) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  return validateGoldEvidenceBindingsIn(
    {
      ...opened,
      assertNamespace: () => assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId),
      createAccess: () => createKnowledgeAccess(opened.connection, opened.vaultId)
    },
    input,
    signal
  )
}

const atomColumns = [
  'id',
  'dataset_version_id',
  'payload_scope_key',
  'source_key',
  'root_type',
  'root_id',
  'original_hash',
  'native_spans',
  'assertion_payload_id',
  'required_context_payload_id',
  'equivalence_payload_id',
  'human_basis_payload_id',
  'units',
  'equivalence_policy',
  'human_origin',
  'availability'
] as const
type StoredAtom = Record<(typeof atomColumns)[number], string | null>
type StoredVersion = { id: string; collection_hash: string; state: string; frozen_at: number | null; annotation_provenance: string }

/** Read-only access to confirmed frozen gold through the existing table and
 * scoped payload owner. No candidate chunk, renderer flag, title, or fixture
 * file can issue this lease. Source/ACL/payload changes invalidate it. */
export async function readGoldEvidence(opened: OpenedRepresentationVault, datasetVersionId: string, signal?: AbortSignal) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  DomainIdSchema.parse(datasetVersionId)
  const db = opened.connection,
    access = createKnowledgeAccess(db, opened.vaultId)
  const epoch = access.policyStamp().epoch
  const metadata = () => {
    assertRegisteredKnowledgeConnection(db, opened.vaultId)
    const version = db
      .prepare(
        `SELECT v.id,v.collection_hash,v.state,v.frozen_at,v.annotation_provenance
      FROM eval_dataset_versions v JOIN eval_datasets d ON d.id=v.dataset_id WHERE v.id=? AND d.deleted_at IS NULL`
      )
      .get(datasetVersionId) as StoredVersion | undefined
    if (!version) throw new Error('GOLD_DATASET_UNAVAILABLE')
    const size = db
      .prepare(
        `SELECT count(*) n,coalesce(sum(${atomColumns.map((column) => `coalesce(length(CAST(${column} AS BLOB)),0)`).join('+')}),0) bytes FROM eval_evidence_atoms WHERE dataset_version_id=?`
      )
      .get(datasetVersionId) as { n: number; bytes: number }
    if (size.n > 100000 || size.bytes > 16 * 1024 * 1024) throw new Error('GOLD_RESOURCE_LIMIT')
    const rows = db
      .prepare(`SELECT ${atomColumns.join(',')} FROM eval_evidence_atoms WHERE dataset_version_id=? ORDER BY id LIMIT 100001`)
      .all(datasetVersionId) as StoredAtom[]
    const caseSize = db
      .prepare('SELECT count(*) n,coalesce(sum(length(CAST(scope AS BLOB))),0) bytes FROM eval_cases WHERE version_id=?')
      .get(datasetVersionId) as { n: number; bytes: number }
    if (caseSize.n > 10000 || caseSize.bytes > 16 * 1024 * 1024) throw new Error('GOLD_RESOURCE_LIMIT')
    const cases = db
      .prepare('SELECT id,scope,availability FROM eval_cases WHERE version_id=? ORDER BY id LIMIT 10001')
      .all(datasetVersionId) as {
      id: string
      scope: string
      availability: string
    }[]
    return { version, rows, cases }
  }
  const initial = metadata(),
    fingerprint = payloadHash(JSON.stringify(initial))
  if (
    initial.version.state !== 'frozen' ||
    initial.version.frozen_at === null ||
    JSON.parse(initial.version.annotation_provenance) !== 'human_confirmed'
  )
    throw new Error('GOLD_NOT_HUMAN_CONFIRMED_FROZEN')
  const roots = datasetDependencyRoots(opened.vaultId, initial.cases, initial.rows)
  const authorize = () => {
    signal?.throwIfAborted()
    assertRegisteredKnowledgeConnection(db, opened.vaultId)
    if (access.policyStamp().epoch !== epoch) throw new Error('GOLD_PERMISSION_CHANGED')
    for (const rootRef of new Map(roots.map((root) => [rootKey(root), root])).values())
      for (const purpose of ['semantic_judgment', 'persistence'] as const)
        if (access.authorize({ rootRef, purpose, sink: { type: 'local' }, conversationId: null }).decision !== 'allowed')
          throw new Error('GOLD_SOURCE_RESTRICTED')
  }
  authorize()
  let payloadBytes = 0
  const atoms = initial.rows.map((row) => {
    if (row.availability !== 'available' || !row.payload_scope_key) throw new Error('GOLD_PAYLOAD_UNAVAILABLE')
    const [ownerType, ownerId, lifecycle] = parsePayloadScopeKey(row.payload_scope_key)
    if (ownerType !== 'dataset_version' || ownerId !== datasetVersionId) throw new Error('GOLD_SCOPE_MISMATCH')
    const scope: PayloadScope = { ownerType, ownerId, lifecycle }
    const payload = (id: string | null) => {
      if (!id) throw new Error('GOLD_PAYLOAD_UNAVAILABLE')
      const size = db
        .prepare('SELECT length(bytes) bytes FROM derived_payloads WHERE id=? AND scope_key=?')
        .get(id, row.payload_scope_key) as { bytes: number } | undefined
      if (!size) throw new Error('GOLD_PAYLOAD_UNAVAILABLE')
      payloadBytes += size.bytes
      if (size.bytes > 1024 * 1024 || payloadBytes > 64 * 1024 * 1024) throw new Error('GOLD_RESOURCE_LIMIT')
      const bytes = readDerivedPayload(db, id, scope)
      if (!bytes) throw new Error('GOLD_PAYLOAD_UNAVAILABLE')
      return bytes.toString('utf8')
    }
    const assertion = assertionSchema.parse(JSON.parse(payload(row.assertion_payload_id)))
    const origin = originSchema.parse(JSON.parse(row.human_origin!))
    if (origin.confirmedAt > initial.version.frozen_at!) throw new Error('GOLD_HUMAN_ORIGIN_INVALID')
    const atom = checkedGold({
      id: row.id!,
      datasetSourceKey: row.source_key!,
      rootRef: SourceRefSchema.parse({ vaultId: opened.vaultId, entityType: row.root_type, entityId: row.root_id }),
      originalHash: row.original_hash!,
      nativeSpans: JSON.parse(row.native_spans!),
      fact: assertion.fact,
      fieldAssertions: assertion.fieldAssertions,
      requiredContext: JSON.parse(payload(row.required_context_payload_id)),
      equivalencePolicy: JSON.parse(payload(row.equivalence_payload_id)),
      humanOrigin: { ...origin, basis: payload(row.human_basis_payload_id) }
    })
    if (
      JSON.stringify(units(atom)) !== JSON.stringify(z.array(z.string()).parse(JSON.parse(row.units!))) ||
      equivalenceMetadata.parse(JSON.parse(row.equivalence_policy!)).version !== atom.equivalencePolicy.version
    )
      throw new Error('GOLD_PAYLOAD_METADATA_MISMATCH')
    return atom
  })
  const originals = await validateGoldEvidenceOriginals(opened, atoms, signal)
  const assertCurrent = () => {
    authorize()
    if (payloadHash(JSON.stringify(metadata())) !== fingerprint) throw new Error('GOLD_DATASET_CHANGED')
    originals.assertCurrent()
  }
  assertCurrent()
  freeze(atoms)
  const byId = new Map(atoms.map((atom) => [atom.id, atom]))
  return Object.freeze({
    get atoms(): readonly GoldAtom[] {
      assertCurrent()
      return atoms
    },
    get bindings(): readonly GoldSourceBinding[] {
      assertCurrent()
      return originals.bindings
    },
    assertCurrent,
    match(atomId: string, evidence: readonly OriginalAnchor[]) {
      assertCurrent()
      const atom = byId.get(atomId)
      if (!atom) throw new Error('GOLD_ATOM_NOT_IN_DATASET')
      const result = matchGoldEvidence(atom, evidence)
      assertCurrent()
      return result
    }
  })
}
