import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openSourceAt, useApp } from './app'

const get = vi.fn()
const getSegment = vi.fn()
beforeEach(() => {
  get.mockReset()
  getSegment.mockReset()
  vi.stubGlobal('window', { jiwei: { sources: { get }, segments: { get: getSegment } } })
  useApp.setState({ view: 'notes', noteId: 'note', sourceId: null, sourceReturn: null, browserOpen: false, highlight: null })
})
afterEach(() => vi.unstubAllGlobals())

it('keeps the latest source click when an earlier source lookup finishes late', async () => {
  let resolve!: (value: unknown) => void
  get.mockReturnValueOnce(new Promise((done) => (resolve = done))).mockResolvedValueOnce({ kind: 'pdf' })
  openSourceAt('old-source', new URLSearchParams('page=1'))
  openSourceAt('new-source', new URLSearchParams('page=5'))
  await vi.waitFor(() => expect(useApp.getState().sourceId).toBe('new-source'))
  resolve({ kind: 'pdf' })
  await Promise.resolve()
  await Promise.resolve()
  expect(useApp.getState()).toMatchObject({ sourceId: 'new-source', highlight: { sourceId: 'new-source', locator: 'page=5' } })
})

it('does not reopen a source after the reader was closed while its lookup was pending', async () => {
  let resolve!: (value: unknown) => void
  get.mockReturnValueOnce(new Promise((done) => (resolve = done)))
  openSourceAt('late-source', new URLSearchParams('page=3'))
  useApp.getState().openSource(null)
  resolve({ kind: 'pdf' })
  await Promise.resolve()
  await Promise.resolve()
  expect(useApp.getState().sourceId).toBeNull()
})

it('keeps legacy zero/fractional seconds and quote/segment selectors on the source navigation path', async () => {
  get.mockResolvedValue({ kind: 'audio' })
  getSegment.mockResolvedValue('legacy-segment')
  openSourceAt('audio', new URLSearchParams('t=0,1.25&seg=legacy-segment&quote=legacy'))
  await vi.waitFor(() => expect(useApp.getState().sourceId).toBe('audio'))
  await vi.waitFor(() => expect(useApp.getState().highlight?.id).toBe('legacy-segment'))
  expect(useApp.getState().highlight).toMatchObject({
    sourceId: 'audio',
    id: 'legacy-segment',
    locator: 't=0,1.25',
    selector: { t: [0, 1.25], quote: 'legacy' }
  })
})

it('does not strip an unattested canonical target into a legacy page highlight', async () => {
  get.mockResolvedValue({ kind: 'pdf' })
  const target = {
    kind: 'page',
    page: 4,
    revisionId: '01900000-0000-7000-8000-000000000001',
    precision: 'exact',
    validationStatus: 'verified'
  }
  openSourceAt('pdf', new URLSearchParams({ target: JSON.stringify(target), page: '2' }))
  await vi.waitFor(() => expect(useApp.getState().sourceId).toBe('pdf'))
  expect(useApp.getState().highlight).toBeNull()
})
