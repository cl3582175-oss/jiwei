import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs } from '@shared/knowledgeHealth'
import type { GovernanceDetail, GovernanceDetailInput } from '@shared/knowledgeGovernance'
import { healthLocation } from './location'
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))

const fixture = vi.hoisted(() => ({
  detail: vi.fn(),
  open: vi.fn(),
  gate: vi.fn(),
  answer: vi.fn(),
  events: new Map<string, Set<() => void>>()
}))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
  target = { type: 'manifest' as const, vaultId: 'vault', manifestId: id(1) },
  manifest: GovernanceDetail = {
    state: 'available',
    subject: { target, visibility: 'available', reasonCode: null },
    detail: {
      type: 'manifest',
      purpose: 'ingest',
      state: 'superseded',
      memberHash: 'a'.repeat(64),
      base: null,
      active: { target: { ...target, manifestId: id(2) }, sequence: 7 },
      embeddingProfileId: null,
      compatibilityEpoch: null
    },
    items: [{ type: 'member', target: { type: 'revision', ref, revisionId: id(3) } }],
    nextCursor: 'actual-cursor',
    total: { state: 'unknown', value: null, reasonCode: 'RELATED_RECORDS_NOT_DISCLOSED' },
    coverage: { state: 'partial', reasonCodes: ['LOCAL_TARGET_DETAILS_ONLY'] },
    provenance: [{ table: 'index_manifests', id: id(1) }]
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
  fixture.detail.mockImplementation(async (input: GovernanceDetailInput) => ({
    ok: true,
    data: input.cursor ? { ...manifest, items: [], nextCursor: null } : manifest
  }))
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        governanceDetail: fixture.detail
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, cb: () => void) => {
        const callbacks = fixture.events.get(event) ?? new Set()
        callbacks.add(cb)
        fixture.events.set(event, callbacks)
        return () => callbacks.delete(cb)
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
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
async function render(selected: GovernanceDetailInput['target'] = target, advanced = false) {
  const module = await import('./GovernanceTargetDetails').catch(() => null)
  expect(module?.GovernanceTargetDetails, 'governance targets need exact owner details, not an identity placeholder').toBeTypeOf('function')
  await act(async () =>
    root.render(
      createElement(module!.GovernanceTargetDetails, {
        source: ref,
        target: selected,
        advanced,
        onOpen: fixture.open,
        onGate: fixture.gate,
        onAnswer: fixture.answer,
        onClose() {}
      })
    )
  )
}
it('reads the exact retained manifest, keeps unknown counts and pages through the actual returned cursor', async () => {
  await render()
  expect(fixture.detail).toHaveBeenLastCalledWith({ ref, target, pageSize: 50 })
  expect(container.querySelector('[data-testid="governance-detail-total"]')?.textContent).toBe('unknown')
  expect(container.textContent).not.toContain(id(1))
  expect(container.textContent).not.toContain(id(2))
  expect(container.textContent).not.toContain(id(3))
  expect(container.textContent).not.toContain('a'.repeat(64))
  expect(container.textContent).not.toContain('LOCAL_TARGET_DETAILS_ONLY')
  await click(`[data-governance-target-id="${id(3)}"]`)
  expect(fixture.open).toHaveBeenCalledWith({ type: 'revision', ref, revisionId: id(3) })
  await render(target, true)
  const technical = [...container.querySelectorAll('details:not([open]) div')].find((body) => body.textContent?.includes(id(1)))
  expect(technical?.textContent).toContain('LOCAL_TARGET_DETAILS_ONLY')
  await click('[data-testid="governance-detail-next"]')
  expect(fixture.detail).toHaveBeenLastCalledWith({ ref, target, pageSize: 50, cursor: 'actual-cursor' })
  await click('[data-testid="governance-detail-gate"]')
  expect(fixture.gate).toHaveBeenCalledWith(id(1))
})
it('keeps a historical publication sequence unknown and links its actual frozen evaluation without treating it as a trace ID', async () => {
  const publication = { type: 'publication' as const, vaultId: 'vault', publicationId: id(4) }
  fixture.detail.mockResolvedValue({
    ok: true,
    data: {
      ...manifest,
      subject: { ...manifest.subject, target: publication },
      detail: {
        type: 'publication',
        action: 'publish',
        at: 1,
        from: null,
        to: target,
        rollbackOf: null,
        sequence: { state: 'unknown', value: null, reasonCode: 'PUBLICATION_SEQUENCE_NOT_RETAINED' },
        gate: { gateRunId: id(5), evalRunId: id(6), policyId: id(7), decision: 'pass' }
      },
      items: [],
      nextCursor: null
    }
  })
  await render(publication)
  expect(container.querySelector('[data-testid="governance-publication-sequence"]')?.textContent).toBe('unknown')
  await click('[data-testid="governance-detail-gate"]')
  expect(fixture.gate).toHaveBeenCalledWith(id(1), id(6))
  expect(fixture.open).not.toHaveBeenCalled()
})
it('rejects a replacement target instead of rendering another manifest as the requested identity', async () => {
  fixture.detail.mockResolvedValue({
    ok: true,
    data: { ...manifest, subject: { ...manifest.subject, target: { ...target, manifestId: id(99) } } }
  })
  await render(target, true)
  expect(container.textContent).toContain('STALE_INPUT')
  expect(container.textContent).not.toContain('a'.repeat(64))
})
it('clears an authorized target on invalidation and cannot restore metadata from its delayed response', async () => {
  let resolve!: (value: unknown) => void
  fixture.detail.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await act(async () => {
    fixture.events.get('knowledge:invalidated')?.forEach((cb) => cb())
    resolve({ ok: true, data: manifest })
  })
  expect(container.textContent).not.toContain('a'.repeat(64))
  expect(container.querySelector('[data-testid="governance-detail-gate"]')).toBeNull()
})
