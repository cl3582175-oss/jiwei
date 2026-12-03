import { dialog, type BrowserWindow } from 'electron'
import type { LocalRerankerAction, LocalRerankerProblem, LocalRerankerStatus } from '@shared/localCompute'
import { onMainEvent } from '../../events'
import { tr } from '../../lib/messages'
import { getSettings } from '../settings'
import { loadAccel, notifyComputeChanged, updateAccel, type RerankerSelection } from './accel'
import { runtimeManager } from './llamaRuntime'
import { assertInstalledRerankerReady, prepareInstalledReranker, stopInstalledReranker } from './localReranker'
import { LOCAL_RERANKER_LAUNCH } from './localRerankerArtifacts'
import { RerankerUnavailable } from './rerank'

let operation: { controller: AbortController; done: Promise<LocalRerankerStatus> } | null = null
let lastProblem: LocalRerankerProblem | null = null
const supported = () => process.platform === LOCAL_RERANKER_LAUNCH.platform && process.arch === LOCAL_RERANKER_LAUNCH.arch
const cpuOnly = () => getSettings().ai.localCompute === 'cpu'

function problemFor(error: unknown): LocalRerankerProblem {
  if (!(error instanceof RerankerUnavailable)) return 'startup'
  switch (error.message) {
    case 'RERANKER_CALIBRATION_NOT_APPROVED':
    case 'RERANKER_CALIBRATION_INVALID':
    case 'RERANKER_RUNTIME_IDENTITY_INVALID':
      return 'calibration'
    case 'RERANKER_MODEL_IDENTITY_INVALID':
      return 'model'
    case 'RERANKER_ARTIFACT_CHANGED':
      return 'changed'
    case 'RERANKER_COMPUTE_DISABLED':
      return 'cpu'
    case 'RERANKER_REQUIRES_INSTALLED_RUNTIME':
    case 'RERANKER_RUNTIME_NOT_READY':
    case 'RERANKER_RUNTIME_UNSUPPORTED':
      return 'runtime'
    case 'RERANKER_SETTINGS_SAVE_FAILED':
      return 'storage'
    default:
      return 'startup'
  }
}

export function rerankerSettingsStatus(): LocalRerankerStatus {
  const configured = !!loadAccel().reranker
  if (!supported()) return { state: 'unsupported', configured }
  if (cpuOnly()) return { state: 'unavailable', problem: 'cpu', configured }
  if (operation && !operation.controller.signal.aborted) return { state: 'loading', configured }
  if (lastProblem) return { state: 'unavailable', problem: lastProblem, configured }
  if (!configured) return { state: 'off', configured }
  try {
    assertInstalledRerankerReady()
    return { state: 'ready', configured }
  } catch (error) {
    return { state: 'unavailable', problem: problemFor(error), configured }
  }
}

function run(action: (signal: AbortSignal) => Promise<void>): Promise<LocalRerankerStatus> {
  if (operation) return operation.done
  const controller = new AbortController()
  lastProblem = null
  const done = Promise.resolve().then(async () => {
    try {
      await action(controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) lastProblem = problemFor(error)
    } finally {
      operation = null
      notifyComputeChanged()
    }
    return rerankerSettingsStatus()
  })
  operation = { controller, done }
  notifyComputeChanged()
  return done
}

function persist(selection?: RerankerSelection): void {
  try {
    updateAccel((state) => {
      state.reranker = selection
    })
  } catch {
    throw new RerankerUnavailable('RERANKER_SETTINGS_SAVE_FAILED')
  }
}

async function activate(selection: RerankerSelection, remember: boolean, signal: AbortSignal): Promise<void> {
  await stopInstalledReranker()
  signal.throwIfAborted()
  if (cpuOnly()) throw new RerankerUnavailable('RERANKER_COMPUTE_DISABLED')
  const runtime = await runtimeManager.current()
  signal.throwIfAborted()
  if (runtime?.variant !== LOCAL_RERANKER_LAUNCH.backend) throw new RerankerUnavailable('RERANKER_REQUIRES_INSTALLED_RUNTIME')
  await prepareInstalledReranker({ ...selection, runtime }, signal, runtimeManager)
  try {
    signal.throwIfAborted()
    if (remember) persist(selection)
  } catch (error) {
    await stopInstalledReranker()
    throw error
  }
}

async function pick(win: BrowserWindow, title: string, extension: 'gguf' | 'json', signal: AbortSignal): Promise<string | null> {
  signal.throwIfAborted()
  const result = await dialog.showOpenDialog(win, {
    title,
    properties: ['openFile'],
    filters: [{ name: extension.toUpperCase(), extensions: [extension] }]
  })
  signal.throwIfAborted()
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

export async function changeReranker(win: BrowserWindow | null, action: LocalRerankerAction): Promise<LocalRerankerStatus> {
  if (action.kind === 'disable') {
    persist()
    operation?.controller.abort()
    lastProblem = null
    await stopInstalledReranker()
    notifyComputeChanged()
    return rerankerSettingsStatus()
  }
  const status = rerankerSettingsStatus()
  if (!supported() || cpuOnly() || status.state === 'ready') return status
  if (operation) return operation.done
  if (action.kind === 'retry') {
    const selection = loadAccel().reranker
    return selection ? run((signal) => activate(selection, false, signal)) : status
  }
  if (!win) throw new Error('RERANKER_REQUIRES_MAIN_WINDOW')
  return run(async (signal) => {
    const modelPath = await pick(win, tr('选择本地 BGE 重排模型', 'Select the local BGE reranker model'), 'gguf', signal)
    if (!modelPath) return
    const calibrationPath = await pick(win, tr('选择已审核的校准报告', 'Select the reviewed calibration report'), 'json', signal)
    if (!calibrationPath) return
    await activate({ modelPath, calibrationPath, approvedCalibrationHash: action.sha256.toLowerCase() }, true, signal)
  })
}

/** Own the opt-in for the app session. A CPU switch or shutdown revokes the lease immediately. */
export function initRerankerSettings(): () => void {
  let closed = false
  let previousCpuOnly = cpuOnly()
  const pause = () => {
    operation?.controller.abort()
    void stopInstalledReranker().then(notifyComputeChanged, notifyComputeChanged)
  }
  const restore = async () => {
    if (operation?.controller.signal.aborted) await operation.done
    if (closed || operation || !supported() || cpuOnly()) return
    const selection = loadAccel().reranker
    if (selection) await run((signal) => activate(selection, false, signal))
  }
  const unsubscribeSettings = onMainEvent('settings:changed', () => {
    const cpu = cpuOnly()
    if (cpu === previousCpuOnly) return
    previousCpuOnly = cpu
    if (cpu) pause()
    else void restore()
  })
  const unsubscribeRuntime = runtimeManager.onInstalled(() => void restore())
  void restore()
  return () => {
    closed = true
    unsubscribeSettings()
    unsubscribeRuntime()
    pause()
  }
}
