/** Generated fixture data only. Runs in isolated Electron; no product bypass or provider. */
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { RepresentationStore } from '../../src/main/services/ai/representationStore'
import { representationBundle } from '../../src/main/services/ai/__tests__/representationFixture'
import { encryptRecordingBytes, recoveryCode, wrapRecovery } from '../../src/main/lib/recordingCrypto'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { v7 as uuid } from 'uuid'
export function seedRevision(dbPath: string, vaultId: string) {
  const connection = openKnowledgeConnection(dbPath)
  try {
    registerPayloadFunctions(connection)
    const bundle = representationBundle(connection, vaultId)
    bundle.scope.lifecycle = JSON.stringify(['source', bundle.scope.rootId, null])
    new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
    return {
      ref: bundle.sourceIR.rootRef,
      revisionId: bundle.revision.id,
      location: bundle.sourceIR.nodes[0].nativeRefs[0].location,
      rowId: bundle.sourceIR.nodes[0].id
    }
  } finally {
    connection.close()
  }
}
export async function seedRecording(dbPath: string, directory: string, id: string, bytes: number[], encrypted = false) {
  const connection = openKnowledgeConnection(dbPath)
  try {
    registerPayloadFunctions(connection)
    connection
      .prepare("INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES(?,?,'recording','library',1,1,1)")
      .run(id, encrypted ? 'Locked recording fixture' : 'Original recording fixture')
    connection
      .prepare(
        "INSERT INTO recordings(id,source_id,scene,status,tracks,started_at,duration_ms,created_at,updated_at) VALUES(?,?,'thought','ready','[\"mic\"]',1,600,1,1)"
      )
      .run(id, id)
    const folder = join(directory, 'recordings', id)
    mkdirSync(folder, { recursive: true })
    if (encrypted) {
      const dek = randomBytes(32),
        keyId = randomBytes(16),
        code = recoveryCode()
      await encryptRecordingBytes(new Uint8Array(bytes), join(folder, 'mix.webm.enc'), dek, keyId)
      connection
        .prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)')
        .run('recording.key.recovery', JSON.stringify(await wrapRecovery(dek, code, keyId)))
      connection.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run('recording.encryption', 'on')
      dek.fill(0)
      return code
    }
    writeFileSync(join(folder, 'mix.webm'), Buffer.from(bytes))
    return null
  } finally {
    connection.close()
  }
}

export async function seedMediaRevision(dbPath: string, vaultId: string, sourceId: string) {
  const { payloadHash } = await import('../../src/main/db/derivedPayloads')
  const connection = openKnowledgeConnection(dbPath)
  try {
    registerPayloadFunctions(connection)
    const root = { vaultId, entityType: 'source' as const, entityId: sourceId },
      source = connection.prepare('SELECT asset_id FROM sources WHERE id=?').get(sourceId) as { asset_id: string },
      ids = [uuid(), uuid()]
    ids.forEach((id, i) =>
      connection
        .prepare(
          "INSERT INTO source_segments(id,source_id,ordinal,kind,text,locator,hash,created_at,updated_at) VALUES(?, ?, ?, 'paragraph', '完整正文', '{}', ?, 1, 1)"
        )
        .run(id, sourceId, i, payloadHash('完整正文'))
    )
    let bundle = representationBundle(connection, vaultId, { root, nativeId: ids[0] })
    bundle = JSON.parse(
      JSON.stringify(bundle, (key, value) => (key === 'snapshotHash' || key === 'sourceSnapshotHash' ? source.asset_id : value))
    )
    bundle.artifactBytes = Buffer.from('immutable raw parser bytes')
    bundle.scope = { rootType: 'source', rootId: sourceId, lifecycle: JSON.stringify(['source', sourceId, null]) }
    bundle.sourceEpoch = (
      connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id=?").get(sourceId) as { epoch: number }
    ).epoch
    const first = bundle.sourceIR.nodes[0],
      spans = ids.map((id, i) => ({
        ...first.nativeRefs[0],
        unitId: i ? uuid() : first.id,
        location: {
          kind: 'media' as const,
          revisionId: bundle.revision.id,
          precision: 'unit' as const,
          validationStatus: 'verified' as const,
          startMs: i ? 375.5 : 0,
          endMs: i ? 750.75 : 250,
          segmentId: id
        }
      }))
    bundle.sourceIR.nodes = spans.map((span, i) => ({ ...first, id: span.unitId, order: i, nativeRefs: [span] }))
    bundle.sourceIR.sourceMaps = [{ ...bundle.sourceIR.sourceMaps[0], nativeSpan: spans[0] }]
    bundle.sourceIR.contentInventory = { ...bundle.sourceIR.contentInventory, represented: { spans } }
    bundle.units[0].unit.nativeRefs = [spans[0]]
    bundle.units[0].unit.orderedSpans = [spans[0]]
    bundle.units[0].stableOwner = { type: 'segment', id: ids[0] }
    bundle.nativeMappings = spans.map((span, i) => ({ nodeId: span.unitId, type: 'segment', id: ids[i] }))
    const store = new RepresentationStore({ connection, vaultId })
    store.writeRevision(bundle)
    const lexicalId = uuid(),
      hash = payloadHash('preview-media-engineering')
    connection
      .prepare(
        "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'chunk-body-v1','building',1)"
      )
      .run(lexicalId, hash)
    const manifest = store.createManifest({
      id: { vaultId, id: uuid() },
      baseManifest: null,
      roots: [{ root, revision: bundle.revision }],
      projectionEntries: [],
      lexicalEntries: [],
      lexicalBinding: {
        lexicalIndexId: lexicalId,
        generation: 1,
        schemaHash: hash,
        serializationVersion: 'chunk-body-v1',
        memberHash: payloadHash('[]')
      },
      vectorBinding: { state: 'vector_unavailable', reasonCode: 'NO_MODEL' },
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash: hash,
      purpose: 'ingest'
    })
    store.activate(
      {
        publication: { vaultId, id: uuid() },
        manifest: manifest.ref,
        expectedActive: null,
        proof: {
          memberHash: manifest.memberHash,
          strategyHash: hash,
          policyEpoch: (connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }).epoch,
          permissionHash: hash,
          sourceEpochs: [{ revisionId: bundle.revision.id, epoch: bundle.sourceEpoch }]
        },
        actor: 'engineering-fixture',
        reasonCode: 'FIXTURE',
        gateRun: null,
        preview: null,
        rollbackOf: null
      },
      { validate: () => true }
    )
    return { ref: root, revisionId: bundle.revision.id, locations: spans.map((s) => s.location) }
  } finally {
    connection.close()
  }
}

export function seedDamagedLegacyExtraction(dbPath: string, indexedSourceId: string, failure: 'locator' | 'limit') {
  const connection = openKnowledgeConnection(dbPath)
  try {
    registerPayloadFunctions(connection)
    return connection.transaction(() => {
      const selected = connection
        .prepare(
          `SELECT e.revision_id revisionId
             FROM active_index a JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id
             WHERE a.key='retrieval' AND e.root_type='source' AND e.root_id=?`
        )
        .get(indexedSourceId) as { revisionId: string } | undefined
      if (!selected) throw new Error('LEGACY_PREVIEW_FIXTURE_REQUIRES_INDEXED_ORIGINAL')
      // A legacy source without a selected revision can still reference valid
      // original bytes. Use the file imported by the neighboring indexed source.
      const sourceId = uuid(),
        segmentId = uuid(),
        insert = connection
          .prepare(
            `INSERT INTO sources(id,title,kind,space,asset_id,accessed_at,created_at,updated_at)
             SELECT ?,'Damaged legacy extraction fixture',kind,space,asset_id,1,1,1 FROM sources WHERE id=? AND asset_id IS NOT NULL`
          )
          .run(sourceId, indexedSourceId)
      if (insert.changes !== 1) throw new Error('LEGACY_PREVIEW_FIXTURE_REQUIRES_FILE_ASSET')
      connection
        .prepare(
          `INSERT INTO source_segments(id,source_id,ordinal,kind,text,locator,hash,created_at,updated_at)
           VALUES(?,?,0,'paragraph','Legacy extraction','{}','legacy-preview-fixture',1,1)`
        )
        .run(segmentId, sourceId)
      if (failure === 'locator') connection.prepare('UPDATE source_segments SET locator=? WHERE id=?').run('{broken', segmentId)
      else connection.prepare('UPDATE source_segments SET text=CAST(zeroblob(?) AS TEXT) WHERE id=?').run(64 * 1024 * 1024 + 1, segmentId)
      return { sourceId, revisionId: selected.revisionId }
    })()
  } finally {
    connection.close()
  }
}
