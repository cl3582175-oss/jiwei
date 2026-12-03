import { app, dialog } from 'electron'
import { readFileSync, realpathSync } from 'node:fs'
import { join, relative, isAbsolute, sep } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import Database from 'better-sqlite3'

type Worker = {
  pid: number | null
  operation: string | null
  inventoryHash: string | null
  sourceHash: string | null
  hello: boolean
  result: boolean
  exit: number | null
  truncated: boolean
}
type NativeDialog = { opened: number; settled: boolean; canceled: boolean | null; selectedExpected: boolean | null }
const state = {
  expected: null as string | null,
  dialogs: [] as NativeDialog[],
  workers: [] as Worker[],
  restore: null as (() => void) | null,
  monitor: null as ReturnType<typeof monitorEventLoopDelay> | null
}
const childProcess = process.getBuiltinModule('node:child_process') as typeof import('node:child_process')

/** Main-only test observation. No queue/configuration writes or body recording.
 * A safety veto rejects an operator's unexpected folder; it never supplies a
 * selected path or successful dialog result in place of the native chooser. */
export function observeDocumentComponentInstall() {
  if (state.restore) throw new Error('T002_OBSERVER_ALREADY_ACTIVE')
  const open = dialog.showOpenDialog,
    spawn = childProcess.spawn
  const guardedOpen = (async (...args: unknown[]) => {
    const item: NativeDialog = { opened: Date.now(), settled: false, canceled: null, selectedExpected: null }
    state.dialogs.push(item)
    const result = (await Reflect.apply(open, dialog, args)) as Electron.OpenDialogReturnValue
    item.settled = true
    item.canceled = result.canceled
    if (!result.canceled) {
      item.selectedExpected = !!state.expected && result.filePaths.length === 1 && realpathSync(result.filePaths[0]) === state.expected
      if (!item.selectedExpected) throw new Error('T002_UNAPPROVED_NATIVE_SELECTION')
    }
    return result
  }) as typeof dialog.showOpenDialog
  const observedSpawn = ((...args: Parameters<typeof childProcess.spawn>) => {
    const child = Reflect.apply(spawn, childProcess, args) as ReturnType<typeof childProcess.spawn>
    if (String(args[0]).endsWith('sandbox-exec') && JSON.stringify(args[1] ?? []).includes('/components/docling/')) {
      const item: Worker = {
        pid: child.pid ?? null,
        operation: null,
        inventoryHash: null,
        sourceHash: null,
        hello: false,
        result: false,
        exit: null,
        truncated: false
      }
      state.workers.push(item)
      if (child.stdin) {
        const end = child.stdin.end.bind(child.stdin)
        child.stdin.end = ((...input: Parameters<typeof child.stdin.end>) => {
          try {
            const request = JSON.parse(String(input[0]))
            item.operation = typeof request.operation === 'string' ? request.operation : null
            item.inventoryHash = typeof request.inventoryHash === 'string' ? request.inventoryHash : null
            item.sourceHash = typeof request.sourceHash === 'string' ? request.sourceHash : null
          } catch {
            /* Non-protocol writes are not copied or interpreted. */
          }
          return Reflect.apply(end, child.stdin, input)
        }) as typeof child.stdin.end
      }
      let pending = ''
      const receive = (data: Buffer) => {
        if (item.truncated) return
        pending += data.toString('utf8')
        if (Buffer.byteLength(pending) > 2 * 1024 * 1024) {
          item.truncated = true
          pending = ''
          return
        }
        let at: number
        while ((at = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, at)
          pending = pending.slice(at + 1)
          try {
            const message = JSON.parse(line)
            if (message.type === 'hello') item.hello = true
            if (message.type === 'result') item.result = true
          } catch {
            /* Actual supervisor owns validation; no content is retained. */
          }
        }
      }
      child.stdout?.on('data', receive)
      child.once('close', (code) => {
        item.exit = code
        child.stdout?.off('data', receive)
      })
    }
    return child
  }) as typeof childProcess.spawn
  dialog.showOpenDialog = guardedOpen
  Object.assign(childProcess, { spawn: observedSpawn })
  state.monitor = monitorEventLoopDelay({ resolution: 10 })
  state.monitor.enable()
  state.restore = () => {
    if (dialog.showOpenDialog === guardedOpen) dialog.showOpenDialog = open
    if (childProcess.spawn === observedSpawn) Object.assign(childProcess, { spawn })
    state.monitor?.disable()
    state.restore = null
  }
}
export function expectNativeComponentSelection(path: string | null) {
  state.expected = path ? realpathSync(path) : null
}
export function inspectDocumentComponentInstall() {
  const userData = realpathSync(app.getPath('userData')),
    config = JSON.parse(readFileSync(join(userData, 'jiwei-config.json'), 'utf8')),
    dbPath = realpathSync(join(config.dataDir, 'jiwei.db')),
    path = relative(userData, dbPath)
  if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) throw new Error('T002_ISOLATED_DATABASE_REQUIRED')
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    const jobs = db
      .prepare(
        "SELECT id,kind,status,attempts,error,payload,result FROM jobs WHERE kind IN ('document-component.install','ingest.project','document-project','document-parse') ORDER BY created_at,id"
      )
      .all()
    return {
      dialogs: structuredClone(state.dialogs),
      workers: structuredClone(state.workers),
      jobs,
      counts: {
        parserProfiles: (db.prepare('SELECT count(*) n FROM parser_profiles').get() as { n: number }).n,
        recipes: (db.prepare('SELECT count(*) n FROM processing_recipes').get() as { n: number }).n,
        manifests: (db.prepare('SELECT count(*) n FROM index_manifests').get() as { n: number }).n
      },
      recipeSelections: db.prepare('SELECT selector,recipe_id,revision FROM processing_recipe_selection ORDER BY selector').all() as {
        selector: string
        recipe_id: string
        revision: number
      }[],
      documentRecipe:
        db
          .prepare(
            "SELECT s.selector,r.id,r.config FROM processing_recipe_selection s JOIN processing_recipes r ON r.id=s.recipe_id WHERE s.selector='document-projection-v1'"
          )
          .get() ?? null,
      performance: state.monitor ? { maxMs: state.monitor.max / 1e6, p95Ms: state.monitor.percentile(95) / 1e6 } : null
    }
  } finally {
    db.close()
  }
}
export function stopDocumentComponentInstallObservation() {
  state.restore?.()
}
