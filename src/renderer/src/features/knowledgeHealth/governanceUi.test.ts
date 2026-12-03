import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import type { HistoryPage, LineagePage } from '@shared/knowledgeGovernance'
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))

const id = (value: number) => `00000000-0000-7000-8000-${String(value).padStart(12, '0')}`,
  ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
  revision = { type: 'revision' as const, ref, revisionId: id(1) }
const lineage: LineagePage = {
  subject: { target: { type: 'source', ref }, visibility: 'available', reasonCode: null },
  coverage: { state: 'partial', reasonCodes: ['GOVERNANCE_HISTORY_COMPLETENESS_NOT_ESTABLISHED'] },
  items: [
    {
      id: 'actual-edge',
      from: revision,
      to: { type: 'manifest', vaultId: 'vault', manifestId: id(2) },
      relation: 'contains',
      basis: 'system',
      validation: 'verified',
      visibility: 'broken',
      reasonCode: 'MISSING_BOUND_REVISION',
      provenance: [{ table: 'index_manifest_entries', id: 'actual-entry' }]
    }
  ],
  nextCursor: 'real-lineage-cursor',
  total: { state: 'unknown', value: null, reasonCode: 'GOVERNANCE_HISTORY_COMPLETENESS_NOT_ESTABLISHED' }
}
const history: HistoryPage = {
  ...lineage,
  nextCursor: null,
  items: [
    {
      id: 'actual-history',
      ref,
      revisionId: id(1),
      target: revision,
      action: 'parse',
      at: 1,
      auditId: null,
      author: null,
      reason: null,
      visibility: 'available',
      reasonCode: null,
      provenance: [{ table: 'representation_revisions', id: id(1) }]
    }
  ]
}
let root: Root, container: HTMLElement
beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})
const click = (selector: string) =>
  act(async () => container.querySelector(selector)!.dispatchEvent(new window.Event('click', { bubbles: true })))

it('shows actual local edges, their broken state and unknown total without inventing a complete hierarchy', async () => {
  const { LineageTree } = await import('./LineageTree'),
    open = vi.fn(),
    next = vi.fn()
  await act(async () => root.render(createElement(LineageTree, { page: lineage, onOpen: open, onNext: next })))
  expect(container.querySelectorAll('[data-testid="governance-edge"]')).toHaveLength(1)
  expect(container.querySelector('[data-testid="governance-total"]')?.textContent).toBe('unknown')
  expect(container.textContent).toContain('MISSING_BOUND_REVISION')
  expect(container.textContent).toContain('actual-entry')
  expect(container.querySelector('[role="tree"]')).toBeNull()
  await click('[data-testid="governance-lineage-next"]')
  expect(next).toHaveBeenCalledWith('real-lineage-cursor')
  // A broken observation cannot be used as a body-reading grant.
  expect(container.querySelector<HTMLButtonElement>('[data-testid="governance-target"]')?.disabled).toBe(true)
  expect(open).not.toHaveBeenCalled()
})

it('forwards only the real endpoint identity of an available relation', async () => {
  const { LineageTree } = await import('./LineageTree'),
    open = vi.fn()
  await act(async () =>
    root.render(
      createElement(LineageTree, {
        page: { ...lineage, items: [{ ...lineage.items[0], visibility: 'available', reasonCode: null }] },
        onOpen: open
      })
    )
  )
  await click('[data-testid="governance-target"]')
  expect(open).toHaveBeenCalledWith(revision)
})

it('redacts all record identities under a restricted subject even if an obsolete page still contains them', async () => {
  const { LineageTree } = await import('./LineageTree')
  await act(async () =>
    root.render(
      createElement(LineageTree, { page: { ...lineage, subject: { ...lineage.subject, visibility: 'restricted' } }, onOpen: vi.fn() })
    )
  )
  expect(container.textContent).not.toContain('actual-entry')
  expect(container.textContent).not.toContain(id(1))
  expect(container.querySelectorAll('[data-testid="governance-target"]')).toHaveLength(0)
})

it('retains unknown author and audit identity and compares only the exact recorded version', async () => {
  const { RevisionHistory } = await import('./RevisionHistory'),
    choose = vi.fn(),
    open = vi.fn()
  await act(async () => root.render(createElement(RevisionHistory, { page: history, onOpen: open, onChooseVersion: choose })))
  expect(container.querySelector('[data-testid="governance-history-author"]')?.textContent).toBe('unknown')
  expect(container.querySelector('[data-testid="governance-history-audit"]')?.textContent).toBe('unknown')
  await click('[data-testid="governance-compare-before"]')
  expect(choose).toHaveBeenCalledWith({ revisionId: id(1), at: history.items[0].at }, 'before')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="governance-restore"]')?.disabled).toBe(true)
})
