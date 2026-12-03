import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { parseHTML } from 'linkedom'
import type { DraftInfo, OverrideConflict, UnitMap } from '@shared/knowledgeHealth'
import type { SourceSpanRef } from '@shared/ragCore'
import { parsingZh } from './messages'

const ref = { vaultId: 'comparison', entityType: 'note' as const, entityId: 'original' }
function span(unitId: string, start: number, end: number, revisionId = 'target'): SourceSpanRef {
  return {
    rootRef: ref,
    sourceSnapshotHash: 'a'.repeat(64),
    revisionId,
    unitId,
    view: 'original',
    location: { kind: 'native', recordId: ref.entityId, blockId: unitId, revisionId, precision: 'exact', validationStatus: 'verified' },
    textRange: { start, end, rangeHash: 'b'.repeat(64) }
  }
}
const originalFrom = span('old-from', 0, 5, 'original'),
  originalTo = span('old-to', 30, 34, 'original'),
  targetFrom = span('new-from', 100, 105),
  targetTo = span('new-to', 200, 205),
  repeated = '前😀目标后'
function conflict(): OverrideConflict {
  return {
    constraintId: 'constraint',
    rebaseId: 'rebase',
    operationId: 'relation',
    version: 0,
    state: 'orphaned',
    reasonCode: 'STABLE_NATIVE_IDENTITY_MISSING',
    candidateRevisionId: 'target',
    originalAnchors: [originalFrom, originalTo],
    remapAnchors: [originalFrom, originalTo],
    candidateAnchors: [],
    originalTexts: [
      { span: originalFrom, text: '原始😀起点' },
      { span: originalTo, text: '原始终点' }
    ],
    originalPatch: {
      type: 'relation_edit',
      operationId: 'relation',
      baseRevisionId: 'original',
      anchor: originalFrom,
      beforeHash: 'c'.repeat(64),
      edit: {
        action: 'add',
        from: originalFrom,
        to: originalTo,
        relationType: 'requires_context',
        basis: '人工核对的两个原文端点',
        reason: 'HUMAN_REVIEW'
      }
    }
  }
}
function map(
  texts: UnitMap['texts'] = [
    { span: targetFrom, text: repeated },
    { span: targetTo, text: repeated }
  ]
): UnitMap {
  return {
    ref,
    revisionId: 'target',
    units: {
      items: [targetFrom, targetTo].map((native) => ({
        unitId: native.unitId,
        revisionId: 'target',
        kind: 'native_block',
        nativeRefs: [native],
        orderedSpans: [native],
        parent: null,
        children: [],
        relations: [],
        basis: 'structure',
        manualConstraintRefs: [],
        enabled: true
      })),
      nextCursor: null,
      total: { state: 'known', value: 2 }
    },
    projections: [],
    spans: [targetFrom, targetTo],
    texts,
    relations: []
  }
}
let root: Root, container: HTMLElement, client: QueryClient, record: OverrideConflict, unitMap: UnitMap
let Panel: typeof import('./OverrideConflictPanel').OverrideConflictPanel
let mutationCount: number
const i18n = createInstance()
beforeEach(async () => {
  record = conflict()
  unitMap = map()
  mutationCount = 0
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  Object.defineProperty(dom.window, 'jiweiEvents', { configurable: true, value: { on: () => () => {} } })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      knowledgeHealth: {
        overrideConflicts: async () => ({ ok: true, data: { items: [record], nextCursor: null, total: { state: 'known', value: 1 } } }),
        unitMap: async () => ({ ok: true, data: unitMap }),
        resolveOverrideConflict: async () => {
          mutationCount++
          throw new Error('COMPARING_POSITIONS_MUST_NOT_COMMIT')
        }
      }
    }
  })
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: { knowledgeHealth: { parsing: parsingZh } } } }, initAsync: false })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.getElementById('root')!
  root = createRoot(container)
  Panel = (await import('./OverrideConflictPanel')).OverrideConflictPanel
})
afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  vi.unstubAllGlobals()
})
async function render() {
  const draft: DraftInfo = {
    draftId: 'draft',
    ref,
    baseRevisionId: 'target',
    editSequence: 1,
    constraintIds: ['constraint'],
    affectedUnitIds: [],
    validity: 'conflicted',
    conflicts: [record],
    rebase: {
      rebaseId: 'rebase',
      version: 0,
      currentVersion: 0,
      state: 'conflicted',
      reasonCode: null,
      supersededConstraintIds: [],
      discardedConstraintIds: []
    }
  }
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(I18nextProvider, { i18n }, createElement(Panel, { source: ref, draft, onChanged: async () => {} }))
      )
    )
  )
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}
function comparison(slot: number) {
  const result = container.querySelector<HTMLElement>(`[data-testid="override-anchor-comparison"][data-slot="${slot}"]`)
  expect(result, `actual remap slot ${slot} must display its original and selected candidate together`).not.toBeNull()
  return result!
}
async function select(slot: number, index: number) {
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>(`#constraint-target-${slot - 1}`)!
    select.querySelector<HTMLOptionElement>(`option[value="${index}"]`)!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}
it('keeps both original relation endpoints visible without inventing a candidate before either position is selected', async () => {
  record.originalTexts!.reverse()
  await render()
  expect(container.textContent).toContain('人工核对的两个原文端点')
  expect(comparison(1).querySelector('[data-testid="override-original-text"]')?.textContent).toBe('原始😀起点')
  expect(comparison(2).querySelector('[data-testid="override-original-text"]')?.textContent).toBe('原始终点')
  for (const slot of [1, 2]) {
    expect(comparison(slot).querySelector('[data-testid="override-target-comparison"]')?.textContent).toContain('尚未选择候选位置')
    expect(comparison(slot).querySelector('[data-testid="override-target-text"]')).toBeNull()
  }
})
it('compares selected same-text candidates at their distinct actual ranges without committing the decision', async () => {
  await render()
  await select(1, 0)
  await select(2, 1)
  expect(comparison(1).querySelector('[data-testid="override-target-text"]')?.textContent).toBe(repeated)
  expect(comparison(2).querySelector('[data-testid="override-target-text"]')?.textContent).toBe(repeated)
  expect(comparison(1).querySelector('[data-testid="override-target-range"]')?.textContent).toBe('解析文本第 101–105 个字符')
  expect(comparison(2).querySelector('[data-testid="override-target-range"]')?.textContent).toBe('解析文本第 201–205 个字符')
  expect(comparison(1).querySelector('[data-testid="override-original-text"]')?.textContent).toBe('原始😀起点')
  expect(comparison(2).querySelector('[data-testid="override-original-text"]')?.textContent).toBe('原始终点')
  expect(mutationCount).toBe(0)
})
it('leaves unavailable original and non-text candidate bodies explicit instead of borrowing a neighbouring endpoint', async () => {
  record.originalTexts = [{ span: originalFrom, text: null }]
  unitMap = map([])
  await render()
  await select(2, 1)
  expect(comparison(1).querySelector('[data-testid="override-original-text"]')).toBeNull()
  expect(comparison(2).querySelector('[data-testid="override-original-text"]')).toBeNull()
  expect(comparison(2).querySelector('[data-testid="override-original-comparison"]')?.textContent).toContain('未提供此原位置的文本正文')
  expect(comparison(2).querySelector('[data-testid="override-target-comparison"]')?.textContent).toContain('此候选位置未提供文本正文')
  expect(comparison(2).querySelector('[data-testid="override-target-text"]')).toBeNull()
  expect(mutationCount).toBe(0)
})

async function renderRange(start: number, end: number) {
  const { OverrideAnchorComparison } = await import('./OverrideAnchorComparison')
  await act(async () =>
    root.render(
      createElement(OverrideAnchorComparison, {
        id: 'range-comparison',
        slot: 1,
        original: originalFrom,
        originalTexts: record.originalTexts,
        candidate: { span: targetFrom, text: repeated },
        selection: { start, end },
        positionLabels: { range: (from, to) => `解析文本第 ${from}–${to} 个字符`, unavailable: '未提供可读位置' },
        text: (key) => parsingZh[key as keyof typeof parsingZh]
      })
    )
  )
}
it('highlights the selected codepoint range inside the real candidate body without splitting an emoji', async () => {
  await renderRange(1, 3)
  expect(comparison(1).querySelector('[data-testid="override-selected-text"]')?.textContent).toBe('😀目')
  expect(comparison(1).querySelector('[data-testid="override-target-text"]')?.textContent).toBe('前😀目标后')
  expect(comparison(1).querySelector('[data-testid="override-target-range"]')?.textContent).toBe('解析文本第 102–103 个字符')
})
it.each([
  [0, 0],
  [2, 1],
  [-1, 2],
  [0, 6],
  [0, NaN],
  [0, 1.5]
])('shows an invalid comparison range (%s, %s) without a fabricated selected body or range', async (start, end) => {
  await renderRange(start, end)
  expect(comparison(1).querySelector('[data-testid="override-target-comparison"]')?.textContent).toContain('所选字符范围无效')
  expect(comparison(1).querySelector('[data-testid="override-target-text"]')).toBeNull()
  expect(comparison(1).querySelector('[data-testid="override-target-range"]')).toBeNull()
})
