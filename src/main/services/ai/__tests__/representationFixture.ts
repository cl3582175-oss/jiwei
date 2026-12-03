import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { payloadHash } from '../../../db/derivedPayloads'
import type { RevisionBundle } from '../representationStore'
import type { SourceRef } from '@shared/ragCore'

export function representationBundle(
  conn: Database.Database,
  vaultId: string,
  existing?: { root: SourceRef; nativeId: string }
): RevisionBundle {
  const ref = (id: string) => ({ vaultId, id })
  const hash = payloadHash('fixture')
  const revisionId = uuidv7(),
    nodeId = uuidv7(),
    unitId = uuidv7(),
    parserId = uuidv7(),
    rootId = existing?.root.entityId ?? 'native-note',
    nativeId = existing?.nativeId ?? 'native-block'
  if (!existing) {
    conn
      .prepare("INSERT OR IGNORE INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,'original',1,1,1,1)")
      .run(rootId)
    conn
      .prepare(
        "INSERT OR IGNORE INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES(?,?,'paragraph','body',0,'unchanged original',?,1,1)"
      )
      .run(nativeId, rootId, hash)
  }
  conn
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'fixture','1','{}',?,1)"
    )
    .run(parserId, hash)
  const rootRef = existing?.root ?? { vaultId, entityType: 'note' as const, entityId: rootId },
    artifactBytes = Buffer.from('immutable raw parser bytes')
  const span = {
    rootRef,
    sourceSnapshotHash: hash,
    revisionId,
    unitId: nodeId,
    view: 'machine' as const,
    location: {
      kind: 'block' as const,
      blockId: nativeId,
      start: 0,
      end: 4,
      precision: 'exact' as const,
      revisionId,
      validationStatus: 'verified' as const
    }
  }
  const empty = { spans: [] }
  return {
    revision: ref(revisionId),
    parentRevision: null,
    scope: { rootType: 'note', rootId, lifecycle: 'fixture-source' },
    origin: 'machine',
    sourceEpoch: 1,
    recipeId: 'fixture-v1',
    author: 'machine',
    reasonCode: 'SOURCE_INGEST',
    artifactBytes,
    sourceIR: {
      rootRef,
      snapshotHash: hash,
      parserProfileId: parserId,
      artifactHash: payloadHash(artifactBytes),
      formatFamily: 'native',
      capabilities: {
        parse: { status: 'supported' },
        preview: { status: 'supported' },
        locate: { status: 'supported' },
        edit: { status: 'supported' }
      },
      nodes: [
        {
          id: nodeId,
          parentId: null,
          order: 0,
          kind: 'field',
          nativeRefs: [span],
          text: '完整正文',
          field: { path: ['vaultId', 'rootRef'], value: 'literal native vaultId data' }
        }
      ],
      sourceMaps: [
        {
          nativeSpan: span,
          canonicalStart: 0,
          canonicalEnd: 4,
          utf8Start: 0,
          utf8End: 12,
          utf16Start: 0,
          utf16End: 4,
          newlineNormalization: 'none'
        }
      ],
      contentInventory: {
        unit: 'unit',
        expected: { state: 'unknown', value: null, reasonCode: 'NO_DENOMINATOR' },
        basis: 'NATIVE_STRUCTURE',
        represented: { spans: [span] },
        lexicalIndexed: empty,
        vectorIndexed: empty,
        explicitlyExcluded: empty,
        unavailable: empty,
        unknown: empty
      },
      issues: []
    },
    units: [
      {
        unit: {
          unitId,
          revisionId,
          kind: 'native_block',
          nativeRefs: [span],
          orderedSpans: [span],
          parent: null,
          children: [],
          relations: [],
          basis: 'structure',
          manualConstraintRefs: [],
          enabled: true
        },
        chunkId: uuidv7(),
        text: '完整正文',
        contentHash: payloadHash('完整正文'),
        stableOwner: { type: 'block', id: nativeId }
      }
    ],
    projections: [],
    nativeMappings: [{ nodeId, type: 'block', id: nativeId }]
  }
}
