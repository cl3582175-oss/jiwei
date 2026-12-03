import { app } from 'electron'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash } from '../../src/main/db/derivedPayloads'
import { inspectChatTrace } from './knowledgeHealthTraceEvidence'

/** Observe actual imported PDF/native history. No source, revision, grant,
 * model result or evidence identity can be seeded through this helper. */
function readPdfStorage(directory: string, sourceId: string, messageId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('PDF_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('PDF_ISOLATED_DATABASE_REQUIRED')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      message = connection.prepare('SELECT content,citations,context,status FROM messages WHERE id=?').get(messageId),
      source = connection.prepare('SELECT id,kind,asset_id assetId,ai_excluded aiExcluded FROM sources WHERE id=?').get(sourceId) as {
        id: string
        kind: string
        assetId: string
        aiExcluded: number
      },
      snapshots = connection
        .prepare(
          `SELECT id,revision_id revisionId,native_binding nativeBinding,view,spans,
        content_hash contentHash,body_payload_id bodyPayloadId,auxiliary_payload_id auxiliaryPayloadId,availability
        FROM evidence_snapshots WHERE root_type='source' AND root_id=? ORDER BY id`
        )
        .all(sourceId) as {
        id: string
        revisionId: string | null
        nativeBinding: string | null
        view: string
        spans: string
        contentHash: string
        bodyPayloadId: string | null
        auxiliaryPayloadId: string | null
        availability: string
      }[]
    return {
      source,
      snapshots: snapshots.map((row) => ({
        ...row,
        nativeBinding: row.nativeBinding ? JSON.parse(row.nativeBinding) : null,
        spans: JSON.parse(row.spans)
      })),
      messageStoredHash: payloadHash(JSON.stringify(message)),
      changesBefore,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

export function inspectPdfEvidence(directory: string, sourceId: string, messageId: string) {
  return { ...readPdfStorage(directory, sourceId, messageId), trace: inspectChatTrace(directory, messageId) }
}

/** A body-free hash remains readable after evidence bytes have been destroyed. */
export function readPdfStoredMessageHash(directory: string, sourceId: string, messageId: string) {
  return readPdfStorage(directory, sourceId, messageId).messageStoredHash
}
