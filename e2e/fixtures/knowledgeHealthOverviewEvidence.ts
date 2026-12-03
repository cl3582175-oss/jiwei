import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash, putDerivedPayload, payloadScopeKey } from '../../src/main/db/derivedPayloads'
import { representationBundle } from '../../src/main/services/ai/__tests__/representationFixture'
import { RepresentationStore, type RevisionBundle } from '../../src/main/services/ai/representationStore'
import { authorizedPayloadScope, createKnowledgeAccess } from '../../src/main/services/knowledgeHealth/access'
import { captureOriginal } from '../../src/main/services/knowledgeHealth/sourceInput'
import type { SourceCapabilities } from '../../src/shared/knowledgeHealth'

/** Generated, disposable engineering evidence. Uses real storage/hash/scope/manifest guards;
 * it tests presentation of stored evidence, not parser or detector quality. No production hook. */
export async function installOverviewEvidence(filename: string, vaultId: string) {
  const db = openKnowledgeConnection(filename)
  try {
    registerPayloadFunctions(db)
    const opened = { connection: db, vaultId }
    const store = new RepresentationStore(opened)
    if (store.active()) throw new Error('FIXTURE_REQUIRES_EMPTY_MANIFEST')
    const access = createKnowledgeAccess(db, vaultId)
    const supported = { status: 'supported' as const }
    const unavailable = { status: 'unavailable' as const, reasonCode: 'FIXTURE_NO_PARSER' }
    const cases: { name: string; capabilities: SourceCapabilities }[] = [
      { name: 'supported', capabilities: { parse: supported, preview: supported, locate: supported, edit: supported } },
      {
        name: 'partial',
        capabilities: {
          parse: { status: 'partial', reasonCode: 'FIXTURE_PARTIAL_FORMAT' },
          preview: supported,
          locate: { status: 'partial', reasonCode: 'FIXTURE_UNIT_PRECISION' },
          edit: unavailable
        }
      },
      { name: 'preview', capabilities: { parse: unavailable, preview: supported, locate: unavailable, edit: unavailable } },
      { name: 'unavailable', capabilities: { parse: unavailable, preview: unavailable, locate: unavailable, edit: unavailable } }
    ]
    const bundles: RevisionBundle[] = []
    for (const [caseIndex, entry] of cases.entries()) {
      const rootId = `overview-${entry.name}`
      db.prepare('INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,?,1,1,1,1)').run(
        rootId,
        `Overview evidence ${entry.name}`
      )
      const blocks = Array.from({ length: 4 }, (_, i) => `${rootId}-block-${i + 1}`)
      for (const [i, block] of blocks.entries())
        db.prepare(
          "INSERT INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES(?,?,'paragraph','body',?,'Generated native content',?,1,1)"
        ).run(block, rootId, i, payloadHash('Generated native content'))
      let bundle = representationBundle(db, vaultId, { root: { vaultId, entityType: 'note', entityId: rootId }, nativeId: blocks[0] })
      const original = await captureOriginal(opened, bundle.sourceIR.rootRef)
      bundle = JSON.parse(
        JSON.stringify(bundle, (key, value) =>
          key === 'sourceSnapshotHash' || key === 'snapshotHash' ? original.proof.snapshotHash : value
        )
      )
      // Buffer JSON form is not the immutable byte payload accepted by the storage owner.
      bundle.artifactBytes = Buffer.from('immutable raw parser bytes')
      bundle.sourceEpoch = original.proof.sourceEpoch
      bundle.scope = authorizedPayloadScope(
        access.authorize({ rootRef: bundle.sourceIR.rootRef, purpose: 'persistence', sink: { type: 'local' }, conversationId: null })
      )!
      bundle.sourceIR.capabilities = entry.capabilities
      const first = bundle.sourceIR.nodes[0]
      const spans = blocks.map((block, i) => ({
        ...first.nativeRefs[0],
        unitId: i ? uuidv7() : first.id,
        location: { ...first.nativeRefs[0].location, kind: 'block' as const, blockId: block, start: 0, end: 4, precision: 'unit' as const }
      }))
      bundle.sourceIR.nodes = spans.map((span, i) => ({ ...first, id: span.unitId, order: i, nativeRefs: [span] }))
      bundle.nativeMappings = spans.map((span, i) => ({ nodeId: span.unitId, type: 'block', id: blocks[i] }))
      bundle.sourceIR.contentInventory = {
        unit: 'unit',
        basis: 'GENERATED_NATIVE_ENGINEERING_EVIDENCE',
        expected: { state: 'known', value: spans },
        represented: { spans: spans.slice(0, 1) },
        lexicalIndexed: { spans: [] },
        vectorIndexed: { spans: [] },
        unknown: { spans: spans.slice(1, 2), reasonCode: 'FIXTURE_UNCHECKED' },
        unavailable: { spans: spans.slice(2, 3), reasonCode: 'FIXTURE_UNAVAILABLE' },
        explicitlyExcluded: { spans: spans.slice(3, 4), reasonCode: 'FIXTURE_EXCLUDED' }
      }
      store.writeRevision(bundle)
      bundles.push(bundle)
      if (caseIndex < 3)
        db.prepare(
          "INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES(?,'note',?,'overview-engineering-job',1,'parse',?,1,2,1,'ENGINEERING_FIXTURE',2)"
        ).run(uuidv7(), rootId, ['queued', 'running', 'failed'][caseIndex])
      const checkId = uuidv7()
      db.prepare(
        "INSERT INTO health_checks(id,root_type,root_id,detector_version,checked_at,result_state,created_at) VALUES(?,'note',?,'engineering-fixture',1,'partial',1)"
      ).run(checkId, rootId)
      for (const [i, validationStatus] of ['verified', 'verified', 'unverified'].entries()) {
        const location = { ...spans[0].location, validationStatus }
        const payload = putDerivedPayload(db, bundle.scope, Buffer.from(JSON.stringify(location)))
        db.prepare(
          "INSERT INTO health_issues(id,check_id,root_type,root_id,category,severity,detector_origin,review_status,resolution,availability,created_at,updated_at,reason_code,version,identity_key,payload_scope_key,location_payload_id) VALUES(?,?,'note',?,'coverage','warning','detector','unreviewed','open','available',1,1,?,0,?,?,?)"
        ).run(uuidv7(), checkId, rootId, `FIXTURE_ISSUE_${i + 1}`, `${rootId}:${i}`, payloadScopeKey(bundle.scope), payload)
      }
    }
    const hash = payloadHash('overview-native-engineering'),
      lexicalId = uuidv7()
    db.prepare(
      "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'chunk-body-v1','building',1)"
    ).run(lexicalId, hash)
    const entries = bundles.map((bundle) => {
      const id = uuidv7()
      store.writeLexicalEntry({
        id: { vaultId, id },
        lexicalIndex: { vaultId, id: lexicalId },
        chunkRevision: { vaultId, id: bundle.units[0].chunkId },
        scope: bundle.scope
      })
      return { vaultId, id }
    })
    const manifest = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: null,
      roots: bundles.map((bundle) => ({ root: bundle.sourceIR.rootRef, revision: bundle.revision })),
      projectionEntries: [],
      lexicalEntries: entries,
      lexicalBinding: {
        lexicalIndexId: lexicalId,
        generation: 1,
        schemaHash: hash,
        serializationVersion: 'chunk-body-v1',
        memberHash: payloadHash(JSON.stringify(entries.map((entry) => entry.id).sort()))
      },
      vectorBinding: { state: 'vector_unavailable', reasonCode: 'NO_MODEL' },
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash: hash,
      purpose: 'ingest'
    })
    store.activate(
      {
        publication: { vaultId, id: uuidv7() },
        manifest: manifest.ref,
        expectedActive: null,
        proof: {
          memberHash: manifest.memberHash,
          strategyHash: hash,
          policyEpoch: access.policyStamp().epoch,
          permissionHash: hash,
          sourceEpochs: bundles.map((bundle) => ({ revisionId: bundle.revision.id, epoch: bundle.sourceEpoch }))
        },
        actor: 'engineering-fixture',
        reasonCode: 'FIXTURE',
        gateRun: null,
        preview: null,
        rollbackOf: null
      },
      { validate: () => true }
    )
    return bundles.map((bundle) => ({
      ref: bundle.sourceIR.rootRef,
      revisionId: bundle.revision.id,
      capabilities: bundle.sourceIR.capabilities
    }))
  } finally {
    db.close()
  }
}
