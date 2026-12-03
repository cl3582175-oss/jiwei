import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fixture = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', () => ({ app: { getPath: () => fixture.root, getLocale: () => 'zh-CN' }, net: {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../settings', () => ({ getSettings: () => ({ ai: { localCompute: 'cpu' } }) }))
vi.mock('../../../events', () => ({ emit() {} }))
import type { LocalEmbeddingSession } from '../localEmbedding'
async function api() {
  const module = await vi.importActual<{
    withInstalledEmbeddingSession<T>(
      operation: (session: LocalEmbeddingSession) => Promise<T>,
      owner: { signal?: AbortSignal; assertCurrent(): void }
    ): Promise<T>
  }>('../localEmbedding')
  expect(module.withInstalledEmbeddingSession).toBeTypeOf('function')
  return module
}
beforeEach(() => {
  fixture.root = mkdtempSync(join(tmpdir(), 'jiwei-installed-session-'))
})
afterEach(() => {
  rmSync(fixture.root, { recursive: true, force: true })
})
const unexpected = async (): Promise<never> => {
  throw new Error('UNEXPECTED_MODEL_OPERATION')
}
it('reports a missing installed model without installing resources or entering a model operation', async () => {
  const local = await api()
  await expect(local.withInstalledEmbeddingSession(unexpected, { assertCurrent() {} })).rejects.toThrow('EMBEDDING_MODEL_NOT_INSTALLED')
  expect(existsSync(join(fixture.root, 'jiwei-models'))).toBe(false)
})
it('checks actual source authority before reading or starting any local model resources', async () => {
  const local = await api()
  await expect(
    local.withInstalledEmbeddingSession(unexpected, {
      assertCurrent() {
        throw new Error('SOURCE_UNAUTHORIZED')
      }
    })
  ).rejects.toThrow('SOURCE_UNAUTHORIZED')
  expect(existsSync(join(fixture.root, 'jiwei-models'))).toBe(false)
})
it('keeps cancellation terminal before model startup instead of trying an installer or fallback', async () => {
  const local = await api(),
    controller = new AbortController()
  controller.abort(new Error('OWNED_JOB_CANCELED'))
  await expect(local.withInstalledEmbeddingSession(unexpected, { signal: controller.signal, assertCurrent() {} })).rejects.toThrow(
    'OWNED_JOB_CANCELED'
  )
  expect(existsSync(join(fixture.root, 'jiwei-models'))).toBe(false)
})
