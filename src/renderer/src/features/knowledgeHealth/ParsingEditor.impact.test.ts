import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseHTML } from 'linkedom'
import type { ChangePreview } from '@shared/knowledgeHealth'
import { knowledgeHealthEn, knowledgeHealthZh } from './messages'

vi.mock('../workspace/PdfReadingSurface', () => ({
  openPdfReadingSurface: () => {
    throw new Error('UNEXPECTED_PDF_READER')
  }
}))

let Impact: typeof import('./ParsingEditor').ParsingPreviewImpact
beforeEach(async () => {
  const dom = parseHTML('<html><body></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('React', React)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  Impact = (await import('./ParsingEditor')).ParsingPreviewImpact
})
afterEach(() => vi.unstubAllGlobals())

function preview(): Pick<ChangePreview, 'patches' | 'logicalChanges' | 'projectionChanges' | 'impact'> {
  return {
    patches: [],
    logicalChanges: [],
    projectionChanges: { state: 'unavailable', count: { state: 'unknown', value: null, reasonCode: 'NOT_RUN' }, reasonCode: 'NOT_RUN' },
    impact: {
      sourceRefs: [],
      semanticUnitIds: [],
      projectionIds: [],
      indexIds: [],
      evidenceBundleIds: [],
      caseIds: [],
      caseCount: { state: 'unavailable', value: null, reasonCode: 'EVALUATION_CASES_UNAVAILABLE' },
      citationCount: { state: 'unknown', value: null, reasonCode: 'CITATION_CAPTURE_INCOMPLETE' },
      observedCitationCount: 3,
      unencodedSpans: [],
      overrideConflicts: []
    }
  }
}
function render(value: ReturnType<typeof preview>, language = 'en') {
  const markup = renderToStaticMarkup(
      createElement(Impact, { preview: value, m: (language === 'zh-CN' ? knowledgeHealthZh : knowledgeHealthEn).parsingEditor })
    ),
    dom = parseHTML('<html><body>' + markup + '</body></html>')
  return {
    text: dom.document.body.textContent,
    count(label: string) {
      const term = Array.from(dom.document.querySelectorAll('dt')).find((item) => item.textContent === label)
      expect(term, label).toBeDefined()
      return term?.nextElementSibling?.textContent
    }
  }
}

it.each([
  {
    language: 'zh-CN',
    registered: '已登记引用',
    total: '历史引用总数',
    cases: '关联题',
    unknown: '未知',
    unavailable: '暂不可统计',
    help: /不表示已发送或被最终引用/
  },
  {
    language: 'en',
    registered: 'Registered citations',
    total: 'Historical citation total',
    cases: 'Associated cases',
    unknown: 'Unknown',
    unavailable: 'Unavailable',
    help: /do not establish sending or final citation use/
  }
])('shows observed registrations separately from an unknown historical total in $language', (labels) => {
  const view = render(preview(), labels.language)
  expect(view.count(labels.registered)).toBe('3')
  expect(view.count(labels.total)).toBe(labels.unknown)
  expect(view.count(labels.cases)).toBe(labels.unavailable)
  expect(view.text).toMatch(labels.help)
})

it('does not invent zero measurements for older frozen previews missing collection metadata', () => {
  const old = preview()
  delete old.impact.observedCitationCount
  delete old.impact.caseCount
  const view = render(old)
  expect(view.count('Registered citations')).toBe('Not collected')
  expect(view.count('Associated cases')).toBe('Not collected')
  expect(view.count('Historical citation total')).toBe('Unknown')
})

it('retains observed zero registrations and a known zero associated-case count when Main measured them', () => {
  const measured = preview()
  measured.impact.observedCitationCount = 0
  measured.impact.caseCount = { state: 'known', value: 0 }
  const view = render(measured)
  expect(view.count('Registered citations')).toBe('0')
  expect(view.count('Associated cases')).toBe('0')
  expect(view.count('Historical citation total')).toBe('Unknown')
})
