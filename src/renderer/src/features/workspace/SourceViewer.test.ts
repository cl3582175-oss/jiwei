import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import type { RepresentationView, SourceTargetResult } from '@shared/knowledgeHealth'

vi.mock('./PdfReadingSurface', () => ({
  openPdfReadingSurface: () => {
    throw new Error('UNEXPECTED_PDF_READER')
  }
}))
const ref = { vaultId: 'original-text', entityType: 'source' as const, entityId: 'source' },
  revisionId = 'revision',
  original = '😀前言\r\n\r\n目标😀正文\r第二行',
  start = [...original.slice(0, original.indexOf('目标'))].length,
  end = [...original].length,
  location = { kind: 'text' as const, revisionId, start, end, precision: 'exact' as const, validationStatus: 'verified' as const },
  target: SourceTargetResult = {
    status: 'historical',
    actualPrecision: 'exact',
    target: { ref, revisionId, location, displayRowId: null }
  }
function view(url = 'jiwei://health-preview/first'): RepresentationView {
  const unsupported = { status: 'unavailable' as const, reasonCode: 'NO_MODEL' }
  return {
    ref,
    revisionId,
    identity: { kind: 'immutable_revision', revisionId, snapshotHash: 'a'.repeat(64) },
    previewId: 'preview',
    reading: { title: 'original', format: 'document', rows: [], original: { state: 'available', url, mime: 'text/plain', size: 80 } },
    view: 'original',
    state: 'available',
    capabilities: { parse: unsupported, preview: unsupported, locate: unsupported, edit: unsupported },
    precision: 'exact',
    units: { items: [], nextCursor: null, total: { state: 'known', value: 0, unit: 'unit' } },
    sourceIR: null,
    coverage: [],
    projections: [],
    reasonCode: null
  }
}
let root: Root, container: HTMLElement, SourceViewer: typeof import('./SourceViewer').SourceViewer
const failure = vi.fn(),
  focus = vi.fn()
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('MutationObserver', dom.window.MutationObserver)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollTop', { configurable: true, writable: true, value: 0 })
  dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
    const top = this.tagName === 'MARK' ? 500 : 100
    return { x: 0, y: top, top, bottom: top + 100, left: 0, right: 100, height: 100, width: 100, toJSON: () => ({}) }
  }
  dom.window.HTMLElement.prototype.focus = focus
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(Buffer.from(original)))
  )
  failure.mockReset()
  focus.mockReset()
  SourceViewer = (await import('./SourceViewer')).SourceViewer
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})
const render = (v: RepresentationView | null, t: SourceTargetResult | null, focusTarget = false) =>
  act(async () => {
    root.render(v ? createElement(SourceViewer, { view: v, target: t, focusTarget, onFailure: failure, onSelect: () => {} }) : null)
  })
const reader = () => container.querySelector<HTMLPreElement>('[data-testid="controlled-original-text"]')!

it('shows an explicitly human overlay on the bound original image without replacing the image or upgrading native locations', async () => {
  const image = view(),
    overlay = {
      ref,
      revisionId,
      label: 'Human region · Manual draft',
      frame: {
        version: 1 as const,
        sourceHash: 'a'.repeat(64),
        page: 1,
        renderer: 'electron-native-image-v1' as const,
        raster: { sha256: 'b'.repeat(64), width: 640, height: 480 }
      },
      rects: [{ x: 0.15, y: 0.2, width: 0.6, height: 0.4, coordinateSystem: 'normalized' as const }]
    }
  image.reading!.original = { state: 'available', mime: 'image/png', url: 'jiwei://health-preview/image', size: 100 }
  await act(async () =>
    root.render(
      createElement(SourceViewer, {
        view: image,
        target: null,
        onFailure: failure,
        onSelect() {},
        humanOcrRegion: overlay
      })
    )
  )
  const originalImage = container.querySelector('img')!
  Object.defineProperty(originalImage, 'naturalWidth', { configurable: true, value: 640 })
  Object.defineProperty(originalImage, 'naturalHeight', { configurable: true, value: 480 })
  await act(async () => {
    originalImage.dispatchEvent(new window.Event('load'))
  })
  expect(container.querySelector('figcaption')?.textContent).toContain('Human region')
  expect(container.querySelector('img')?.getAttribute('src')).toBe('jiwei://health-preview/image')
  expect(container.querySelector<HTMLElement>('[data-human-ocr-rect]')?.style.left).toBe('15%')
  expect(container.querySelector<HTMLElement>('[data-human-ocr-rect]')?.style.width).toBe('60%')
  expect(container.querySelector('[data-testid="controlled-human-ocr-regions"]')?.getAttribute('aria-label')).toBe(overlay.label)
  Object.defineProperty(originalImage, 'naturalWidth', { configurable: true, value: 480 })
  Object.defineProperty(originalImage, 'naturalHeight', { configurable: true, value: 640 })
  await act(async () => {
    originalImage.dispatchEvent(new window.Event('load'))
  })
  expect(container.querySelector('[data-human-ocr-rect]')).toBeNull()
  expect(container.querySelector('[role="status"]')?.textContent).toContain('坐标框架不一致')
  Object.defineProperty(originalImage, 'naturalWidth', { configurable: true, value: 640 })
  Object.defineProperty(originalImage, 'naturalHeight', { configurable: true, value: 480 })
  await act(async () => {
    originalImage.dispatchEvent(new window.Event('load'))
  })
  expect(container.querySelector('[data-human-ocr-rect]')).not.toBeNull()
  await act(async () =>
    root.render(
      createElement(SourceViewer, {
        view: image,
        target: null,
        onFailure: failure,
        onSelect() {},
        humanOcrRegion: { ...overlay, frame: { ...overlay.frame, sourceHash: 'c'.repeat(64) } }
      })
    )
  )
  expect(container.querySelector('[data-human-ocr-rect]')).toBeNull()
  expect(container.querySelector('img')).not.toBeNull()
  expect(failure).not.toHaveBeenCalled()
})

it('reattaches display-only human rectangles after PDF page rerender and removes only its own layer', async () => {
  const { mountHumanOcrRegions } = await import('./SourceViewer'),
    page = document.createElement('div')
  page.dataset.pageNumber = '1'
  page.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480, toJSON: () => ({}) })
  container.appendChild(page)
  const overlay = {
      ref,
      revisionId,
      label: 'Human region',
      frame: {
        version: 1 as const,
        sourceHash: 'a'.repeat(64),
        page: 1,
        renderer: 'pdfjs-page-v1' as const,
        raster: { sha256: 'b'.repeat(64), width: 640, height: 480 }
      },
      rects: [{ x: 0.1, y: 0.2, width: 0.5, height: 0.3, coordinateSystem: 'normalized' as const }]
    },
    stop = mountHumanOcrRegions(container, overlay)
  expect(page.querySelectorAll('[data-human-ocr-rect]')).toHaveLength(1)
  const machineLayer = document.createElement('div')
  machineLayer.dataset.machineLayer = 'true'
  page.replaceChildren(machineLayer)
  await Promise.resolve()
  await Promise.resolve()
  expect(page.querySelectorAll('[data-human-ocr-rect]')).toHaveLength(1)
  expect(page.querySelector('[data-machine-layer]')).toBe(machineLayer)
  stop()
  expect(page.querySelector('[data-human-ocr-rect]')).toBeNull()
  expect(page.querySelector('[data-machine-layer]')).toBe(machineLayer)
})

it('locates original codepoints with emoji and CRLF without changing the readonly text or stealing focus', async () => {
  await render(view(), target)
  expect(reader().textContent).toBe(original)
  expect(container.querySelector('mark')?.textContent).toBe('目标😀正文\r第二行')
  expect(reader().scrollTop).toBe(400)
  expect(focus).not.toHaveBeenCalled()
  expect(reader().getAttribute('contenteditable')).toBeNull()
  reader().scrollTop = 0
  await render(view(), structuredClone(target))
  expect(reader().scrollTop).toBe(400)
})

it('keeps ordinary reading and invalid, foreign or unproved targets from acquiring a false original highlight', async () => {
  await render(view(), null)
  expect(reader().textContent).toBe(original)
  expect(container.querySelector('mark')).toBeNull()
  for (const stale of [
    { ...target, actualPrecision: 'unit' as const },
    { ...target, target: { ...target.target!, ref: { ...ref, entityId: 'other' } } },
    { ...target, target: { ...target.target!, revisionId: 'other' } },
    { status: 'invalid' as const, target: null, actualPrecision: 'unknown' as const, reasonCode: 'ORIGINAL_TEXT_LOCATION_UNVERIFIED' }
  ] as SourceTargetResult[]) {
    reader().scrollTop = 12
    await render(view(), stale)
    expect(container.querySelector('mark')).toBeNull()
    expect(reader().scrollTop).toBe(12)
    expect(container.querySelector('[role="status"]')?.textContent).toBe('ORIGINAL_TEXT_LOCATION_UNVERIFIED')
  }
})

it('keeps the original target below the actual health tab clip without scrolling that tab', async () => {
  const panel = document.createElement('div')
  panel.setAttribute('data-health-panel', 'parsing')
  panel.getBoundingClientRect = () => ({
    x: 0,
    y: 200,
    top: 200,
    bottom: 900,
    left: 0,
    right: 500,
    height: 700,
    width: 500,
    toJSON: () => ({})
  })
  document.body.appendChild(panel)
  panel.appendChild(container)
  await render(view(), target)
  expect(reader().scrollTop).toBe(300)
  expect(panel.scrollTop).toBe(0)
  expect(container.querySelector('mark')?.textContent).toBe('目标😀正文\r第二行')
})

it('reveals the first original paragraph when its reader is already at zero and the parsing tab clips it', async () => {
  const panel = document.createElement('div')
  panel.setAttribute('data-health-panel', 'parsing')
  panel.scrollTop = 100
  document.body.appendChild(panel)
  panel.appendChild(container)
  Object.defineProperty(window.HTMLElement.prototype, 'scrollTop', { configurable: true, get: () => 0, set: () => {} })
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const top = this.tagName === 'MARK' ? 180 + 100 - panel.scrollTop : this.tagName === 'PRE' ? 160 + 100 - panel.scrollTop : 200
    return { x: 0, y: top, top, bottom: top + 100, left: 0, right: 500, height: 100, width: 500, toJSON: () => ({}) }
  }
  await render(view(), { ...target, target: { ...target.target!, location: { ...location, start: 0, end: 3 } } })
  expect(reader().scrollTop).toBe(0)
  expect(panel.scrollTop).toBe(80)
  expect(container.querySelector('mark')?.textContent).toBe('😀前言')
  expect(container.querySelector('mark')!.getBoundingClientRect().top).toBe(panel.getBoundingClientRect().top)
})

it('aborts a replaced source fetch and refuses its late body or target', async () => {
  let settle: (value: Response) => void = () => {},
    firstSignal: AbortSignal | undefined
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, options: RequestInit) => {
      if (url.endsWith('/first')) {
        firstSignal = options.signal as AbortSignal
        return new Promise<Response>((resolve) => {
          settle = resolve
        })
      }
      return Promise.resolve(new Response('新来源😀原件'))
    })
  )
  await render(view(), target)
  const next = { ...view('jiwei://health-preview/second'), ref: { ...ref, entityId: 'second' } }
  await render(next, target)
  expect(firstSignal?.aborted).toBe(true)
  expect(reader().textContent).toBe('新来源😀原件')
  expect(container.querySelector('mark')).toBeNull()
  await act(async () => settle(new Response(Buffer.from(original))))
  expect(reader().textContent).toBe('新来源😀原件')
  expect(failure).not.toHaveBeenCalled()
})

it('drops the body and aborts the active fetch when the preview owner revokes the reader', async () => {
  let settle: (value: Response) => void = () => {},
    signal: AbortSignal | undefined
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, options: RequestInit) => {
      signal = options.signal as AbortSignal
      return new Promise<Response>((resolve) => {
        settle = resolve
      })
    })
  )
  await render(view(), target)
  await render(null, null)
  expect(signal?.aborted).toBe(true)
  await act(async () => settle(new Response(Buffer.from(original))))
  expect(container.textContent).toBe('')
  expect(failure).not.toHaveBeenCalled()
})
