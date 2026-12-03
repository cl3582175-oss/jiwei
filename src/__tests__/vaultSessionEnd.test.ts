import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { setMainWindow } from '../main/mainWindow'
import { resolveFlush, resolveRendererSessionEnd } from '../main/lifecycle'
import { createSettingsTransition } from '../renderer/src/lib/settingsTransition'
import { installSessionEndHandler } from '../renderer/src/lib/sessionEnd'
const f = vi.hoisted(() => ({
  current: '',
  config: {} as { dataDir?: string; vaults?: { id: string; path: string; name: string }[] },
  closes: vi.fn(),
  flushes: vi.fn(),
  relaunch: vi.fn(),
  exit: vi.fn()
}))
vi.mock('electron', () => ({ app: { relaunch: f.relaunch, exit: f.exit }, BrowserWindow: class {}, dialog: {} }))
vi.mock('electron-log/main', () => ({ default: { info() {} } }))
vi.mock('../main/db', () => ({ dataDir: () => f.current, getSqlite: () => null, closeDatabase: f.closes }))
vi.mock('../main/services/docs', () => ({ flushAll: f.flushes }))
vi.mock('../main/services/device', () => ({ vaultName: () => null, setVaultName() {} }))
vi.mock('../main/lib/config', () => ({
  defaultDataDir: () => f.current,
  looksLikeCloudFolder: () => false,
  readBootConfig: () => f.config,
  writeBootConfig: (value: typeof f.config) => {
    f.config = value
  }
}))
import { switchVault } from '../main/services/vaults'
let directory = '',
  stop: (() => void) | undefined
afterEach(() => {
  stop?.()
  if (directory) rmSync(directory, { recursive: true, force: true })
  vi.clearAllMocks()
})
it('runs the actual vault switch only after the live manual-draft transition explicitly discards, keeping the old vault on failed retain', async () => {
  directory = mkdtempSync(join(tmpdir(), 'jiwei-session-vault-'))
  const a = join(directory, 'a'),
    b = join(directory, 'b')
  mkdirSync(a)
  mkdirSync(b)
  f.current = a
  f.config = {
    dataDir: a,
    vaults: [
      { id: 'a', name: 'A', path: a },
      { id: 'b', name: 'B', path: b }
    ]
  }
  const events = new EventEmitter(),
    transition = createSettingsTransition()
  let draft = 'ACTUAL UNSUBMITTED REVIEW'
  transition.register('review', {
    kind: 'manual-draft',
    retentionScope: 'session',
    dirty: () => !!draft,
    flush: async () => {},
    discard: async () => {
      draft = ''
    }
  })
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isMinimized: () => false,
    show() {},
    focus() {},
    webContents: {
      send(event: string, value: unknown) {
        if (event === 'event:app:flush') resolveFlush(win as unknown as BrowserWindow, (value as { requestId: string }).requestId, 'saved')
        else events.emit(event.slice(6), value)
      }
    }
  })
  setMainWindow(win as unknown as BrowserWindow)
  stop = installSessionEndHandler(
    {
      on: (event, callback) => {
        events.on(event, callback)
        return () => {
          events.off(event, callback)
        }
      }
    },
    {
      sessionEndDone: async (receipt) => resolveRendererSessionEnd(win as unknown as BrowserWindow, receipt)
    },
    () => {},
    transition
  )
  const denied = expect(switchVault('b')).rejects.toThrow('SESSION_END_CANCELED')
  await vi.waitFor(() => expect(transition.getSnapshot().manualDecision).toBe(true))
  expect(await transition.retainManualDraft()).toBe(false)
  expect(draft).toBe('ACTUAL UNSUBMITTED REVIEW')
  expect(f.config.dataDir).toBe(a)
  expect(f.closes).not.toHaveBeenCalled()
  expect(f.relaunch).not.toHaveBeenCalled()
  expect(f.exit).not.toHaveBeenCalled()
  transition.continueEditing()
  await denied
  const allowed = switchVault('b')
  await vi.waitFor(() => expect(transition.getSnapshot().manualDecision).toBe(true))
  expect(await transition.discard()).toBe(true)
  await allowed
  expect(f.config.dataDir).toBe(b)
  expect(f.closes).toHaveBeenCalledOnce()
  expect(f.flushes).toHaveBeenCalledOnce()
  expect(f.relaunch).toHaveBeenCalledOnce()
  expect(f.exit).toHaveBeenCalledExactlyOnceWith(0)
  win.emit('closed')
})
