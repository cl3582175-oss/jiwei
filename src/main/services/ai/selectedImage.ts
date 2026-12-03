import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { storedAssetPath } from '../assetPaths'
import { verifyAsset } from '../knowledgeHealth/sourceInput'
import { assertOwnedReadSession, type RequestReadSession } from './requestReadSession'

/** Read the selected original, never the source's newly current asset pointer.
 * Legacy text remains of unknown correspondence to these independently verified bytes. */
export async function selectedSourceImage(
  reader: RequestReadSession,
  sourceId: string
): Promise<{ data: Buffer; mediaType: string } | null> {
  assertOwnedReadSession(reader)
  const read = reader.readRoot({ vaultId: reader.vaultId, entityType: 'source', entityId: sourceId })
  const hash =
    read.kind === 'transient_snapshot'
      ? read.snapshot.kind === 'source'
        ? read.snapshot.originalAssetId
        : null
      : read.revision.sourceIR?.snapshotHash
  if (!hash) return null
  const row = reader.connection.prepare('SELECT ext,mime FROM assets WHERE id=?').get(hash) as
    { ext: string; mime: string | null } | undefined
  if (!row || !row.mime?.startsWith('image/')) return null
  const proof = await verifyAsset(reader, hash)
  reader.assertCurrent()
  const base = assertKnowledgeConnection(reader.connection)
  const data = await readFile(storedAssetPath(join(dirname(base), 'assets'), hash, row.ext))
  proof.assertCurrent()
  reader.assertCurrent()
  if (createHash('sha256').update(data).digest('hex') !== hash) throw new Error('SOURCE_INTEGRITY')
  return { data, mediaType: row.mime }
}
