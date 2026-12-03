import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs, type DraftView } from '@shared/knowledgeHealth'
import type { LineagePage } from '@shared/knowledgeGovernance'
import type { SourceSpanRef } from '@shared/ragCore'
import { healthLocation } from './location'

vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
vi.mock('../workspace/PdfReadingSurface', () => ({ openPdfReadingSurface: vi.fn() }))
const fixture = vi.hoisted(() => ({ load: vi.fn(), events: new Map<string, Set<() => void>>() }))
const id = (value: number) => `00000000-0000-7000-8000-${String(value).padStart(12, '0')}`,
  ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
  target = { type: 'draft' as const, ref, revisionId: id(1), draftId: id(2) },
  constraint = { type: 'constraint' as const, ref, revisionId: id(1), constraintId: id(3) },
  span: SourceSpanRef = {
    rootRef: ref,
    revisionId: id(1),
    sourceSnapshotHash: 'a'.repeat(64),
    unitId: id(4),
    view: 'original',
    location: { kind: 'native', recordId: 'actual-segment', revisionId: id(1), precision: 'unit', validationStatus: 'verified' }
  },
  draft: DraftView = {
    draftId: id(2),
    ref,
    baseRevisionId: id(1),
    editSequence: 7,
    constraintIds: [id(3), id(5)],
    affectedUnitIds: [id(4)],
    validity: 'valid',
    conflicts: [],
    canUndo: true,
    canRedo: false,
    patches: [
      {
        type: 'aux_edit',
        operationId: id(6),
        baseRevisionId: id(1),
        anchor: span,
        beforeHash: 'b'.repeat(64),
        unitRef: span,
        field: 'label',
        value: 'PRIVATE_PATCH_BODY',
        origin: 'human',
        reason: 'PRIVATE_SAVED_REASON'
      }
    ]
  },
  lineage: LineagePage = {
    subject: { target: { type: 'source', ref }, visibility: 'available', reasonCode: null },
    coverage: { state: 'partial', reasonCodes: ['GOVERNANCE_HISTORY_COMPLETENESS_NOT_ESTABLISHED'] },
    total: { state: 'unknown', value: null, reasonCode: 'GOVERNANCE_HISTORY_COMPLETENESS_NOT_ESTABLISHED' },
    nextCursor: 'unread-page',
    items: [
      {
        id: 'actual-draft-membership',
        from: target,
        to: constraint,
        relation: 'contains',
        basis: 'human',
        validation: 'verified',
        visibility: 'available',
        reasonCode: null,
        provenance: [{ table: 'manual_unit_constraints', id: id(3) }]
      },
      {
        id: 'actual-constraint-anchor',
        from: constraint,
        to: { type: 'unit', span },
        relation: 'bound_to',
        basis: 'human',
        validation: 'verified',
        visibility: 'available',
        reasonCode: 'SAVED_INTENT_NOT_PUBLICATION',
        provenance: [{ table: 'manual_unit_constraints', id: id(3) }]
      }
    ]
  }
let root: Root, container: HTMLElement
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  fixture.events.clear()
  fixture.load.mockResolvedValue({ ok: true, data: draft })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        loadDraft: fixture.load
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, callback: () => void) => {
        const listeners = fixture.events.get(event) ?? new Set()
        listeners.add(callback)
        fixture.events.set(event, listeners)
        return () => listeners.delete(callback)
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  healthLocation.updateSession({ scope: { type: 'current' } })
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  healthLocation.invalidateSession()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})
const click = (selector: string) =>
  act(async () => container.querySelector(selector)!.dispatchEvent(new window.Event('click', { bubbles: true })))
async function renderDraft(value = target, onOpen = vi.fn(), advanced = false) {
  const { GovernanceDraftDetails } = await import('./GovernanceDraftDetails')
  await act(async () => root.render(createElement(GovernanceDraftDetails, { target: value, onOpen, advanced, onClose: () => {} })))
}

it('reads an exact saved draft and shows its current edit sequence without equating constraints with patches', async () => {
  const open = vi.fn()
  await renderDraft(target, open)
  expect(fixture.load).toHaveBeenCalledExactlyOnceWith({ ref, baseRevisionId: id(1), draftId: id(2) })
  expect(container.querySelector('[data-testid="governance-draft-sequence"]')?.textContent).toBe('7')
  expect(container.textContent).toContain('draftCurrentHelp')
  expect(container.textContent).toContain('PRIVATE_PATCH_BODY')
  expect(container.textContent).toContain('PRIVATE_SAVED_REASON')
  expect(container.querySelectorAll('[data-testid="governance-draft-patch"]')).toHaveLength(1)
  expect(container.textContent).not.toContain(id(1))
  expect(container.textContent).not.toContain(id(2))
  expect(container.querySelectorAll('[data-testid="governance-draft-constraint"]')).toHaveLength(0)
  await renderDraft(target, open, true)
  expect(container.querySelectorAll('[data-testid="governance-draft-constraint"]')).toHaveLength(2)
  await click('[data-testid="governance-draft-anchor"]')
  expect(open).toHaveBeenCalledWith({ type: 'unit', span })
})

it('rejects a returned draft identity mismatch and never falls back to another current draft', async () => {
  await renderDraft({ ...target, draftId: id(9) }, vi.fn(), true)
  expect(container.textContent).toContain('STALE_INPUT')
  expect(container.textContent).not.toContain('PRIVATE_PATCH_BODY')
  expect(fixture.load).toHaveBeenCalledExactlyOnceWith({ ref, baseRevisionId: id(1), draftId: id(9) })
})

it('reports a historical or closed draft rejected by its owner without loading a replacement draft', async () => {
  fixture.load.mockResolvedValue({ ok: false, error: { code: 'DRAFT_CONFLICT', message: 'DRAFT_CONFLICT', retryable: false } })
  await renderDraft(target, vi.fn(), true)
  expect(container.textContent).toContain('DRAFT_CONFLICT')
  expect(container.textContent).toContain('draftCurrentHelp')
  expect(container.querySelector('[data-testid="governance-draft-patch"]')).toBeNull()
  expect(fixture.load).toHaveBeenCalledTimes(1)
})

it('clears loaded draft bodies on invalidation and suppresses a delayed response after same-vault authority changes', async () => {
  await renderDraft()
  expect(container.textContent).toContain('PRIVATE_PATCH_BODY')
  await act(async () => [...(fixture.events.get('knowledge:invalidated') ?? [])].forEach((callback) => callback()))
  expect(container.textContent).not.toContain('PRIVATE_PATCH_BODY')
  expect(container.textContent).not.toContain('PRIVATE_SAVED_REASON')
  let resolve!: (value: { ok: true; data: DraftView }) => void
  fixture.load.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await click('[data-testid="governance-draft-refresh"]')
  await act(async () => {
    healthLocation.invalidateSession()
    resolve({ ok: true, data: draft })
  })
  expect(container.textContent).not.toContain('PRIVATE_PATCH_BODY')
})

it('uses only actual verified constraint-to-draft and constraint-to-unit relations', async () => {
  const { GovernanceConstraintDetails } = await import('./GovernanceConstraintDetails'),
    open = vi.fn()
  await act(async () =>
    root.render(createElement(GovernanceConstraintDetails, { target: constraint, page: lineage, onOpen: open, onClose: () => {} }))
  )
  expect(fixture.load).not.toHaveBeenCalled()
  expect(container.textContent).toContain('constraintBodyUnavailable')
  expect(container.textContent).not.toContain('SAVED_INTENT_NOT_PUBLICATION')
  expect(container.textContent).not.toContain(constraint.constraintId)
  await act(async () =>
    root.render(
      createElement(GovernanceConstraintDetails, { target: constraint, page: lineage, onOpen: open, advanced: true, onClose: () => {} })
    )
  )
  expect(container.textContent).toContain('SAVED_INTENT_NOT_PUBLICATION')
  await click('[data-testid="governance-constraint-draft"]')
  expect(open).toHaveBeenLastCalledWith(target)
  await click('[data-testid="governance-constraint-anchor"]')
  expect(open).toHaveBeenLastCalledWith({ type: 'unit', span })
})

it('does not infer a constraint patch or owner from a partial page, wrong revision or restricted subject', async () => {
  const { GovernanceConstraintDetails } = await import('./GovernanceConstraintDetails'),
    open = vi.fn(),
    page = {
      ...lineage,
      items: lineage.items.map((edge) => ({
        ...edge,
        from: edge.from.type === 'draft' ? { ...edge.from, revisionId: id(99) } : { ...constraint, revisionId: id(99) }
      }))
    }
  await act(async () =>
    root.render(createElement(GovernanceConstraintDetails, { target: constraint, page, onOpen: open, onClose: () => {} }))
  )
  expect(container.querySelector('[data-testid="governance-constraint-draft"]')).toBeNull()
  expect(container.querySelector('[data-testid="governance-constraint-anchor"]')).toBeNull()
  expect(container.textContent).toContain('constraintRelationsMissing')
  await act(async () =>
    root.render(
      createElement(GovernanceConstraintDetails, {
        target: constraint,
        page: { ...lineage, subject: { ...lineage.subject, visibility: 'restricted' } },
        onOpen: open,
        onClose: () => {}
      })
    )
  )
  expect(container.textContent).not.toContain(id(3))
  expect(container.querySelector('[data-testid="governance-constraint-draft"]')).toBeNull()
})

it('revalidates on focus with the same exact draft identity and clears the old body before the read completes', async () => {
  await renderDraft()
  let resolve!: (value: unknown) => void
  fixture.load.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await act(async () => window.dispatchEvent(new window.Event('focus')))
  expect(container.textContent).not.toContain('PRIVATE_PATCH_BODY')
  expect(fixture.load).toHaveBeenLastCalledWith({ ref, baseRevisionId: id(1), draftId: id(2) })
  await act(async () => resolve({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED', retryable: false } }))
  expect(container.textContent).toContain('restricted')
  expect(container.textContent).not.toContain('RESTRICTED')
})

it('opens the exact draft from the mounted governance lineage instead of leaving the target as an identity placeholder', async () => {
  const { GovernanceTab } = await import('./GovernanceTab'),
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }),
    capability = { status: 'unknown', reasonCode: 'ENGINEERING_COMPONENT_INPUT' }
  Object.assign(window.jiwei.knowledgeHealth, {
    listSources: async () => ({
      ok: true,
      data: {
        items: [
          {
            ref,
            title: 'Fixture source',
            format: 'text',
            sourceKind: 'text',
            privacy: 'ai_allowed',
            capabilities: { parse: capability, preview: capability, locate: capability, edit: capability },
            stages: [],
            status: 'unknown',
            issueCount: { state: 'unknown', value: null, reasonCode: 'NOT_CHECKED' },
            checkedAt: { state: 'unknown', value: null, reasonCode: 'NOT_CHECKED' }
          }
        ],
        nextCursor: null,
        total: { state: 'known', value: 1 },
        filterSnapshotId: 'fixture-source-page'
      }
    }),
    lineage: async () => ({ ok: true, data: lineage }),
    history: async () => ({ ok: true, data: { ...lineage, items: [], nextCursor: null } })
  })
  healthLocation.updateSession({ governanceTarget: { ref } })
  notifyManager.setNotifyFunction((callback) => {
    void act(callback)
  })
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(GovernanceTab, { advanced: true }))))
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(container.querySelector('[data-testid="governance-target"]')).not.toBeNull()
    })
    await click('[data-testid="governance-target"]')
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(container.querySelector('[data-testid="governance-draft-details"]')?.textContent).toContain('PRIVATE_PATCH_BODY')
    })
    expect(fixture.load).toHaveBeenCalledExactlyOnceWith({ ref, baseRevisionId: id(1), draftId: id(2) })
  } finally {
    await act(async () => root.render(null))
    client.clear()
    notifyManager.setNotifyFunction((callback) => callback())
  }
})
