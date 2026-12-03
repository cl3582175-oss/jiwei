import { app } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

export * from './knowledgeHealthProjectionEvidence'

const state = { applied: false, beforeHash: null as string | null, afterHash: null as string | null }
let restore: (() => void) | undefined

/** Test-only real model boundary, preserving every response. The only write
 * changes/restores task-owned compiled bytes synchronously, never user data. */
export function observeProjectionBuildABA(enabled: boolean) {
  restore?.()
  Object.assign(state, { applied: false, beforeHash: null, afterHash: null })
  const actual = globalThis.fetch
  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    const result = await actual(...args),
      url = new URL(typeof args[0] === 'string' ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url)
    if (enabled && url.pathname === '/tokenize' && !state.applied) {
      const path = join(app.getAppPath(), 'out/main/worker.js'),
        original = readFileSync(path)
      state.beforeHash = createHash('sha256').update(original).digest('hex')
      try {
        writeFileSync(path, Buffer.concat([original, Buffer.from('\n// native worker ABA engineering fault\n')]))
      } finally {
        writeFileSync(path, original)
        state.afterHash = createHash('sha256').update(readFileSync(path)).digest('hex')
      }
      state.applied = true
    }
    return result
  }
  restore = () => {
    globalThis.fetch = actual
    restore = undefined
  }
}
export const inspectProjectionBuildABA = () => ({ ...state })
export const stopProjectionBuildABA = () => restore?.()
