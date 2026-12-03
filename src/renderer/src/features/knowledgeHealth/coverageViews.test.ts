import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { CoverageMatrixSchema, ResourceWaterfallSchema, type CoverageMatrixView } from '@shared/knowledgeCoverage'
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  unknown = { state: 'unknown' as const, value: null, reasonCode: 'NOT_COLLECTED' },
  ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
  witness = {
    evidenceRef: { type: 'evidence', evidenceId: id(4), contentHash: 'b'.repeat(64) },
    rootRef: ref,
    versionId: id(2),
    unitId: id(3),
    textView: 'plain_text',
    textRange: { start: 0, end: 12 },
    originalTextHash: 'c'.repeat(64),
    nativeRefs: []
  }
const matrix = () =>
  CoverageMatrixSchema.parse({
    state: 'available',
    vaultId: 'vault',
    runId: id(1),
    queryPlanId: id(2),
    scopeHash: 'a'.repeat(64),
    cells: [
      {
        key: '1'.repeat(64),
        facetId: id(3),
        objectKey: '4'.repeat(64),
        objectLabel: 'AAA-1',
        objectBasis: 'explicit_identifier',
        field: '响应时间',
        fieldState: 'literal_witness',
        reading: 'read',
        readingBasis: 'accepted_transport_ranges',
        lookup: 'hit',
        lookupBasis: 'recorded_facet_queries',
        witnesses: [witness],
        sourceAbsence: 'unverified',
        reasonCodes: ['BOUNDED_RANGES_NOT_SOURCE_ABSENCE']
      },
      {
        key: '2'.repeat(64),
        facetId: id(5),
        objectKey: '5'.repeat(64),
        objectLabel: 'BBB-2',
        objectBasis: 'explicit_identifier',
        field: '响应时间',
        fieldState: 'not_supplied',
        reading: 'unread',
        readingBasis: 'accepted_transport_ranges',
        lookup: 'not_hit',
        lookupBasis: 'recorded_facet_queries',
        witnesses: [],
        sourceAbsence: 'unverified',
        reasonCodes: ['FIELD_VALUE_NOT_SUPPLIED_IN_ACCEPTED_RANGES']
      },
      {
        key: '3'.repeat(64),
        facetId: id(6),
        objectKey: '6'.repeat(64),
        objectLabel: '<script>CCC-3</script>',
        objectBasis: 'explicit_identifier',
        field: '保修期限',
        fieldState: 'unknown',
        reading: 'not_ready',
        readingBasis: 'accepted_transport_ranges',
        lookup: 'not_searched',
        lookupBasis: 'recorded_facet_queries',
        witnesses: [],
        sourceAbsence: 'unverified',
        reasonCodes: ['ACCEPTED_FIELD_RANGES_NOT_RETAINED']
      }
    ],
    total: { state: 'known', value: 4 },
    nextCursor: 'actual-matrix-cursor',
    sources: [{ ref, title: '<script>Source literal</script>', reading: 'read', lookup: 'hit' }],
    sourceTotal: { state: 'known', value: 1 },
    sourceCompleteness: 'partial',
    answerSupport: 'unverified',
    sourceAbsence: 'unverified',
    reasonCodes: ['BOUNDED_EVIDENCE_NOT_ANSWER_ACCURACY']
  })
const waterfall = () =>
  ResourceWaterfallSchema.parse({
    state: 'available',
    vaultId: 'vault',
    runId: id(1),
    total: { state: 'known', value: 4 },
    nextCursor: 'actual-resource-cursor',
    elapsedMs: unknown,
    cost: unknown,
    cpu: unknown,
    memoryBytes: unknown,
    reasonCodes: ['NO_UNIFIED_START_TIMES'],
    rows: [
      ...[1, 2].map((sequence) => ({
        key: String(sequence).repeat(64),
        kind: 'retrieval',
        ownerRef: id(2),
        sequence,
        stage: 'channel',
        status: 'completed',
        durationMs: { state: 'known', value: 12, unit: 'ms' },
        timingBasis: 'shared_lexical_batch',
        startMs: unknown,
        inputCount: { state: 'unknown', reasonCode: 'NOT_COLLECTED' },
        inputBasis: 'not_collected',
        tokenLedger: [],
        actualUsage: unknown,
        cost: unknown,
        reasonCodes: ['OBSERVATIONS_NOT_ADDITIVE']
      })),
      {
        key: '3'.repeat(64),
        kind: 'context',
        ownerRef: id(3),
        sequence: 0,
        stage: 'context',
        status: 'within',
        durationMs: unknown,
        timingBasis: 'not_collected',
        startMs: unknown,
        inputCount: { state: 'estimated', upperBound: 321, method: 'recorded-bound', calibrationHash: 'd'.repeat(64) },
        inputBasis: 'serialized_input_count',
        tokenLedger: [{ component: 'evidence', measurement: { state: 'exact', tokens: 0, tokenizerId: 'actual-count', version: '1' } }],
        actualUsage: unknown,
        cost: unknown,
        reasonCodes: ['INPUT_COUNTS_ARE_NOT_PROVIDER_USAGE']
      }
    ]
  })
let container: HTMLElement, root: Root
let CoverageMatrix: (typeof import('./CoverageMatrix'))['CoverageMatrix'],
  ResourceWaterfall: (typeof import('./ResourceWaterfall'))['ResourceWaterfall']
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  Object.defineProperty(dom.window.HTMLInputElement.prototype, 'checked', {
    configurable: true,
    get() {
      return this.hasAttribute('checked')
    },
    set(value: boolean) {
      if (value) this.setAttribute('checked', '')
      else this.removeAttribute('checked')
    }
  })
  CoverageMatrix = (await import('./CoverageMatrix')).CoverageMatrix
  ResourceWaterfall = (await import('./ResourceWaterfall')).ResourceWaterfall
  container = dom.document.getElementById('root') as unknown as HTMLElement
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
const click = (selector: string) =>
  act(async () => {
    container.querySelector(selector)!.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
const selectSource = () =>
  act(async () => {
    const input = container.querySelector('input') as HTMLInputElement
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'checked')!.set!.call(input, true)
    input.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
it('renders object-by-field facts with independent reading/lookup axes and inert user/source labels', async () => {
  await act(async () => root.render(createElement(CoverageMatrix, { view: matrix() })))
  expect(container.querySelectorAll('[data-testid="coverage-cell"]')).toHaveLength(3)
  expect(container.textContent).toContain('Literal field evidence')
  expect(container.textContent).toContain('Unread (no accepted ranges)')
  expect(container.textContent).toContain('Bounded lookup did not hit')
  expect(container.textContent).toContain('Not ready')
  expect(container.textContent).toContain('Lookup not performed')
  expect(container.textContent).toContain('Cell not shown on this page')
  expect(container.textContent).toContain('neither source absence nor answer accuracy')
  expect(container.textContent).toContain('<script>CCC-3</script>')
  expect(container.querySelector('script')).toBeNull()
})
it('forwards actual witness references and the opaque cursor to parent owners without starting a query', async () => {
  const onSupplement = vi.fn(),
    onWitness = vi.fn(),
    onNext = vi.fn()
  await act(async () => root.render(createElement(CoverageMatrix, { view: matrix(), onSupplement, onWitness, onNext })))
  await click('[data-testid="coverage-witness"]')
  await click('[data-testid="coverage-next"]')
  expect(onWitness).toHaveBeenCalledExactlyOnceWith({ cellKey: matrix().cells[0].key, witness })
  expect(onNext).toHaveBeenCalledExactlyOnceWith('actual-matrix-cursor')
  expect(onSupplement).not.toHaveBeenCalled()
  expect((container.querySelector('[data-testid="coverage-supplement"]') as HTMLButtonElement).disabled).toBe(true)
})
it('passes only a deliberately selected current source subset and exact cell key to the existing supplement owner', async () => {
  const onSupplement = vi.fn(),
    data = matrix()
  await act(async () => root.render(createElement(CoverageMatrix, { view: data, onSupplement })))
  await selectSource()
  expect((container.querySelector('[data-testid="coverage-supplement"]') as HTMLButtonElement).disabled).toBe(false)
  await click('[data-testid="coverage-supplement"]')
  expect(onSupplement).toHaveBeenCalledExactlyOnceWith({ cellKey: data.cells[0].key, sourceRefs: [ref] })
  expect(container.textContent).toContain('preview and confirmation are required')
})
it('does not retain a previous run source selection or actions when current authority changes', async () => {
  const data = matrix(),
    onSupplement = vi.fn()
  await act(async () => root.render(createElement(CoverageMatrix, { view: data, onSupplement })))
  await selectSource()
  expect((container.querySelector('[data-testid="coverage-supplement"]') as HTMLButtonElement).disabled).toBe(false)
  const restricted: CoverageMatrixView = CoverageMatrixSchema.parse({
    ...data,
    state: 'restricted',
    queryPlanId: null,
    scopeHash: null,
    cells: [],
    sources: [],
    total: unknown,
    sourceTotal: unknown,
    nextCursor: null
  })
  await act(async () => root.render(createElement(CoverageMatrix, { view: restricted, onSupplement })))
  expect(container.querySelector('[data-testid="coverage-matrix-table"]')).toBeNull()
  expect(container.querySelector('[data-testid="coverage-source-picker"]')).toBeNull()
  expect(container.querySelector('[data-testid="coverage-supplement"]')).toBeNull()
  expect(container.textContent).not.toMatch(/AAA-1|Source literal/)
  await act(async () => root.render(createElement(CoverageMatrix, { view: { ...data, runId: id(30) }, onSupplement })))
  expect((container.querySelector('[data-testid="coverage-supplement"]') as HTMLButtonElement).disabled).toBe(true)
})
it('shows independently recorded shared durations and preserves exact zero, estimated and unknown input measurements without inventing totals', async () => {
  await act(async () => root.render(createElement(ResourceWaterfall, { view: waterfall() })))
  expect([...container.querySelectorAll('[data-testid="resource-duration"]')].map((element) => element.textContent)).toEqual([
    '12',
    '12',
    'Unknown'
  ])
  expect(container.textContent).toContain('Shared lexical batch duration')
  expect(container.textContent).toContain('≤ 321 · Estimated upper bound')
  expect(container.textContent).toContain('0 · Exact count')
  expect(container.querySelector('[data-testid="resource-unknown-totals"]')!.textContent).toContain('Cost (not a bill)Unknown')
  expect(container.querySelector('[data-testid="resource-unknown-totals"]')!.textContent).not.toContain('24')
  expect(container.textContent).toContain('Input counts are not provider usage')
})
it('forwards resource pagination and clears stale resource observations on expiry', async () => {
  const data = waterfall(),
    onNext = vi.fn()
  await act(async () => root.render(createElement(ResourceWaterfall, { view: data, onNext })))
  await click('[data-testid="resource-next"]')
  expect(onNext).toHaveBeenCalledExactlyOnceWith('actual-resource-cursor')
  await act(async () =>
    root.render(
      createElement(ResourceWaterfall, { view: { ...data, state: 'expired', rows: [], total: unknown, nextCursor: null }, onNext })
    )
  )
  expect(container.querySelector('[data-testid="resource-waterfall-table"]')).toBeNull()
  expect(container.querySelector('[data-testid="resource-next"]')).toBeNull()
  expect(container.textContent).not.toContain('321')
})
