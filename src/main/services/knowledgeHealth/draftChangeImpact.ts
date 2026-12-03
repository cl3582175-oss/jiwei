import type Database from 'better-sqlite3'
import type { Measured, SourceRef } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'

const caseMembership = `(json_type(c.scope)='null' OR
  EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(c.scope) THEN c.scope ELSE '[]' END) s
    WHERE json_extract(CASE WHEN json_valid(s.value) THEN s.value ELSE '{}' END,'$.vaultId')=?
      AND json_extract(CASE WHEN json_valid(s.value) THEN s.value ELSE '{}' END,'$.entityType')=?
      AND json_extract(CASE WHEN json_valid(s.value) THEN s.value ELSE '{}' END,'$.entityId')=?)
  OR EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(c.expected_atom_refs) THEN c.expected_atom_refs ELSE '[]' END) a
    JOIN eval_evidence_atoms e ON e.dataset_version_id=c.version_id AND
      (e.id=a.value OR e.id=json_extract(CASE WHEN json_valid(a.value) THEN a.value ELSE '{}' END,'$.id'))
    WHERE e.root_type=? AND e.root_id=?))`

/** Authorized source owner supplies the root. This is a consistent metadata
 * snapshot, never a grant to read question/answer/evidence bodies. */
export function readDraftImpactDependencies(connection: Database.Database, root: SourceRef, revisionId: string) {
  return connection.transaction(() => {
    const indexes = connection
        .prepare(
          `SELECT m.manifest_id id,i.state,i.member_hash FROM index_manifest_entries m
        JOIN index_manifests i ON i.id=m.manifest_id WHERE m.revision_id=? OR
          (m.root_type=? AND m.root_id=? AND m.manifest_id=(SELECT manifest_id FROM active_index WHERE key='retrieval'))
        ORDER BY m.manifest_id`
        )
        // A current draft can replace the same root's serving index even when
        // that index uses a different immutable revision than the draft base.
        .all(revisionId, root.entityType, root.entityId) as { id: string }[],
      evidence = connection
        .prepare(
          `SELECT id,revision_id,content_hash,availability,body_payload_id,auxiliary_payload_id
        FROM evidence_snapshots WHERE vault_id=? AND root_type=? AND root_id=? ORDER BY id`
        )
        .all(root.vaultId, root.entityType, root.entityId),
      bundles = connection
        .prepare(
          `SELECT m.id,m.bundle_id,m.evidence_id,b.content_hash FROM evidence_bundle_members m
        JOIN evidence_bundles b ON b.id=m.bundle_id JOIN evidence_snapshots e ON e.id=m.evidence_id
        WHERE e.vault_id=? AND e.root_type=? AND e.root_id=? ORDER BY m.id`
        )
        .all(root.vaultId, root.entityType, root.entityId) as { bundle_id: string }[],
      citations = connection
        .prepare(
          `SELECT c.* FROM citation_entries c WHERE
        EXISTS(SELECT 1 FROM evidence_snapshots e WHERE e.id=c.evidence_id AND e.vault_id=? AND e.root_type=? AND e.root_id=?)
        OR EXISTS(SELECT 1 FROM evidence_bundle_members m JOIN evidence_snapshots e ON e.id=m.evidence_id
          WHERE m.bundle_id=c.bundle_id AND e.vault_id=? AND e.root_type=? AND e.root_id=?) ORDER BY c.id`
        )
        .all(root.vaultId, root.entityType, root.entityId, root.vaultId, root.entityType, root.entityId),
      cases = connection
        .prepare(`SELECT c.* FROM eval_cases c WHERE ${caseMembership} ORDER BY c.id`)
        .all(root.vaultId, root.entityType, root.entityId, root.entityType, root.entityId) as { id: string; availability: string }[],
      caseCollectionAvailable = connection
        .prepare(
          `SELECT EXISTS(SELECT 1 FROM eval_cases c JOIN eval_dataset_versions v ON v.id=c.version_id
        JOIN eval_datasets d ON d.id=v.dataset_id WHERE c.availability='available' AND d.deleted_at IS NULL) available`
        )
        .get() as { available: number },
      caseCount: Measured<number> =
        cases.length || caseCollectionAvailable.available
          ? { state: 'known', value: cases.length }
          : { state: 'unavailable', value: null, reasonCode: 'EVALUATION_CASES_UNAVAILABLE' },
      atoms = connection
        .prepare('SELECT * FROM eval_evidence_atoms WHERE root_type=? AND root_id=? ORDER BY id')
        .all(root.entityType, root.entityId)
    return {
      indexIds: indexes.map((item) => item.id),
      evidenceBundleIds: [...new Set(bundles.map((item) => item.bundle_id))].sort(),
      caseIds: cases.map((item) => item.id),
      caseCount,
      observedCitationCount: citations.length,
      hash: payloadHash(JSON.stringify({ indexes, evidence, bundles, citations, cases, caseCount, atoms }))
    }
  })()
}
