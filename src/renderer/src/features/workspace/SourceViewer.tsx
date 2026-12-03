import { useEffect, useMemo, useRef, useState } from 'react'
import type { RepresentationView, SourceTargetResult, PreviewTextRow } from '@shared/knowledgeHealth'
import { nativeSourceSelector } from '@shared/sourceTarget'
import { decodeSourceText } from '@shared/sourceText'
import { sameSource, OcrRegionRectsSchema, type SourceIR, type SourceRef, type OcrRegionRect } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Skeleton } from '@/components/ui/skeleton'
import { openPdfReadingSurface } from './PdfReadingSurface'
import { MediaReadingSurface } from './MediaReadingSurface'
import { TextSegment } from './TextSegments'
import { NativeTableReadingSurface } from './NativeTableReadingSurface'
export type HumanOcrOverlay = {
  ref: SourceRef
  revisionId: string
  frame: NonNullable<SourceIR['nodes'][number]['ocrPageFrame']>
  rects: OcrRegionRect[]
  label: string
  frameMismatchLabel?: string
}
/** UI identity check only, never an authorization or a precision upgrade. */
export function matchingHumanOcrOverlay(view: RepresentationView, input: HumanOcrOverlay | null | undefined) {
  if (
    !input ||
    view.view !== 'original' ||
    view.identity.kind !== 'immutable_revision' ||
    !sameSource(view.ref, input.ref) ||
    view.identity.revisionId !== input.revisionId ||
    view.identity.snapshotHash !== input.frame.sourceHash ||
    !OcrRegionRectsSchema.safeParse(input.rects).success
  )
    return null
  const original = view.reading?.original
  if (
    original?.state !== 'available' ||
    !(
      (original.mime === 'application/pdf' && input.frame.renderer === 'pdfjs-page-v1') ||
      (original.mime.startsWith('image/') && input.frame.renderer === 'electron-native-image-v1' && input.frame.page === 1) ||
      (input.frame.renderer === 'docling-input-page-v1' &&
        (input.frame.sourceFormat === 'pdf'
          ? original.mime === 'application/pdf'
          : original.mime.startsWith('image/') && input.frame.page === 1))
    )
  )
    return null
  return input
}

function regionStyle(rect: OcrRegionRect) {
  return {
    position: 'absolute' as const,
    boxSizing: 'border-box' as const,
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${rect.width * 100}%`,
    height: `${rect.height * 100}%`,
    border: '2px dashed var(--accent)',
    background: 'color-mix(in oklab, var(--accent) 8%, transparent)'
  }
}
export function sameOcrPageAspect(width: number, height: number, frame: HumanOcrOverlay['frame']) {
  // The existing original renderer rounds a scaled raster to whole pixels.
  return width > 0 && height > 0 && Math.abs(width * frame.raster.height - height * frame.raster.width) <= Math.max(width, height)
}
/** Reattach after PDF.js replaces page children on zoom or rerender. The layer
 * is display-only; it owns neither PDF geometry nor the machine text layer. */
export function mountHumanOcrRegions(
  root: HTMLElement,
  region: HumanOcrOverlay,
  onFrame: (state: 'pending' | 'matching' | 'mismatch') => void = () => {}
) {
  let layer: HTMLDivElement | null = null
  const draw = () => {
    const page = root.querySelector<HTMLElement>(`[data-page-number="${region.frame.page}"]`)
    const bounds = page?.getBoundingClientRect()
    if (!bounds || !sameOcrPageAspect(bounds.width, bounds.height, region.frame)) {
      layer?.remove()
      layer = null
      onFrame(bounds && bounds.width > 0 && bounds.height > 0 ? 'mismatch' : 'pending')
      return
    }
    onFrame('matching')
    if (!page || layer?.parentElement === page) return
    layer?.remove()
    layer = root.ownerDocument.createElement('div')
    layer.dataset.testid = 'controlled-human-ocr-regions'
    layer.setAttribute('aria-label', region.label)
    Object.assign(layer.style, { position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '5' })
    for (const rect of region.rects) {
      const box = root.ownerDocument.createElement('div')
      box.dataset.humanOcrRect = 'true'
      Object.assign(box.style, regionStyle(rect))
      layer.appendChild(box)
    }
    page.appendChild(layer)
  }
  const observer = new MutationObserver(draw)
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] })
  draw()
  return () => {
    observer.disconnect()
    layer?.remove()
  }
}

function OcrImageReader({
  url,
  title,
  region,
  onFailure
}: {
  url: string
  title: string
  region: HumanOcrOverlay | null
  onFailure: (reason: string) => void
}) {
  const [loaded, setLoaded] = useState<{ url: string; width: number; height: number } | null>(null),
    matches = !!region && loaded?.url === url && sameOcrPageAspect(loaded.width, loaded.height, region.frame)
  return (
    <figure className="min-h-0 overflow-auto">
      {matches && (
        <figcaption>
          {region.label} · {region.frame.page}
        </figcaption>
      )}
      {region && loaded?.url === url && !matches && (
        <p role="status">{region.frameMismatchLabel ?? '人工区域暂不可显示：原件页坐标框架不一致。'}</p>
      )}
      <div className="relative inline-block max-w-full align-top">
        <img
          src={url}
          alt={title}
          className="block max-w-full object-contain"
          onLoad={(event) => setLoaded({ url, width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
          onError={() => onFailure('IMAGE_READ_FAILED')}
        />
        {matches && (
          <div className="pointer-events-none absolute inset-0" aria-label={region.label} data-testid="controlled-human-ocr-regions">
            {region.rects.map((rect, index) => (
              <div key={index} data-human-ocr-rect="true" style={regionStyle(rect)} />
            ))}
          </div>
        )}
      </div>
    </figure>
  )
}

function PdfReader({
  url,
  target,
  onFailure,
  humanOcrRegion
}: {
  url: string
  target: SourceTargetResult | null
  onFailure: (reason: string) => void
  humanOcrRegion: HumanOcrOverlay | null
}) {
  const element = useRef<HTMLDivElement>(null),
    surface = useRef<ReturnType<typeof openPdfReadingSurface> | null>(null)
  const [state, setState] = useState('loading'),
    [page, setPage] = useState(1),
    [pages, setPages] = useState(0),
    [regionFrame, setRegionFrame] = useState<'pending' | 'matching' | 'mismatch'>('pending')
  useEffect(() => {
    if (!element.current) return
    setState('loading')
    const opened = openPdfReadingSurface(
      element.current,
      url,
      {
        ready: () => setState('ready'),
        page: setPage,
        pages: setPages,
        error: () => {
          setState('error')
          onFailure('PDF_READ_FAILED')
        }
      },
      true
    )
    surface.current = opened
    return () => {
      opened.close()
      surface.current = null
    }
  }, [url, onFailure])
  useEffect(() => {
    if (state !== 'ready' || !target?.target || target.status === 'captured_current') return
    const loc = target.target.location,
      adapted = nativeSourceSelector(loc, target.target.revisionId)
    if (adapted.status !== 'available' || !adapted.selector.page) return
    const n = adapted.selector.page
    if (n > pages) {
      onFailure('PAGE_UNAVAILABLE')
      return
    }
    surface.current?.viewer.scrollPageIntoView({ pageNumber: n })
  }, [state, target, pages, onFailure])
  useEffect(() => {
    if (state !== 'ready' || !element.current || !humanOcrRegion) return
    return mountHumanOcrRegions(element.current, humanOcrRegion, setRegionFrame)
  }, [state, humanOcrRegion])
  const zoom = (factor: number) => {
    const v = surface.current?.viewer
    if (v) v.currentScale = Math.min(4, Math.max(0.4, v.currentScale * factor))
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span aria-live="polite">
          {page} / {pages}
        </span>
        <Button size="sm" variant="outline" onClick={() => zoom(1 / 1.15)}>
          缩小
        </Button>
        <Button size="sm" variant="outline" onClick={() => zoom(1.15)}>
          放大
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            if (surface.current) surface.current.viewer.currentScaleValue = 'page-width'
          }}
        >
          适合宽度
        </Button>
      </div>
      {state === 'loading' && <Skeleton className="h-4 w-full" />}
      {humanOcrRegion && (
        <p role="status">
          {regionFrame === 'mismatch'
            ? (humanOcrRegion.frameMismatchLabel ?? '人工区域暂不可显示：原件页坐标框架不一致。')
            : `${humanOcrRegion.label} · ${humanOcrRegion.frame.page}`}
        </p>
      )}
      <div className="relative min-h-80 flex-1">
        <div ref={element} className="pdf-container absolute inset-0 overflow-auto" data-testid="controlled-pdf">
          <div className="pdfViewer" />
        </div>
      </div>
    </div>
  )
}
function MediaReader({
  url,
  video,
  target,
  onFailure
}: {
  url: string
  video: boolean
  target: SourceTargetResult | null
  onFailure: (reason: string) => void
}) {
  const media = useRef<HTMLVideoElement & HTMLAudioElement>(null),
    [ready, setReady] = useState(false)
  useEffect(() => {
    setReady(false)
    const el = media.current
    return () => {
      if (el) {
        el.pause()
        el.removeAttribute('src')
        el.load()
      }
    }
  }, [url])
  useEffect(() => {
    if (!ready || !media.current || !target?.target || target.status === 'captured_current') return
    const projected = nativeSourceSelector(target.target.location, target.target.revisionId)
    if (projected.status !== 'available' || !projected.selector.t) return
    const [start, end] = projected.selector.t
    if (start > media.current.duration || end > media.current.duration) {
      onFailure('MEDIA_RANGE_UNAVAILABLE')
      return
    }
    media.current.currentTime = start
  }, [target, ready, onFailure])
  return (
    <MediaReadingSurface
      video={video}
      ref={media}
      src={url}
      controls
      preload="metadata"
      className="max-h-full w-full"
      data-testid="controlled-media"
      onLoadedMetadata={() => setReady(true)}
      onError={() => onFailure('MEDIA_READ_FAILED')}
    />
  )
}
function TextOriginal({
  url,
  view,
  target,
  focusTarget,
  onFailure
}: {
  url: string
  view: RepresentationView
  target: SourceTargetResult | null
  focusTarget: boolean
  onFailure: (reason: string) => void
}) {
  const [loaded, setLoaded] = useState<{ url: string; text: string } | null>(null),
    element = useRef<HTMLPreElement>(null),
    selected = useRef<HTMLElement>(null),
    text = loaded?.url === url ? loaded.text : null
  useEffect(() => {
    const abort = new AbortController()
    setLoaded(null)
    void fetch(url, { signal: abort.signal })
      .then((response) => {
        if (!response.ok) throw new Error()
        return response.arrayBuffer()
      })
      .then((bytes) => {
        if (!abort.signal.aborted) setLoaded({ url, text: decodeSourceText(new Uint8Array(bytes), { allowUtf16: true }).text })
      })
      .catch(() => {
        if (!abort.signal.aborted) onFailure('ORIGINAL_READ_FAILED')
      })
    return () => abort.abort()
  }, [url, onFailure])
  const range = useMemo(() => {
    if (text === null || !target?.target || target.status === 'captured_current' || view.identity.kind !== 'immutable_revision') return null
    const loc = target.target.location
    if (
      !sameSource(view.ref, target.target.ref) ||
      view.identity.revisionId !== target.target.revisionId ||
      loc.revisionId !== view.identity.revisionId ||
      loc.kind !== 'text' ||
      loc.validationStatus !== 'verified' ||
      loc.precision !== 'exact' ||
      target.actualPrecision !== 'exact' ||
      loc.start >= loc.end
    )
      return null
    let point = 0,
      offset = 0,
      start: number | undefined
    for (const char of text) {
      if (point === loc.start) start = offset
      if (point === loc.end) break
      point++
      offset += char.length
    }
    return start !== undefined && point === loc.end ? { start, end: offset } : null
  }, [text, target, view.identity, view.ref])
  useEffect(() => {
    const root = element.current,
      mark = selected.current
    if (!root || !mark || !range) return
    const panel = root.closest<HTMLElement>('[data-health-panel]'),
      top = root.getBoundingClientRect().top,
      visibleTop = panel ? Math.max(0, top, panel.getBoundingClientRect().top) : top,
      next = root.scrollTop + mark.getBoundingClientRect().top - visibleTop
    if (panel?.getAttribute('data-health-panel') === 'parsing' && next < 0) {
      root.scrollTop = 0
      if (root.scrollTop === 0) panel.scrollTop += next
    }
    root.scrollTop = Math.max(0, next)
    if (focusTarget) mark.focus({ preventScroll: true })
  }, [range, target, text, focusTarget])
  const reason =
    target && !range && text !== null ? ('reasonCode' in target ? target.reasonCode : 'ORIGINAL_TEXT_LOCATION_UNVERIFIED') : null
  return text === null ? (
    <Skeleton className="h-12 w-full" />
  ) : (
    <>
      {reason && <p role="status">{reason}</p>}
      <pre
        ref={element}
        tabIndex={0}
        className="source-text min-h-0 flex-1 overflow-auto whitespace-pre-wrap"
        data-testid="controlled-original-text"
      >
        {range ? (
          <>
            {text.slice(0, range.start)}
            <mark ref={selected} tabIndex={-1} aria-current="true" data-original-target="true" className="bg-accent-soft text-inherit">
              {text.slice(range.start, range.end)}
            </mark>
            {text.slice(range.end)}
          </>
        ) : (
          text
        )}
      </pre>
    </>
  )
}
/** Controlled Settings reader: receipt-bound navigation, no edit or model owner. */
export function SourceViewer({
  view,
  target,
  onSelect,
  onFailure,
  focusTarget = true,
  humanOcrRegion
}: {
  view: RepresentationView
  target: SourceTargetResult | null
  onSelect: (row: PreviewTextRow) => void
  onFailure: (reason: string) => void
  focusTarget?: boolean
  humanOcrRegion?: HumanOcrOverlay | null
}) {
  const container = useRef<HTMLDivElement>(null),
    location = target?.target?.location,
    selectedRowId =
      location?.kind === 'captured_current'
        ? location.rowId
        : target?.target && 'displayRowId' in target.target
          ? target.target.displayRowId
          : null
  useEffect(() => {
    if (view.reading?.nativeTable) return
    const root = container.current
    if (!root) return
    root.scrollTop = 0
    if (!target?.target) return
    const location = target.target.location
    const rowId =
      location.kind === 'captured_current' ? location.rowId : 'displayRowId' in target.target ? target.target.displayRowId : null
    const row = [...root.querySelectorAll<HTMLElement>('[data-preview-row]')].find((el) => el.dataset.previewRow === rowId)
    if (row) {
      root.scrollTop = Math.max(0, row.offsetTop - root.offsetTop)
      if (focusTarget) row.focus({ preventScroll: true })
    }
  }, [view.previewId, target, view.reading, focusTarget])
  if (!view.reading)
    return (
      <Alert>
        <AlertDescription>{view.reasonCode ?? '正文不可用'}</AlertDescription>
      </Alert>
    )
  const original = view.reading.original,
    region = matchingHumanOcrOverlay(view, humanOcrRegion)
  if (view.view === 'original' && original.state === 'available' && view.reading.nativeTable)
    return (
      <NativeTableReadingSurface
        table={view.reading.nativeTable}
        selectedRowId={selectedRowId}
        container={container}
        focusTarget={focusTarget}
        onSelect={onSelect}
      />
    )
  if (view.view === 'original' && original.state === 'available') {
    const subtitle = original.mime === 'application/x-subrip' || original.mime === 'text/vtt'
    if (original.mime === 'text/plain' || (subtitle && !view.reading.rows.length))
      return <TextOriginal url={original.url} view={view} target={target} focusTarget={focusTarget} onFailure={onFailure} />
    if (original.mime === 'application/pdf')
      return <PdfReader url={original.url} target={target} onFailure={onFailure} humanOcrRegion={region} />
    if (original.mime.startsWith('audio/') || original.mime.startsWith('video/'))
      return <MediaReader url={original.url} video={original.mime.startsWith('video/')} target={target} onFailure={onFailure} />
    if (original.mime.startsWith('image/'))
      return <OcrImageReader url={original.url} title={view.reading.title} region={region} onFailure={onFailure} />
    if (!view.reading.rows.length)
      return (
        <Alert>
          <AlertDescription>ORIGINAL_INLINE_PREVIEW_UNAVAILABLE</AlertDescription>
        </Alert>
      )
  }
  return (
    <div ref={container} className="min-h-0 flex-1 overflow-auto" data-testid="controlled-text">
      {view.view === 'original' && original.state === 'unavailable' && view.reading.format !== 'note' && (
        <Alert>
          <AlertDescription>{original.state === 'unavailable' ? original.reasonCode : 'ORIGINAL_UNAVAILABLE'}</AlertDescription>
        </Alert>
      )}
      <article className="source-text select-text">
        {view.reading.rows.map((row) => (
          <div
            key={row.id}
            data-preview-row={row.id}
            aria-current={row.id === selectedRowId ? 'true' : undefined}
            tabIndex={0}
            className="rounded-sm aria-current:bg-accent-soft focus-visible:outline focus-visible:outline-ring"
          >
            <TextSegment
              kind={row.kind}
              text={row.text}
              className={original.state === 'available' ? 'whitespace-pre-wrap' : undefined}
              verbatim
            />
            <Button size="sm" variant="ghost" onClick={() => onSelect(row)}>
              定位此单元
            </Button>
          </div>
        ))}
      </article>
      {!view.reading.rows.length && view.view !== 'original' && <p role="status">没有可读取的正文。</p>}
    </div>
  )
}
