import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import type { SourceRef, SourceSpanRef, SourceLocation, SourceIR, UnitRelationSchema } from '@shared/ragCore'
import type { z } from 'zod'
import { payloadHash } from '../../../db/derivedPayloads'
import { createPhysicalIndex } from '../../../db/vectorIndexes'
import { authorizedPayloadScope, createKnowledgeAccess } from '../../knowledgeHealth/access'
import { RepresentationStore } from '../representationStore'
import type { EmbeddingSpace } from '../embeddingProfile'
import { representationBundle } from './representationFixture'
import { registerRecipe } from '../../knowledgeHealth/processingRecipe'

/** Disposable engineering producer: actual immutable bodies, FTS, vec0, manifest
 * and pins. Its parser fixture and vectors are not provider/semantic evidence. */
export function publishSelectedFixture(
  connection: Database.Database,
  vaultId: string,
  root: SourceRef,
  nativeId: string,
  text: string,
  vector?: { space: EmbeddingSpace; values: number[]; generation: number }
) {
  const opened = { connection, vaultId },
    store = new RepresentationStore(opened),
    access = createKnowledgeAccess(connection, vaultId)
  const bundle = representationBundle(connection, vaultId, { root, nativeId }),
    hash = payloadHash('selected-fixture')
  const scope = authorizedPayloadScope(access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } }))
  if (!scope) throw new Error('FIXTURE_ROOT_UNAUTHORIZED')
  bundle.scope = scope
  bundle.sourceIR.rootRef = root
  const span = bundle.sourceIR.nodes[0].nativeRefs[0]
  span.rootRef = root
  span.location = { kind: 'native', recordId: nativeId, precision: 'unit', revisionId: bundle.revision.id, validationStatus: 'verified' }
  bundle.units[0].text = text
  bundle.units[0].contentHash = payloadHash(text)
  bundle.units[0].stableOwner = { type: root.entityType === 'source' ? 'segment' : 'block', id: nativeId }
  bundle.nativeMappings[0] = { nodeId: bundle.sourceIR.nodes[0].id, type: root.entityType === 'source' ? 'segment' : 'block', id: nativeId }
  bundle.sourceIR.nodes[0].text = text
  const projectionId = uuidv7(),
    vectorEntry = uuidv7()
  if (vector)
    bundle.projections = [
      {
        projection: {
          projectionId,
          semanticUnitId: bundle.units[0].unit.unitId,
          revisionId: bundle.revision.id,
          orderedSourceSpans: bundle.units[0].unit.orderedSpans,
          contextRefs: [],
          profileId: vector.space.profile.id,
          serializationVersion: vector.space.profile.serializationVersion,
          actualInputHash: payloadHash(text),
          tokenMeasurement: { state: 'unknown', reasonCode: 'ENGINEERING_FIXTURE' },
          coverageState: 'unknown',
          indexState: 'pending',
          reasonCode: 'ENGINEERING_FIXTURE'
        },
        actualInput: Buffer.from(text),
        representationContextHash: hash
      }
    ]
  store.writeRevision(bundle)
  const catalog = vector ? createPhysicalIndex(connection, vector.space.profile.id, vector.space.epochId, vector.generation) : null
  if (catalog && vector) {
    connection
      .prepare(`INSERT INTO ${catalog.table_name}(rowid,embedding) VALUES(1,?)`)
      .run(Buffer.from(new Float32Array(vector.values).buffer))
    connection
      .prepare(
        `INSERT INTO index_revision_entries(id,projection_id,chunk_revision_id,embedding_profile_id,compatibility_epoch,
      physical_index_id,actual_input_hash,vec_rowid,state,created_at) VALUES(?,?,?,?,?,?,?,1,'ready',1)`
      )
      .run(vectorEntry, projectionId, bundle.units[0].chunkId, vector.space.profile.id, vector.space.epochId, catalog.id, payloadHash(text))
  }
  const lexicalId = uuidv7(),
    lexicalEntry = uuidv7()
  connection
    .prepare(
      "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'chunk-body-v1','building',1)"
    )
    .run(lexicalId, hash)
  store.writeLexicalEntry({
    id: { vaultId, id: lexicalEntry },
    lexicalIndex: { vaultId, id: lexicalId },
    chunkRevision: { vaultId, id: bundle.units[0].chunkId },
    scope
  })
  const manifest = store.createManifest({
    id: { vaultId, id: uuidv7() },
    baseManifest: store.active()?.manifest ?? null,
    roots: [{ root, revision: bundle.revision }],
    projectionEntries: vector ? [{ vaultId, id: vectorEntry }] : [],
    lexicalEntries: [{ vaultId, id: lexicalEntry }],
    lexicalBinding: {
      lexicalIndexId: lexicalId,
      generation: 1,
      schemaHash: hash,
      serializationVersion: 'chunk-body-v1',
      memberHash: payloadHash(JSON.stringify([lexicalEntry]))
    },
    vectorBinding:
      vector && catalog
        ? {
            state: 'available',
            profileId: vector.space.profile.id,
            compatibilityEpoch: vector.space.epochId,
            physicalIndexId: catalog.id,
            generation: catalog.generation,
            schemaHash: catalog.schema_hash,
            memberHash: payloadHash(JSON.stringify([vectorEntry]))
          }
        : { state: 'vector_unavailable', reasonCode: 'NO_MODEL' },
    embeddingProfileId: vector?.space.profile.id ?? null,
    compatibilityEpoch: vector?.space.epochId ?? null,
    strategyHash: hash,
    purpose: 'ingest'
  })
  store.activate(
    {
      publication: { vaultId, id: uuidv7() },
      manifest: manifest.ref,
      expectedActive: store.active(),
      proof: {
        memberHash: manifest.memberHash,
        strategyHash: hash,
        policyEpoch: access.policyStamp().epoch,
        permissionHash: hash,
        sourceEpochs: [{ revisionId: bundle.revision.id, epoch: 1 }]
      },
      actor: 'fixture',
      reasonCode: 'FIXTURE',
      gateRun: null,
      preview: null,
      rollbackOf: null
    },
    { validate: () => true }
  )
  return { bundle, manifest, catalog }
}

export interface SelectedFixtureRoot {
  root: SourceRef
  formatFamily?: SourceIR['formatFamily']
  units: {
    nativeId: string
    parentNativeId?: string
    text: string
    nodeText?: string | null
    textRange?: SourceSpanRef['textRange']
    kind?: import('@shared/ragCore').SemanticUnit['kind']
    projectionRole?: import('@shared/ragCore').SemanticUnit['projectionRole']
    nodeKind?: import('@shared/ragCore').SourceIR['nodes'][number]['kind']
    enabled?: boolean
    auxiliary?: Omit<NonNullable<import('@shared/ragCore').SemanticUnit['auxiliary']>[number], 'revisionId'>[]
    vectors?: number[][]
    location?: { [K in SourceLocation['kind']]: Omit<Extract<SourceLocation, { kind: K }>, 'revisionId'> }[SourceLocation['kind']]
    cell?: SourceIR['nodes'][number]['cell']
    field?: SourceIR['nodes'][number]['field']
    document?: SourceIR['nodes'][number]['document']
    requires?: {
      nativeId: string
      type: 'requires_header' | 'requires_context'
      validationState?: z.infer<typeof UnitRelationSchema>['validationState']
      includeTargetSpan?: boolean
    }[]
  }[]
}
/** Multi-root fixture producer. Every physical row has a real projection, chunk,
 * revision and manifest membership; vector arrays are controlled test inputs. */
export function publishSelectedCorpus(
  connection: Database.Database,
  vaultId: string,
  roots: SelectedFixtureRoot[],
  options: {
    space?: EmbeddingSpace
    generation?: number
    conversationId?: string
    lexicalSerialization?: string
    originalSnapshots?: { rootRef: SourceRef; snapshotHash: string }[]
    registerStoredRecipe?: boolean
    revisionOrigin?: 'machine' | 'human'
    author?: string
    activate?: boolean
    purpose?: 'ingest' | 'health_correction'
  } = {}
) {
  return connection.transaction(() => {
    const store = new RepresentationStore({ connection, vaultId }),
      access = createKnowledgeAccess(connection, vaultId),
      hash = payloadHash('selected-corpus-fixture'),
      lexicalId = uuidv7(),
      lexicalSerialization = options.lexicalSerialization ?? 'chunk-body-v1',
      generation = options.generation ?? 1,
      catalog = options.space ? createPhysicalIndex(connection, options.space.profile.id, options.space.epochId, generation) : null
    const bundles: ReturnType<typeof representationBundle>[] = [],
      lexicalEntries: string[] = [],
      vectorEntries: string[] = []
    connection
      .prepare(
        "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,?,?,?,'building',1)"
      )
      .run(lexicalId, generation, hash, lexicalSerialization)
    let rowid = 0
    for (const item of roots) {
      if (!item.units.length) continue
      const bundle = representationBundle(connection, vaultId, { root: item.root, nativeId: item.units[0].nativeId })
      const scope = authorizedPayloadScope(
        access.authorize({
          rootRef: item.root,
          conversationId: options.conversationId ?? null,
          purpose: 'persistence',
          sink: { type: 'local' }
        })
      )
      if (!scope) throw new Error('FIXTURE_ROOT_UNAUTHORIZED')
      bundle.scope = scope
      if (item.formatFamily) bundle.sourceIR.formatFamily = item.formatFamily
      if (options.revisionOrigin) bundle.origin = options.revisionOrigin
      if (options.author) bundle.author = options.author
      if (options.registerStoredRecipe)
        bundle.recipeId = registerRecipe(connection, {
          algorithm: 'native-structure',
          version: 1,
          parserProfileId: bundle.sourceIR.parserProfileId,
          embeddingProfileId: options.space?.profile.id ?? null
        }).id
      bundle.artifactBytes = Buffer.from(
        JSON.stringify(
          item.units.map(({ nativeId, text, nodeText, cell, field, document }) => ({ nativeId, text, nodeText, cell, field, document }))
        )
      )
      bundle.sourceIR.snapshotHash =
        options.originalSnapshots?.find((original) => JSON.stringify(original.rootRef) === JSON.stringify(item.root))?.snapshotHash ??
        payloadHash(bundle.artifactBytes)
      bundle.sourceIR.artifactHash = payloadHash(bundle.artifactBytes)
      bundle.sourceIR.nodes = []
      bundle.sourceIR.sourceMaps = []
      bundle.units = []
      bundle.projections = []
      bundle.nativeMappings = []
      let canonical = 0,
        utf8 = 0,
        utf16 = 0
      for (const [ordinal, unit] of item.units.entries()) {
        const nativeText = unit.nodeText === undefined ? unit.text : unit.nodeText,
          nativeCharacters = nativeText ?? ''
        const nodeId = uuidv7(),
          unitId = uuidv7(),
          chunkId = uuidv7()
        const span: SourceSpanRef = {
          rootRef: item.root,
          sourceSnapshotHash: bundle.sourceIR.snapshotHash,
          revisionId: bundle.revision.id,
          unitId: nodeId,
          view: options.revisionOrigin === 'human' ? 'corrected' : 'machine',
          location: unit.location
            ? { ...unit.location, revisionId: bundle.revision.id }
            : item.root.entityType === 'note'
              ? {
                  kind: 'block',
                  blockId: unit.nativeId,
                  start: 0,
                  end: nativeCharacters.length,
                  precision: 'exact',
                  revisionId: bundle.revision.id,
                  validationStatus: 'verified'
                }
              : { kind: 'native', recordId: unit.nativeId, precision: 'unit', revisionId: bundle.revision.id, validationStatus: 'verified' }
        }
        bundle.sourceIR.nodes.push({
          id: nodeId,
          parentId: null,
          order: ordinal,
          kind: unit.nodeKind ?? 'native',
          nativeRefs: [span],
          text: nativeText,
          ...(unit.cell ? { cell: unit.cell } : {}),
          ...(unit.field ? { field: unit.field } : {}),
          ...(unit.document ? { document: unit.document } : {})
        })
        bundle.sourceIR.sourceMaps.push({
          nativeSpan: span,
          canonicalStart: canonical,
          canonicalEnd: canonical + [...nativeCharacters].length,
          utf8Start: utf8,
          utf8End: utf8 + Buffer.byteLength(nativeCharacters),
          utf16Start: utf16,
          utf16End: utf16 + nativeCharacters.length,
          newlineNormalization: 'none'
        })
        canonical += [...nativeCharacters].length
        utf8 += Buffer.byteLength(nativeCharacters)
        utf16 += nativeCharacters.length
        const selectedSpan = unit.textRange ? { ...span, textRange: unit.textRange } : span
        bundle.units.push({
          unit: {
            unitId,
            revisionId: bundle.revision.id,
            kind: unit.kind ?? 'native_block',
            ...(unit.projectionRole ? { projectionRole: unit.projectionRole } : {}),
            nativeRefs: [selectedSpan],
            orderedSpans: [selectedSpan],
            parent: null,
            children: [],
            relations: [],
            basis: 'structure',
            ...(unit.auxiliary ? { auxiliary: unit.auxiliary.map((value) => ({ ...value, revisionId: bundle.revision.id })) } : {}),
            manualConstraintRefs: [],
            enabled: unit.enabled ?? true
          },
          chunkId,
          text: unit.text,
          contentHash: payloadHash(unit.text),
          stableOwner: unit.location
            ? { type: 'semantic_unit', id: unitId }
            : { type: item.root.entityType === 'note' ? 'block' : 'segment', id: unit.nativeId }
        })
        if (!unit.location)
          bundle.nativeMappings.push({ nodeId, type: item.root.entityType === 'note' ? 'block' : 'segment', id: unit.nativeId })
        for (const _vector of unit.vectors ?? []) {
          if (!options.space) throw new Error('FIXTURE_VECTOR_SPACE_REQUIRED')
          bundle.projections.push({
            projection: {
              projectionId: uuidv7(),
              semanticUnitId: unitId,
              revisionId: bundle.revision.id,
              orderedSourceSpans: [selectedSpan],
              contextRefs: [],
              profileId: options.space.profile.id,
              serializationVersion: options.space.profile.serializationVersion,
              actualInputHash: payloadHash(unit.text),
              tokenMeasurement: { state: 'unknown', reasonCode: 'ENGINEERING_FIXTURE' },
              coverageState: 'unknown',
              indexState: 'pending',
              reasonCode: 'ENGINEERING_FIXTURE'
            },
            actualInput: Buffer.from(unit.text),
            representationContextHash: hash
          })
        }
      }
      for (const [ordinal, input] of item.units.entries()) {
        if (input.parentNativeId) {
          const parentIndex = item.units.findIndex((unit) => unit.nativeId === input.parentNativeId)
          if (parentIndex < 0) throw new Error('FIXTURE_PARENT_NOT_FOUND')
          const parent = bundle.units[parentIndex].unit,
            child = bundle.units[ordinal].unit
          parent.children.push(child.unitId)
          child.parent = parent.unitId
        }
        for (const required of input.requires ?? []) {
          const targets = item.units.flatMap((u, index) => (u.nativeId === required.nativeId ? [index] : []))
          if (targets.length !== 1) throw new Error('FIXTURE_RELATION_TARGET_AMBIGUOUS')
          const unit = bundle.units[ordinal].unit,
            target = bundle.sourceIR.nodes[targets[0]].nativeRefs[0]
          unit.relations.push({
            id: uuidv7(),
            from: bundle.sourceIR.nodes[ordinal].nativeRefs[0],
            to: target,
            type: required.type,
            basis: 'parser',
            validationState: required.validationState ?? 'verified',
            version: 1
          })
          if (required.includeTargetSpan) {
            unit.orderedSpans.push(target)
            unit.nativeRefs.push(target)
          }
        }
      }
      const spans = bundle.sourceIR.nodes.flatMap((node) => node.nativeRefs)
      bundle.sourceIR.contentInventory = {
        unit: 'unit',
        expected: { state: 'known', value: spans },
        basis: 'ENGINEERING_FIXTURE',
        represented: { spans },
        lexicalIndexed: { spans },
        vectorIndexed: { spans: [], reasonCode: 'ENGINEERING_FIXTURE' },
        explicitlyExcluded: { spans: [] },
        unavailable: { spans: [] },
        unknown: { spans: [] }
      }
      store.writeRevision(bundle)
      let projectionIndex = 0
      for (const [ordinal, unit] of item.units.entries()) {
        const chunk = bundle.units[ordinal],
          lexicalEntry = uuidv7()
        store.writeLexicalEntry({
          id: { vaultId, id: lexicalEntry },
          lexicalIndex: { vaultId, id: lexicalId },
          chunkRevision: { vaultId, id: chunk.chunkId },
          scope
        })
        lexicalEntries.push(lexicalEntry)
        for (const values of unit.vectors ?? []) {
          const projection = bundle.projections[projectionIndex++],
            entry = uuidv7()
          if (!catalog || !options.space || values.length !== catalog.dimension) throw new Error('FIXTURE_VECTOR_DIMENSION')
          connection
            .prepare(`INSERT INTO ${catalog.table_name}(rowid,embedding) VALUES(?,?)`)
            .run(BigInt(++rowid), Buffer.from(new Float32Array(values).buffer))
          connection
            .prepare(
              `INSERT INTO index_revision_entries(id,projection_id,chunk_revision_id,embedding_profile_id,compatibility_epoch,physical_index_id,actual_input_hash,vec_rowid,state,created_at) VALUES(?,?,?,?,?,?,?,?,'ready',1)`
            )
            .run(
              entry,
              projection.projection.projectionId,
              chunk.chunkId,
              options.space.profile.id,
              options.space.epochId,
              catalog.id,
              payloadHash(unit.text),
              rowid
            )
          vectorEntries.push(entry)
        }
      }
      bundles.push(bundle)
    }
    const manifest = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: store.active()?.manifest ?? null,
      roots: bundles.map((bundle) => ({ root: bundle.sourceIR.rootRef, revision: bundle.revision })),
      projectionEntries: vectorEntries.map((id) => ({ vaultId, id })),
      lexicalEntries: lexicalEntries.map((id) => ({ vaultId, id })),
      lexicalBinding: {
        lexicalIndexId: lexicalId,
        generation,
        schemaHash: hash,
        serializationVersion: lexicalSerialization,
        memberHash: payloadHash(JSON.stringify([...lexicalEntries].sort()))
      },
      vectorBinding:
        options.space && catalog
          ? {
              state: 'available',
              profileId: options.space.profile.id,
              compatibilityEpoch: options.space.epochId,
              physicalIndexId: catalog.id,
              generation: catalog.generation,
              schemaHash: catalog.schema_hash,
              memberHash: payloadHash(JSON.stringify([...vectorEntries].sort()))
            }
          : { state: 'vector_unavailable', reasonCode: 'NO_MODEL' },
      embeddingProfileId: options.space?.profile.id ?? null,
      compatibilityEpoch: options.space?.epochId ?? null,
      strategyHash: hash,
      purpose: options.purpose ?? 'ingest'
    })
    if (options.activate !== false)
      store.activate(
        {
          publication: { vaultId, id: uuidv7() },
          manifest: manifest.ref,
          expectedActive: store.active(),
          proof: {
            memberHash: manifest.memberHash,
            strategyHash: hash,
            policyEpoch: access.policyStamp().epoch,
            permissionHash: hash,
            sourceEpochs: bundles.map((bundle) => ({ revisionId: bundle.revision.id, epoch: 1 }))
          },
          actor: 'fixture',
          reasonCode: 'FIXTURE',
          gateRun: null,
          preview: null,
          rollbackOf: null
        },
        { validate: () => true }
      )
    return { bundles, manifest, catalog }
  })()
}
