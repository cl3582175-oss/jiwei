import type { ChildProcess } from 'node:child_process'

type AppProcess = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'once'>
export function observeStalePreviewAppProcess(child: AppProcess) {
  let closed: { exitCode: number | null; signal: NodeJS.Signals | null; at: number } | null = null
  child.once('close', (exitCode, signal) => {
    closed = { exitCode, signal, at: Date.now() }
  })
  return () => ({
    pid: child.pid ?? null,
    exitCode: child.exitCode,
    signalCode: child.signalCode,
    close: closed,
    exited: Number.isSafeInteger(child.pid) && child.pid! > 0 && (closed !== null || child.exitCode !== null || child.signalCode !== null)
  })
}
type ProcessObservation = ReturnType<ReturnType<typeof observeStalePreviewAppProcess>>
export type StalePreviewDatabaseHandles = {
  paths: string[]
  status: number | null
  signal: NodeJS.Signals | null
  errorCode: string | null
  pids: string[]
  stderrPresent: boolean
}
export type StalePreviewResourceCleanup = { path: string; state: string; errorCode?: string }[]
type Owner = {
  closeApp: (() => Promise<void>) | null
  readProcess: () => ProcessObservation | null
  inspectDatabases: () => StalePreviewDatabaseHandles
  cleanupResources: () => StalePreviewResourceCleanup
  persistClose: (receipt: unknown) => void
}

/** Local to the native stale-preview acceptance. The external run controller
 * owns birth-verified descendant cleanup; this fixture never signals a PID. */
export async function finalizeStalePreviewApp(owner: Owner, closeBudgetMs = 5000) {
  type Close = { state: 'closed' | 'timeout' | 'failed' | 'not_started'; reasonCode?: string; error?: string }
  let timer: ReturnType<typeof setTimeout> | undefined
  const closeApp = owner.closeApp
  let appClose: Close
  try {
    appClose = closeApp
      ? await Promise.race([
          Promise.resolve()
            .then(closeApp)
            .then<Close, Close>(
              () => ({ state: 'closed' }),
              (error) => ({
                state: 'failed',
                reasonCode: 'APP_CLOSE_FAILED',
                error: error instanceof Error ? error.message : 'APP_CLOSE_FAILED'
              })
            ),
          new Promise<Close>((resolve) => {
            timer = setTimeout(() => resolve({ state: 'timeout', reasonCode: 'APP_CLOSE_TIMEOUT' }), closeBudgetMs)
          })
        ])
      : { state: 'not_started', reasonCode: 'APP_NOT_LAUNCHED' }
  } finally {
    clearTimeout(timer)
  }
  const appProcess = owner.readProcess(),
    receipt = {
      complete: false,
      appClose,
      appProcess,
      closeEvidencePersisted: false,
      databaseHandles: null as StalePreviewDatabaseHandles | null,
      cleanup: { complete: false, reasonCode: null as string | null, paths: [] as StalePreviewResourceCleanup }
    }
  // Write the bounded close result before any external occupancy command.
  try {
    owner.persistClose({ appClose, appProcess })
    receipt.closeEvidencePersisted = true
  } catch {
    receipt.cleanup.reasonCode = 'CLOSE_EVIDENCE_WRITE_FAILED'
    return receipt
  }
  if (appClose.state !== 'closed') {
    receipt.cleanup.reasonCode = 'APP_CLOSE_UNCONFIRMED'
    return receipt
  }
  if (!appProcess?.exited) {
    receipt.cleanup.reasonCode = 'APP_PROCESS_EXIT_UNCONFIRMED'
    return receipt
  }
  try {
    receipt.databaseHandles = owner.inspectDatabases()
  } catch {
    receipt.databaseHandles = {
      paths: [],
      status: null,
      signal: null,
      errorCode: 'DATABASE_HANDLES_CHECK_FAILED',
      pids: [],
      stderrPresent: false
    }
  }
  const handles = receipt.databaseHandles
  if (handles.status !== 1 || handles.signal || handles.errorCode || handles.pids.length || handles.stderrPresent) {
    receipt.cleanup.reasonCode = 'DATABASE_HANDLES_NOT_CLEAR'
    return receipt
  }
  try {
    receipt.cleanup.paths = owner.cleanupResources()
  } catch {
    receipt.cleanup.reasonCode = 'RESOURCE_CLEANUP_FAILED'
    return receipt
  }
  receipt.cleanup.complete = receipt.cleanup.paths.every((entry) => ['absent', 'removed_after_no_open_handles'].includes(entry.state))
  receipt.cleanup.reasonCode = receipt.cleanup.complete ? null : 'RESOURCE_HANDLES_NOT_CLEAR'
  receipt.complete = receipt.cleanup.complete
  return receipt
}
