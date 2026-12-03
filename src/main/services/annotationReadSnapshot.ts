import type Database from 'better-sqlite3'
import { assertKnowledgeConnection } from '../db/knowledgeConnection'
import { NativeSnapshotLimitError, NATIVE_SNAPSHOT_MAX_UNITS, type CapturedAnnotationText } from './nativeReadSnapshot'

/** Called inside the native owner's capture transaction, after its root grant.
 * A saved quotation/selector is navigation data, never proof of original text. */
export function captureOpenedAnnotationText(connection: Database.Database, type: 'note' | 'source', id: string, maxBytes: number) {
  assertKnowledgeConnection(connection)
  const where = 'target_type=? AND target_id=? AND deleted_at IS NULL AND body IS NOT NULL AND length(trim(body))>0',
    size = connection
      .prepare(
        `SELECT count(*) units,coalesce(sum(length(CAST(body AS BLOB))+length(CAST(id AS BLOB))+length(CAST(motivation AS BLOB))+32),0) bytes FROM annotations WHERE ${where}`
      )
      .get(type, id) as { units: number; bytes: number }
  if (size.units > NATIVE_SNAPSHOT_MAX_UNITS || size.bytes > maxBytes) throw new NativeSnapshotLimitError()
  const annotations = connection
    .prepare(`SELECT id,motivation,body,updated_at updatedAt FROM annotations WHERE ${where} ORDER BY id`)
    .all(type, id) as CapturedAnnotationText[]
  if (Buffer.byteLength(JSON.stringify(annotations)) > maxBytes) throw new NativeSnapshotLimitError()
  return annotations
}
