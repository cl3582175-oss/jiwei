import type Database from 'better-sqlite3'
import { assertKnowledgeConnection } from '../db/knowledgeConnection'
import { payloadHash } from '../db/derivedPayloads'
import { captureOpenedAnnotationText } from './annotationReadSnapshot'
import {
  NativeSnapshotLimitError,
  NATIVE_SNAPSHOT_MAX_BYTES,
  NATIVE_SNAPSHOT_MAX_UNITS,
  type CapturedSourceText
} from './nativeReadSnapshot'

/** One consistent native-owner capture for an already-authorized request. Legacy
 * extraction is identified honestly; it is not proof of correspondence to original bytes. */
export function captureOpenedSourceText(
  connection: Database.Database,
  sourceId: string,
  maxBytes = NATIVE_SNAPSHOT_MAX_BYTES
): CapturedSourceText {
  assertKnowledgeConnection(connection)
  return connection.transaction(() => {
    const source = connection.prepare('SELECT asset_id FROM sources WHERE id=? AND deleted_at IS NULL').get(sourceId) as
      { asset_id: string | null } | undefined
    if (!source) throw new Error('SOURCE_UNAVAILABLE')
    const size = connection
      .prepare(
        'SELECT count(*) AS units,COALESCE(sum(length(CAST(text AS BLOB))+length(CAST(heading AS BLOB))+length(CAST(locator AS BLOB))+length(id)),0) AS bytes FROM source_segments WHERE source_id=?'
      )
      .get(sourceId) as { units: number; bytes: number }
    const aliasSize = connection
      .prepare(
        'SELECT count(*) AS units, COALESCE(sum(length(CAST(old_id AS BLOB))+length(CAST(new_id AS BLOB))),0) AS bytes FROM segment_aliases WHERE source_id=?'
      )
      .get(sourceId) as { units: number; bytes: number }
    if (size.units + aliasSize.units > NATIVE_SNAPSHOT_MAX_UNITS || size.bytes + aliasSize.bytes > maxBytes)
      throw new NativeSnapshotLimitError()
    const segments = (
      connection
        .prepare('SELECT id,source_id,ordinal,kind,text,heading,locator FROM source_segments WHERE source_id=? ORDER BY ordinal,id')
        .all(sourceId) as { id: string; source_id: string; ordinal: number; kind: string; text: string; heading: string; locator: string }[]
    ).map((row) => ({
      id: row.id,
      sourceId: row.source_id,
      ordinal: row.ordinal,
      kind: row.kind,
      text: row.text,
      heading: row.heading,
      locator: JSON.parse(row.locator) as Record<string, unknown>
    }))
    const aliases = connection
      .prepare('SELECT old_id AS oldId,new_id AS newId FROM segment_aliases WHERE source_id=? ORDER BY old_id')
      .all(sourceId) as { oldId: string; newId: string }[]
    const annotations = captureOpenedAnnotationText(connection, 'source', sourceId, maxBytes - size.bytes - aliasSize.bytes)
    if (size.units + aliasSize.units + annotations.length > NATIVE_SNAPSHOT_MAX_UNITS) throw new NativeSnapshotLimitError()
    const serialized = JSON.stringify({ sourceId, segments, aliases, annotations }),
      bytes = Buffer.byteLength(serialized)
    if (bytes > maxBytes) throw new NativeSnapshotLimitError()
    const pending = !!connection
      .prepare(
        "SELECT 1 FROM source_pages WHERE source_id=? AND need='scan' AND status<>'done' UNION ALL SELECT 1 FROM jobs WHERE dedupe_key=? AND status IN ('queued','running','paused') LIMIT 1"
      )
      .get(sourceId, `segment:${sourceId}`)
    return {
      kind: 'source' as const,
      sourceId,
      provenance: 'captured_current_legacy' as const,
      segments,
      aliases,
      annotations,
      textSnapshotHash: payloadHash(serialized),
      // Captured content-addressed original identity, not proof of legacy text alignment.
      originalHash: null,
      originalAssetId: source.asset_id,
      nativeStateHash: null,
      bytes,
      coverage: {
        capturedUnits: segments.length,
        text: 'extracted_text_complete' as const,
        original: 'unknown' as const,
        precision: 'unknown' as const,
        pending
      }
    }
  })()
}
