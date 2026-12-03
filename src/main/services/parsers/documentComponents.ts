import type Database from 'better-sqlite3'
import { app, dialog, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { release as osRelease } from 'node:os'
import { z } from 'zod'
import {
  DOCUMENT_COMPONENT_ERROR_CODES,
  DocumentComponentEngineSchema,
  DocumentComponentJobIdSchema,
  type DocumentComponentErrorCode,
  type DocumentComponentEngine,
  type DocumentComponentResult,
  type DocumentComponentStatus
} from '@shared/documentComponents'
import provenance from '../../../../resources/parsers/docling/notices/provenance.json'
import { getSqlite, onDatabaseClosing } from '../../db'
import { getMainWindow } from '../../mainWindow'
import { registeredVaultId } from '../vaultIdentity'
import { assertJobExecution, cancelJob, enqueue, registerJobKind, type JobContext } from '../jobs'
import { documentComponent } from './documentComponent'
import type { DocumentRuntimeStore } from './documentRuntime'

const KIND = 'document-component.install'
const Payload = z.strictObject({ engine: DocumentComponentEngineSchema, selectionId: z.uuid() })
type Selection = {
  id: string
  engine: DocumentComponentEngine
  path: string | null
  jobId: string | null
  connection: Database.Database
  vaultId: string
  win: BrowserWindow
  frame: Electron.WebFrameMain
  root: string
  abort: AbortController
  detach(): void
}
const selections = new Map<string, Selection>()
let watching = false

function safeCode(error: unknown): DocumentComponentErrorCode {
  if ((error as NodeJS.ErrnoException)?.code === 'EXDEV') return 'COMPONENT_SAME_VOLUME_REQUIRED'
  const message = error instanceof Error ? error.message : ''
  return (DOCUMENT_COMPONENT_ERROR_CODES as readonly string[]).includes(message)
    ? (message as DocumentComponentErrorCode)
    : 'COMPONENT_INSTALL_FAILED'
}
function failure<T>(error: unknown): DocumentComponentResult<T> {
  return { ok: false, reasonCode: safeCode(error) }
}
function storeFor(engine: DocumentComponentEngine): DocumentRuntimeStore {
  const component = documentComponent()
  return engine === 'docling' ? component.store : component.nativeStore
}
function admission(store: DocumentRuntimeStore): DocumentComponentErrorCode | null {
  if (app.isPackaged) return 'COMPONENT_DISTRIBUTION_UNQUALIFIED'
  if (
    store.profile.admissionScope !== 'reviewed-local-host-component-only' ||
    store.profile.distribution !== 'not-signed-or-platform-qualified' ||
    provenance.scope !== 'local-component-evidence-not-legal-signature-or-distribution-approval'
  )
    return 'COMPONENT_LOCAL_REVIEW_REQUIRED'
  if (
    process.platform !== store.profile.platform ||
    process.arch !== store.profile.arch ||
    Number(osRelease().split('.')[0]) < store.profile.minimumDarwinMajor
  )
    return 'DOCUMENT_HOST_UNAVAILABLE'
  return null
}
function assertWindow(win: BrowserWindow | null): asserts win is BrowserWindow {
  if (!win || win !== getMainWindow() || win.isDestroyed() || win.webContents.isDestroyed()) throw new Error('COMPONENT_OWNER_CHANGED')
}
function expire(selection: Selection): void {
  if (selections.get(selection.id) !== selection) return
  selections.delete(selection.id)
  selection.abort.abort(new Error('COMPONENT_SELECTION_EXPIRED'))
  selection.detach()
}
function watchLifetime(): void {
  if (watching) return
  watching = true
  onDatabaseClosing((connection) => {
    for (const selection of selections.values()) if (selection.connection === connection) expire(selection)
  })
  app.on('before-quit', () => {
    for (const selection of selections.values()) expire(selection)
  })
}
function assertOwner(selection: Selection, ctx?: JobContext): void {
  if (selections.get(selection.id) !== selection || selection.abort.signal.aborted) throw new Error('COMPONENT_SELECTION_EXPIRED')
  assertWindow(selection.win)
  if (
    getSqlite() !== selection.connection ||
    !selection.connection.open ||
    registeredVaultId(selection.connection) !== selection.vaultId ||
    selection.win.webContents.mainFrame !== selection.frame ||
    storeFor(selection.engine).root !== selection.root
  )
    throw new Error('COMPONENT_OWNER_CHANGED')
  const blocked = admission(storeFor(selection.engine))
  if (blocked) throw new Error(blocked)
  if (ctx) {
    ctx.signal?.throwIfAborted()
    if (!ctx.executionLease || !ctx.jobId || ctx.jobId !== selection.jobId || ctx.isCanceled() || ctx.isInterrupted?.())
      throw new Error('COMPONENT_SELECTION_EXPIRED')
    assertJobExecution(ctx.executionLease, selection.connection, selection.vaultId, 'metadata')
  }
}

export function registerDocumentComponentInstallJob(): void {
  registerJobKind<z.infer<typeof Payload>>(KIND, {
    executionOwner: true,
    lane: 'user',
    maxAttempts: 1,
    retryOnRestart: false,
    title: ({ engine }) => (engine === 'native' ? '安装本机文档解析组件' : '安装文档识别组件'),
    onCancel(raw) {
      const payload = Payload.safeParse(raw)
      if (payload.success) {
        const selection = selections.get(payload.data.selectionId)
        if (selection) expire(selection)
      }
    },
    async run(raw, ctx) {
      let selection: Selection | undefined
      try {
        const payload = Payload.parse(raw)
        selection = selections.get(payload.selectionId)
        if (!selection || selection.engine !== payload.engine || !selection.path) throw new Error('COMPONENT_SELECTION_EXPIRED')
        assertOwner(selection, ctx)
        const owned = selection,
          store = storeFor(owned.engine),
          signal = ctx.signal ? AbortSignal.any([ctx.signal, owned.abort.signal]) : owned.abort.signal
        await store.installPrepared(owned.path!, signal, () => assertOwner(owned, ctx))
        // Filesystem publication is atomic. A later queue cancellation or DB
        // failure cannot undo it; readers always re-probe the actual store.
        return { engine: owned.engine, inventoryHash: store.profile.inventoryHash, state: 'installed' }
      } catch (error) {
        throw Object.assign(new Error(safeCode(error)), { permanent: true })
      } finally {
        if (selection) expire(selection)
      }
    }
  })
}

export async function installDocumentComponent(
  win: BrowserWindow | null,
  rawEngine: DocumentComponentEngine
): Promise<DocumentComponentResult<{ jobId: string | null }>> {
  let selection: Selection | undefined
  try {
    const parsed = DocumentComponentEngineSchema.safeParse(rawEngine)
    if (!parsed.success) throw new Error('COMPONENT_INVALID_INPUT')
    const engine = parsed.data
    assertWindow(win)
    if (app.isPackaged) throw new Error('COMPONENT_DISTRIBUTION_UNQUALIFIED')
    const store = storeFor(engine),
      blocked = admission(store)
    if (blocked) throw new Error(blocked)
    if (selections.size) throw new Error('RESOURCE_BUSY')
    const connection = getSqlite(),
      vaultId = registeredVaultId(connection),
      abort = new AbortController(),
      id = randomUUID(),
      frame = win.webContents.mainFrame
    const ownedWindow = win
    const invalidate = (): void => {
      if (selection) expire(selection)
    }
    const navigate = (_event: Electron.Event, _url: string, _inPlace: boolean, isMainFrame: boolean): void => {
      if (isMainFrame) invalidate()
    }
    selection = {
      id,
      engine,
      path: null,
      jobId: null,
      connection,
      vaultId,
      win,
      frame,
      root: store.root,
      abort,
      detach() {
        ownedWindow.removeListener('closed', invalidate)
        ownedWindow.webContents.removeListener('destroyed', invalidate)
        ownedWindow.webContents.removeListener('render-process-gone', invalidate)
        ownedWindow.webContents.removeListener('did-start-navigation', navigate)
      }
    }
    watchLifetime()
    selections.set(id, selection)
    win.once('closed', invalidate)
    win.webContents.once('destroyed', invalidate)
    win.webContents.once('render-process-gone', invalidate)
    win.webContents.on('did-start-navigation', navigate)
    const english = !app.getLocale().startsWith('zh')
    const picked = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
      title: english ? 'Select a prepared document component' : '选择已准备的文档组件',
      buttonLabel: english ? 'Verify and install' : '校验并安装',
      message: english
        ? 'The verified folder will be moved into Jiwei on this volume. Keep a separate preparation copy. No download or index rebuild is started.'
        : '校验通过后，文件夹会移动到积微的本机组件目录。请保留独立准备副本；此操作不会下载组件或重建索引。'
    })
    assertOwner(selection)
    if (picked.canceled || !picked.filePaths[0]) {
      expire(selection)
      return { ok: true, data: { jobId: null } }
    }
    selection.path = picked.filePaths[0]
    selection.jobId = enqueue(KIND, { engine, selectionId: id })
    return { ok: true, data: { jobId: selection.jobId } }
  } catch (error) {
    if (selection) expire(selection)
    return failure(error)
  }
}

export async function documentComponentStatus(win: BrowserWindow | null): Promise<DocumentComponentResult<DocumentComponentStatus>> {
  try {
    assertWindow(win)
    const connection = getSqlite(),
      vaultId = registeredVaultId(connection),
      components: DocumentComponentStatus['components'] = []
    const rows = connection
      .prepare('SELECT id,payload,status,error FROM jobs WHERE kind=? ORDER BY created_at DESC LIMIT 20')
      .all(KIND) as {
      id: string
      payload: string
      status: string
      error: string | null
    }[]
    for (const engine of DocumentComponentEngineSchema.options) {
      const store = storeFor(engine),
        blocked = admission(store)
      const row = rows.find((candidate) => {
        try {
          return Payload.safeParse(JSON.parse(candidate.payload)).data?.engine === engine
        } catch {
          return false
        }
      })
      const busy = row && ['queued', 'running'].includes(row.status)
      const probe = busy ? { state: 'unknown' as const, reasonCode: 'RESOURCE_BUSY' } : await store.probeInstalled()
      const reasonCode = probe.reasonCode ? safeCode(new Error(probe.reasonCode)) : null
      const installBlockedReason =
        blocked ??
        (probe.state === 'available'
          ? 'RESOURCE_ALREADY_INSTALLED'
          : probe.state === 'stale'
            ? reasonCode
            : selections.size
              ? 'RESOURCE_BUSY'
              : null)
      const job =
        row && ['queued', 'running', 'done', 'failed', 'canceled'].includes(row.status)
          ? {
              id: row.id,
              status: row.status as NonNullable<DocumentComponentStatus['components'][number]['job']>['status'],
              reasonCode:
                row.status === 'failed'
                  ? safeCode(new Error(row.error ?? ''))
                  : row.status === 'canceled'
                    ? ('COMPONENT_CANCELED' as const)
                    : null
            }
          : null
      components.push({
        engine,
        profileId: store.profile.id,
        bytes: store.profile.bytes,
        state: probe.state,
        reasonCode,
        installAllowed: !installBlockedReason,
        installBlockedReason,
        job
      })
    }
    assertWindow(win)
    if (getSqlite() !== connection || !connection.open || registeredVaultId(connection) !== vaultId)
      throw new Error('COMPONENT_OWNER_CHANGED')
    return {
      ok: true,
      data: { components, admissionScope: 'reviewed-local-host-component-only', distribution: 'not-signed-or-platform-qualified' }
    }
  } catch (error) {
    return failure(error)
  }
}

export function cancelDocumentComponentInstall(win: BrowserWindow | null, jobId: string): DocumentComponentResult<void> {
  try {
    if (!DocumentComponentJobIdSchema.safeParse(jobId).success) throw new Error('COMPONENT_INVALID_INPUT')
    assertWindow(win)
    const selection = [...selections.values()].find((entry) => entry.jobId === jobId)
    if (!selection) throw new Error('COMPONENT_SELECTION_EXPIRED')
    assertOwner(selection)
    cancelJob(jobId)
    return { ok: true, data: undefined }
  } catch (error) {
    return failure(error)
  }
}
