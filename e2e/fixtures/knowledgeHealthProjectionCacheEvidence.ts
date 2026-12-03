import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { resolve, join, sep } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash } from '../../src/main/db/derivedPayloads'

type Send = { path: string; inputHashes: string[]; codepoints: number[]; status: number | null; callStack: string }
let restore: (() => void) | undefined
let sends: Send[] = []
function callerStack() {
  const previous = Error.stackTraceLimit
  try {
    Error.stackTraceLimit = 64
    return new Error('OBSERVED_LOCAL_MODEL_SEND').stack ?? ''
  } finally {
    Error.stackTraceLimit = previous
  }
}

/** Observe the real local model transport. No request or response is replaced. */
export function observeProjectionCacheWire() {
  restore?.()
  sends = []
  const actual = globalThis.fetch
  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    const url = new URL(typeof args[0] === 'string' ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url),
      tracked = ['127.0.0.1', 'localhost'].includes(url.hostname) && ['/tokenize', '/v1/embeddings'].includes(url.pathname)
    let entry: Send | undefined
    if (tracked && typeof args[1]?.body === 'string') {
      const body = JSON.parse(args[1].body) as { content?: unknown; input?: unknown },
        values = url.pathname === '/tokenize' ? [body.content] : typeof body.input === 'string' ? [body.input] : body.input,
        texts = Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string') : []
      entry = {
        path: url.pathname,
        inputHashes: texts.map(payloadHash),
        codepoints: texts.map((text) => [...text].length),
        status: null,
        callStack: callerStack()
      }
      sends.push(entry)
    }
    const response = await actual(...args)
    if (entry) entry.status = response.status
    return response
  }
  restore = () => {
    globalThis.fetch = actual
    restore = undefined
  }
}
export const projectionCacheWire = () =>
  sends.map((entry) => ({ ...entry, inputHashes: [...entry.inputHashes], codepoints: [...entry.codepoints] }))
export function stopProjectionCacheWire() {
  restore?.()
}

function location() {
  const directory = resolve(app.getPath('userData')),
    config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as {
      dataDir: string
      vaults: { id: string; path: string }[]
    },
    vault = config.vaults.find((entry) => entry.path === config.dataDir)
  if (!vault || !resolve(config.dataDir).startsWith(directory + sep)) throw new Error('ISOLATED_PROJECTION_CACHE_VAULT_REQUIRED')
  return { dbPath: join(config.dataDir, 'jiwei.db'), vaultId: vault.id }
}

/** A real SQLite failure before revision persistence forces a fresh parser on
 * retry; an already stored revision cannot accidentally satisfy the cache test. */
export function setProjectionRevisionFault(enabled: boolean) {
  const db = openKnowledgeConnection(location().dbPath)
  try {
    if (enabled)
      db.exec(
        "CREATE TRIGGER controlled_projection_revision_failure BEFORE INSERT ON representation_revisions WHEN NEW.root_type='source' BEGIN SELECT RAISE(ABORT,'CONTROLLED_PROJECTION_REVISION_FAILURE'); END"
      )
    else db.exec('DROP TRIGGER controlled_projection_revision_failure')
  } finally {
    db.close()
  }
}

/** Metadata only, from this generated isolated vault. No vector/body or grant
 * is exported, and no parser result, activation or score is seeded. */
export function inspectProjectionCache(sourceId: string) {
  const opened = location(),
    db = openKnowledgeConnection(opened.dbPath, { readonly: true })
  try {
    return {
      vaultId: opened.vaultId,
      cache: db
        .prepare(
          'SELECT embedding_profile_id,compatibility_epoch,actual_input_hash,representation_context_hash,scope_key,availability FROM embedding_cache_entries ORDER BY id'
        )
        .all() as {
        embedding_profile_id: string
        compatibility_epoch: string
        actual_input_hash: string
        representation_context_hash: string
        scope_key: string
        availability: string
      }[],
      revisions: db
        .prepare("SELECT id,origin,original_content_hash FROM representation_revisions WHERE root_type='source' AND root_id=? ORDER BY id")
        .all(sourceId),
      legacy: {
        chunks: db.prepare("SELECT count(*) FROM chunks WHERE parent_type='source' AND parent_id=?").pluck().get(sourceId),
        jobs: db.prepare("SELECT count(*) FROM jobs WHERE kind='index.sync'").pluck().get()
      },
      active: db.prepare('SELECT key,manifest_id,sequence FROM active_index ORDER BY key').all(),
      publications: db.prepare('SELECT count(*) count FROM index_publications').get()
    }
  } finally {
    db.close()
  }
}
