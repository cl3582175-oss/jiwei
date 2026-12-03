import type { BrowserWindow } from 'electron'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  directory: '',
  mode: 'auto' as 'auto' | 'cpu',
  running: false,
  choose: vi.fn(),
  prepare: vi.fn(),
  stop: vi.fn(),
  ready: vi.fn(),
  current: vi.fn(),
  onInstalled: vi.fn(() => () => undefined)
}))

vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showOpenDialog: fixture.choose }
}))
vi.mock('../../settings', () => ({ getSettings: () => ({ ai: { localCompute: fixture.mode } }) }))
vi.mock('../llamaRuntime', () => ({
  runtimeManager: { current: fixture.current, onInstalled: fixture.onInstalled, retain: vi.fn(), release: vi.fn() }
}))
vi.mock('../localReranker', () => ({
  assertInstalledRerankerReady: fixture.ready,
  prepareInstalledReranker: fixture.prepare,
  stopInstalledReranker: fixture.stop
}))

import { emit } from '../../../events'
import { loadAccel, updateAccel } from '../accel'
import { changeReranker, initRerankerSettings, rerankerSettingsStatus } from '../localRerankerSettings'
import { RerankerUnavailable } from '../rerank'

const sha256 = 'a'.repeat(64)
const window = {} as BrowserWindow
let detach: (() => void) | undefined
const selection = () => ({
  modelPath: join(fixture.directory, 'model.gguf'),
  calibrationPath: join(fixture.directory, 'calibration.json'),
  approvedCalibrationHash: sha256
})

function chooseFiles() {
  fixture.choose
    .mockResolvedValueOnce({ canceled: false, filePaths: [selection().modelPath] })
    .mockResolvedValueOnce({ canceled: false, filePaths: [selection().calibrationPath] })
}

beforeEach(async () => {
  fixture.directory = await mkdtemp(join(tmpdir(), 'jiwei-test-reranker-settings-'))
  fixture.mode = 'auto'
  fixture.running = false
  vi.clearAllMocks()
  fixture.prepare.mockReset().mockImplementation(async (_selection: unknown, signal: AbortSignal) => {
    signal.throwIfAborted()
    fixture.running = true
  })
  fixture.stop.mockImplementation(async () => {
    fixture.running = false
  })
  fixture.ready.mockImplementation(() => {
    if (!fixture.running) throw new RerankerUnavailable('RERANKER_RUNTIME_NOT_READY')
  })
  fixture.current.mockReset().mockResolvedValue({ directory: fixture.directory, binary: '/fixture/llama-server', variant: 'metal' })
  fixture.choose.mockReset()
})
afterEach(async () => {
  detach?.()
  detach = undefined
  await changeReranker(window, { kind: 'disable' })
  await rm(fixture.directory, { recursive: true, force: true })
})

describe.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')('local reranker settings on Metal', () => {
  it('leaves normal search unconfigured by default and after either chooser is canceled', async () => {
    expect(rerankerSettingsStatus()).toEqual({ state: 'off', configured: false })
    detach = initRerankerSettings()
    expect(fixture.current).not.toHaveBeenCalled()
    fixture.choose.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await changeReranker(window, { kind: 'choose', sha256 })).toEqual({ state: 'off', configured: false })
    fixture.choose.mockResolvedValueOnce({ canceled: false, filePaths: [selection().modelPath] })
    fixture.choose.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await changeReranker(window, { kind: 'choose', sha256 })).toEqual({ state: 'off', configured: false })
    expect(fixture.prepare).not.toHaveBeenCalled()
    expect(loadAccel().reranker).toBeUndefined()
  })

  it('persists only the selected and prepared admission and removes it when turned off', async () => {
    chooseFiles()
    expect(await changeReranker(window, { kind: 'choose', sha256: sha256.toUpperCase() })).toEqual({ state: 'ready', configured: true })
    expect(loadAccel().reranker).toEqual(selection())
    expect(fixture.prepare).toHaveBeenCalledWith(
      { ...selection(), runtime: expect.objectContaining({ variant: 'metal' }) },
      expect.any(AbortSignal),
      expect.objectContaining({ retain: expect.any(Function), release: expect.any(Function) })
    )
    expect(await changeReranker(window, { kind: 'disable' })).toEqual({ state: 'off', configured: false })
    expect(fixture.running).toBe(false)
    expect(loadAccel().reranker).toBeUndefined()
  })

  it('reports calibration rejection without persisting or warming an unapproved report', async () => {
    chooseFiles()
    fixture.prepare.mockRejectedValueOnce(new RerankerUnavailable('RERANKER_CALIBRATION_NOT_APPROVED'))
    expect(await changeReranker(window, { kind: 'choose', sha256 })).toEqual({
      state: 'unavailable',
      problem: 'calibration',
      configured: false
    })
    expect(fixture.running).toBe(false)
    expect(loadAccel().reranker).toBeUndefined()
  })

  it('restores the preference at startup and pauses the runtime in CPU-only mode', async () => {
    updateAccel((policy) => {
      policy.reranker = selection()
    })
    detach = initRerankerSettings()
    await expect.poll(rerankerSettingsStatus).toEqual({ state: 'ready', configured: true })
    fixture.mode = 'cpu'
    emit('settings:changed', {})
    expect(fixture.running).toBe(false)
    expect(loadAccel().reranker).toEqual(selection())
    expect(rerankerSettingsStatus()).toEqual({ state: 'unavailable', problem: 'cpu', configured: true })
    fixture.mode = 'auto'
    emit('settings:changed', {})
    await expect.poll(rerankerSettingsStatus).toEqual({ state: 'ready', configured: true })
  })

  it('does not restore a selection when disable races with preparation', async () => {
    chooseFiles()
    let finish: () => void = () => undefined
    fixture.prepare.mockImplementationOnce(async (_selection: unknown, signal: AbortSignal) => {
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      signal.throwIfAborted()
      fixture.running = true
    })
    const selectionAttempt = changeReranker(window, { kind: 'choose', sha256 })
    await expect.poll(() => fixture.prepare.mock.calls.length).toBe(1)
    expect(await changeReranker(window, { kind: 'disable' })).toEqual({ state: 'off', configured: false })
    finish()
    await selectionAttempt
    expect(fixture.running).toBe(false)
    expect(loadAccel().reranker).toBeUndefined()
  })
})
