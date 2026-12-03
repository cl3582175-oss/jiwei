import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseHTML } from 'linkedom'

vi.mock('../workspace/PdfReadingSurface', () => ({
  openPdfReadingSurface: () => {
    throw new Error('UNEXPECTED_PDF_READER')
  }
}))

let revealParsingSelection: typeof import('./ParsingEditor').revealParsingSelection, root: HTMLElement, cleanup: (() => void) | undefined
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="pane"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('MutationObserver', dom.window.MutationObserver)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  root = document.getElementById('pane')!
  root.scrollTop = 200
  dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
    const top = this.id === 'pane' ? 100 : 480
    return { x: 0, y: top, top, bottom: top + 100, left: 0, right: 100, height: 100, width: 100, toJSON: () => ({}) }
  }
  revealParsingSelection = (await import('./ParsingEditor')).revealParsingSelection
})
afterEach(() => {
  cleanup?.()
  cleanup = undefined
  vi.unstubAllGlobals()
})
const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve))

it('reveals an already mounted body once within its own pane and then leaves user scroll and typing alone', async () => {
  root.innerHTML = '<textarea id="body">selected text</textarea>'
  cleanup = revealParsingSelection(root, '#body')
  expect(root.scrollTop).toBe(580)
  root.scrollTop = 91
  root.querySelector('textarea')!.textContent = 'later typing'
  await settle()
  expect(root.scrollTop).toBe(91)
})

it('waits for the selected async body and retires the observer after it arrives', async () => {
  cleanup = revealParsingSelection(root, '#body')
  expect(root.scrollTop).toBe(200)
  root.innerHTML = '<textarea id="body">selected text</textarea>'
  await settle()
  expect(root.scrollTop).toBe(580)
  root.scrollTop = 14
  root.appendChild(document.createElement('p'))
  await settle()
  expect(root.scrollTop).toBe(14)
})

it('positions within the real health tab clip when an outer scroll clips the local pane top', () => {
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
  panel.appendChild(root)
  root.innerHTML = '<textarea id="body">selected text</textarea>'
  cleanup = revealParsingSelection(root, '#body')
  expect(root.scrollTop).toBe(480)
  expect(panel.scrollTop).toBeUndefined()
})

it('compensates only the parsing tab by the missing distance when the local pane has no scroll room', () => {
  const panel = document.createElement('div'),
    rect = (top: number) => ({ x: 0, y: top, top, bottom: top + 553, left: 0, right: 500, height: 553, width: 500, toJSON: () => ({}) })
  panel.setAttribute('data-health-panel', 'parsing')
  panel.scrollTop = 412
  panel.getBoundingClientRect = () => rect(234)
  document.body.appendChild(panel)
  panel.appendChild(root)
  Object.defineProperties(root, {
    scrollTop: { configurable: true, get: () => 0, set: () => {} },
    clientHeight: { value: 553 },
    scrollHeight: { value: 553 }
  })
  root.getBoundingClientRect = () => rect(118 + 412 - panel.scrollTop)
  root.innerHTML = '<textarea id="body">selected text</textarea>'
  const body = root.querySelector<HTMLElement>('#body')!
  body.getBoundingClientRect = () => rect(172 + 412 - panel.scrollTop)
  cleanup = revealParsingSelection(root, '#body')
  expect(root.scrollTop).toBe(0)
  expect(panel.scrollTop).toBe(350)
  expect(body.getBoundingClientRect().top).toBe(panel.getBoundingClientRect().top)
})

it.each(['wheel', 'pointerdown', 'keydown'])('honors a newer %s intent before the async body arrives', async (event) => {
  cleanup = revealParsingSelection(root, '#body')
  root.dispatchEvent(new window.Event(event))
  root.scrollTop = 19
  root.innerHTML = '<textarea id="body">late selected text</textarea>'
  await settle()
  expect(root.scrollTop).toBe(19)
})

it('cannot move a retired selection after source replacement or unmount', async () => {
  cleanup = revealParsingSelection(root, '#body')
  cleanup()
  root.innerHTML = '<textarea id="body">replacement source body</textarea>'
  await settle()
  expect(root.scrollTop).toBe(200)
})
