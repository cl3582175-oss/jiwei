/** Isolated engineering fixture. Actual stored Yjs -> native parser -> immutable
 * store, with the real current persistence grant. This is not ordinary ingest
 * activation, a queue/worker attestation, a model, or a quality result. */
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { readOpenedNoteState } from '../../src/main/services/noteStoredState'
import { createNativeNoteArtifact, buildNativeUnits } from '../../src/main/services/parsers/nativeUnits'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { createKnowledgeAccess, authorizedPayloadScope } from '../../src/main/services/knowledgeHealth/access'
import { RepresentationStore } from '../../src/main/services/ai/representationStore'

export function prepareDraftEvidence(dbPath: string, vaultId: string, noteId: string, parentRevisionId?: string) {
  const connection = openKnowledgeConnection(dbPath)
  try {
    connection.pragma('foreign_keys=ON')
    registerPayloadFunctions(connection)
    return connection
      .transaction(() => {
        const rootRef = { vaultId, entityType: 'note' as const, entityId: noteId },
          access = createKnowledgeAccess(connection, vaultId),
          grant = access.authorize({ rootRef, purpose: 'persistence', sink: { type: 'local' }, conversationId: null }),
          scope = authorizedPayloadScope(grant)
        if (!scope || grant.sourceClass !== 'knowledge') throw new Error('RESTRICTED')
        const state = readOpenedNoteState(connection, noteId),
          artifact = createNativeNoteArtifact(noteId, state),
          revisionId = uuidv7(),
          parserProfileId = uuidv7(),
          parsed = buildNativeUnits(artifact, { rootRef, snapshotHash: payloadHash(state), parserProfileId, revisionId }),
          layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId),
          sourceEpoch = (
            connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id=?").get(noteId) as {
              epoch: number
            }
          ).epoch
        connection
          .prepare(
            "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v2','{}',?,?)"
          )
          .run(parserProfileId, payloadHash(JSON.stringify({ engine: 'jiwei-native-input', version: 'native-v2' })), Date.now())
        new RepresentationStore({ connection, vaultId }).writeRevision({
          revision: { vaultId, id: revisionId },
          parentRevision: parentRevisionId ? { vaultId, id: parentRevisionId } : null,
          sourceIR: parsed.sourceIR,
          artifactBytes: artifact.bytes,
          scope,
          origin: 'machine',
          sourceEpoch,
          recipeId: uuidv7(),
          author: 'machine',
          reasonCode: 'ENGINEERING_NATIVE_SNAPSHOT',
          units: parsed.semanticUnits.map((unit) => {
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
        const node = parsed.sourceIR.nodes.find((node) => node.text?.includes('ORIGINAL_DRAFT_FACT'))!
        if (!node) throw new Error('ENGINEERING_SOURCE_MISSING')
        return {
          ref: rootRef,
          revisionId,
          unitIds: parsed.semanticUnits.map((unit) => unit.unitId),
          anchor: layout.textMap.resolve(node.nativeRefs[0]).span,
          editableSpans: parsed.sourceIR.sourceMaps.map((entry) => layout.textMap.resolve(entry.nativeSpan).span),
          beforeHash: payloadHash(node.text!),
          baseline: inspectDraftEvidence(connection, noteId)
        }
      })
      .immediate()
  } finally {
    connection.close()
  }
}
function inspectDraftEvidence(connection: ReturnType<typeof openKnowledgeConnection>, noteId: string) {
  return {
    yjs: payloadHash(readOpenedNoteState(connection, noteId)),
    blocks: payloadHash(JSON.stringify(connection.prepare('SELECT * FROM blocks WHERE note_id=? ORDER BY id').all(noteId))),
    machine: connection
      .prepare("SELECT id,content_hash,origin FROM representation_revisions WHERE root_type='note' AND root_id=? ORDER BY id")
      .all(noteId),
    active: connection.prepare('SELECT * FROM active_index ORDER BY key').all(),
    publications: connection.prepare('SELECT count(*) AS count FROM index_publications').get()
  }
}
export function inspectSavedDraftEvidence(dbPath: string, noteId: string) {
  const connection = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    return {
      originals: inspectDraftEvidence(connection, noteId),
      edits: connection.prepare('SELECT edit_sequence,action FROM representation_draft_edits ORDER BY edit_sequence').all(),
      constraints: connection
        .prepare('SELECT draft_id,edit_sequence,operation,availability FROM manual_unit_constraints ORDER BY edit_sequence,id')
        .all()
    }
  } finally {
    connection.close()
  }
}

/** Controlled actual SQLite write failure in an isolated Electron test vault.
 * This creates no production API, fabricated receipt or queue result. */
export function setDraftWriteFault(dbPath: string, enabled: boolean) {
  const connection = openKnowledgeConnection(dbPath)
  try {
    if (enabled)
      connection.exec(
        "CREATE TRIGGER controlled_draft_write_failure BEFORE INSERT ON representation_draft_edits BEGIN SELECT RAISE(ABORT,'CONTROLLED_DRAFT_WRITE_FAILURE'); END;"
      )
    else connection.exec('DROP TRIGGER controlled_draft_write_failure')
  } finally {
    connection.close()
  }
}
