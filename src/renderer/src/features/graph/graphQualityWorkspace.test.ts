import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import type { GovernanceTarget } from '@shared/knowledgeGovernance'
import { GraphQualityViewSchema } from '@shared/knowledgeGraphQuality'
import { subscribeKnowledgeCache } from '@/lib/knowledgeCache'
const f = vi.hoisted(() => ({
  read: vi.fn(),
  openNote: vi.fn(),
  openSource: vi.fn(),
  settings: vi.fn(),
  vaults: vi.fn(),
  session: vi.fn(),
  location: { vaultId: 'vault', authorityGeneration: 1, generation: 1 }
}))
vi.mock('../knowledgeHealth/location', () => ({ healthLocation: { getSnapshot: () => f.location, updateSession: f.session } }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }) }))
vi.mock('@/store/app', () => ({
  useApp: { getState: () => ({ openNote: f.openNote, openSource: f.openSource, openSettings: f.settings }) }
}))
const ref = { vaultId: 'vault', entityType: 'note' as const, entityId: 'a' },
  view = GraphQualityViewSchema.parse({
    vaultId: 'vault',
    focus: ref,
    snapshotAt: 10,
    policyEpoch: 1,
    state: 'partial',
    reasonCodes: ['LOCAL_GRAPH_PROJECTION'],
    nodeLimit: 100,
    graph: {
      nodes: [
        {
          key: 'note:a',
          type: 'note',
          id: 'a',
          title: 'Actual authorized title',
          categoryId: null,
          weight: 1,
          mastery: 'blank',
          excerpt: '',
          status: 'active',
          createdAt: 1
        }
      ],
      edges: [],
      categories: []
    },
    nodes: [
      {
        key: 'note:a',
        ref,
        titleTruncated: false,
        sourceEpoch: 1,
        activeRevisionId: null,
        versionState: 'not_collected',
        ownedCandidates: [],
        candidateState: 'partial',
        pendingRelation: false,
        conflictRelation: false,
        learning: { state: 'known', value: 'blank' }
      }
    ],
    detail: { ref, lineage: null, conflicts: [], conflictState: 'not_collected' }
  })
let root: Root, host: HTMLElement, client: QueryClient, stop: () => void
const events = new Map<string, Set<() => void>>()
beforeEach(() => {
  vi.clearAllMocks()
  events.clear()
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('navigator', window.navigator)
  vi.stubGlobal('HTMLElement', window.HTMLElement)
  vi.stubGlobal('Node', window.Node)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.assign(window, {
    platform: { os: 'darwin' },
    jiwei: { vaults: { list: f.vaults }, knowledgeHealth: { readGraphQuality: f.read } },
    jiweiEvents: {
      on: (event: string, cb: () => void) => {
        const set = events.get(event) ?? new Set<() => void>()
        set.add(cb)
        events.set(event, set)
        return () => set.delete(cb)
      }
    }
  })
  notifyManager.setScheduler(queueMicrotask)
  host = window.document.getElementById('root')!
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  stop = subscribeKnowledgeCache(client, {
    on: (event: string, cb: () => void) => {
      const set = events.get(event) ?? new Set()
      set.add(cb)
      events.set(event, set)
      return () => {
        set.delete(cb)
      }
    }
  } as Parameters<typeof subscribeKnowledgeCache>[1])
  f.read.mockResolvedValue({ ok: true, data: view })
  f.vaults.mockResolvedValue([{ id: 'vault', active: true }])
  f.settings.mockResolvedValue(true)
  f.location = { vaultId: 'vault', authorityGeneration: 1, generation: 1 }
})
afterEach(async () => {
  stop()
  await act(async () => root.unmount())
  client.clear()
  vi.unstubAllGlobals()
})
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}
async function mount() {
  const module = await import('./GraphQualityWorkspace')
  expect(module?.GraphQualityWorkspace).toBeTypeOf('function')
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(module!.GraphQualityWorkspace, {
          focusKey: 'note:a',
          onExit: () => {},
          onFocus: () => {},
          renderGraph: (props) =>
            createElement(
              'div',
              { 'data-testid': 'real-renderer-input' },
              props.controls,
              createElement(
                'button',
                { 'data-testid': 'quality-canvas-open', onClick: () => props.onOpenNode?.('note:a') },
                'Open rendered node'
              ),
              ...props.graph.nodes.map((node) => createElement('p', { key: node.key }, node.title)),
              props.renderSelection(props.graph.nodes[0], () => {})
            )
        })
      )
    )
  )
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(host.querySelector('[data-testid="real-renderer-input"]')).not.toBeNull()
  })
}
it('uses the actual bounded quality request and lets the user choose up to 300 nodes', async () => {
  await mount()
  expect(host.textContent).toContain('Actual authorized title')
  expect(f.read.mock.calls[0][0]).toMatchObject({ vaultId: 'vault', nodeLimit: 100, focus: ref })
  const select = host.querySelector('#quality-graph-limit') as HTMLSelectElement
  Object.defineProperty(select, 'value', { configurable: true, value: '300' })
  await act(async () => select.dispatchEvent(new window.Event('change', { bubbles: true })))
  await flush()
  expect(f.read.mock.calls.at(-1)![0].nodeLimit).toBe(300)
})
it('clears the graph after an authority notification and rejects a late old reply', async () => {
  await mount()
  let resolve!: (value: unknown) => void
  f.read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await act(async () => {
    ;(host.querySelector('[data-testid="quality-graph-refresh"]') as HTMLButtonElement).click()
  })
  await flush()
  f.read.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED', retryable: false } })
  await act(async () => {
    for (const cb of events.get('knowledge:invalidated') ?? []) cb()
  })
  await flush()
  await act(async () => resolve({ ok: true, data: view }))
  await flush()
  expect(host.textContent).not.toContain('Actual authorized title')
  const alert = host.querySelector('[data-testid="quality-graph-state"] [role="alert"]')
  expect(alert?.querySelector('[data-slot="alert-description"]')?.firstChild?.textContent).toBe('graph.quality.errors.RESTRICTED')
  expect(alert?.querySelector('details:not([open])')?.textContent).toContain('RESTRICTED')
})
it('keeps the denied control mounted while ordinary index commits refresh the same graph request', async () => {
  const denied = { ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED', retryable: false } }
  await mount()
  f.read.mockResolvedValue(denied)
  await act(async () => {
    for (const callback of events.get('knowledge:invalidated') ?? []) callback()
  })
  await flush()
  const details = host.querySelector('[data-testid="quality-graph-state"] details')!
  expect(details).not.toBeNull()
  details.setAttribute('open', '')

  let finish!: (value: unknown) => void
  f.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  await act(async () => {
    for (const callback of events.get('knowledgeHealth:changed') ?? []) callback()
  })
  await flush()
  expect(finish).toBeTypeOf('function')
  expect(host.querySelector('[data-testid="quality-graph-state"] details[open]')).toBe(details)
  expect(host.textContent).not.toContain('Actual authorized title')

  await act(async () => finish(denied))
  await flush()
  expect(host.querySelector('[data-testid="quality-graph-state"] details[open]')).toBe(details)

  f.read.mockResolvedValue({ ok: true, data: view })
  await act(async () => {
    for (const callback of events.get('knowledge:invalidated') ?? []) callback()
  })
  await flush()
  expect(host.textContent).toContain('Actual authorized title')
  expect(host.querySelector('[data-testid="quality-graph-state"]')).toBeNull()
})
it('keeps missing measurements explicit and opens the actual selected note', async () => {
  await mount()
  expect(host.textContent).toContain('Not collected')
  expect(host.textContent).toContain('mastery.status.blank')
  await act(async () => {
    ;(host.querySelector('[data-testid="quality-node-open"]') as HTMLButtonElement).click()
  })
  await flush()
  expect(f.openNote).toHaveBeenCalledWith('a')
})

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`
async function click(selector: string) {
  const element = host.querySelector(selector)
  expect(element).not.toBeNull()
  await act(async () => element!.dispatchEvent(new window.Event('click', { bubbles: true })))
  await flush()
}
it('shows a readable version action and navigates to the exact authorized index revision', async () => {
  const revisionId = id(90),
    projection = GraphQualityViewSchema.parse({
      ...view,
      nodes: [{ ...view.nodes[0], activeRevisionId: revisionId, versionState: 'epoch_current' }]
    })
  f.read.mockImplementation(async (input) => ({ ok: true, data: input.depth === 0 ? freshView(input.focus) : projection }))
  await mount()

  const panel = host.querySelector('[data-testid="quality-node"]')!,
    visibleButton = Array.from(panel.querySelectorAll('button')).find((button) => button.textContent === 'graph.quality.openIndexVersion')
  expect(visibleButton).toBeDefined()
  expect(Array.from(panel.querySelectorAll('button')).some((button) => button.textContent?.includes(revisionId))).toBe(false)
  expect(panel.querySelector('details:not([open]) code')?.textContent).toBe(revisionId)

  await act(async () => visibleButton!.dispatchEvent(new window.Event('click', { bubbles: true })))
  await flush()
  expect(f.settings).toHaveBeenCalledExactlyOnceWith({
    tab: 'knowledge-health',
    location: { tab: 'governance', restore: { type: 'source', ref } }
  })
  expect(f.session).toHaveBeenCalledExactlyOnceWith({
    governanceTarget: { ref, revisionId },
    governanceInspection: { type: 'revision', ref, revisionId }
  })
})
function withTarget(target: GovernanceTarget) {
  return GraphQualityViewSchema.parse({
    ...view,
    detail: {
      ...view.detail,
      lineage: {
        subject: { target: { type: 'source', ref }, visibility: 'available', reasonCode: null },
        coverage: { state: 'partial', reasonCodes: ['GOVERNANCE_HISTORY_COMPLETENESS_NOT_ESTABLISHED'] },
        items: [
          {
            id: 'actual-edge',
            from: { type: 'source', ref },
            to: target,
            relation: 'contains',
            basis: 'system',
            validation: 'verified',
            visibility: 'available',
            reasonCode: null,
            provenance: [{ table: 'index_manifest_entries', id: id(80) }]
          }
        ],
        nextCursor: null,
        total: { state: 'unknown', value: null, reasonCode: 'GOVERNANCE_HISTORY_COMPLETENESS_NOT_ESTABLISHED' }
      }
    }
  })
}
function freshView(focus: typeof ref) {
  return GraphQualityViewSchema.parse({
    ...view,
    focus,
    graph: {
      ...view.graph,
      nodes: view.graph.nodes.map((n) => ({
        ...n,
        key: `${focus.entityType}:${focus.entityId}`,
        type: focus.entityType,
        id: focus.entityId
      }))
    },
    nodes: view.nodes.map((n) => ({ ...n, key: `${focus.entityType}:${focus.entityId}`, ref: focus })),
    detail: { ref: focus, lineage: null, conflicts: [], conflictState: 'not_requested' }
  })
}
it('review: a rendered-node open rechecks current authority and refuses a fresh denial', async () => {
  await mount()
  f.read.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED', retryable: false } })
  await click('[data-testid="quality-canvas-open"]')
  expect(
    f.read.mock.calls.some((call) => call[0].depth === 0 && call[0].nodeLimit === 1 && JSON.stringify(call[0].layers) === '["source"]')
  ).toBe(true)
  expect(f.openNote).not.toHaveBeenCalled()
  expect(f.openSource).not.toHaveBeenCalled()
})
it('review: a rendered-node open cannot resume after a permission retirement even if its late read succeeds', async () => {
  await mount()
  let resolve!: (value: unknown) => void
  f.read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await click('[data-testid="quality-canvas-open"]')
  expect(resolve).toBeTypeOf('function')
  await act(async () => {
    for (const callback of events.get('knowledge:invalidated') ?? []) callback()
  })
  await flush()
  await act(async () => resolve({ ok: true, data: view }))
  await flush()
  expect(f.openNote).not.toHaveBeenCalled()
  expect(f.openSource).not.toHaveBeenCalled()
})
it('review: a rendered-node open refuses a different actual active vault', async () => {
  await mount()
  f.vaults.mockResolvedValue([{ id: 'another', active: true }])
  await click('[data-testid="quality-canvas-open"]')
  expect(f.vaults.mock.calls.length).toBeGreaterThan(1)
  expect(f.openNote).not.toHaveBeenCalled()
  expect(f.openSource).not.toHaveBeenCalled()
})
const otherRef = { ...ref, entityId: 'other-actual-root' },
  span = {
    rootRef: otherRef,
    sourceSnapshotHash: 'a'.repeat(64),
    revisionId: id(21),
    unitId: id(22),
    view: 'machine' as const,
    location: { kind: 'page' as const, page: 7, precision: 'unit' as const, validationStatus: 'verified' as const, revisionId: id(21) }
  }
it.each<GovernanceTarget>([
  { type: 'manifest', vaultId: 'vault', manifestId: id(11) },
  { type: 'publication', vaultId: 'vault', publicationId: id(12) },
  { type: 'draft', ref, revisionId: id(13), draftId: id(14) },
  { type: 'constraint', ref, revisionId: id(15), constraintId: id(16) },
  { type: 'unit', span }
])('review: lineage $type navigation preserves the exact actual record and its owning source', async (target) => {
  f.read.mockImplementation(async (input) => ({ ok: true, data: input.depth === 0 ? freshView(input.focus) : withTarget(target) }))
  await mount()
  const buttons = host.querySelectorAll('[data-testid="governance-target"]')
  await act(async () => buttons[buttons.length - 1].dispatchEvent(new window.Event('click', { bubbles: true })))
  await flush()
  const actual = target.type === 'unit' ? target.span.rootRef : 'ref' in target ? target.ref : ref
  expect(f.settings).toHaveBeenCalledWith({
    tab: 'knowledge-health',
    location: { tab: 'governance', restore: { type: 'source', ref: actual } }
  })
  expect(f.session).toHaveBeenCalledWith(
    expect.objectContaining({ governanceTarget: expect.objectContaining({ ref: actual }), governanceInspection: target })
  )
  if (target.type === 'unit')
    expect(f.read.mock.calls.some((call) => call[0].depth === 0 && call[0].focus.entityId === otherRef.entityId)).toBe(true)
})
it('preserves the selected native unit when an authorized graph refresh completes during navigation', async () => {
  const target: GovernanceTarget = { type: 'unit', span: { ...span, rootRef: ref } }
  let projection = withTarget(target)
  f.read.mockImplementation(async (input) => ({ ok: true, data: input.depth === 0 ? freshView(input.focus) : projection }))
  let finish!: (value: boolean) => void
  f.settings.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  await mount()
  await click('[data-governance-target-id="' + target.span.unitId + '"]')
  expect(f.settings).toHaveBeenCalledOnce()
  expect(f.session).not.toHaveBeenCalled()
  projection = {
    ...projection,
    graph: {
      ...projection.graph,
      nodes: projection.graph.nodes.map((node) => ({ ...node, title: 'Refreshed authorized title' }))
    }
  }
  await act(async () => {
    for (const callback of events.get('knowledgeHealth:changed') ?? []) callback()
  })
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(host.textContent).toContain('Refreshed authorized title')
  })
  await act(async () => finish(true))
  await flush()
  expect(f.session).toHaveBeenCalledExactlyOnceWith({
    governanceTarget: { ref, revisionId: target.span.revisionId },
    governanceInspection: target
  })
})

it('review: a late settings receipt cannot write an exact target into a retired governance session', async () => {
  const target: GovernanceTarget = { type: 'manifest', vaultId: 'vault', manifestId: id(30) }
  f.read.mockImplementation(async (input) => ({ ok: true, data: input.depth === 0 ? freshView(input.focus) : withTarget(target) }))
  let finish!: (value: boolean) => void
  f.settings.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  await mount()
  const buttons = host.querySelectorAll('[data-testid="governance-target"]')
  await act(async () => buttons[buttons.length - 1].dispatchEvent(new window.Event('click', { bubbles: true })))
  await flush()
  expect(f.settings).toHaveBeenCalledOnce()
  await act(async () => {
    f.location = { ...f.location, authorityGeneration: 2 }
    for (const callback of events.get('knowledge:invalidated') ?? []) callback()
  })
  await flush()
  await act(async () => finish(true))
  await flush()
  expect(f.session).not.toHaveBeenCalled()
})

it('review: only the latest clicked record can consume a delayed fresh navigation reply', async () => {
  const first: GovernanceTarget = { type: 'manifest', vaultId: 'vault', manifestId: id(90) },
    second: GovernanceTarget = { type: 'draft', ref, revisionId: id(91), draftId: id(92) },
    data = withTarget(first)
  data.detail!.lineage!.items.push({ ...withTarget(second).detail!.lineage!.items[0], id: 'second-edge' })
  f.read.mockResolvedValue({ ok: true, data })
  await mount()
  let finish!: (value: unknown) => void
  f.read
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    .mockImplementation(async (input) => ({ ok: true, data: freshView(input.focus) }))
  await click(`[data-governance-target-id="${id(90)}"]`)
  expect(finish).toBeTypeOf('function')
  await click(`[data-governance-target-id="${id(92)}"]`)
  expect(f.session).toHaveBeenCalledWith(expect.objectContaining({ governanceInspection: second }))
  await act(async () => finish({ ok: true, data: freshView(ref) }))
  await flush()
  expect(f.settings).toHaveBeenCalledOnce()
  expect(f.session).toHaveBeenCalledOnce()
  expect(f.session.mock.calls[0][0].governanceInspection).toEqual(second)
})

it('review: a rendered-node open navigates only after a successful fresh authorized read', async () => {
  await mount()
  expect(f.read).toHaveBeenCalledOnce()
  await click('[data-testid="quality-canvas-open"]')
  expect(f.read).toHaveBeenCalledTimes(2)
  expect(f.read.mock.calls[1][0]).toMatchObject({ vaultId: 'vault', focus: ref, depth: 0, nodeLimit: 1, layers: ['source'] })
  expect(f.openNote).toHaveBeenCalledExactlyOnceWith('a')
  expect(f.openSource).not.toHaveBeenCalled()
})
