import type Database from 'better-sqlite3'
import { payloadHash } from '../../db/derivedPayloads'

type Publication = {
  id: string
  created_at: number
  to_manifest_id: string
  from_manifest_id: string
  availability: string
  gate_values: string
  decision: string
  consumed_at: number | null
  preview_availability: string
  idempotency_key_hash: string | null
}
/** Capture exactly the publication/gate/consumed-preview join used by closure.
 * Qualification remains in its existing owner; this guards its synchronous commit. */
export function captureIssueResolutionPublication(db: Database.Database, manifestId: string, evalRunId: string) {
  const read = () =>
    db
      .prepare(
        `SELECT p.id,p.created_at,p.to_manifest_id,p.from_manifest_id,p.availability,g."values" gate_values,g.decision,
    x.consumed_at,x.availability preview_availability,p.idempotency_key_hash FROM index_publications p JOIN quality_gate_runs g ON g.id=p.gate_run_id
    JOIN change_previews x ON x.id=p.preview_id WHERE p.to_manifest_id=? AND g.eval_run_id=? ORDER BY p.rowid DESC LIMIT 1`
      )
      .get(manifestId, evalRunId) as Publication | undefined
  const publication = read(),
    identity = payloadHash(JSON.stringify(publication ?? null))
  return {
    publication,
    identity,
    assertCurrent() {
      if (payloadHash(JSON.stringify(read() ?? null)) !== identity) throw new Error('STALE_INPUT')
    }
  }
}
