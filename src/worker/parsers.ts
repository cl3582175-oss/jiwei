import { readFile } from 'fs/promises'
import { createRequire } from 'module'
import { dirname, join } from 'path'
import { createCanvas, DOMMatrix, ImageData, Path2D, type Canvas, type SKRSContext2D } from '@napi-rs/canvas'
import { classifyPageNeeds, drawingSignals, type PageNeed } from './pdfTriage'
import { chunkBlocks } from '../main/lib/chunker'
import { pdfLayout, type PdfPageItems, type PdfTextItem } from './pdfLayout'
import { PdfBinaryDataFactory } from './pdfAssets'
import {
  createNativeArtifact,
  nativeParseResult,
  type NativeNode,
  type NativeParseOptions,
  type NativeParseResult
} from '../main/services/parsers/nativeDocument'
import { nativePdfItemLocation } from './pdfLayout'

// 资料解析（在工作进程中运行）。输出统一的分段，定位使用 W3C 选择器：
//   PDF  → page=N（可在内置 PDF 查看器中跳转到页）
//   EPUB → chapter=N
//   其他 → 文本字符偏移

export interface Segment {
  kind: string
  locator: Record<string, unknown>
  text: string
  heading?: string
}

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs')

async function loadPdfJs(): Promise<PdfJs> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  // Electron 工作进程（process.type = 'utility'）不被 pdf.js 视为 Node，不会自动加载解析器：
  // 预先放到 globalThis.pdfjsWorker，pdf.js 会在当前进程内直接使用
  const g = globalThis as { pdfjsWorker?: unknown }
  g.pdfjsWorker ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
  return pdfjs
}

export interface PdfParse {
  segments: Segment[]
  /** 需要识别的页（扫描页、表格页、图页），见 pdfTriage.ts */
  pages: { page: number; need: PageNeed; error?: string }[]
}

export async function parsePdf(path: string, progress: (p: number) => void): Promise<PdfParse>
export async function parsePdf(
  path: string,
  progress: (p: number) => void,
  options: NativeParseOptions
): Promise<PdfParse & NativeParseResult>
export async function parsePdf(
  path: string,
  progress: (p: number) => void,
  options?: NativeParseOptions
): Promise<PdfParse | (PdfParse & NativeParseResult)> {
  const pdfjs = await loadPdfJs()
  const original = await readFile(path)
  const data = new Uint8Array(original)
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
  const task = pdfjs.getDocument({
    data,
    useSystemFonts: true,
    wasmUrl: join(root, 'wasm') + '/',
    BinaryDataFactory: PdfBinaryDataFactory,
    useWorkerFetch: false
  })
  const doc = await task.promise
  const out: Segment[] = []
  const pages: PdfParse['pages'] = []
  const layout: PdfPageItems[] = []
  const nativeNodes: NativeNode[] = []
  const nativePages: unknown[] = []
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p)
      const content = await page.getTextContent()
      if (options) {
        const key = `page:${p}`
        const pageNode: NativeNode = {
          key,
          parent: null,
          kind: 'section',
          text: null,
          location: { kind: 'page', page: p, precision: 'unit', validationStatus: 'verified' },
          issues: ['PDF_CONTENT_ORDER_NOT_READING_ORDER', 'PDF_VISUAL_COVERAGE_NOT_MEASURED']
        }
        nativeNodes.push(pageNode)
        let annotations: unknown = null
        try {
          annotations = await page.getAnnotations()
        } catch {
          pageNode.issues.push('PDF_ANNOTATIONS_UNAVAILABLE')
        }
        nativePages.push({
          page: p,
          view: page.view,
          rotation: page.rotate,
          userUnit: page.userUnit,
          textContent: content,
          annotations,
          coordinates: 'PDF default user space; lower-left origin; userUnit retained; item rectangle is an estimate, not glyph bounds'
        })
        for (const [index, item] of content.items.entries()) {
          if (!('str' in item)) continue
          const position = nativePdfItemLocation(item, p, page.view)
          nativeNodes.push({
            key: `${key}:item:${index}`,
            parent: key,
            kind: 'field',
            text: item.str,
            location: position.location,
            issues: position.issues
          })
        }
      }
      let text = ''
      let lastY: number | null = null
      for (const item of content.items as { str: string; transform: number[]; hasEOL?: boolean }[]) {
        const y = item.transform?.[5]
        if (lastY !== null && y !== undefined && Math.abs(y - lastY) > 2) text += '\n'
        text += item.str
        if (item.hasEOL) text += '\n'
        lastY = y ?? lastY
      }
      layout.push({
        page: p,
        bounds: { bottom: page.view[1], top: page.view[3] },
        items: content.items.filter((i) => 'str' in i) as PdfTextItem[]
      })
      try {
        const ops = await page.getOperatorList()
        const [x0, y0, x1, y1] = page.view
        const signals = {
          chars: text.replace(/\s/g, '').length,
          lines: text.split('\n'),
          ...drawingSignals(ops.fnArray, ops.argsArray, (x1 - x0) * (y1 - y0), page.view)
        }
        const needs = classifyPageNeeds(signals)
        for (const need of needs) pages.push({ page: p, need })
      } catch (error) {
        // 保留文字层，同时让检测失败可见；failed 页不会被自动当成待 OCR 页发送。
        pages.push({
          page: p,
          need: 'scan',
          error: `Page detection failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500)
        })
      }
      if (options) {
        const pageNode = nativeNodes.find((node) => node.key === `page:${p}`)!
        pageNode.issues.push(
          ...pages
            .filter((need) => need.page === p)
            .map((need) => (need.error ? 'PDF_PAGE_DETECTION_FAILED' : `PDF_${need.need.toUpperCase()}_REQUIRES_ADMITTED_ENGINE`))
        )
        if (pages.some((need) => need.page === p)) pageNode.unavailable = true
      }
      page.cleanup()
      progress(p / doc.numPages)
    }
    out.push(
      ...chunkBlocks(pdfLayout(layout), {
        locatorOf: (b) => ({ type: 'FragmentSelector', conformsTo: 'http://tools.ietf.org/rfc/rfc3778', value: `page=${b.page}` })
      }).map((c) => ({ ...c, kind: 'page' }))
    )
    if (!options) return { segments: out, pages }
    if (options.documentStructure) {
      const artifact = createNativeArtifact(
        'pdf',
        original,
        { name: 'jiwei-document-structure', version: 'structure-v1' },
        pdfDocumentNodes(layout, pages),
        { pages: nativePages, detection: pages, pdfjs: pdfjs.version }
      )
      return { segments: out, pages, ...nativeParseResult(artifact, options) }
    }
    const artifact = createNativeArtifact('pdf', original, { name: 'pdfjs-dist', version: pdfjs.version }, nativeNodes, {
      pages: nativePages,
      detection: pages
    })
    return { segments: out, pages, ...nativeParseResult(artifact, options) }
  } finally {
    await task.destroy()
  }
}

/** Built-in PDF document structure: pdf.js layout blocks (heading/paragraph/
 * table/code) as one ordered stream under the document root, each bound to its
 * verified page. Pages that need OCR are marked unavailable, never guessed. */
function pdfDocumentNodes(layout: PdfPageItems[], pages: PdfParse['pages']): NativeNode[] {
  const nodes: NativeNode[] = [
    {
      key: 'document',
      parent: null,
      kind: 'document',
      text: null,
      location: { kind: 'source', precision: 'source', validationStatus: 'verified' },
      issues: ['PDF_READING_ORDER_HEURISTIC'],
      document: { role: 'document', links: [] }
    }
  ]
  for (const need of pages) {
    if (need.need !== 'scan' && !need.error) continue
    nodes.push({
      key: `page:${need.page}:unavailable`,
      parent: 'document',
      kind: 'section',
      text: null,
      location: { kind: 'page', page: need.page, precision: 'unit', validationStatus: 'verified' },
      issues: [need.error ? 'PDF_PAGE_DETECTION_FAILED' : 'PDF_SCAN_REQUIRES_ADMITTED_ENGINE'],
      unavailable: true,
      document: { role: 'page_inventory', links: [] }
    })
  }
  for (const [index, block] of pdfLayout(layout).entries()) {
    const text =
      block.type === 'table'
        ? [block.caption, block.header?.join(' | '), ...block.rows.map((row) => row.join(' | '))].filter(Boolean).join('\n')
        : block.text
    if (!text?.trim()) continue
    const page = block.page ?? 1
    nodes.push({
      key: `block:${index}`,
      parent: 'document',
      kind: 'paragraph',
      text,
      location: { kind: 'page', page, precision: 'unit', validationStatus: 'verified' },
      issues: [],
      document:
        block.type === 'heading'
          ? { role: 'section_header', level: block.level, links: [] }
          : { role: block.type === 'paragraph' ? 'text' : block.type, links: [] }
    })
  }
  return nodes
}

/** pdf.js 在工作进程中用 @napi-rs/canvas 绘制（随 pdfjs-dist 安装） */
class CanvasFactory {
  create(width: number, height: number): { canvas: Canvas; context: SKRSContext2D } {
    const canvas = createCanvas(width, height)
    return { canvas, context: canvas.getContext('2d') }
  }
  reset(cc: { canvas: Canvas }, width: number, height: number): void {
    cc.canvas.width = width
    cc.canvas.height = height
  }
  destroy(cc: { canvas: Canvas }): void {
    cc.canvas.width = 0
    cc.canvas.height = 0
  }
}

/** 把 PDF 的一页绘制成 JPEG（长边约 maxSide 像素），供看图识别 */
export async function renderPdfPage(path: string, pageNo: number, maxSide = 1600): Promise<Uint8Array> {
  // pdf.js 只在它认定的 Node 环境里自动补齐这些画布类型；工作进程中手动补齐
  const g = globalThis as Record<string, unknown>
  g.Path2D ??= Path2D
  g.DOMMatrix ??= DOMMatrix
  g.ImageData ??= ImageData
  const pdfjs = await loadPdfJs()
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
  const task = pdfjs.getDocument({
    data: new Uint8Array(await readFile(path)),
    // 工作进程没有 FontFace：字形按路径绘制
    disableFontFace: true,
    CanvasFactory,
    cMapUrl: join(root, 'cmaps') + '/',
    cMapPacked: true,
    standardFontDataUrl: join(root, 'standard_fonts') + '/',
    // JBIG2 解码在 utilityProcess 中不会自动找到 wasm，缺失时页面会悄悄丢失文字。
    wasmUrl: join(root, 'wasm') + '/',
    BinaryDataFactory: PdfBinaryDataFactory,
    useWorkerFetch: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    verbosity: 0
  } as Parameters<PdfJs['getDocument']>[0])
  const doc = await task.promise
  try {
    const page = await doc.getPage(pageNo)
    const base = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: Math.min(4, maxSide / Math.max(base.width, base.height)) })
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height))
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    type RenderParams = Parameters<typeof page.render>[0]
    await page.render({ canvas, canvasContext: ctx, viewport } as unknown as RenderParams).promise
    return new Uint8Array(await canvas.encode('jpeg', 88))
  } finally {
    await task.destroy()
  }
}

export { parseHtml, parseEpub } from './documentFormats'
