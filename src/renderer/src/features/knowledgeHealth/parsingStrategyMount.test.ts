import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import type { SourceRef, WorkPreview, WorkRequest } from '@shared/knowledgeHealth'
import type { StrategyBuildContext } from '@shared/knowledgeStrategies'

const f = vi.hoisted(() => ({
  sources: vi.fn(),
  workspace: vi.fn(),
  versions: vi.fn(),
  context: vi.fn(),
  preview: vi.fn(),
  confirm: vi.fn(),
  status: vi.fn(),
  events: new Map<string, Set<() => void>>(),
  subscribers: new Set<() => void>(),
  source: { vaultId: 'vault', entityType: 'source' as const, entityId: 'original' }
}))
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
vi.mock('./location', () => ({
  healthLocation: {
    getSnapshot: () => f.source,
    subscribe: (listener: () => void) => {
      f.subscribers.add(listener)
      return () => f.subscribers.delete(listener)
    }
  },
  changeHealthLocation: vi.fn()
}))
vi.mock('./ParsingEditor', () => ({ ParsingEditor: () => null }))
vi.mock('@/store/app', () => ({
  useApp: {
    getState: () => {
      throw new Error('UNEXPECTED_APP_NAVIGATION')
    }
  }
}))
vi.mock('./OverrideConflictPanel', () => ({ OverrideConflictPanel: () => null }))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  source: SourceRef = { vaultId: 'vault', entityType: 'source', entityId: 'original' },
  recipe = {
    state: 'available' as const,
    id: id(2),
    hash: 'a'.repeat(64),
    algorithm: 'document-structure',
    version: 3,
    parserProfileId: id(3),
    embeddingProfileId: id(4),
    semanticSourceFamilies: []
  },
  work: Extract<WorkRequest, { type: 'reprocess' }> = {
    type: 'reprocess',
    selection: { type: 'ids', refs: [source] },
    stages: ['parse', 'semantic_units', 'projection', 'lexical_index', 'vector_index'],
    parserProfileId: id(3),
    recipeId: id(2),
    embeddingProfileId: id(4),
    sourceEpoch: 1,
    constraintPolicy: 'require_unique_mapping',
    strategy: 'registered'
  }
function context(ref: SourceRef): StrategyBuildContext {
  return {
    ref,
    state: 'ready',
    sourceFamily: 'text',
    sourceEpoch: { state: 'known', value: 1 },
    reasonCodes: [],
    options: [{ id: recipe.id, kind: 'registered', recipe, request: { ...work, selection: { type: 'ids', refs: [ref] } } }]
  }
}
function preview(): WorkPreview {
  return {
    previewToken: id(6),
    expiresAt: Date.now() + 600000,
    vaultId: 'vault',
    scopeHash: 'b'.repeat(64),
    baseManifestId: id(5),
    permissionHash: 'c'.repeat(64),
    configurationHash: 'd'.repeat(64),
    work,
    budgetScope: 'projection',
    actualTargets: [source],
    requiredCapabilities: [],
    unprocessed: [],
    authorizations: [],
    cost: { state: 'unknown', value: null, reasonCode: 'NOT_MEASURED' },
    budget: { maxTokens: 8192, maxModelCalls: 4, maxDurationMs: 60000, maxCost: 0, currency: 'USD' },
    budgetState: 'within',
    evaluation: null
  }
}
let root: Root,
  client: QueryClient,
  container: HTMLElement,
  current: { vaultId: string; prefs: { restore: { type: 'source'; ref: SourceRef } } }
beforeEach(() => {
  notifyManager.setNotifyFunction((callback) => callback())
  notifyManager.setScheduler((callback) => callback())
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  f.events.clear()
  f.subscribers.clear()
  for (const mock of [f.sources, f.workspace, f.versions, f.context, f.preview, f.confirm, f.status]) mock.mockReset()
  current = { vaultId: 'vault', prefs: { restore: { type: 'source', ref: source } } }
  f.sources.mockResolvedValue({ ok: true, data: { items: [{ ref: source, title: 'Original' }], nextCursor: null } })
  f.workspace.mockResolvedValue({ ok: true, data: { revisions: { items: [], nextCursor: null } } })
  f.versions.mockResolvedValue({ ok: true, data: { items: [], nextCursor: null, total: { state: 'known', value: 0 } } })
  f.context.mockImplementation(async ({ ref }: { ref: SourceRef }) => ({ ok: true, data: context(ref) }))
  f.preview.mockImplementation(async () => ({ ok: true, data: preview() }))
  f.confirm.mockResolvedValue({
    ok: true,
    data: { vaultId: 'vault', jobId: id(7), status: 'queued', actualTargets: [source], unprocessed: [] }
  })
  f.status.mockResolvedValue({ ok: true, data: { jobId: id(7), status: 'complete', runId: null, parentRunId: null, reasonCodes: [] } })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      knowledgeHealth: {
        listSources: f.sources,
        loadParsingWorkspace: f.workspace,
        strategyVersions: f.versions,
        strategyBuildContext: f.context,
        previewWork: f.preview,
        confirmWork: f.confirm,
        workStatus: f.status
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, listener: () => void) => {
        const listeners = f.events.get(event) ?? new Set()
        listeners.add(listener)
        f.events.set(event, listeners)
        return () => listeners.delete(listener)
      }
    }
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => {
    await client.cancelQueries()
    root.unmount()
    client.clear()
  })
  notifyManager.setNotifyFunction((callback) => callback())
  notifyManager.setScheduler((callback) => setTimeout(callback, 0))
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function ready(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {})
    check()
  })
}
async function click(label: string) {
  await act(async () =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === label)!.click()
  )
}
async function mount(advanced: boolean) {
  const location = await import('./location')
  vi.spyOn(location.healthLocation, 'getSnapshot').mockImplementation(
    () => current as unknown as ReturnType<typeof location.healthLocation.getSnapshot>
  )
  const { ParsingTab } = await import('./ParsingTab')
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(ParsingTab, { advanced }))))
}
it('mounts the actual strategy builder before a source has revisions and refreshes the real revision workspace only after confirmed work status', async () => {
  await mount(false)
  await ready(() => expect(f.workspace).toHaveBeenCalled())
  expect(f.context).not.toHaveBeenCalled()
  expect(container.querySelector('[data-testid="health-strategy-builder"]')).toBeNull()
  await mount(true)
  await ready(() => expect(f.context).toHaveBeenCalledWith({ ref: source }))
  expect(f.versions).toHaveBeenCalledWith({ ref: source, pageSize: 20 })
  expect(container.querySelector('[data-testid="health-strategy-builder"]')).not.toBeNull()
  expect(f.preview).not.toHaveBeenCalled()
  await click('Preview build plan')
  expect(f.preview).toHaveBeenCalledExactlyOnceWith(work)
  expect(f.confirm).not.toHaveBeenCalled()
  await click('Confirm and build candidate')
  expect(f.confirm).toHaveBeenCalledExactlyOnceWith({ previewToken: id(6), idempotencyKey: expect.any(String) })
  await ready(() => expect(f.workspace.mock.calls.length).toBeGreaterThan(1))
  expect(f.workspace.mock.calls.at(-1)?.[0]).toEqual({ ref: source, pageSize: 50, cursor: undefined })
})
