import { app, utilityProcess, type UtilityProcess } from 'electron'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { invalidateEmbeddingSpace } from '../../src/main/services/ai/embeddingProfile'
import type { EmbeddingProfile } from '../../src/shared/ragCore'

export * from './knowledgeHealthProjectionEvidence'

export type TableLifecycleFault = 'source-aba' | 'profile-drift' | 'worker-aba' | null
type Snapshot = { task: string; path: string; hash: string; bytes: number; mode: number; terminal: boolean }
let restore: (() => void) | undefined, restoreFetch: (() => void) | undefined
let target: { dbPath: string; sourceId: string; fault: TableLifecycleFault }
const state = {
  snapshots: [] as Snapshot[],
  error: null as string | null,
  applied: false,
  buildHashBefore: null as string | null,
  buildHashAfter: null as string | null
}

/** Observe the actual read-only file sent to the real parser. Faults alter only
 * this test's SQLite state at the real reply boundary; no reply is replaced. */
export function observeTableLifecycle(dbPath: string) {
  restore?.()
  target = { dbPath, sourceId: '', fault: null }
  Object.assign(state, { snapshots: [], error: null, applied: false, buildHashBefore: null, buildHashAfter: null })
  const actual = utilityProcess.fork
  utilityProcess.fork = (...args: Parameters<typeof actual>): UtilityProcess => {
    const child = actual(...args),
      post = child.postMessage.bind(child),
      pending = new Map<string, Snapshot>()
    child.postMessage = (...args: Parameters<UtilityProcess['postMessage']>) => {
      const message = args[0] as { id?: string; task?: string; payload?: { path?: string; tableStructure?: boolean } }
      if (message.id && message.payload?.tableStructure && ['parseXlsx', 'parseCsv'].includes(message.task ?? '')) {
        try {
          const path = message.payload.path!,
            bytes = readFileSync(path),
            entry = {
              task: message.task!,
              path,
              hash: createHash('sha256').update(bytes).digest('hex'),
              bytes: bytes.length,
              mode: statSync(path).mode & 0o777,
              terminal: false
            }
          state.snapshots.push(entry)
          pending.set(message.id, entry)
        } catch (error) {
          state.error = String(error)
        }
      }
      post(...args)
    }
    child.on('message', (message: { id?: string; progress?: number; ok?: boolean }) => {
      const entry = message.id ? pending.get(message.id) : undefined
      if (!entry || message.progress !== undefined) return
      entry.terminal = true
      pending.delete(message.id!)
      const { dbPath, sourceId, fault } = target
      if (!message.ok || !fault || fault === 'worker-aba' || state.applied) return
      const db = openKnowledgeConnection(dbPath)
      try {
        if (fault === 'source-aba') {
          const row = db.prepare('SELECT title FROM sources WHERE id=?').get(sourceId) as { title: string }
          db.transaction(() => {
            db.prepare("UPDATE sources SET title='Changed while parsing' WHERE id=?").run(sourceId)
            db.prepare('UPDATE sources SET title=? WHERE id=?').run(row.title, sourceId)
          })()
        } else {
          const selected = db
            .prepare(
              `SELECT p.profile,e.id FROM processing_recipe_selection s JOIN processing_recipes r ON r.id=s.recipe_id
               JOIN embedding_profiles p ON p.id=json_extract(r.config,'$.embeddingProfileId')
               JOIN embedding_compatibility_epochs e ON e.profile_id=p.id
               WHERE s.selector='table-projection-v1' ORDER BY e.epoch DESC LIMIT 1`
            )
            .get() as { profile: string; id: string }
          invalidateEmbeddingSpace(db, { profile: JSON.parse(selected.profile) as EmbeddingProfile, epochId: selected.id })
        }
        state.applied = true
      } catch (error) {
        state.error = String(error)
      } finally {
        db.close()
      }
    })
    return child
  }
  restore = () => {
    utilityProcess.fork = actual
    restore = undefined
  }
}

/** Arm after actual import/configuration while keeping the already-forked
 * utility under observation. The real model response is always forwarded. */
export function armTableLifecycle(sourceId: string, fault: TableLifecycleFault) {
  target = { ...target, sourceId, fault }
  if (fault !== 'worker-aba') return
  const actual = globalThis.fetch
  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    const result = await actual(...args),
      url = new URL(typeof args[0] === 'string' ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url)
    if (url.pathname === '/tokenize' && !state.applied) {
      // Single-worker E2E, task-owned compiled output only. Restore original
      // bytes synchronously before returning the real model reply, even on error.
      const path = join(app.getAppPath(), 'out/main/worker.js'),
        original = readFileSync(path)
      state.buildHashBefore = createHash('sha256').update(original).digest('hex')
      try {
        writeFileSync(path, Buffer.concat([original, Buffer.from('\n// table worker ABA engineering fault\n')]))
      } finally {
        writeFileSync(path, original)
        state.buildHashAfter = createHash('sha256').update(readFileSync(path)).digest('hex')
      }
      state.applied = true
    }
    return result
  }
  restoreFetch = () => {
    globalThis.fetch = actual
    restoreFetch = undefined
  }
}

export function inspectTableLifecycle() {
  return {
    error: state.error,
    applied: state.applied,
    buildHashBefore: state.buildHashBefore,
    buildHashAfter: state.buildHashAfter,
    snapshots: state.snapshots.map((entry) => ({
      ...entry,
      ownedDirectory: basename(dirname(entry.path)).startsWith('jiwei-table-snapshot-'),
      filePresent: existsSync(entry.path),
      directoryPresent: existsSync(dirname(entry.path))
    }))
  }
}

export function stopTableLifecycle() {
  restoreFetch?.()
  restore?.()
}
