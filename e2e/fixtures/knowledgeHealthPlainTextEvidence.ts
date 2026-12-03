/** Generated text only: actual original-byte parser and immutable store, without
 * an embedding model, ordinary ingest activation or a quality attestation. */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { storedAssetPath } from '../../src/main/services/assetPaths'
import { documentTextArtifact } from '../../src/main/services/parsers/documentText'
import { documentSourceIR } from '../../src/main/services/parsers/sourceIR'
import { deriveDocumentUnits } from '../../src/main/services/parsers/documentUnits'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { authorizedPayloadScope, createKnowledgeAccess } from '../../src/main/services/knowledgeHealth/access'
import { RepresentationStore } from '../../src/main/services/ai/representationStore'
export {
  observeProjectionCacheWire as observePlainTextModelWire,
  projectionCacheWire as plainTextModelWire,
  stopProjectionCacheWire as stopPlainTextModelWire
} from './knowledgeHealthProjectionCacheEvidence'

export function preparePlainTextEvidence(dbPath: string, vaultId: string, sourceId: string, format: 'txt' | 'md' = 'txt') {
  const connection = openKnowledgeConnection(dbPath)
  try {
    registerPayloadFunctions(connection)
    return connection
      .transaction(() => {
        const ref = { vaultId, entityType: 'source' as const, entityId: sourceId },
          source = connection.prepare('SELECT asset_id FROM sources WHERE id=?').get(sourceId) as { asset_id: string },
          bytes = readFileSync(storedAssetPath(join(dirname(dbPath), 'assets'), source.asset_id, format)),
          artifact = documentTextArtifact(bytes, format),
          revisionId = uuidv7(),
          parserProfileId = uuidv7(),
          sourceIR = documentSourceIR(artifact, { rootRef: ref, snapshotHash: payloadHash(bytes), parserProfileId, revisionId }),
          units = deriveDocumentUnits(sourceIR),
          layout = createLogicalContentLayout(sourceIR, units, revisionId),
          grant = createKnowledgeAccess(connection, vaultId).authorize({
            rootRef: ref,
            purpose: 'persistence',
            sink: { type: 'local' },
            conversationId: null
          }),
          scope = authorizedPayloadScope(grant)
        if (!scope || grant.sourceClass !== 'knowledge') throw new Error('RESTRICTED')
        connection
          .prepare(
            "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-original-text','1','{}',?,?)"
          )
          .run(parserProfileId, payloadHash('plain-text-anchor-engineering-' + revisionId), Date.now())
        const sourceEpoch = (
          connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id=?").get(sourceId) as {
            epoch: number
          }
        ).epoch
        new RepresentationStore({ connection, vaultId }).writeRevision({
          revision: { vaultId, id: revisionId },
          parentRevision: null,
          sourceIR,
          artifactBytes: artifact.bytes,
          scope,
          origin: 'machine',
          sourceEpoch,
          recipeId: uuidv7(),
          author: 'machine',
          reasonCode: 'ENGINEERING_ORIGINAL_TEXT_SNAPSHOT',
          units: units.map((unit) => {
            const text = layout.content(layout.bodies.get(unit.unitId)!)
            return {
              unit,
              chunkId: uuidv7(),
              text,
              contentHash: payloadHash(text),
              stableOwner: { type: 'semantic_unit', id: unit.unitId }
            }
          }),
          projections: [],
          nativeMappings: []
        })
        return {
          ref,
          revisionId,
          format: artifact.format,
          artifactHash: artifact.hash,
          assetId: source.asset_id,
          sourceHash: payloadHash(bytes),
          nodes: sourceIR.nodes
            .filter((node) => node.text?.startsWith('ANCHOR-'))
            .map((node) => ({
              id: node.id,
              text: node.text!,
              location: node.nativeRefs[0].location
            }))
        }
      })
      .immediate()
  } finally {
    connection.close()
  }
}

export function inspectPlainTextRuntime(dbPath: string, sourceId: string, format: 'txt' | 'md' = 'txt') {
  const connection = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    const source = connection.prepare('SELECT asset_id FROM sources WHERE id=?').get(sourceId) as { asset_id: string }
    return {
      providers: (connection.prepare('SELECT count(*) AS count FROM providers').get() as { count: number }).count,
      messages: (connection.prepare('SELECT count(*) AS count FROM messages').get() as { count: number }).count,
      storedOriginalHash: payloadHash(readFileSync(storedAssetPath(join(dirname(dbPath), 'assets'), source.asset_id, format)))
    }
  } finally {
    connection.close()
  }
}
