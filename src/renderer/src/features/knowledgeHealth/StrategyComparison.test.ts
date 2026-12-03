import { act, createElement } from 'react'
import * as React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StrategyComparison as Comparison, StrategySide, StrategyBuildContext } from '@shared/knowledgeStrategies'
import type { SourceRef, WorkPreview } from '@shared/knowledgeHealth'
import { subscribeKnowledgeCache } from '@/lib/knowledgeCache'
const settings = vi.hoisted(() => ({ open: vi.fn().mockResolvedValue(true) }))
vi.mock('@/store/app', () => ({ useApp: { getState: () => ({ openSettings: settings.open }) } }))
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
const source: SourceRef = { vaultId: 'strategy-ui', entityType: 'source', entityId: 'original' },
  id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  recipe = {
    state: 'available' as const,
    id: id(9),
    hash: 'a'.repeat(64),
    algorithm: 'document-structure',
    version: 3,
    parserProfileId: id(10),
    embeddingProfileId: id(11),
    semanticSourceFamilies: []
  },
  version = (n: number) => ({
    ref: { revisionId: id(n), manifestId: id(n + 10) },
    role: n === 1 ? ('active' as const) : ('candidate' as const),
    origin: 'machine',
    createdAt: 1,
    sourceEpoch: 1,
    current: true,
    manifestState: 'candidate_ready',
    recipe,
    activation: 'separate_gate_required' as const
  }),
  side = (n: number, text = 'CONTROLLED_PREVIEW_' + n): StrategySide => ({
    version: version(n),
    originalHash: 'b'.repeat(64),
    formatFamily: 'text',
    units: {
      items: [
        {
          unitId: id(n + 30),
          kind: 'paragraph',
          basis: 'structure',
          semanticBoundary: { state: 'unavailable', reasonCode: 'PROSE_POLICY_UNCONFIGURED', decisionN: null },
          enabled: true,
          parentId: null,
          childN: 0,
          contextRelations: [],
          contextRelationN: 0,
          spans: [],
          spanN: 0,
          textPreview: text,
          textCharacterN: { state: 'known', value: 4001 },
          previewComplete: false,
          projectionN: 1,
          projectionContextN: 0
        }
      ],
      nextCursor: null,
      total: { state: 'known', value: 1 }
    },
    projectionN: { state: 'known', value: 1 }
  }),
  compared = (): Comparison => ({
    left: side(1),
    right: side(2),
    comparability: { state: 'same_original', reasonCode: null },
    query: null,
    publication: 'separate_gate_required'
  }),
  work = {
    type: 'reprocess' as const,
    selection: { type: 'ids' as const, refs: [source] },
    stages: ['parse', 'semantic_units', 'projection', 'lexical_index', 'vector_index'] as const,
    parserProfileId: recipe.parserProfileId,
    recipeId: recipe.id,
    embeddingProfileId: recipe.embeddingProfileId,
    sourceEpoch: 1,
    constraintPolicy: 'require_unique_mapping' as const,
    strategy: 'registered' as const
  }
function context(ref = source): StrategyBuildContext {
  return {
    ref,
    state: 'ready',
    sourceFamily: 'text',
    sourceEpoch: { state: 'known', value: 1 },
    reasonCodes: [],
    options: [
      { id: recipe.id, kind: 'registered', recipe, request: { ...work, stages: [...work.stages], selection: { type: 'ids', refs: [ref] } } }
    ]
  }
}
function preview(): WorkPreview {
  return {
    previewToken: id(90),
    expiresAt: Date.now() + 100000,
    vaultId: source.vaultId,
    scopeHash: 'c'.repeat(64),
    baseManifestId: id(11),
    permissionHash: 'd'.repeat(64),
    configurationHash: 'e'.repeat(64),
    work: { ...work, stages: [...work.stages] },
    budgetScope: 'projection',
    actualTargets: [source],
    requiredCapabilities: [],
    unprocessed: [],
    authorizations: [],
    cost: { state: 'unknown', value: null, reasonCode: 'LOCAL_EXECUTION_COST_NOT_MEASURED' },
    budget: { maxTokens: 8388608, maxModelCalls: 4096, maxDurationMs: 900000, maxCost: 0, currency: 'USD' },
    budgetState: 'within',
    evaluation: null
  }
}
let Component: typeof import('./StrategyComparison').StrategyComparison,
  root: Root,
  container: HTMLElement,
  client: QueryClient,
  listeners: Map<string, Set<() => void>>,
  bridge: {
    strategyVersions: ReturnType<typeof vi.fn>
    strategyComparison: ReturnType<typeof vi.fn>
    strategyBuildContext: ReturnType<typeof vi.fn>
    previewWork: ReturnType<typeof vi.fn>
    confirmWork: ReturnType<typeof vi.fn>
    workStatus: ReturnType<typeof vi.fn>
    taskAction: ReturnType<typeof vi.fn>
  }
let stopCache = () => {}
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  bridge = {
    strategyVersions: vi
      .fn()
      .mockResolvedValue({ ok: true, data: { items: [version(1), version(2)], nextCursor: null, total: { state: 'known', value: 2 } } }),
    strategyComparison: vi.fn().mockResolvedValue({ ok: true, data: compared() }),
    strategyBuildContext: vi.fn().mockImplementation(async ({ ref }) => ({ ok: true, data: context(ref) })),
    previewWork: vi.fn().mockResolvedValue({ ok: true, data: preview() }),
    confirmWork: vi.fn().mockResolvedValue({
      ok: true,
      data: { vaultId: source.vaultId, jobId: id(99), status: 'queued', actualTargets: [source], unprocessed: [] }
    }),
    workStatus: vi
      .fn()
      .mockResolvedValue({ ok: true, data: { jobId: id(99), status: 'queued', runId: null, parentRunId: null, reasonCodes: [] } }),
    taskAction: vi.fn().mockResolvedValue({ ok: true, data: { jobId: id(99), action: 'cancel', status: 'canceled', checkpointId: null } })
  }
  listeners = new Map()
  Object.assign(window, {
    platform: { os: 'darwin' },
    jiwei: { knowledgeHealth: bridge },
    jiweiEvents: {
      on: (event: string, callback: () => void) => {
        const set = listeners.get(event) ?? new Set()
        set.add(callback)
        listeners.set(event, set)
        return () => set.delete(callback)
      }
    }
  })
  Component = (await import('./StrategyComparison')).StrategyComparison
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  stopCache = subscribeKnowledgeCache(client, window.jiweiEvents)
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  stopCache()
  client.clear()
  vi.unstubAllGlobals()
})
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
}
async function render(ref = source) {
  await act(async () =>
    root.render(createElement(QueryClientProvider, { client }, createElement(Component, { source: ref, onRefresh: async () => {} })))
  )
  await flush()
}
async function click(text: string) {
  await act(async () => {
    const button = [...container.querySelectorAll('button')].find((item) => item.textContent?.includes(text))
    expect(button).toBeDefined()
    button!.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
  await flush()
}
it('loads actual version selectors and renders observed structure separately from declared semantic configuration', async () => {
  await render()
  expect(bridge.previewWork).not.toHaveBeenCalled()
  expect(bridge.strategyComparison).not.toHaveBeenCalled()
  await click('Preview both versions')
  expect(bridge.strategyComparison).toHaveBeenCalledWith({ ref: source, left: version(1).ref, right: version(2).ref, pageSize: 20 })
  expect(container.querySelectorAll('[data-testid="health-strategy-side"]')).toHaveLength(2)
  expect(container.textContent).toContain('CONTROLLED_PREVIEW_1')
  const unit = compared().left.units.items[0]
  const side = container.querySelector('[data-testid="health-strategy-side"]')!
  expect(side.querySelector('details:not([open])')?.textContent).toContain(version(1).ref.revisionId)
  const paragraph = [...side.querySelectorAll('p')].find((node) => node.textContent?.includes('PROSE_POLICY_UNCONFIGURED'))
  expect(paragraph?.closest('details:not([open])')?.textContent).toContain(unit.unitId)
  expect(side.textContent).toContain('Semantic boundaries unavailable')
  expect(container.textContent).toContain('Bounded preview')
  expect(container.textContent).not.toContain('100%')
})
it('explains a blocked local embedding prerequisite and opens AI settings without preparing a build', async () => {
  const reasonCode = 'STRATEGY_LOCAL_MODEL_REQUIRED'
  bridge.strategyBuildContext.mockResolvedValue({
    ok: true,
    data: {
      ref: source,
      state: 'blocked',
      sourceFamily: 'text',
      sourceEpoch: { state: 'unknown', value: null, reasonCode },
      reasonCodes: [reasonCode],
      options: []
    } satisfies StrategyBuildContext
  })
  await render()
  const builder = container.querySelector('[data-testid="health-strategy-builder"]')!
  expect(builder.textContent).toContain('Choose a local embedding model in AI settings')
  expect(builder.querySelector('details:not([open])')?.textContent).toContain(reasonCode)
  await click('Open AI settings')
  expect(settings.open).toHaveBeenCalledWith('ai')
  expect(bridge.previewWork).not.toHaveBeenCalled()
})
it('confirms only the displayed build preview and routes cancellation through the owned task action', async () => {
  await render()
  await click('Preview build plan')
  expect(bridge.previewWork).toHaveBeenCalledWith(context().options[0].request)
  expect(container.querySelector('[data-testid="health-strategy-work-preview"]')?.textContent).toContain(
    'Projection call / input token cap'
  )
  expect(bridge.confirmWork).not.toHaveBeenCalled()
  bridge.confirmWork.mockImplementationOnce(async () => {
    for (const callback of listeners.get('jobs:changed') ?? []) callback()
    return { ok: true, data: { vaultId: source.vaultId, jobId: id(99), status: 'queued', actualTargets: [source], unprocessed: [] } }
  })
  await click('Confirm and build candidate')
  expect(bridge.confirmWork).toHaveBeenCalledWith({ previewToken: id(90), idempotencyKey: expect.stringMatching(/^strategy-/) })
  await click('Cancel build')
  expect(bridge.taskAction).toHaveBeenCalledWith({ vaultId: source.vaultId, jobId: id(99), action: 'cancel' })
})
it('retires a pending comparison across a source change and a pending confirmation preview on invalidation', async () => {
  let resolve!: (value: unknown) => void
  bridge.strategyComparison.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await click('Preview both versions')
  await render({ ...source, entityId: 'second-original' })
  await act(async () => {
    const late = compared()
    late.left.units.items[0].textPreview = 'LATE_OTHER_SOURCE_BODY'
    resolve({ ok: true, data: late })
  })
  await flush()
  expect(container.textContent).not.toContain('LATE_OTHER_SOURCE_BODY')
  bridge.previewWork.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await click('Preview build plan')
  await act(async () => {
    for (const callback of listeners.get('knowledge:invalidated') ?? []) callback()
    resolve({ ok: true, data: preview() })
  })
  await flush()
  expect(container.querySelector('[data-testid="health-strategy-work-preview"]')).toBeNull()
  expect(bridge.confirmWork).not.toHaveBeenCalled()
})
it.each(['sources:changed', 'jobs:changed'])(
  'retires old bodies and work previews when a real %s cache refresh is denied',
  async (event) => {
    await render()
    await click('Preview both versions')
    await click('Preview build plan')
    expect(container.textContent).toContain('CONTROLLED_PREVIEW_1')
    expect(container.querySelector('[data-testid="health-strategy-work-preview"]')).not.toBeNull()
    bridge.strategyVersions.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED' } })
    bridge.strategyBuildContext.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED' } })
    await act(async () => {
      for (const callback of listeners.get(event) ?? []) callback()
    })
    await flush()
    expect(container.textContent).not.toContain('CONTROLLED_PREVIEW_1')
    expect(container.querySelector('[data-testid="health-strategy-work-preview"]')).toBeNull()
    expect(container.querySelector<HTMLSelectElement>('#health-strategy-recipe')!.disabled).toBe(true)
    expect(bridge.confirmWork).not.toHaveBeenCalled()
  }
)
it('does not resurrect an earlier local comparison or preview after a denied refresh and a later allowed refresh', async () => {
  let resolve!: (value: unknown) => void
  await render()
  await click('Preview both versions')
  bridge.previewWork.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await click('Preview build plan')
  bridge.strategyVersions.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED' } })
  bridge.strategyBuildContext.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED' } })
  await act(async () => {
    for (const callback of listeners.get('notes:changed') ?? []) callback()
  })
  await flush()
  await act(async () => resolve({ ok: true, data: preview() }))
  await flush()
  bridge.strategyVersions.mockResolvedValue({
    ok: true,
    data: { items: [version(1), version(2)], nextCursor: null, total: { state: 'known', value: 2 } }
  })
  bridge.strategyBuildContext.mockResolvedValue({ ok: true, data: context() })
  await act(async () => {
    for (const callback of listeners.get('knowledgeHealth:changed') ?? []) callback()
  })
  await flush()
  expect(container.textContent).not.toContain('CONTROLLED_PREVIEW_1')
  expect(container.querySelector('[data-testid="health-strategy-work-preview"]')).toBeNull()
  expect(bridge.confirmWork).not.toHaveBeenCalled()
})
