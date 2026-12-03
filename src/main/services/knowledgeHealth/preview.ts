import { randomBytes } from 'node:crypto'
import { capturePreviewRecording, assertPreviewRecording, readPreviewRecordingChunk } from './previewRecording'
import { assertRepresentationIdentity } from '@shared/previewIdentity'
import { v7 as uuidv7 } from 'uuid'
import type { BrowserWindow } from 'electron'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { SourceTargetResult } from '@shared/knowledgeHealth'
import { nativeSourceSelector } from '@shared/sourceTarget'
import { sameSource, type SourceLocation } from '@shared/ragCore'
import { originalTableRowId } from '@shared/originalTable'
import { healthContext, healthOperation } from './healthContext'
import { activeHealthRegistryId, registeredPreview } from './vaultReader'
import { readPreviewSnapshot, type PreviewRead } from './previewRead'
import {
  verifyPreviewAsset,
  assertPreviewAsset,
  readPreviewAssetChunk,
  PREVIEW_CHUNK_BYTES,
  previewByteRange,
  type PreviewAssetProof
} from './previewAsset'
import { onDatabaseClosing, getSqlite } from '../../db'
import { onMainEvent } from '../../events'
import { projectionWithinOwner } from '../ai/representationLocations'

type Receipt = {
  owner: BrowserWindow
  assetToken: string
  abort: AbortController
  connection: ReturnType<typeof getSqlite>
  binding: PreviewRead['binding']
  asset?: PreviewAssetProof
  expires: number
  timer: ReturnType<typeof setTimeout>
  controllers: Set<ReadableStreamDefaultController<Uint8Array>>
  originalCellRows: Set<string>
  originalTextRanges: Set<string>
  originalWordRows: Map<string, string>
  originalSubtitleLocations: Map<string, SourceLocation>
}
const receipts = new Map<string, Receipt>()
const assetTokens = new Map<string, string>()
let installed = false
let generation = 0
let ingestGeneration = 0
const retainedChunkPreview = (input: HealthInput<'loadRepresentation'>) => input.view === 'chunks' && !!input.revisionId
const owners = new WeakSet<BrowserWindow>()
function retire(id: string) {
  const r = receipts.get(id)
  if (!r) return
  clearTimeout(r.timer)
  receipts.delete(id)
  assetTokens.delete(r.assetToken)
  r.abort.abort()
  for (const c of r.controllers) {
    try {
      c.error(new Error('STALE_INPUT'))
    } catch {
      /* Already closed. */
    }
  }
  r.controllers.clear()
}
function install() {
  if (installed) return
  installed = true
  const clear = () => {
    generation++
    for (const id of receipts.keys()) retire(id)
  }
  onDatabaseClosing(clear)
  for (const event of ['knowledge:invalidated', 'sources:changed', 'notes:changed', 'segments:changed', 'recording:changed'] as const)
    onMainEvent(event, clear)
  onMainEvent('knowledgeHealth:changed', (event) => {
    if (event?.kind === 'trend') return
    if (event?.kind !== 'ingest_publication') return clear()
    ingestGeneration++
    // Exact saved chunks still recheck their own revision and scope at every use.
    for (const [id, receipt] of receipts) if (!retainedChunkPreview(receipt.binding.input)) retire(id)
  })
}
function receipt(id: string, owner?: BrowserWindow | null) {
  const r = receipts.get(id)
  if (
    !r ||
    r.owner.isDestroyed() ||
    r.connection !== getSqlite() ||
    !r.connection.open ||
    r.expires <= Date.now() ||
    (owner !== undefined && owner !== r.owner)
  ) {
    retire(id)
    throw new Error('STALE_INPUT')
  }
  return r
}
async function read(
  input: HealthInput<'loadRepresentation'>,
  expected?: PreviewRead['binding'],
  asset?: PreviewAssetProof,
  range?: { start: number; end: number },
  signal?: AbortSignal
) {
  if (input.ref.vaultId !== activeHealthRegistryId()) return registeredPreview({ input, expected, asset, range }, signal)
  const context = healthContext(),
    live = { access: context.access, conversationId: input.conversationId }
  const preview = readPreviewSnapshot(context.connection, context.vaultId, input, live, { includeOriginalStructure: !expected })
  if (expected && JSON.stringify(expected) !== JSON.stringify(preview.binding)) throw new Error('STALE_INPUT')
  if (asset) {
    if (asset.recording) assertPreviewRecording(context.connection, preview.binding, asset)
    else assertPreviewAsset(context.connection, preview.binding, asset)
  }
  let bytes: Uint8Array | undefined
  if (range) {
    if (!asset) throw new Error('NO_PAYLOAD')
    bytes = asset.recording
      ? await readPreviewRecordingChunk(context.connection, preview.binding, asset, range.start, range.end, signal)
      : readPreviewAssetChunk(context.connection, preview.binding, asset, range.start, range.end)
  } else if (input.view === 'original' && preview.binding.assetId && !asset) {
    try {
      asset = verifyPreviewAsset(context.connection, preview.binding)
    } catch (error) {
      if (error instanceof Error && error.message === 'STALE_INPUT') throw error
    }
  }
  if (input.view === 'original' && !asset && (preview.originalSource?.format ?? preview.view.reading?.format) === 'recording') {
    try {
      asset = await capturePreviewRecording(context.connection, preview.binding, signal)
    } catch (error) {
      if (error instanceof Error && ['STALE_INPUT', 'WRONG_VAULT'].includes(error.message)) throw error
      const reasonCode =
        error instanceof Error && error.message === 'RECORDING_LOCKED' ? 'RECORDING_LOCKED' : 'RECORDING_ORIGINAL_UNAVAILABLE'
      preview.view.reasonCode = reasonCode
      if (preview.view.reading) preview.view.reading.original = { state: 'unavailable', reasonCode }
    }
  }
  if (context.connection !== getSqlite() || !context.connection.open) throw new Error('WRONG_VAULT')
  const fresh = readPreviewSnapshot(context.connection, context.vaultId, input, live)
  if (JSON.stringify(fresh.binding) !== JSON.stringify(preview.binding)) throw new Error('STALE_INPUT')
  return { preview, asset, bytes }
}
export function loadRepresentation(input: HealthInput<'loadRepresentation'>, owner: BrowserWindow | null) {
  return healthOperation('loadRepresentation', input, async (input) => {
    if (!owner || owner.isDestroyed()) throw new Error('RESTRICTED')
    install()
    if (input.cursor) throw new Error('INVALID_INPUT')
    const connection = getSqlite(),
      openedGeneration = generation,
      openedIngestGeneration = ingestGeneration,
      data = await read(input)
    if (
      openedGeneration !== generation ||
      (openedIngestGeneration !== ingestGeneration &&
        (!retainedChunkPreview(input) || data.preview?.view.identity.kind !== 'immutable_revision')) ||
      owner.isDestroyed() ||
      connection !== getSqlite() ||
      !connection.open
    )
      throw new Error('STALE_INPUT')
    if (!data.preview) throw new Error('NO_PAYLOAD')
    const id = uuidv7(),
      assetToken = randomBytes(32).toString('hex'),
      view = data.preview.view
    if (view.identity.kind === 'captured_current') view.identity.captureId = id
    view.previewId = id
    let originalWordRows = new Map<string, string>()
    const originalSubtitleLocations = new Map<string, SourceLocation>()
    if (data.asset && data.preview.originalSource) {
      view.identity = { kind: 'captured_current', captureId: id, snapshotHash: data.asset.assetId }
      view.reasonCode = 'CURRENT_ORIGINAL_BYTES'
      view.reading = { ...data.preview.originalSource, rows: [], original: { state: 'unavailable', reasonCode: 'ORIGINAL_UNAVAILABLE' } }
    }
    if (data.asset && view.reading) {
      view.reading.original = {
        state: 'available',
        url: `jiwei://health-preview/${assetToken}`,
        size: data.asset.size,
        mime: data.asset.mime
      }
      view.state = 'available'
      if (data.preview.nativeTable && data.asset.ext === data.preview.nativeTable.format)
        view.reading.nativeTable = data.preview.nativeTable
      if (data.preview.nativeWord && data.asset.ext === 'docx') {
        view.reading.rows = data.preview.nativeWord.rows
        const visible = new Set(view.reading.rows.map(({ id }) => id))
        originalWordRows = new Map(Object.entries(data.preview.nativeWord.fieldRows).filter(([, id]) => visible.has(id)))
      }
      if (data.preview.originalSubtitleRows && (data.asset.ext === 'srt' || data.asset.ext === 'vtt')) {
        view.reading.rows = data.preview.originalSubtitleRows
        for (const row of view.reading.rows) if (row.location) originalSubtitleLocations.set(row.id, row.location)
      }
    }
    assertRepresentationIdentity(view)
    for (const [key, r] of receipts) if (r.expires <= Date.now() || r.owner.isDestroyed()) retire(key)
    while (receipts.size >= 32) retire(receipts.keys().next().value!)
    assetTokens.set(assetToken, id)
    receipts.set(id, {
      owner,
      assetToken,
      abort: new AbortController(),
      connection,
      binding: data.preview.binding,
      asset: data.asset,
      expires: Date.now() + 60_000,
      timer: setTimeout(() => retire(id), 60_000).unref(),
      controllers: new Set(),
      originalCellRows: new Set(view.reading?.nativeTable?.cells.filter((cell) => cell.boundUnitId !== null).map((cell) => cell.id) ?? []),
      originalTextRanges: new Set((data.preview.originalTextLocations ?? []).map((loc) => loc.start + ':' + loc.end)),
      originalWordRows,
      originalSubtitleLocations
    })
    if (!owners.has(owner)) {
      owners.add(owner)
      owner.once('closed', () => {
        for (const [key, r] of receipts) if (r.owner === owner) retire(key)
      })
    }
    return view
  })
}
export function releaseSourcePreview(input: HealthInput<'releaseSourcePreview'>, owner: BrowserWindow | null) {
  return healthOperation('releaseSourcePreview', input, () => {
    const r = receipts.get(input.previewId)
    if (r && r.owner !== owner) throw new Error('RESTRICTED')
    retire(input.previewId)
    return { released: true as const }
  })
}
export function verifySourcePreview(input: HealthInput<'verifySourcePreview'>, owner: BrowserWindow | null) {
  return healthOperation('verifySourcePreview', input, async () => {
    const r = receipt(input.previewId, owner)
    try {
      await read(r.binding.input, r.binding, r.asset, undefined, r.abort.signal)
      receipt(input.previewId, owner)
      r.expires = Date.now() + 60_000
      clearTimeout(r.timer)
      r.timer = setTimeout(() => retire(input.previewId), 60_000).unref()
      return { valid: true as const }
    } catch (error) {
      retire(input.previewId)
      throw error
    }
  })
}
export function resolveLocation(input: HealthInput<'resolveLocation'>, owner: BrowserWindow | null) {
  return healthOperation('resolveLocation', input, async (input) => {
    const invalid = (reasonCode: string): SourceTargetResult => ({
      status: 'invalid',
      target: null,
      actualPrecision: 'unknown',
      reasonCode
    })
    const id = input.previewId ?? (input.location.kind === 'captured_current' ? input.location.captureId : null)
    if (!id) return invalid('PREVIEW_REQUIRED')
    const r = receipt(id, owner)
    if (!sameSource(r.binding.input.ref, input.ref)) return invalid('SOURCE_MISMATCH')
    const fresh = await read(r.binding.input, r.binding, r.asset, undefined, r.abort.signal)
    receipt(id, owner)
    if (!fresh.preview) return invalid('NO_PAYLOAD')
    const view = fresh.preview.view
    if (input.location.kind === 'captured_current') {
      const rowId = input.location.rowId
      if (
        view.identity.kind !== 'captured_current' ||
        input.location.captureId !== id ||
        input.revisionId ||
        !view.reading?.rows.some((row) => row.id === rowId)
      )
        return invalid('CAPTURE_MISMATCH')
      return {
        status: 'captured_current',
        target: { ref: input.ref, revisionId: null, location: input.location },
        actualPrecision: 'unit',
        reasonCode: 'CURRENT_CAPTURE_ONLY'
      }
    }
    const loc = input.location,
      revisionId = view.revisionId
    if (!revisionId || loc.revisionId !== revisionId || (input.revisionId && input.revisionId !== revisionId))
      return invalid('REVISION_MISMATCH')
    const spans = view.sourceIR?.nodes.flatMap((n) => n.nativeRefs) ?? []
    const matched = spans.find((span) => projectionWithinOwner([span], [{ ...span, location: loc }]))
    if (!matched || loc.validationStatus !== 'verified' || !['exact', 'unit'].includes(loc.precision))
      return invalid('LOCATION_NOT_VERIFIED')
    let displayed = view.reading?.rows.find(
      (row) => row.location && projectionWithinOwner([{ ...matched, location: row.location }], [{ ...matched, location: loc }])
    )
    if (!displayed && view.view === 'original' && input.ref.entityType === 'note' && loc.kind === 'native' && loc.blockId) {
      // readPreviewSnapshot has proved the immutable revision is still this
      // exact Yjs original. Its displayed native blocks have no synthetic
      // parser locations; the verified original block identity supplies the
      // containing row without upgrading the location's actual precision.
      displayed = view.reading?.rows.find((row) => row.id === loc.blockId)
    }
    if (!displayed && view.view === 'original' && ['xlsx', 'csv'].includes(r.asset?.ext ?? '') && loc.kind === 'sheet') {
      const id = originalTableRowId(loc)
      if (r.originalCellRows.has(id)) displayed = { id, kind: 'cell', text: '', location: loc }
    }
    let actualPrecision: SourceTargetResult['actualPrecision'] = 'unit'
    if (loc.kind === 'page' || loc.kind === 'media') {
      const adapted = nativeSourceSelector(loc, revisionId)
      if (adapted.status !== 'available') return invalid(adapted.reasonCode)
      if (view.view === 'original' && !r.asset) return invalid('ORIGINAL_UNAVAILABLE')
      if (loc.kind === 'media' && view.view === 'original' && (r.asset?.ext === 'srt' || r.asset?.ext === 'vtt')) {
        const rowId = loc.segmentId
        const location = rowId ? r.originalSubtitleLocations.get(rowId) : undefined
        if (!rowId || !location || !projectionWithinOwner([{ ...matched, location }], [{ ...matched, location: loc }]))
          return invalid('LOCATION_NOT_DISPLAYED')
        displayed = { id: rowId, kind: 'text', text: '', location }
      }
    } else if (view.view === 'original' && input.ref.entityType === 'source' && loc.kind === 'text') {
      if (
        loc.precision !== 'exact' ||
        r.asset?.mime !== 'text/plain' ||
        !['txt', 'md'].includes(r.asset.ext) ||
        view.identity.kind !== 'immutable_revision' ||
        r.asset.assetId !== view.identity.snapshotHash ||
        !r.originalTextRanges.has(loc.start + ':' + loc.end)
      )
        return invalid('ORIGINAL_TEXT_LOCATION_UNVERIFIED')
      actualPrecision = 'exact'
    } else if (view.view === 'original' && loc.kind === 'field' && r.asset?.ext === 'docx') {
      const rowId = r.originalWordRows.get(JSON.stringify(loc.fieldPath))
      if (!rowId) return invalid('LOCATION_NOT_DISPLAYED')
      displayed = { id: rowId, kind: 'text', text: '', location: loc }
    } else if (!displayed) return invalid('LOCATION_NOT_DISPLAYED')
    return {
      status: r.binding.input.revisionId ? 'historical' : 'current_relocated',
      target: { ref: input.ref, revisionId, location: loc, displayRowId: displayed?.id ?? null },
      actualPrecision
    }
  })
}
/** Existing jiwei protocol extension: the opaque receipt, not Origin/headers, is authority. */
export async function previewResponse(request: Request): Promise<Response> {
  const url = new URL(request.url),
    token = url.pathname.slice(1)
  if (!/^[a-f0-9]{64}$/.test(token) || url.search || url.hash) return new Response(null, { status: 404 })
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 })
  try {
    const id = assetTokens.get(token)
    if (!id) return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } })
    const r = receipt(id),
      asset = r.asset
    if (!asset) return new Response(null, { status: 404 })
    await read(r.binding.input, r.binding, asset, undefined, AbortSignal.any([r.abort.signal, request.signal]))
    receipt(id)
    const headers = new Headers({ 'Content-Type': asset.mime, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' })
    let range: ReturnType<typeof previewByteRange>
    try {
      range = previewByteRange(request.headers.get('range'), asset.size)
    } catch {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${asset.size}`, 'Cache-Control': 'no-store' } })
    }
    const partial = !!request.headers.get('range')
    headers.set('Content-Length', String(range ? range.end - range.start + 1 : 0))
    if (partial && range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${asset.size}`)
    if (request.method === 'HEAD' || !range) return new Response(null, { status: partial ? 206 : 200, headers })
    const streamAbort = new AbortController()
    const streamSignal = AbortSignal.any([r.abort.signal, streamAbort.signal, request.signal])
    let offset = range.start,
      stopped = false,
      controller: ReadableStreamDefaultController<Uint8Array> | undefined
    const stop = () => {
      stopped = true
      streamAbort.abort()
      if (controller) r.controllers.delete(controller)
      request.signal.removeEventListener('abort', onAbort)
      r.abort.signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      stop()
      try {
        controller?.error(new Error('CANCELED'))
      } catch {
        /* Already closed. */
      }
    }
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
        r.controllers.add(c)
        request.signal.addEventListener('abort', onAbort, { once: true })
        r.abort.signal.addEventListener('abort', onAbort, { once: true })
      },
      async pull(c) {
        try {
          if (stopped || request.signal.aborted) throw new Error('CANCELED')
          receipt(id)
          const end = Math.min(range!.end, offset + PREVIEW_CHUNK_BYTES - 1),
            data = await read(r.binding.input, r.binding, asset, { start: offset, end }, streamSignal)
          receipt(id)
          if (stopped || request.signal.aborted) throw new Error('CANCELED')
          if (!data.bytes) throw new Error('NO_PAYLOAD')
          c.enqueue(new Uint8Array(data.bytes))
          offset = end + 1
          if (offset > range!.end) {
            stop()
            c.close()
          }
        } catch (error) {
          const canceled = streamSignal.aborted
          stop()
          if (!canceled) retire(id)
          try {
            c.error(error)
          } catch {
            /* Already closed. */
          }
        }
      },
      cancel() {
        stop()
      }
    })
    return new Response(body, { status: partial ? 206 : 200, headers })
  } catch {
    return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } })
  }
}
