import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, createElement, useCallback, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs } from '@shared/knowledgeHealth'
import { healthLocation } from './location'
import { useOverviewScroll } from './overviewScroll'

let root: Root
let container: HTMLElement
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'generated', active: true }] },
      knowledgeHealth: { getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }) }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  healthLocation.invalidateSession()
  vi.unstubAllGlobals()
})
function Child({ element, ready, identity }: { element: HTMLDivElement | null; ready: boolean; identity: string }) {
  useOverviewScroll(element, identity, ready)
  return null
}
/** Actual React child-before-parent commit ordering, with synthetic geometry only.
 * The original native Overview test independently proves real layout/source/note behavior. */
function Owner({ ready, identity }: { ready: boolean; identity: string }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const attached = useCallback((node: HTMLDivElement | null) => {
    if (node) {
      node.scrollTop = 0
      Object.defineProperties(node, { scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 500 } })
    }
    setElement(node)
  }, [])
  return createElement('div', { ref: attached }, createElement(Child, { element, ready, identity }))
}
const render = (ready: boolean, identity = healthLocation.scrollKey()) =>
  act(async () => root.render(createElement(Owner, { ready, identity })))
const panel = () => container.firstElementChild as HTMLDivElement
const dispatch = (element: HTMLElement, name: string) => element.dispatchEvent(new window.Event(name))

it('restores a cached returning list after its parent DOM node attaches, and captures scroll without a later key/readiness change', async () => {
  const key = healthLocation.scrollKey()
  healthLocation.captureScroll(key, 830)
  await render(true)
  expect(panel().scrollTop).toBe(830)
  panel().scrollTop = 910
  dispatch(panel(), 'scroll')
  expect(healthLocation.getSnapshot().session.scroll).toEqual({ key, top: 910 })
  const detached = panel()
  await act(async () => root.render(null))
  detached.scrollTop = 0
  dispatch(detached, 'scroll')
  expect(healthLocation.getSnapshot().session.scroll?.top).toBe(910)
  await render(true)
  expect(panel().scrollTop).toBe(910)
})
it('waits for compatible content and preserves a newer user scroll before data readiness', async () => {
  healthLocation.captureScroll(healthLocation.scrollKey(), 830)
  await render(false)
  dispatch(panel(), 'scroll')
  expect(healthLocation.getSnapshot().session.scroll?.top).toBe(830)
  await render(true)
  expect(panel().scrollTop).toBe(830)
  await act(async () => root.render(null))
  await render(false)
  dispatch(panel(), 'wheel')
  panel().scrollTop = 120
  dispatch(panel(), 'scroll')
  await render(true)
  expect(panel().scrollTop).toBe(120)
  expect(healthLocation.getSnapshot().session.scroll?.top).toBe(120)
})
it('rebinds the same live DOM owner to a new list identity and removes old attachment listeners', async () => {
  healthLocation.captureScroll(healthLocation.scrollKey(), 830)
  await render(true)
  healthLocation.updateSession({ sourceCursors: [undefined, 'next'] })
  const key = healthLocation.scrollKey()
  await render(false, key)
  expect(panel().scrollTop).toBe(0)
  dispatch(panel(), 'scroll')
  expect(healthLocation.getSnapshot().session.scroll).toBeNull()
  await render(true, key)
  expect(healthLocation.getSnapshot().session.scroll).toEqual({ key, top: 0 })
  panel().scrollTop = 200
  dispatch(panel(), 'scroll')
  expect(healthLocation.getSnapshot().session.scroll).toEqual({ key, top: 200 })
})
