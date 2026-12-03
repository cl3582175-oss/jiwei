import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import type { DatasetDetail, DatasetImportPreview } from '@shared/knowledgeHealth'
import type { DatasetFormDraft } from './location'
import type { ManualFormSelector } from '@shared/knowledgeManualForms'
import type { SettingsField } from '@/lib/settingsTransition'

const fixture = vi.hoisted(() => ({
  vaultId: 'vault',
  generation: 0,
  scope: 'current',
  drafts: {} as Record<string, DatasetFormDraft>,
  selectors: {} as Record<string, ManualFormSelector>,
  barrier: null as SettingsField | null,
  onSaved: vi.fn(async () => {}),
  save: vi.fn(),
  confirm: vi.fn(),
  freeze: vi.fn(),
  clone: vi.fn()
}))
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))
vi.mock('./location', () => ({
  healthLocation: {
    getSnapshot: () => ({
      vaultId: fixture.vaultId,
      authorityGeneration: fixture.generation,
      session: {
        scope: { type: fixture.scope },
        datasetFormDrafts: fixture.drafts,
        manualFormSelectors: { datasetFormDrafts: fixture.selectors }
      }
    }),
    updateSession: (patch: {
      datasetFormDrafts: Record<string, DatasetFormDraft>
      manualFormSelectors?: { datasetFormDrafts?: Record<string, ManualFormSelector> }
    }) => {
      fixture.drafts = patch.datasetFormDrafts
      fixture.selectors = patch.manualFormSelectors?.datasetFormDrafts ?? fixture.selectors
    }
  }
}))
vi.mock('@/lib/settingsTransition', () => ({
  settingsTransition: {
    register: (_key: string, field: SettingsField) => {
      fixture.barrier = field
      return () => {
        if (fixture.barrier === field) fixture.barrier = null
      }
    }
  }
}))
let domRoot: Root, container: HTMLElement, DatasetEditor: typeof import('./DatasetEditor').DatasetEditor
const detail: DatasetDetail = {
  datasetId: '00000000-0000-7000-8000-000000000001',
  versionId: '00000000-0000-7000-8000-000000000002',
  version: 1,
  name: 'PRIVATE_DATASET_NAME',
  state: 'draft',
  caseCount: 1,
  contentHash: 'a'.repeat(64),
  annotationProvenance: 'user_draft',
  latestVersion: 1,
  frozenAt: null,
  confirmation: null,
  metricDefinitionVersions: ['1'],
  versions: [{ versionId: '00000000-0000-7000-8000-000000000002', version: 1, state: 'draft' }],
  cases: {
    items: [
      {
        caseId: '00000000-0000-7000-8000-000000000003',
        availability: 'available',
        reasonCode: null,
        value: {
          id: '00000000-0000-7000-8000-000000000003',
          question: 'PRIVATE_QUESTION',
          scenario: 'scenario',
          format: 'text',
          scope: null,
          expectedEvidence: [],
          expectedAnswer: 'PRIVATE_ANSWER',
          mustPass: true,
          authorRef: null,
          annotationStatus: 'user_draft',
          requiresEvidence: false,
          pendingEvidence: [],
          rubric: {
            version: '1',
            criteria: [{ id: '00000000-0000-7000-8000-000000000004', description: 'Required criterion', required: true, weight: 1 }]
          }
        }
      }
    ],
    nextCursor: null,
    total: { state: 'known', value: 1, unit: 'case' }
  }
}
beforeEach(async () => {
  fixture.vaultId = 'vault'
  fixture.generation = 0
  fixture.scope = 'current'
  fixture.drafts = {}
  fixture.selectors = {}
  fixture.barrier = null
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('getComputedStyle', () => ({ display: 'block', animationName: 'none', getPropertyValue: () => '' }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement)
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      knowledgeHealth: {
        saveDataset: fixture.save,
        confirmDataset: fixture.confirm,
        freezeDataset: fixture.freeze,
        cloneDataset: fixture.clone
      }
    }
  })
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  container = document.getElementById('root')!
  domRoot = createRoot(container)
})
afterEach(async () => {
  await act(async () => domRoot.unmount())
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})
async function render(
  value: DatasetDetail | null = detail,
  readable = true,
  imported: Extract<DatasetImportPreview, { state: 'preview' }> | null = null,
  selectCaseId?: string
) {
  const api = await import('./DatasetEditor')
  expect(api?.DatasetEditor, 'dataset owner needs an actual editable confirmation surface').toBeTypeOf('function')
  DatasetEditor = api!.DatasetEditor
  await act(async () =>
    domRoot.render(
      createElement(DatasetEditor, {
        vaultId: fixture.vaultId,
        authorityGeneration: fixture.generation,
        detail: value,
        imported,
        selectCaseId,
        readable,
        onSaved: fixture.onSaved,
        onClose: () => {}
      })
    )
  )
}
const text = () => [...container.querySelectorAll('input,textarea')].map((element) => (element as HTMLInputElement).value).join('\n')
it('renders the actual stored case and requires explicit human acknowledgement before confirmation', async () => {
  await render()
  expect(text()).toContain('PRIVATE_QUESTION')
  expect(text()).toContain('PRIVATE_ANSWER')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="dataset-confirm"]')?.disabled).toBe(true)
  expect(container.querySelector<HTMLButtonElement>('[data-testid="dataset-freeze"]')?.disabled).toBe(true)
  expect(fixture.confirm).not.toHaveBeenCalled()
})
it('redacts all previously loaded annotation bodies on revocation in the same vault', async () => {
  await render()
  expect(text()).toContain('PRIVATE_QUESTION')
  fixture.generation++
  await render(
    {
      ...detail,
      cases: {
        ...detail.cases,
        items: [{ caseId: detail.cases.items[0].caseId, availability: 'restricted', reasonCode: 'RESTRICTED', value: null }]
      }
    },
    false
  )
  expect(text()).not.toMatch(/PRIVATE_QUESTION|PRIVATE_ANSWER|PRIVATE_DATASET_NAME/)
  expect(container.querySelector<HTMLButtonElement>('[data-testid="dataset-save"]')?.disabled).toBe(true)
})
it('allows only cloning a frozen collection and does not offer an in-place edit', async () => {
  await render({ ...detail, state: 'frozen', frozenAt: 3, annotationProvenance: 'human_confirmed' })
  expect(container.querySelector<HTMLButtonElement>('[data-testid="dataset-save"]')?.disabled).toBe(true)
  expect(container.querySelector<HTMLButtonElement>('[data-testid="dataset-clone"]')?.disabled).toBe(false)
})

const retainedDraft = (): DatasetFormDraft => {
  const value = detail.cases.items[0].value!
  return {
    name: detail.name,
    selected: 0,
    retained: false,
    cases: [{ value, scope: 'null', gold: '[]', rubric: JSON.stringify(value.rubric), pending: '[]' }]
  }
}
it('keeps or discards an unsaved draft only in the existing session without silently saving a version', async () => {
  const key = detail.datasetId + ':' + detail.versionId
  fixture.drafts[key] = retainedDraft()
  await render()
  expect(fixture.barrier?.needsLeaveDecision?.()).toBe(true)
  await act(async () => {
    await fixture.barrier!.flush()
  })
  expect(fixture.drafts[key].retained).toBe(true)
  expect(fixture.selectors[key]).toEqual({
    kind: 'dataset',
    vaultId: 'vault',
    target: {
      type: 'version',
      datasetId: detail.datasetId,
      versionId: detail.versionId,
      contentHash: detail.contentHash,
      expectedVersion: detail.version
    }
  })
  expect(fixture.save).not.toHaveBeenCalled()
  await act(async () => {
    await fixture.barrier!.discard!()
  })
  expect(fixture.drafts[key]).toBeUndefined()
  expect(fixture.save).not.toHaveBeenCalled()
})
it('never renders a cached session draft when the current body is restricted', async () => {
  fixture.drafts[detail.datasetId + ':' + detail.versionId] = retainedDraft()
  await render(detail, false)
  expect(text()).not.toMatch(/PRIVATE_QUESTION|PRIVATE_ANSWER|PRIVATE_DATASET_NAME/)
})
it('withholds a cached editable body when a reloaded collection contains an unreadable case', async () => {
  await render()
  fixture.drafts[detail.datasetId + ':' + detail.versionId] = retainedDraft()
  await render({
    ...detail,
    cases: {
      ...detail.cases,
      items: [{ caseId: detail.cases.items[0].caseId, availability: 'restricted', reasonCode: 'RESTRICTED', value: null }]
    }
  })
  expect(text()).not.toMatch(/PRIVATE_QUESTION|PRIVATE_ANSWER|PRIVATE_DATASET_NAME/)
  expect(fixture.drafts[detail.datasetId + ':' + detail.versionId]).toBeUndefined()
  expect(container.querySelector<HTMLButtonElement>('[data-testid="dataset-save"]')?.disabled).toBe(true)
})
it('does not publish a delayed save result after the same-vault authority changes', async () => {
  fixture.drafts[detail.datasetId + ':' + detail.versionId] = retainedDraft()
  let resolve!: (value: unknown) => void
  fixture.save.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await act(async () =>
    container.querySelector('[data-testid="dataset-save"]')!.dispatchEvent(new window.Event('click', { bubbles: true }))
  )
  expect(fixture.save).toHaveBeenCalledTimes(1)
  fixture.generation++
  await render(detail, false)
  await act(async () => resolve({ ok: true, data: detail }))
  expect(fixture.onSaved).not.toHaveBeenCalled()
  expect(text()).not.toMatch(/PRIVATE_QUESTION|PRIVATE_ANSWER|PRIVATE_DATASET_NAME/)
})
it('treats an imported preview as unsaved input that can be retained without a backend write', async () => {
  const preview: Extract<DatasetImportPreview, { state: 'preview' }> = {
    state: 'preview',
    importId: '00000000-0000-7000-8000-000000000099',
    name: 'Imported cases awaiting review',
    cases: [detail.cases.items[0].value!],
    contentHash: 'b'.repeat(64),
    issues: []
  }
  await render(null, true, preview)
  expect(container.querySelector('span[role="status"]')?.textContent).toBe('unsaved')
  expect(fixture.barrier?.needsLeaveDecision?.()).toBe(true)
  await act(async () => fixture.barrier!.flush())
  expect(fixture.drafts[preview.importId]).toMatchObject({ name: preview.name, retained: true })
  expect(fixture.drafts[preview.importId].cases[0].value.question).toBe('PRIVATE_QUESTION')
  expect(fixture.save).not.toHaveBeenCalled()
})
it('does not publish a save result after scope leaves the current vault before the next render', async () => {
  fixture.drafts[detail.datasetId + ':' + detail.versionId] = retainedDraft()
  let resolve!: (value: unknown) => void
  fixture.save.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await act(async () =>
    container.querySelector('[data-testid="dataset-save"]')!.dispatchEvent(new window.Event('click', { bubbles: true }))
  )
  fixture.scope = 'all'
  await act(async () => resolve({ ok: true, data: detail }))
  expect(fixture.onSaved).not.toHaveBeenCalled()
})

it('opens the exact matrix case instead of retaining an unrelated prior case selection', async () => {
  const second = {
    ...detail.cases.items[0],
    caseId: '00000000-0000-7000-8000-000000000011',
    value: { ...detail.cases.items[0].value!, id: '00000000-0000-7000-8000-000000000011', question: 'EXACT_MATRIX_CASE' }
  }
  await render(
    { ...detail, caseCount: 2, cases: { ...detail.cases, items: [detail.cases.items[0], second], total: { state: 'known', value: 2 } } },
    true,
    null,
    second.caseId
  )
  expect(text()).toContain('EXACT_MATRIX_CASE')
  expect(text()).not.toContain('PRIVATE_QUESTION')
})

it('does not substitute another case when the requested frozen matrix case is unavailable', async () => {
  await render(detail, true, null, '00000000-0000-7000-8000-000000000099')
  expect(text()).not.toContain('PRIVATE_QUESTION')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="dataset-save"]')?.disabled).toBe(true)
})
