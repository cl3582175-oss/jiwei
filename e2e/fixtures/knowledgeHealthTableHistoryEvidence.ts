/** Engineering-only stored workbook input for the real draft/editor lifecycle.
 * Uses actual imported bytes, native XLSX parsing, grants and immutable storage;
 * no vectors, active-index activation, model or quality result is fabricated. */
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { parseXlsx } from '../../src/main/services/parsers/xlsx'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { createKnowledgeAccess, authorizedPayloadScope } from '../../src/main/services/knowledgeHealth/access'
import { captureOriginal, readOriginalAssetPath } from '../../src/main/services/knowledgeHealth/sourceInput'
import { RepresentationStore } from '../../src/main/services/ai/representationStore'

export async function prepareTableHistoryEvidence(dbPath: string, vaultId: string, sourceId: string) {
  const connection = openKnowledgeConnection(dbPath)
  try {
    registerPayloadFunctions(connection)
    const opened = { connection, vaultId },
      rootRef = { vaultId, entityType: 'source' as const, entityId: sourceId },
      access = createKnowledgeAccess(connection, vaultId),
      policy = access.policyStamp(),
      grant = access.authorize({ rootRef, purpose: 'persistence', sink: { type: 'local' }, conversationId: null }, policy),
      scope = authorizedPayloadScope(grant)
    if (!scope || grant.sourceClass !== 'knowledge') throw new Error('RESTRICTED')
    const original = await captureOriginal(opened, rootRef),
      { path, ext } = readOriginalAssetPath(opened, original.proof)
    if (ext !== 'xlsx') throw new Error('WORKBOOK_REQUIRED')
    const revisionId = uuidv7(),
      parserProfileId = uuidv7(),
      parsed = await parseXlsx(path, {
        nativeArtifact: true,
        tableStructure: true,
        sourceIRContext: { rootRef, snapshotHash: original.proof.snapshotHash, parserProfileId, revisionId }
      })
    if (!parsed.sourceIR || !parsed.semanticUnits) throw new Error('NATIVE_TABLE_MISSING')
    const sourceIR = parsed.sourceIR,
      semanticUnits = parsed.semanticUnits,
      layout = createLogicalContentLayout(sourceIR, semanticUnits, revisionId)
    original.assertCurrent()
    connection
      .transaction(() => {
        if (
          !authorizedPayloadScope(
            access.authorize({ rootRef, purpose: 'persistence', sink: { type: 'local' }, conversationId: null }, policy)
          )
        )
          throw new Error('PERMISSION_CHANGED')
        connection
          .prepare(
            "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-xlsx','native-v2','{}',?,?)"
          )
          .run(parserProfileId, payloadHash('native-v2'), Date.now())
        new RepresentationStore(opened).writeRevision({
          revision: { vaultId, id: revisionId },
          parentRevision: null,
          sourceIR,
          artifactBytes: parsed.nativeArtifact.bytes,
          scope,
          origin: 'machine',
          sourceEpoch: original.proof.sourceEpoch,
          recipeId: uuidv7(),
          author: 'machine',
          reasonCode: 'ENGINEERING_NATIVE_TABLE_SNAPSHOT',
          units: semanticUnits.map((unit) => {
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
      })
      .immediate()
    return {
      ref: rootRef,
      revisionId,
      cells: sourceIR.nodes.filter((node) => node.cell).map((node) => ({ id: node.id, cell: node.cell! })),
      baseline: inspectTableHistoryEvidence(dbPath, sourceId)
    }
  } finally {
    connection.close()
  }
}

export function inspectTableHistoryEvidence(dbPath: string, sourceId: string) {
  const connection = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    return {
      source: connection.prepare('SELECT asset_id,title,original_name,kind FROM sources WHERE id=?').get(sourceId),
      machine: connection
        .prepare("SELECT id,content_hash,origin FROM representation_revisions WHERE root_type='source' AND root_id=? ORDER BY id")
        .all(sourceId),
      active: connection.prepare('SELECT * FROM active_index ORDER BY key').all(),
      publications: connection.prepare('SELECT count(*) AS count FROM index_publications').get()
    }
  } finally {
    connection.close()
  }
}

/** Real isolated preference write failure; manual-draft storage stays writable. */
export function setTableHistoryLayoutWriteFault(dbPath: string, enabled: boolean) {
  const connection = openKnowledgeConnection(dbPath)
  try {
    if (enabled)
      connection.exec(
        "CREATE TRIGGER controlled_table_layout_failure BEFORE INSERT ON ui_states WHEN NEW.component_id='location-prefs:v1' BEGIN SELECT RAISE(ABORT,'CONTROLLED_LAYOUT_WRITE_FAILURE'); END;"
      )
    else connection.exec('DROP TRIGGER IF EXISTS controlled_table_layout_failure')
  } finally {
    connection.close()
  }
}
