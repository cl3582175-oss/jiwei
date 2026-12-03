import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import type { DatasetDetail, DatasetImportPreview } from '@shared/knowledgeHealth'

const fixture = vi.hoisted(() => ({
  snapshot: {
    vaultId: 'vault',
    authorityGeneration: 0,
    prefs: { restore: { type: 'list' } },
    session: { scope: { type: 'current' }, datasetFormDrafts: {} }
  },
  listeners: new Set<() => void>(),
  events: new Map<string, Set<() => void>>(),
  list: vi.fn(),
  detail: vi.fn(),
  import: vi.fn(),
  save: vi.fn(),
  confirm: vi.fn(),
  freeze: vi.fn(),
  clone: vi.fn()
}))
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))
vi.mock('./location', () => ({
  healthLocation: {
    getSnapshot: () => fixture.snapshot,
    subscribe: (listener: () => void) => {
      fixture.listeners.add(listener)
      return () => fixture.listeners.delete(listener)
    },
    updateSession: (patch: object) => {
      fixture.snapshot = { ...fixture.snapshot, session: { ...fixture.snapshot.session, ...patch } }
      fixture.listeners.forEach((listener) => listener())
    }
  }
}))
// These dataset paths render the real tab/editor without a selected gate index.
// App navigation is not supplied here; fail if this local fixture reaches it
// rather than mounting the global store against its deliberately local owner.
vi.mock('@/store/app', () => {
  const unexpected = (): never => {
    throw new Error('UNEXPECTED_APP_NAVIGATION')
  }
  return { useApp: Object.assign(unexpected, { getState: unexpected }) }
})
vi.mock('@/lib/settingsTransition', () => ({
  settingsTransition: {
    register: () => () => {},
    request: async (_key: string, commit: (current: () => boolean) => unknown) => {
      await commit(() => true)
      return true
    }
  }
}))
const id = '00000000-0000-7000-8000-000000000001'
const detail: DatasetDetail = {
  datasetId: id,
  versionId: id,
  version: 1,
  name: 'Dataset',
  state: 'draft',
  caseCount: 1,
  contentHash: 'a'.repeat(64),
  annotationProvenance: 'user_draft',
  latestVersion: 1,
  frozenAt: null,
  confirmation: null,
  metricDefinitionVersions: ['1'],
  versions: [{ versionId: id, version: 1, state: 'draft' }],
  cases: {
    items: [
      {
        caseId: id,
        availability: 'available',
        reasonCode: null,
        value: {
          id,
          question: 'PRIVATE_CASE_BODY',
          scenario: 'scenario',
          format: 'text',
          scope: null,
          expectedEvidence: [],
          expectedAnswer: 'Expected',
          mustPass: true,
          authorRef: null,
          annotationStatus: 'user_draft',
          requiresEvidence: false,
          pendingEvidence: [],
          rubric: { version: '1', criteria: [{ id, description: 'Required', required: true, weight: 1 }] }
        }
      }
    ],
    nextCursor: null,
    total: { state: 'known', value: 1, unit: 'case' }
  }
}
let domRoot: Root, container: HTMLElement, EvaluationTab: typeof import('./EvaluationTab').EvaluationTab
beforeEach(async () => {
  fixture.snapshot = {
    vaultId: 'vault',
    authorityGeneration: 0,
    prefs: { restore: { type: 'list' } },
    session: { scope: { type: 'current' }, datasetFormDrafts: {} }
  }
  fixture.events.clear()
  fixture.listeners.clear()
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement)
  vi.stubGlobal('getComputedStyle', () => ({ display: 'block', animationName: 'none', getPropertyValue: () => '' }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      knowledgeHealth: {
        listDatasets: fixture.list,
        datasetDetail: fixture.detail,
        importDataset: fixture.import,
        saveDataset: fixture.save,
        confirmDataset: fixture.confirm,
        freezeDataset: fixture.freeze,
        cloneDataset: fixture.clone
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (name: string, listener: () => void) => {
        const group = fixture.events.get(name) ?? new Set()
        group.add(listener)
        fixture.events.set(name, group)
        return () => group.delete(listener)
      }
    }
  })
  fixture.list.mockResolvedValue({
    ok: true,
    data: { items: [detail], nextCursor: null, total: { state: 'known', value: 1, unit: 'dataset' } }
  })
  fixture.detail.mockResolvedValue({ ok: true, data: detail })
  container = document.getElementById('root')!
  domRoot = createRoot(container)
})
afterEach(async () => {
  try {
    await act(async () => domRoot.unmount())
    for (const write of [fixture.save, fixture.confirm, fixture.freeze, fixture.clone]) expect(write).not.toHaveBeenCalled()
  } finally {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  }
})
async function render() {
  const api = await import('./EvaluationTab')
  expect(api?.EvaluationTab, 'evaluation tab must expose real dataset operations').toBeTypeOf('function')
  EvaluationTab = api!.EvaluationTab
  await act(async () => domRoot.render(createElement(EvaluationTab)))
}
async function click(selector: string) {
  await act(async () => container.querySelector(selector)!.dispatchEvent(new window.Event('click', { bubbles: true })))
}
const inputs = () => [...container.querySelectorAll('input,textarea')].map((element) => (element as HTMLInputElement).value).join('\n')
it('opens an actual stored version through the all-cases editing request rather than a truncated page', async () => {
  await render()
  await click('[data-testid="dataset-open"]')
  expect(fixture.detail).toHaveBeenCalledWith(expect.objectContaining({ vaultId: 'vault', datasetId: id, purpose: 'edit' }))
  expect(inputs()).toContain('PRIVATE_CASE_BODY')
})
it('shows a native import preview without saving or confirming it automatically', async () => {
  const preview: DatasetImportPreview = {
    state: 'preview',
    importId: id,
    name: 'Imported pending cases',
    cases: [detail.cases.items[0].value!],
    issues: [],
    contentHash: 'b'.repeat(64)
  }
  fixture.import.mockResolvedValue({ ok: true, data: preview })
  await render()
  await click('[data-testid="dataset-import-json"]')
  expect(fixture.import).toHaveBeenCalledWith({ vaultId: 'vault', format: 'json' })
  expect(inputs()).toContain('PRIVATE_CASE_BODY')
  expect(fixture.snapshot.session.datasetFormDrafts).toMatchObject({
    [id]: { name: 'Imported pending cases', retained: false, cases: [{ value: { id, question: 'PRIVATE_CASE_BODY' } }] }
  })
  expect(fixture.save).not.toHaveBeenCalled()
  expect(container.querySelector<HTMLButtonElement>('[data-testid="dataset-confirm"]')?.disabled).toBe(true)
})
it('restores a retained import draft from the session without silently creating a dataset version', async () => {
  const draftKey = '00000000-0000-7000-8000-000000000099',
    value = detail.cases.items[0].value!
  fixture.snapshot.session.datasetFormDrafts = {
    [draftKey]: {
      name: 'Retained import draft',
      selected: 0,
      retained: true,
      cases: [{ value, scope: 'null', gold: '[]', rubric: JSON.stringify(value.rubric), pending: '[]' }]
    }
  }
  await render()
  expect(container.querySelector('[data-testid="dataset-resume-draft"]')).not.toBeNull()
  await click('[data-testid="dataset-resume-draft"]')
  expect(inputs()).toContain('Retained import draft')
  expect(inputs()).toContain('PRIVATE_CASE_BODY')
  expect(fixture.save).not.toHaveBeenCalled()
  expect(container.querySelector<HTMLButtonElement>('[data-testid="dataset-confirm"]')?.disabled).toBe(true)
})
it('ignores an old detail result after same-vault authority invalidation', async () => {
  let resolve!: (value: unknown) => void
  fixture.detail.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await click('[data-testid="dataset-open"]')
  await act(async () => {
    fixture.snapshot = { ...fixture.snapshot, authorityGeneration: 1, session: { ...fixture.snapshot.session, datasetFormDrafts: {} } }
    fixture.listeners.forEach((listener) => listener())
    fixture.events.get('knowledge:invalidated')?.forEach((listener) => listener())
  })
  await act(async () => resolve({ ok: true, data: detail }))
  expect(inputs()).not.toContain('PRIVATE_CASE_BODY')
  expect(fixture.snapshot.session.datasetFormDrafts).toEqual({})
})
