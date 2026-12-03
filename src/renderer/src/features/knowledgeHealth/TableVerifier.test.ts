import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceIR, SourceSpanRef } from '@shared/ragCore'
import { createParsingDraft } from './parsingDraft'
import { knowledgeHealthZh } from './messages'

type TablePatch = Extract<HealthPatch, { type: 'table_correct' }>
const ref = { vaultId: 'table-form', entityType: 'source' as const, entityId: 'workbook' },
  revisionId = 'revision',
  anchor: SourceSpanRef = {
    rootRef: ref,
    sourceSnapshotHash: 'a'.repeat(64),
    revisionId,
    unitId: 'cell-A1',
    view: 'original',
    location: {
      kind: 'sheet',
      sheetId: '1',
      sheetName: 'Values',
      region: 'A1',
      rowStart: 1,
      rowEnd: 1,
      columnStart: 1,
      columnEnd: 1,
      revisionId,
      precision: 'exact',
      validationStatus: 'verified'
    }
  },
  node: SourceIR['nodes'][number] = {
    id: anchor.unitId,
    parentId: null,
    order: 0,
    kind: 'cell',
    nativeRefs: [anchor],
    text: '13',
    cell: { address: 'A1', cachedValue: 13, formula: null, display: '13', declaredUnit: null, mergeRange: null }
  },
  ir: SourceIR = {
    rootRef: ref,
    snapshotHash: anchor.sourceSnapshotHash,
    parserProfileId: 'parser',
    artifactHash: 'c'.repeat(64),
    formatFamily: 'table',
    capabilities: {
      parse: { status: 'supported' },
      preview: { status: 'supported' },
      locate: { status: 'supported' },
      edit: { status: 'supported' }
    },
    nodes: [node],
    sourceMaps: [],
    contentInventory: {
      unit: 'cell',
      expected: { state: 'known', value: [anchor] },
      basis: 'ENGINEERING_COMPONENT_INPUT',
      represented: { spans: [anchor] },
      lexicalIndexed: { spans: [] },
      vectorIndexed: { spans: [] },
      explicitlyExcluded: { spans: [] },
      unavailable: { spans: [] },
      unknown: { spans: [] }
    },
    issues: []
  }
function patch(humanValue: TablePatch['humanValue']): TablePatch {
  return {
    type: 'table_correct',
    operationId: 'cell-correction',
    baseRevisionId: revisionId,
    anchor,
    beforeHash: 'b'.repeat(64),
    sheetId: '1',
    region: 'A1',
    cellRefs: [anchor],
    field: 'cached_value',
    machineValue: 13,
    humanValue,
    reason: 'HUMAN_VERIFIED_VALUE'
  }
}
let root: Root, container: HTMLElement, TableVerifier: typeof import('./TableVerifier').TableVerifier
let props: ComponentProps<typeof TableVerifier>
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  const unavailable = async (): Promise<never> => {
    throw new Error('UNEXPECTED_BRIDGE_CALL')
  }
  props = {
    ir,
    node,
    units: [],
    anchor: { span: anchor, beforeHash: 'b'.repeat(64), text: '13' },
    patches: [],
    owner: createParsingDraft(ref, revisionId, null, {
      loadDraft: unavailable,
      saveDraft: unavailable,
      editDraft: unavailable,
      discardDraft: unavailable,
      previewChange: unavailable,
      confirmChange: unavailable
    }),
    disabled: false,
    m: knowledgeHealthZh.parsingEditor
  }
  TableVerifier = (await import('./TableVerifier')).TableVerifier
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})
async function render(patches: HealthPatch[]) {
  // Linkedom's initial textarea default value settles on its next commit.
  // Native browser coverage separately exercises the real input events.
  for (let commit = 0; commit < 2; commit++) await act(async () => root.render(createElement(TableVerifier, { ...props, patches })))
}
const kind = () => container.querySelector<HTMLSelectElement>('#health-table-type')!.value
const input = () => container.querySelector<HTMLTextAreaElement | HTMLSelectElement>('#health-table-human-value')

it.each([
  { human: 27, kind: 'number', raw: '27' },
  { human: false, kind: 'boolean', raw: 'false' },
  { human: '001', kind: 'string', raw: '001' },
  { human: null, kind: 'null', raw: undefined }
] as const)('restores both the value type and raw input through same-cell undo/redo for $kind corrections', async (example) => {
  const correction = patch(example.human)
  await render([correction])
  expect(kind()).toBe(example.kind)
  expect(input()?.value).toBe(example.raw)
  await render([])
  expect(kind()).toBe('number')
  expect(input()?.value).toBe('13')
  await render([correction])
  expect(kind()).toBe(example.kind)
  expect(input()?.value).toBe(example.raw)
})

it('keeps the same field form mounted when only unrelated draft work or an equivalent notification changes', async () => {
  const correction = patch(27),
    unrelated: HealthPatch = {
      type: 'aux_edit',
      operationId: 'other-field',
      baseRevisionId: revisionId,
      anchor,
      beforeHash: correction.beforeHash,
      unitRef: anchor,
      field: 'label',
      value: 'independent annotation',
      origin: 'human',
      reason: 'HUMAN_REVIEW'
    }
  await render([correction])
  const mounted = input()
  await render([JSON.parse(JSON.stringify(correction)) as TablePatch, unrelated])
  expect(input()).toBe(mounted)
  expect(kind()).toBe('number')
  expect(input()?.value).toBe('27')
  await render([correction])
  expect(input()).toBe(mounted)
})

it('retains unapplied form input through a same-owner reader remount and clears it when that owner is invalidated', async () => {
  const correction = patch(true)
  await render([correction])
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>('#health-table-type')!
    select.querySelector<HTMLOptionElement>('option[value="number"]')!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  expect(kind()).toBe('number')
  expect(input()?.value).toBe('')
  await act(async () => root.render(null))
  await render([correction])
  expect(kind()).toBe('number')
  expect(input()?.value).toBe('')
  props.owner.invalidate()
  await act(async () => root.render(null))
  await render([correction])
  expect(kind()).toBe('boolean')
  expect(input()?.value).toBe('true')
})
