import type Database from 'better-sqlite3'
import { deriveDoc } from '../lib/derive'
import { decodeNoteState } from '../lib/noteStateCodec'
import { payloadHash } from '../db/derivedPayloads'
import { assertKnowledgeConnection } from '../db/knowledgeConnection'
import { NativeSnapshotLimitError, NATIVE_SNAPSHOT_MAX_BYTES, NATIVE_SNAPSHOT_MAX_UNITS, type CapturedNoteText } from './nativeReadSnapshot'
import { readOpenedNoteState } from './noteStoredState'
import { captureOpenedAnnotationText } from './annotationReadSnapshot'

export { decodeNoteState } from '../lib/noteStateCodec'
export function captureOpenedNoteText(
  connection: Database.Database,
  noteId: string,
  maxBytes = NATIVE_SNAPSHOT_MAX_BYTES
): CapturedNoteText {
  assertKnowledgeConnection(connection)
  return connection.transaction(() => {
    if (!connection.prepare('SELECT 1 FROM notes WHERE id=? AND deleted_at IS NULL').get(noteId)) throw new Error('SOURCE_UNAVAILABLE')
    const size = connection
      .prepare(
        'SELECT COALESCE((SELECT length(state) FROM note_docs WHERE note_id=?),0)+COALESCE((SELECT sum(length("update")) FROM note_updates WHERE note_id=?),0) AS bytes'
      )
      .get(noteId, noteId) as { bytes: number }
    if (size.bytes > maxBytes) throw new NativeSnapshotLimitError()
    const state = readOpenedNoteState(connection, noteId),
      { doc, embeds } = decodeNoteState(state),
      derived = deriveDoc(doc, embeds)
    if (derived.blocks.length > NATIVE_SNAPSHOT_MAX_UNITS) throw new NativeSnapshotLimitError()
    const assets = JSON.stringify(derived.assetIds)
    const imageSize = connection
      .prepare(
        'SELECT COALESCE(sum(length(CAST(text AS BLOB))),0) AS bytes FROM asset_texts WHERE asset_id IN (SELECT value FROM json_each(?))'
      )
      .get(assets) as { bytes: number }
    if (size.bytes + imageSize.bytes > maxBytes) throw new NativeSnapshotLimitError()
    const recognizedTexts = connection
      .prepare('SELECT asset_id AS assetId,text FROM asset_texts WHERE asset_id IN (SELECT value FROM json_each(?)) ORDER BY asset_id')
      .all(assets) as { assetId: string; text: string }[]
    const annotations = captureOpenedAnnotationText(connection, 'note', noteId, maxBytes - size.bytes - imageSize.bytes)
    if (derived.blocks.length + annotations.length > NATIVE_SNAPSHOT_MAX_UNITS) throw new NativeSnapshotLimitError()
    const serialized = JSON.stringify({ noteId, doc, embeds, recognizedTexts, annotations }),
      bytes = Buffer.byteLength(serialized)
    if (bytes > maxBytes) throw new NativeSnapshotLimitError()
    const nativeStateHash = payloadHash(state)
    return {
      kind: 'note' as const,
      noteId,
      provenance: 'captured_native_state' as const,
      doc,
      embeds,
      blocks: derived.blocks,
      recognizedTexts,
      annotations,
      nativeStateHash,
      originalHash: nativeStateHash,
      textSnapshotHash: payloadHash(serialized),
      bytes,
      coverage: {
        capturedUnits: derived.blocks.length,
        text: 'native_state_complete' as const,
        original: 'unknown' as const,
        precision: 'native_unit' as const,
        pending: false
      }
    }
  })()
}
