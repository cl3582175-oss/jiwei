import * as pdfjs from 'pdfjs-dist'
import { EventBus, PDFLinkService, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import 'pdfjs-dist/web/pdf_viewer.css'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
/** Shared document/render lifecycle; all navigation/selection owners remain explicit callers. */
export function openPdfReadingSurface(
  container: HTMLDivElement,
  url: string,
  callbacks: { ready(): void; page(page: number): void; pages(count: number): void; error(): void },
  range = false
) {
  let destroyed = false,
    task: ReturnType<typeof pdfjs.getDocument> | null = null
  const eventBus = new EventBus(),
    linkService = new PDFLinkService({ eventBus }),
    viewer = new PDFViewer({ container, eventBus, linkService, textLayerMode: 1, removePageBorders: true })
  linkService.setViewer(viewer)
  eventBus.on('pagesinit', () => {
    if (destroyed) return
    viewer.currentScaleValue = 'page-width'
    callbacks.ready()
  })
  eventBus.on('pagechanging', (e: { pageNumber: number }) => {
    if (!destroyed) callbacks.page(e.pageNumber)
  })
  void (async () => {
    try {
      const input = range
        ? { url, rangeChunkSize: 1024 * 1024, disableAutoFetch: true, disableStream: true }
        : { data: new Uint8Array(await (await fetch(url)).arrayBuffer()) }
      if (destroyed) return
      task = pdfjs.getDocument({ ...input, wasmUrl: 'jiwei://pdfjs/wasm/', useWorkerFetch: false })
      const doc = await task.promise
      if (destroyed) return void task.destroy()
      viewer.setDocument(doc)
      linkService.setDocument(doc)
      callbacks.pages(doc.numPages)
    } catch {
      if (!destroyed) callbacks.error()
    }
  })()
  const observer = new ResizeObserver(() => {
    if (viewer.pdfDocument) viewer.currentScaleValue = viewer.currentScaleValue || 'page-width'
  })
  observer.observe(container)
  return {
    viewer,
    close() {
      destroyed = true
      observer.disconnect()
      void task?.destroy()
      viewer.cleanup()
    }
  }
}

export { RenderingStates } from 'pdfjs-dist/web/pdf_viewer.mjs'
export type { PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
