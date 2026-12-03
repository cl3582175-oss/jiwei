import { app } from 'electron'
import { existsSync, readFileSync, createReadStream, realpathSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, isAbsolute, resolve, sep, join } from 'node:path'
import { createHash } from 'node:crypto'
import { getLoadablePath } from 'sqlite-vec'
import { LLAMA_RUNTIME_ENV, llamaRuntimePath } from './externalResourcePaths'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import type { SourceRef } from '../../src/shared/ragCore'
import type { SemanticSnapshot } from './ragSemanticAnalysis'
import { parsePayloadScopeKey, readDerivedPayload } from '../../src/main/db/derivedPayloads'
import { readNativeArtifact } from '../../src/main/services/parsers/nativeDocument'
export { installDocumentEvidenceComponents } from './knowledgeHealthDocumentEvidence'
export {
  observeProjectionWire,
  stopProjectionWire,
  inspectProjectionEvidence,
  snapshotProjectionWireWindows,
  sealProjectionWireWindows
} from './knowledgeHealthProjectionEvidence'
export { queueCandidate, inspectCandidate } from './knowledgeHealthCandidate'
export { prepareInstalledSpeechEvidence } from './knowledgeHealthNativeEvidence'

/** Counts only this actual app owner's isolated stores. Normal readonly opens
 * participate in live WAL; missing stores/tables are errors, never zero. */
export function inspectSemanticRuntimeState() {
  const directory = realpathSync(app.getPath('userData')),
    config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')),
    knowledgePath = realpathSync(join(config.dataDir, 'jiwei.db')),
    profilePath = realpathSync(join(directory, 'profile', 'memory.db'))
  if (![knowledgePath, profilePath].every((path) => path.startsWith(directory + sep))) throw new Error('SEMANTIC_ISOLATED_VAULT_REQUIRED')
  const knowledge = openKnowledgeConnection(knowledgePath, { readonly: true })
  try {
    const profile = openKnowledgeConnection(profilePath, { readonly: true })
    try {
      const changes = () => [knowledge, profile].map((db) => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n),
        before = changes(),
        counts = (db: typeof knowledge, tables: string[]): Record<string, number> =>
          Object.fromEntries(tables.map((table) => [table, (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n])),
        state = {
          readonly: knowledge.readonly && profile.readonly,
          knowledge: counts(knowledge, [
            'sources',
            'notes',
            'providers',
            'messages',
            'representation_revisions',
            'active_index',
            'index_publications'
          ]),
          profile: counts(profile, ['memories', 'concept_events', 'concepts', 'extract_state', 'skill_feedback'])
        },
        after = changes()
      if (before.some((count, index) => count !== after[index])) throw new Error('SEMANTIC_STATE_READER_WROTE')
      return { ...state, totalChanges: { before, after } }
    } finally {
      profile.close()
    }
  } finally {
    knowledge.close()
  }
}

export async function assertSemanticSpeechResources() {
  const resources = await (await import('../../src/main/services/asr')).captureInstalledAsr()
  resources.assertCurrentSync()
  return resources.proof
}

/** Actual persisted OCR receipts in the explicit isolated run, with no writer
 * or model substitute. The wire observer separately hashes sent raster bytes. */
export function inspectRecognitionInputFrames(dbPath: string, root: SourceRef) {
  if (!resolve(dbPath).startsWith(resolve(app.getPath('userData')) + sep)) throw new Error('SEMANTIC_ISOLATED_VAULT_REQUIRED')
  const config = JSON.parse(readFileSync(join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
    vault = config.vaults.find((entry: { path: string }) => entry.path === config.dataDir)
  if (root.entityType !== 'source' || root.vaultId !== vault?.id || resolve(dbPath) !== resolve(config.dataDir, 'jiwei.db'))
    throw new Error('SEMANTIC_WRONG_VAULT')
  const db = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    return db
      .prepare('SELECT page,need,status,engine,input_frame AS inputFrame FROM source_pages WHERE source_id=? ORDER BY page,need')
      .all(root.entityId) as {
      page: number
      need: string
      status: string
      engine: string | null
      inputFrame: string | null
    }[]
  } finally {
    db.close()
  }
}

/** Persisted parser receipt, read independently of the resulting IR aliases.
 * This supplies run provenance, never source facts or gold for a judge. */
export function inspectDocumentInputFrames(dbPath: string, root: SourceRef, revisionId: string) {
  if (!resolve(dbPath).startsWith(resolve(app.getPath('userData')) + sep)) throw new Error('SEMANTIC_ISOLATED_VAULT_REQUIRED')
  const config = JSON.parse(readFileSync(join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
    vault = config.vaults.find((entry: { path: string }) => entry.path === config.dataDir)
  if (root.entityType !== 'source' || root.vaultId !== vault?.id || resolve(dbPath) !== resolve(config.dataDir, 'jiwei.db'))
    throw new Error('SEMANTIC_WRONG_VAULT')
  const db = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    const row = db
      .prepare(
        `SELECT a.payload_scope_key,a.body_payload_id,a.artifact_hash,a.snapshot_hash
      FROM parser_artifacts a JOIN representation_revisions r ON r.id=a.revision_id JOIN sources s ON s.id=r.root_id
      WHERE r.id=? AND r.root_type='source' AND r.root_id=? AND a.availability='available' AND r.availability='available'
      AND s.deleted_at IS NULL AND s.ai_excluded=0 AND s.space='library'`
      )
      .get(revisionId, root.entityId) as
      | {
          payload_scope_key: string
          body_payload_id: string | null
          artifact_hash: string
          snapshot_hash: string
        }
      | undefined
    if (!row?.body_payload_id) throw new Error('SEMANTIC_ARTIFACT_UNAVAILABLE')
    const [kind, id, lifecycle] = parsePayloadScopeKey(row.payload_scope_key)
    if (kind !== 'source' || id !== root.entityId) throw new Error('SEMANTIC_WRONG_VAULT')
    const bytes = readDerivedPayload(db, row.body_payload_id, { rootType: 'source', rootId: id, lifecycle })
    if (!bytes) throw new Error('SEMANTIC_ARTIFACT_UNAVAILABLE')
    const artifact = readNativeArtifact({
        version: 'native-document-v3',
        format: 'pdf',
        sourceHash: row.snapshot_hash,
        hash: row.artifact_hash,
        bytes
      }),
      raw = artifact.raw as Record<string, unknown>
    return {
      artifactHash: row.artifact_hash,
      sourceHash: row.snapshot_hash,
      engine: artifact.engine,
      inputPageFrames: raw.inputPageFrames ?? null
    }
  } finally {
    db.close()
  }
}

/** Use the isolated installed cache, with an optional explicit runtime export. */
export async function prepareSemanticEmbeddingResources() {
  const configured = process.env.JIWEI_TEST_LLAMA_RUNTIME_DIR ?? process.env[LLAMA_RUNTIME_ENV]
  if (configured && !isAbsolute(configured)) throw new Error('SEMANTIC_ABSOLUTE_RUNTIME_PATH_REQUIRED')
  const cache = resolve(app.getPath('appData'), 'jiwei-models')
  if (!cache.startsWith(resolve(app.getPath('userData')) + sep)) throw new Error('SEMANTIC_MODEL_CACHE_NOT_ISOLATED')
  if (!configured && existsSync(join(cache, 'llama-b11491', 'llama-server'))) return assertSemanticEmbeddingResources()
  const source = realpathSync(llamaRuntimePath(app.getAppPath())),
    digest = createHash('sha256')
  for await (const bytes of createReadStream(join(source, 'llama-server'))) digest.update(bytes)
  if (digest.digest('hex') !== '1bf5602a2be50097c44282a6ecc63234d94ee8f96d39fd45fed6eff4e74b6b41')
    throw new Error('SEMANTIC_EXISTING_RUNTIME_HASH_MISMATCH')
  await cp(source, join(cache, 'llama-b11491'), {
    recursive: true,
    dereference: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (file) => !/^\.lease-\d+$/.test(basename(file))
  })
  return assertSemanticEmbeddingResources()
}

export async function assertSemanticEmbeddingResources() {
  const directory = resolve(app.getPath('userData')),
    cache = resolve(app.getPath('appData'), 'jiwei-models')
  if (!cache.startsWith(directory + sep)) throw new Error('SEMANTIC_MODEL_CACHE_NOT_ISOLATED')
  const files = [
    ['embeddinggemma-2-Q8_0.gguf', '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135'],
    ['llama-b11491/llama-server', '1bf5602a2be50097c44282a6ecc63234d94ee8f96d39fd45fed6eff4e74b6b41']
  ]
  for (const [file, expected] of files) {
    const digest = createHash('sha256')
    for await (const bytes of createReadStream(join(cache, file))) digest.update(bytes)
    if (digest.digest('hex') !== expected) throw new Error('SEMANTIC_EXISTING_MODEL_HASH_MISMATCH')
  }
  return { modelHash: files[0][1], runtimeHash: files[1][1] }
}

/** Read actual active membership and physical rows in this run's isolated
 * database. No writer, publication/gate seed, parser output or model substitute. */
export function inspectSemanticPhysical(dbPath: string, root: SourceRef): SemanticSnapshot['physical'] {
  if (!resolve(dbPath).startsWith(resolve(app.getPath('userData')) + sep)) throw new Error('SEMANTIC_ISOLATED_VAULT_REQUIRED')
  const config = JSON.parse(readFileSync(join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
    vault = config.vaults.find((entry: { path: string }) => entry.path === config.dataDir)
  if (root.vaultId !== vault?.id || resolve(dbPath) !== resolve(config.dataDir, 'jiwei.db')) throw new Error('SEMANTIC_WRONG_VAULT')
  const db = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    db.loadExtension(getLoadablePath())
    return db.transaction(() => {
      const row = db
        .prepare(
          `SELECT a.manifest_id,m.vector_binding,m.embedding_profile_id,m.compatibility_epoch,e.revision_id
        FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id JOIN index_manifest_entries e ON e.manifest_id=m.id
        WHERE a.key='retrieval' AND e.root_type=? AND e.root_id=?`
        )
        .get(root.entityType, root.entityId) as
        | { manifest_id: string; vector_binding: string; embedding_profile_id: string; compatibility_epoch: string; revision_id: string }
        | undefined
      if (!row) return null
      const binding = JSON.parse(row.vector_binding)
      if (binding.state !== 'available') return null
      const catalog = db.prepare('SELECT * FROM vector_index_catalog WHERE id=?').get(binding.physicalIndexId) as
          | { id: string; table_name: string; dimension: number; embedding_profile_id: string; compatibility_epoch: string; state: string }
          | undefined,
        stored = db.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(row.embedding_profile_id) as
          { profile: string; profile_hash: string } | undefined
      if (
        !catalog ||
        catalog.table_name !== `rag_vec_${catalog.id.replaceAll('-', '')}` ||
        !/^rag_vec_[a-f0-9]+$/.test(catalog.table_name) ||
        !stored ||
        createHash('sha256').update(stored.profile).digest('hex') !== stored.profile_hash
      )
        throw new Error('SEMANTIC_PHYSICAL_BINDING_INVALID')
      const profile = JSON.parse(stored.profile),
        errors: string[] = [],
        ready: string[] = [],
        entries = db
          .prepare(
            `SELECT e.projection_id,e.vec_rowid,e.state FROM manifest_projection_members m
          JOIN index_revision_entries e ON e.id=m.index_entry_id JOIN retrieval_projections p ON p.id=e.projection_id
          WHERE m.manifest_id=? AND p.revision_id=? AND e.physical_index_id=? ORDER BY e.id`
          )
          .all(row.manifest_id, row.revision_id, catalog.id) as { projection_id: string; vec_rowid: number; state: string }[]
      if (catalog.embedding_profile_id !== row.embedding_profile_id || catalog.compatibility_epoch !== row.compatibility_epoch)
        errors.push('VECTOR_SPACE_MISMATCH')
      for (const entry of entries) {
        const vector = db.prepare(`SELECT embedding FROM ${catalog.table_name} WHERE rowid=?`).get(entry.vec_rowid) as
          { embedding: Buffer } | undefined
        if (entry.state !== 'ready' || !vector || vector.embedding.byteLength !== catalog.dimension * 4) {
          errors.push('VECTOR_MISSING_OR_WRONG_DIMENSION')
          continue
        }
        const copy = Uint8Array.from(vector.embedding),
          values = new Float32Array(copy.buffer)
        if (!values.every((value) => Number.isFinite(value)) || !values.some((value) => value !== 0)) {
          errors.push('VECTOR_NONFINITE_OR_ZERO')
          continue
        }
        ready.push(entry.projection_id)
      }
      return {
        manifestId: row.manifest_id,
        revisionId: row.revision_id,
        profileId: row.embedding_profile_id,
        compatibilityEpoch: row.compatibility_epoch,
        dimension: catalog.dimension,
        maxInputTokens: profile.maxInputTokens?.state === 'known' ? (profile.maxInputTokens.value as number) : null,
        readyProjectionIds: ready,
        vectorErrors: [...new Set(errors)]
      }
    })()
  } finally {
    db.close()
  }
}
