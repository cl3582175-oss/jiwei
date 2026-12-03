import JSZip from 'jszip'
import type Database from 'better-sqlite3'
import { getLoadablePath } from 'sqlite-vec'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { stalePreviewLocation } from './ragStalePreview'

export const epochRebuildMarkers = ['EPOCH_ALPHA_ORIGINAL_13_DAYS', 'EPOCH_BETA_ORIGINAL_17_DAYS'] as const
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

/** Original OOXML only. The normal importer owns every revision and index. */
export async function epochRebuildWorkbook(index: 0 | 1) {
  const zip = new JSZip(),
    spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    relationships = 'http://schemas.openxmlformats.org/package/2006/relationships'
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'
  )
  zip.file(
    '_rels/.rels',
    `<Relationships xmlns="${relationships}"><Relationship Id="book" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  )
  zip.file(
    'xl/workbook.xml',
    `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets><sheet name="Epoch ${index + 1}" sheetId="1" r:id="sheet"/></sheets></workbook>`
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<Relationships xmlns="${relationships}"><Relationship Id="sheet" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<worksheet xmlns="${spreadsheet}"><dimension ref="A1:B2"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Record</t></is></c><c r="B1" t="inlineStr"><is><t>Days</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>${epochRebuildMarkers[index]}</t></is></c><c r="B2" t="n"><v>${index === 0 ? 13 : 17}</v></c></row></sheetData></worksheet>`
  )
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

async function location(directory: string) {
  const { app } = await import('electron'),
    owned = stalePreviewLocation(directory, app.getPath('userData')),
    profilePath = realpathSync(join(owned.directory, 'profile/memory.db'))
  if (profilePath !== join(owned.directory, 'profile/memory.db')) throw new Error('EPOCH_REBUILD_ISOLATED_PROFILE_REQUIRED')
  return { ...owned, profilePath }
}

function fingerprintRows(input: unknown[]) {
  const rows = input.map((row) => JSON.stringify(row)).sort()
  return { count: rows.length, hash: hash(JSON.stringify(rows)) }
}
function fingerprint(db: Database.Database, table: string) {
  // These fixed table names belong to the isolated fixture. Persist only hashes,
  // including body bytes, rather than copying message or learning content.
  return fingerprintRows(db.prepare(`SELECT * FROM ${table}`).all())
}
function physicalFingerprint(db: Database.Database, index: { id: string; table_name: string }) {
  if (index.table_name !== `rag_vec_${index.id.replaceAll('-', '')}`) throw new Error('EPOCH_REBUILD_INVALID_PHYSICAL_NAME')
  return fingerprintRows(db.prepare(`SELECT rowid,embedding FROM ${index.table_name}`).all())
}

/** Only these persisted settings belong to this acceptance's preservation
 * assertion. Maintenance timestamps and unrelated meta keys may advance. */
export function readEpochRebuildSettings(db: Database.Database, profile: Database.Database) {
  const learningRows = profile.prepare("SELECT key,value FROM meta WHERE key IN ('autoLearn','learnSkills') ORDER BY key").all() as {
      key: string
      value: string
    }[],
    learning = Object.fromEntries(learningRows.map((row) => [row.key, row.value])),
    knowledgeRows = db.prepare("SELECT key,value FROM settings WHERE key IN ('ai','retrieval','budget') ORDER BY key").all() as {
      key: string
      value: string
    }[]
  return {
    learning: {
      autoLearn: learning.autoLearn ?? null,
      learnSkills: learning.learnSkills ?? null,
      fingerprint: fingerprintRows(learningRows)
    },
    knowledge: { keys: knowledgeRows.map((row) => row.key), ...fingerprintRows(knowledgeRows) }
  }
}

/** A nonempty saved user message, through the real Main chat storage owner.
 * It does not invoke a model, create a reply, seed an index or claim acceptance. */
export async function saveEpochRebuildHistory(directory: string) {
  const owned = await location(directory),
    { openKnowledgeConnection } = await import('../../src/main/db/knowledgeConnection'),
    { ChatStorage } = await import('../../src/main/services/ai/chatStorage'),
    db = openKnowledgeConnection(owned.dbPath)
  try {
    const storage = new ChatStorage(db),
      conversationId = randomUUID(),
      messageId = randomUUID(),
      now = Date.now()
    storage.insertConversation({ id: conversationId, title: 'Epoch rebuild preservation', kind: 'chat', createdAt: now, updatedAt: now })
    storage.insertMessage({
      id: messageId,
      conversationId,
      role: 'user',
      content: 'Preserve this saved original message during index recovery.',
      status: 'done',
      createdAt: now,
      updatedAt: now
    })
    return { conversationId, messageId }
  } finally {
    db.close()
  }
}

/** Read actual WAL snapshots; this inspector never repairs application state. */
export async function inspectEpochRebuild(directory: string, sourceIds: string[], baselineEpochId?: string) {
  const owned = await location(directory),
    { openKnowledgeConnection } = await import('../../src/main/db/knowledgeConnection'),
    db = openKnowledgeConnection(owned.dbPath, { readonly: true })
  try {
    db.loadExtension(getLoadablePath())
    const profile = openKnowledgeConnection(owned.profilePath, { readonly: true })
    try {
      const before = [db, profile].map((connection) => (connection.prepare('SELECT total_changes() n').get() as { n: number }).n),
        active = db
          .prepare(
            "SELECT a.manifest_id manifestId,a.sequence,m.member_hash memberHash,m.embedding_profile_id profileId,m.compatibility_epoch epochId,m.lexical_binding lexicalBinding FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id WHERE a.key='retrieval'"
          )
          .get() as
          | { manifestId: string; sequence: number; memberHash: string; profileId: string; epochId: string; lexicalBinding: string }
          | undefined
      if (!active) throw new Error('EPOCH_REBUILD_ORDINARY_ACTIVE_REQUIRED')
      const roots = db
        .prepare(
          'SELECT e.root_type rootType,e.root_id rootId,e.revision_id revisionId FROM index_manifest_entries e WHERE e.manifest_id=? ORDER BY e.root_type,e.root_id'
        )
        .all(active.manifestId) as { rootType: string; rootId: string; revisionId: string }[]
      if (
        roots.length !== 2 ||
        roots.some((root) => root.rootType !== 'source' || !sourceIds.includes(root.rootId)) ||
        new Set(sourceIds).size !== 2
      )
        throw new Error('EPOCH_REBUILD_COMPLETE_TWO_SOURCE_ACTIVE_REQUIRED')
      const epochs = db
          .prepare(
            'SELECT id,profile_id profileId,epoch,state,reason_code reasonCode FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch'
          )
          .all(active.profileId) as { id: string; profileId: string; epoch: number; state: string; reasonCode: string }[],
        oldEpoch = baselineEpochId ?? active.epochId,
        oldIndexes = db.prepare('SELECT * FROM vector_index_catalog WHERE compatibility_epoch=? ORDER BY id').all(oldEpoch) as {
          id: string
          table_name: string
        }[],
        oldVectors = oldIndexes.map((index) => ({ id: index.id, ...physicalFingerprint(db, index) })),
        inputs = db
          .prepare(
            'SELECT p.id projectionId,p.actual_input_hash inputHash FROM index_manifest_entries m JOIN retrieval_projections p ON p.revision_id=m.revision_id JOIN retrieval_chunk_revisions c ON c.id=p.chunk_revision_id WHERE m.manifest_id=? AND c.enabled=1 ORDER BY p.id'
          )
          .all(active.manifestId) as { projectionId: string; inputHash: string }[],
        candidates = db
          .prepare(
            "SELECT id,state,purpose,base_manifest_id baseManifestId,embedding_profile_id profileId,compatibility_epoch epochId,member_hash memberHash FROM index_manifests WHERE purpose='health_correction' ORDER BY created_at,id"
          )
          .all() as {
          id: string
          state: string
          purpose: string
          baseManifestId: string | null
          profileId: string
          epochId: string
          memberHash: string
        }[],
        candidateMembers = candidates.map((candidate) => ({
          manifestId: candidate.id,
          roots: db
            .prepare(
              'SELECT root_type rootType,root_id rootId,revision_id revisionId FROM index_manifest_entries WHERE manifest_id=? ORDER BY root_type,root_id'
            )
            .all(candidate.id),
          vectors: db
            .prepare(
              'SELECT e.projection_id projectionId,e.embedding_profile_id profileId,e.compatibility_epoch epochId,e.actual_input_hash inputHash FROM manifest_projection_members m JOIN index_revision_entries e ON e.id=m.index_entry_id WHERE m.manifest_id=? ORDER BY e.projection_id'
            )
            .all(candidate.id),
          physical: (
            db
              .prepare(
                'SELECT DISTINCT c.id,c.table_name,c.embedding_profile_id profileId,c.compatibility_epoch epochId,c.dimension,c.state FROM manifest_projection_members m JOIN index_revision_entries e ON e.id=m.index_entry_id JOIN vector_index_catalog c ON c.id=e.physical_index_id WHERE m.manifest_id=? ORDER BY c.id'
              )
              .all(candidate.id) as {
              id: string
              table_name: string
              profileId: string
              epochId: string
              dimension: number
              state: string
            }[]
          ).map((index) => ({
            id: index.id,
            profileId: index.profileId,
            epochId: index.epochId,
            dimension: index.dimension,
            state: index.state,
            vectors: physicalFingerprint(db, index)
          })),
          lexical: db
            .prepare('SELECT lexical_entry_id FROM manifest_lexical_members WHERE manifest_id=? ORDER BY lexical_entry_id')
            .all(candidate.id)
        })),
        preserved = {
          knowledge: Object.fromEntries(
            [
              'sources',
              'representation_revisions',
              'parser_artifacts',
              'retrieval_chunk_revisions',
              'retrieval_projections',
              'messages',
              'conversations',
              'cards',
              'review_logs',
              'mistakes',
              'learner_memories',
              'proposals'
            ].map((table) => [table, fingerprint(db, table)])
          ),
          profile: Object.fromEntries(
            ['memories', 'concept_events', 'concepts', 'extract_state', 'skill_feedback'].map((table) => [
              table,
              fingerprint(profile, table)
            ])
          ),
          settings: readEpochRebuildSettings(db, profile),
          active,
          oldIndexes,
          oldVectors,
          oldCache: fingerprintRows(
            db
              .prepare(
                'SELECT e.*,p.content_hash payloadHash,p.bytes payloadBytes FROM embedding_cache_entries e LEFT JOIN derived_payloads p ON p.id=e.vector_payload_id WHERE e.compatibility_epoch=? ORDER BY e.id'
              )
              .all(oldEpoch)
          ),
          storedOriginals: (
            db.prepare('SELECT s.id,s.asset_id assetId,a.ext FROM sources s JOIN assets a ON a.id=s.asset_id ORDER BY s.id').all() as {
              id: string
              assetId: string
              ext: string
            }[]
          ).map((source) => {
            const path = join(
              owned.directory,
              'data/assets',
              source.assetId.slice(0, 2),
              source.assetId.slice(2, 4),
              `${source.assetId}.${source.ext}`
            )
            if (realpathSync(path) !== path) throw new Error('EPOCH_REBUILD_ISOLATED_ORIGINAL_REQUIRED')
            const bytes = readFileSync(path)
            return { sourceId: source.id, assetId: source.assetId, hash: hash(bytes), bytes: bytes.length }
          }),
          publications: fingerprint(db, 'index_publications'),
          lexical: db
            .prepare('SELECT lexical_entry_id FROM manifest_lexical_members WHERE manifest_id=? ORDER BY lexical_entry_id')
            .all(active.manifestId)
        },
        jobs = db
          .prepare("SELECT id,status,error,result FROM jobs WHERE kind='index.rebuildActiveCandidate' ORDER BY created_at,id")
          .all() as { id: string; status: string; error: string | null; result: string | null }[],
        after = [db, profile].map((connection) => (connection.prepare('SELECT total_changes() n').get() as { n: number }).n)
      if (before.some((value, index) => value !== after[index])) throw new Error('EPOCH_REBUILD_INSPECTOR_WROTE')
      return {
        readonly: db.readonly && profile.readonly,
        totalChanges: { before, after },
        vaultId: owned.vaultId,
        roots,
        epochs,
        inputs,
        candidates,
        candidateMembers,
        preserved,
        jobs
      }
    } finally {
      profile.close()
    }
  } finally {
    db.close()
  }
}

/** The sole fault injection calls the production Main invalidator. It cannot
 * create a verified epoch, active manifest, gate, job result or vector. */
export async function invalidateEpochRebuildSpace(directory: string, sourceIds: string[]) {
  const observed = await inspectEpochRebuild(directory, sourceIds),
    owned = await location(directory),
    { openKnowledgeConnection } = await import('../../src/main/db/knowledgeConnection'),
    { assertEmbeddingSpace, invalidateEmbeddingSpace } = await import('../../src/main/services/ai/embeddingProfile'),
    { EmbeddingProfileSchema } = await import('../../src/shared/ragCore'),
    db = openKnowledgeConnection(owned.dbPath)
  try {
    return db
      .transaction(() => {
        const active = db.prepare("SELECT manifest_id,sequence FROM active_index WHERE key='retrieval'").get() as {
            manifest_id: string
            sequence: number
          },
          saved = db.prepare('SELECT profile FROM embedding_profiles WHERE id=?').get(observed.preserved.active.profileId) as {
            profile: string
          }
        if (
          active.manifest_id !== observed.preserved.active.manifestId ||
          active.sequence !== observed.preserved.active.sequence ||
          observed.epochs.at(-1)?.id !== observed.preserved.active.epochId
        )
          throw new Error('EPOCH_REBUILD_BASE_CHANGED')
        const space = { profile: EmbeddingProfileSchema.parse(JSON.parse(saved.profile)), epochId: observed.preserved.active.epochId }
        assertEmbeddingSpace(db, space)
        invalidateEmbeddingSpace(db, space)
        return {
          manifestId: active.manifest_id,
          epochId: space.epochId,
          state: (db.prepare('SELECT state FROM embedding_compatibility_epochs WHERE id=?').get(space.epochId) as { state: string }).state
        }
      })
      .immediate()
  } finally {
    db.close()
  }
}

type WireEntry = { path: string; inputHashes: string[]; status: number | null }
let wire: WireEntry[] = [],
  restoreWire: (() => void) | undefined
export async function startEpochRebuildWire(directory: string) {
  await location(directory)
  if (restoreWire) throw new Error('EPOCH_REBUILD_WIRE_ALREADY_OWNED')
  wire = []
  const actual = globalThis.fetch
  const observer: typeof fetch = async (...args) => {
    const url = new URL(typeof args[0] === 'string' ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url)
    if (!['/tokenize', '/v1/embeddings'].includes(url.pathname)) return actual(...args)
    // This acceptance authorizes existing local model resources only. It must
    // not dispatch an unexpected remote model request while observing it.
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('EPOCH_REBUILD_LOCAL_MODEL_REQUIRED')
    let body: { content?: unknown; input?: unknown } | null = null
    if (typeof args[1]?.body === 'string') {
      try {
        body = JSON.parse(args[1].body)
      } catch {
        // The real local endpoint owns malformed-request HTTP results. Missing
        // hashes still fail the acceptance's unchanged complete-input checks.
      }
    }
    const inputs =
        url.pathname === '/tokenize' && typeof body?.content === 'string'
          ? [body.content]
          : url.pathname === '/v1/embeddings' &&
              Array.isArray(body?.input) &&
              body.input.every((value: unknown) => typeof value === 'string')
            ? (body.input as string[])
            : [],
      entry = { path: url.pathname, inputHashes: inputs.map(hash), status: null } as WireEntry
    if (inputs.length) {
      wire.push(entry)
    }
    const result = await actual(...args)
    entry.status = result.status
    return result
  }
  globalThis.fetch = observer
  restoreWire = () => {
    if (globalThis.fetch !== observer) throw new Error('EPOCH_REBUILD_WIRE_OWNER_CHANGED')
    globalThis.fetch = actual
  }
}
export function stopEpochRebuildWire() {
  restoreWire?.()
  restoreWire = undefined
  return wire.map((entry) => ({ ...entry, inputHashes: [...entry.inputHashes] }))
}

/** Actual production lexical retrieval under a new owned request. The caller
 * receives the selected manifest and metadata, never an invented read context. */
export async function readEpochRebuildLexical(directory: string, sourceIds: string[], query: string) {
  const owned = await location(directory),
    { openKnowledgeConnection } = await import('../../src/main/db/knowledgeConnection'),
    { registerPayloadFunctions } = await import('../../src/main/db/derivedPayloads'),
    { createRequestReadSession } = await import('../../src/main/services/ai/requestReadSession'),
    { retrieve } = await import('../../src/main/services/ai/retrieve'),
    db = openKnowledgeConnection(owned.dbPath)
  try {
    registerPayloadFunctions(db)
    db.loadExtension(getLoadablePath())
    const roots = sourceIds.map((entityId) => ({ vaultId: owned.vaultId, entityType: 'source' as const, entityId })),
      session = createRequestReadSession(
        { connection: db, vaultId: owned.vaultId },
        {
          requestedHardScope: roots,
          conversationId: null,
          purpose: 'semantic_judgment',
          sink: { type: 'local' },
          queryEmbeddingSink: { type: 'local' },
          constraints: [],
          currentSupplements: []
        }
      )
    try {
      const result = await retrieve(query, { type: 'items', notes: [], sources: sourceIds }, 8, {}, null, undefined, {
        readSession: session
      })
      return {
        method: result.method,
        availability: result.availability,
        reasonCodes: result.reasonCodes,
        queryFacets: result.queryFacets ?? [],
        selectedVectorBinding: session.durable?.context.vectorBinding,
        selectedEpoch: session.durable?.context.compatibilityEpoch
          ? (db
              .prepare('SELECT id,state,reason_code reasonCode FROM embedding_compatibility_epochs WHERE id=?')
              .get(session.durable.context.compatibilityEpoch) as { id: string; state: string; reasonCode: string } | undefined)
          : null,
        manifestIds: [...new Set(session.bindings.flatMap((binding) => (binding.kind === 'durable_manifest' ? [binding.manifestId] : [])))],
        lexicalBinding: session.durable?.context.lexicalBinding,
        hits: result.hits.map((hit) => ({
          parentId: hit.parentId,
          textHash: hash(hit.text),
          matched: hit.text.includes(query),
          via: hit.via,
          evidence: hit.evidence ? { bindingKind: hit.evidence.bindingKind, versionId: hit.evidence.versionId } : null
        }))
      }
    } finally {
      session.release()
    }
  } finally {
    db.close()
  }
}
