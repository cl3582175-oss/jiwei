import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { getLoadablePath } from 'sqlite-vec'
import { z } from 'zod'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../src/main/db/derivedPayloads'
import { storedAssetPath } from '../../src/main/services/assetPaths'
import { RepresentationStore, type RevisionBundle, type VaultRef } from '../../src/main/services/ai/representationStore'
import { authorizedPayloadScope, createKnowledgeAccess } from '../../src/main/services/knowledgeHealth/access'
import { registerRecipe } from '../../src/main/services/knowledgeHealth/processingRecipe'
import type { SourceRef, SourceSpanRef } from '../../src/shared/ragCore'
import { inspectHealthPerformance } from './knowledgeHealthPerformanceRead'
export { inspectHealthPerformance } from './knowledgeHealthPerformanceRead'

export const HEALTH_PERFORMANCE_DIMENSIONS = { sourceCount: 10_000, logicalUnitCount: 100_000, hotUnitCount: 10_000 } as const
const dimensionsSchema = z
  .strictObject({
    sourceCount: z.number().int().min(2).max(10_000),
    logicalUnitCount: z.number().int().min(2).max(100_000),
    hotUnitCount: z.number().int().min(2).max(100_000)
  })
  .refine((v) => v.logicalUnitCount - v.hotUnitCount >= v.sourceCount - 1)
export type HealthPerformanceDimensions = z.infer<typeof dimensionsSchema>
export interface HealthPerformanceSeed {
  schemaVersion: 1
  synthetic: true
  producer: 'health-performance-synthetic-metadata-v1'
  vaultId: string
  sourcePrefix: string
  sourceCount: number
  activeSourceCount: number
  activeLogicalUnitCount: number
  inactiveLogicalUnitCount: number
  activeLexicalEntryCount: number
  activeProjectionCount: number
  activeVectorMemberCount: number
  manifestId: string
  manifestMemberHash: string
  activeLogicalIdentityHash: string
  hot: { ref: SourceRef; revisionId: string; unitCount: number }
  unitDistribution: { unitCount: number; sourceCount: number }[]
  seedElapsedMs: number
}
const producer = 'health-performance-synthetic-metadata-v1' as const
function count(db: Database.Database, sql: string, ...args: (string | number)[]) {
  return (db.prepare(sql).get(...args) as { n: number }).n
}

/** Real source-scoped immutable metadata, lexical and active-manifest rows.
 * This is an explicitly synthetic engineering producer, never a parser/model,
 * a detector success, quality evaluation or fabricated count-only dataset. */
export async function seedHealthPerformance(
  filename: string,
  vaultId: string,
  raw: HealthPerformanceDimensions = HEALTH_PERFORMANCE_DIMENSIONS
): Promise<HealthPerformanceSeed> {
  const dimensions = dimensionsSchema.parse(raw),
    started = performance.now(),
    db = openKnowledgeConnection(filename)
  try {
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    if (count(db, 'SELECT count(*) n FROM sources') || count(db, 'SELECT count(*) n FROM notes'))
      throw new Error('PERFORMANCE_REQUIRES_NEW_EMPTY_SYNTHETIC_VAULT')
    const opened = { connection: db, vaultId },
      store = new RepresentationStore(opened)
    if (store.active()) throw new Error('PERFORMANCE_REQUIRES_NO_ACTIVE_MANIFEST')
    const sourcePrefix = 'health-perf-' + uuidv7(),
      parserId = uuidv7(),
      parserFacts = JSON.stringify({ producer, synthetic: true, execution: 'none', parserQuality: 'not_measured' })
    db.prepare(
      'INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,?,?,?,?,?)'
    ).run(parserId, producer, '1', parserFacts, payloadHash(parserFacts), Date.now())
    const recipe = registerRecipe(db, { algorithm: 'native-structure', version: 1, parserProfileId: parserId, embeddingProfileId: null }),
      remaining = dimensions.logicalUnitCount - dimensions.hotUnitCount,
      base = Math.floor(remaining / (dimensions.sourceCount - 1)),
      extra = remaining % (dimensions.sourceCount - 1),
      sizes = Array.from({ length: dimensions.sourceCount }, (_, i) => (i === 0 ? dimensions.hotUnitCount : base + (i <= extra ? 1 : 0))),
      originals = new Map<number, { bytes: Buffer; hash: string; texts: string[]; starts: number[] }>()
    for (const size of new Set(sizes)) {
      const texts = Array.from(
          { length: size },
          (_, i) => `Synthetic metadata paragraph ${String(i).padStart(5, '0')} of ${size}. No model or quality claim.`
        ),
        starts: number[] = []
      let offset = 0
      for (const text of texts) {
        starts.push(offset)
        offset += text.length + 2
      }
      const bytes = Buffer.from(texts.join('\n\n')),
        hash = payloadHash(bytes),
        path = storedAssetPath(dirname(filename) + '/assets', hash, 'txt')
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
      db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,?)').run(
        hash,
        'txt',
        'text/plain',
        bytes.length,
        Date.now()
      )
      originals.set(size, { bytes, hash, texts, starts })
    }
    const insertSource = db.prepare(
      "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,original_name,accessed_at,created_at,updated_at) VALUES(?,?,'document',?,'library',0,'synthetic-performance.txt',1,1,1)"
    )
    db.transaction(() => {
      for (let i = 0; i < dimensions.sourceCount; i++) {
        const index = String(i).padStart(5, '0'),
          title = i === 0 ? `PERF HOT bucket 00 source ${index}` : `PERF bucket ${String(i % 10).padStart(2, '0')} source ${index}`
        insertSource.run(sourcePrefix + '-' + index, title, originals.get(sizes[i])!.hash)
      }
    })()
    const access = createKnowledgeAccess(db, vaultId),
      policy = access.policyStamp(),
      permission = createHash('sha256'),
      roots: { root: SourceRef; revision: VaultRef }[] = [],
      epochs: { revisionId: string; epoch: number }[] = [],
      lexicalEntries: VaultRef[] = [],
      lexicalIndex = { vaultId, id: uuidv7() },
      schemaHash = payloadHash(producer)
    db.prepare(
      "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'chunk-body-v1','building',?)"
    ).run(lexicalIndex.id, schemaHash, Date.now())
    const authorize = (root: SourceRef) => {
      const grant = access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' }, conversationId: null }, policy),
        scope = authorizedPayloadScope(grant)
      if (grant.decision !== 'allowed' || !scope || grant.retention.class !== 'source') throw new Error('PERFORMANCE_SOURCE_NOT_PERSISTENT')
      return { grant, scope }
    }
    for (let first = 0; first < dimensions.sourceCount; first += 100) {
      db.transaction(() => {
        for (let i = first; i < Math.min(first + 100, dimensions.sourceCount); i++) {
          const root: SourceRef = { vaultId, entityType: 'source', entityId: sourcePrefix + '-' + String(i).padStart(5, '0') },
            revision = { vaultId, id: uuidv7() },
            source = originals.get(sizes[i])!,
            { grant, scope } = authorize(root),
            epoch = (
              db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id=?").get(root.entityId) as {
                epoch: number
              }
            ).epoch,
            artifactBytes = Buffer.from(
              JSON.stringify({ producer, synthetic: true, originalHash: source.hash, source: root.entityId, logicalRows: sizes[i] })
            ),
            spans: SourceSpanRef[] = source.texts.map((text, ordinal) => ({
              rootRef: root,
              sourceSnapshotHash: source.hash,
              revisionId: revision.id,
              unitId: uuidv7(),
              view: 'machine',
              location: {
                kind: 'text',
                start: source.starts[ordinal],
                end: source.starts[ordinal] + text.length,
                precision: 'exact',
                validationStatus: 'verified',
                revisionId: revision.id
              }
            })),
            units: RevisionBundle['units'] = spans.map((span, ordinal) => {
              const unitId = uuidv7()
              return {
                unit: {
                  unitId,
                  revisionId: revision.id,
                  kind: 'paragraph',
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
                text: source.texts[ordinal],
                contentHash: payloadHash(source.texts[ordinal]),
                stableOwner: { type: 'semantic_unit', id: unitId }
              }
            })
          let canonical = 0
          const bundle: RevisionBundle = {
            revision,
            parentRevision: null,
            scope,
            origin: 'machine',
            sourceEpoch: epoch,
            recipeId: recipe.id,
            author: producer,
            reasonCode: 'SOURCE_INGEST',
            artifactBytes,
            sourceIR: {
              rootRef: root,
              snapshotHash: source.hash,
              parserProfileId: parserId,
              artifactHash: payloadHash(artifactBytes),
              formatFamily: 'text',
              capabilities: {
                parse: { status: 'unknown', reasonCode: 'SYNTHETIC_METADATA_ONLY' },
                preview: { status: 'supported' },
                locate: { status: 'supported' },
                edit: { status: 'unavailable', reasonCode: 'SYNTHETIC_READ_ONLY' }
              },
              nodes: spans.map((span, ordinal) => ({
                id: span.unitId,
                parentId: null,
                order: ordinal,
                kind: 'paragraph',
                nativeRefs: [span],
                text: source.texts[ordinal]
              })),
              sourceMaps: spans.map((span, ordinal) => {
                const start = canonical
                canonical += source.texts[ordinal].length
                return {
                  nativeSpan: span,
                  canonicalStart: start,
                  canonicalEnd: canonical,
                  utf8Start: start,
                  utf8End: canonical,
                  utf16Start: start,
                  utf16End: canonical,
                  newlineNormalization: 'none'
                }
              }),
              contentInventory: {
                unit: 'unit',
                basis: 'SYNTHETIC_METADATA_ENGINEERING',
                expected: { state: 'unknown', value: null, reasonCode: 'NOT_A_QUALITY_EVALUATION' },
                represented: { spans },
                lexicalIndexed: { spans: [] },
                vectorIndexed: { spans: [] },
                explicitlyExcluded: { spans: [] },
                unavailable: { spans: [] },
                unknown: { spans: [], reasonCode: 'NOT_A_QUALITY_EVALUATION' }
              },
              issues: []
            },
            units,
            projections: [],
            nativeMappings: []
          }
          store.writeRevision(bundle)
          for (const unit of units) {
            const entry = { vaultId, id: uuidv7() }
            store.writeLexicalEntry({ id: entry, lexicalIndex, chunkRevision: { vaultId, id: unit.chunkId }, scope })
            lexicalEntries.push(entry)
          }
          roots.push({ root, revision })
          epochs.push({ revisionId: revision.id, epoch })
          permission.update(JSON.stringify([root, grant.retention]))
        }
      })()
      if (dimensions.sourceCount >= 1000 && (first + 100) % 1000 === 0)
        console.info(
          'HEALTH_PERFORMANCE_SEED ' +
            JSON.stringify({
              sources: first + 100,
              target: dimensions.sourceCount,
              elapsedMs: Math.round(performance.now() - started),
              rss: process.memoryUsage().rss
            })
        )
      await new Promise<void>((done) => setImmediate(done))
    }
    for (const original of originals.values())
      if (payloadHash(readFileSync(storedAssetPath(dirname(filename) + '/assets', original.hash, 'txt'))) !== original.hash)
        throw new Error('PERFORMANCE_ORIGINAL_CHANGED')
    const permissionHash = permission.digest('hex'),
      manifest = store.createManifest({
        id: { vaultId, id: uuidv7() },
        baseManifest: null,
        roots,
        projectionEntries: [],
        lexicalEntries,
        lexicalBinding: {
          lexicalIndexId: lexicalIndex.id,
          generation: 1,
          schemaHash,
          serializationVersion: 'chunk-body-v1',
          memberHash: payloadHash(JSON.stringify(lexicalEntries.map((v) => v.id).sort()))
        },
        vectorBinding: { state: 'vector_unavailable', reasonCode: 'SYNTHETIC_NO_VECTOR_OR_MODEL' },
        embeddingProfileId: null,
        compatibilityEpoch: null,
        strategyHash: schemaHash,
        purpose: 'ingest'
      })
    store.activate(
      {
        publication: { vaultId, id: uuidv7() },
        manifest: manifest.ref,
        expectedActive: null,
        proof: {
          memberHash: manifest.memberHash,
          strategyHash: schemaHash,
          policyEpoch: policy.epoch,
          permissionHash,
          sourceEpochs: epochs
        },
        actor: producer,
        reasonCode: 'SYNTHETIC_METADATA_ENGINEERING',
        gateRun: null,
        preview: null,
        rollbackOf: null
      },
      {
        validate: ({ manifest: actual }) => {
          if (
            access.policyStamp().epoch !== policy.epoch ||
            actual.roots.length !== dimensions.sourceCount ||
            actual.lexicalEntries.length !== dimensions.logicalUnitCount
          )
            return false
          const current = createHash('sha256')
          for (const { root } of roots) current.update(JSON.stringify([root, authorize(root).grant.retention]))
          return current.digest('hex') === permissionHash
        }
      }
    )
    const actual = inspectHealthPerformance(db, manifest.ref.id),
      distribution = [...new Set(sizes)]
        .sort((a, b) => a - b)
        .map((unitCount) => ({ unitCount, sourceCount: sizes.filter((n) => n === unitCount).length }))
    if (
      actual.sourceCount !== dimensions.sourceCount ||
      actual.activeSourceCount !== dimensions.sourceCount ||
      actual.activeLogicalUnitCount !== dimensions.logicalUnitCount ||
      actual.activeLexicalEntryCount !== dimensions.logicalUnitCount ||
      actual.inactiveLogicalUnitCount !== 0
    )
      throw new Error('PERFORMANCE_ACTIVE_SCALE_MISMATCH')
    return {
      schemaVersion: 1,
      synthetic: true,
      producer,
      vaultId,
      sourcePrefix,
      ...actual,
      manifestId: manifest.ref.id,
      manifestMemberHash: manifest.memberHash,
      hot: { ref: roots[0].root, revisionId: roots[0].revision.id, unitCount: sizes[0] },
      unitDistribution: distribution,
      seedElapsedMs: performance.now() - started
    }
  } finally {
    db.close()
  }
}
