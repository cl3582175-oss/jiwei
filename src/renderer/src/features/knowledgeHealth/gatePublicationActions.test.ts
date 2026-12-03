import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs, type GateContext, type PublicationPreview, type RejectionPreview } from '@shared/knowledgeHealth'
import { healthLocation } from './location'
import { knowledgeHealthEn } from './messages'
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))

const fixture = vi.hoisted(() => ({
  publishPreview: vi.fn(),
  publishConfirm: vi.fn(),
  rejectPreview: vi.fn(),
  rejectConfirm: vi.fn(),
  events: new Map<string, Set<() => void>>()
}))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  hash = 'a'.repeat(64),
  context: GateContext = {
    vaultId: 'vault',
    candidate: {
      manifestId: id(1),
      baseManifestId: id(2),
      purpose: 'health_correction',
      state: 'candidate_ready',
      version: 3,
      currentness: { state: 'current', reasonCodes: [] }
    },
    active: { manifestId: id(2), sequence: 7 },
    evaluations: { items: [], nextCursor: null, total: { state: 'known', value: 0 } },
    selectedEvaluation: null,
    frozenPolicy: null,
    currentPolicyVersion: null,
    policyReasonCode: 'NO_EVALUATION_SELECTED'
  },
  preview: PublicationPreview = {
    previewToken: id(3),
    expiresAt: Date.now() + 600000,
    vaultId: 'vault',
    scopeHash: hash,
    baseManifestId: id(2),
    permissionHash: hash,
    configurationHash: hash,
    fromManifestId: id(2),
    toManifestId: id(1),
    expectedActiveSequence: 7,
    action: 'publish',
    gate: { decision: 'unconfigured', policyVersion: null, rules: [], caseVerdicts: [], reasons: ['QUALITY_GATE_NOT_COLLECTED'] },
    integrity: 'complete',
    impact: {
      sourceRefs: [],
      semanticUnitIds: [],
      projectionIds: [],
      indexIds: [id(1)],
      evidenceBundleIds: [],
      caseIds: [],
      citationCount: { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' },
      caseCount: { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' },
      unencodedSpans: [],
      overrideConflicts: []
    }
  },
  rejection: RejectionPreview = {
    previewToken: id(4),
    expiresAt: Date.now() + 600000,
    vaultId: 'vault',
    scopeHash: hash,
    baseManifestId: id(2),
    permissionHash: hash,
    configurationHash: hash,
    candidateManifestId: id(1),
    expectedCandidateVersion: 3,
    jobsToCancel: [id(5)],
    retainedPins: [{ kind: 'reader', count: 2 }],
    releasablePins: 1,
    reason: null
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
  fixture.publishPreview.mockResolvedValue({ ok: true, data: preview })
  fixture.publishConfirm.mockResolvedValue({ ok: true, data: { fromManifestId: id(2), toManifestId: id(1), sequence: 8, auditId: id(6) } })
  fixture.rejectPreview.mockResolvedValue({ ok: true, data: rejection })
  fixture.rejectConfirm.mockResolvedValue({
    ok: true,
    data: {
      candidateId: id(1),
      state: 'rejecting',
      auditId: id(6),
      activeManifestId: id(2),
      cleanup: 'waiting_for_safe_cancel',
      retainedPinCount: 2
    }
  })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        previewPublication: fixture.publishPreview,
        confirmPublication: fixture.publishConfirm,
        previewRejection: fixture.rejectPreview,
        confirmRejection: fixture.rejectConfirm
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, cb: () => void) => {
        const listeners = fixture.events.get(event) ?? new Set()
        listeners.add(cb)
        fixture.events.set(event, listeners)
        return () => listeners.delete(cb)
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
async function render(value = context) {
  const { GatePublicationActions } = await import('./GatePublicationActions')
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: { knowledgeHealth: knowledgeHealthEn } } } })
  await act(async () => root.render(createElement(I18nextProvider, { i18n }, createElement(GatePublicationActions, { context: value }))))
}

it('uses real active sequence and candidate version and keeps an unconfigured preview unconfirmable', async () => {
  await render()
  await click('[data-testid="gate-preview-publish"]')
  expect(fixture.publishPreview).toHaveBeenCalledWith({
    vaultId: 'vault',
    target: { type: 'candidate', candidateManifestId: id(1) },
    expectedActiveSequence: 7
  })
  expect(container.textContent).toContain('No release check has been recorded for this evaluation.')
  expect(container.textContent).not.toContain('QUALITY_GATE_NOT_COLLECTED')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="gate-confirm"]')!.disabled).toBe(true)
  expect(fixture.publishConfirm).not.toHaveBeenCalled()
})
it('requires a separate explicit confirm and preserves its exact idempotency key across a retry', async () => {
  fixture.publishPreview.mockResolvedValue({ ok: true, data: { ...preview, gate: { ...preview.gate, decision: 'pass' } } })
  fixture.publishConfirm.mockRejectedValueOnce(new Error('transport failed'))
  await render()
  await click('[data-testid="gate-preview-publish"]')
  expect(fixture.publishConfirm).not.toHaveBeenCalled()
  await click('[data-testid="gate-confirm"]')
  await click('[data-testid="gate-confirm"]')
  expect(fixture.publishConfirm.mock.calls[0][0]).toEqual(fixture.publishConfirm.mock.calls[1][0])
  expect(fixture.publishConfirm.mock.calls[0][0].previewToken).toBe(id(3))
  const receipt = container.querySelector('[data-testid="gate-publication-receipt"]')!
  expect(receipt.textContent).toContain('publicationRecorded')
  expect(receipt.textContent).not.toContain(id(1))
  expect(receipt.textContent).not.toContain(id(6))
  await act(async () => healthLocation.update({ mode: 'advanced' }))
  expect(receipt.querySelector('details')?.textContent).toContain(id(1))
  expect(receipt.querySelector('details')?.textContent).toContain(id(6))
})
it('keeps ingest rollback eligibility separate from an incomparable quality gate', async () => {
  fixture.publishPreview.mockResolvedValue({
    ok: true,
    data: {
      ...preview,
      action: 'rollback',
      gate: { ...preview.gate, decision: 'incomparable', reasons: ['INGEST_HISTORY_HAS_NO_QUALITY_GATE'] },
      rollbackEligibility: { state: 'eligible', publicationId: id(9), conflictingJobIds: [], reasons: [] }
    }
  })
  await render({ ...context, candidate: { ...context.candidate, purpose: 'ingest', state: 'superseded' } })
  await click('[data-testid="gate-preview-rollback"]')
  expect(fixture.publishPreview).toHaveBeenCalledWith({
    vaultId: 'vault',
    target: { type: 'rollback', rollbackToManifestId: id(1) },
    expectedActiveSequence: 7
  })
  expect(container.querySelector('[data-testid="gate-decision"]')?.getAttribute('data-decision')).toBe('incomparable')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="gate-confirm"]')!.disabled).toBe(false)
})
it('displays actual rollback conflicts and unknown impacts without confirming or filling zero', async () => {
  fixture.publishPreview.mockResolvedValue({
    ok: true,
    data: {
      ...preview,
      action: 'rollback',
      rollbackEligibility: {
        state: 'blocked',
        publicationId: null,
        conflictingJobIds: [id(8)],
        reasons: ['CANCEL_CANDIDATE_AND_REPREVIEW']
      }
    }
  })
  await render({ ...context, candidate: { ...context.candidate, state: 'superseded' } })
  await click('[data-testid="gate-preview-rollback"]')
  expect(container.textContent).toContain('Cancel the conflicting candidate build and preview the rollback again.')
  expect(container.textContent).not.toContain(id(8))
  expect(container.textContent).not.toContain('CANCEL_CANDIDATE_AND_REPREVIEW')
  expect(container.querySelector('[data-testid="gate-impact-cases"]')?.textContent).toBe('unknown')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="gate-confirm"]')!.disabled).toBe(true)
  await act(async () => healthLocation.update({ mode: 'advanced' }))
  const details = Array.from(container.querySelectorAll('details')).map((item) => item.textContent)
  expect(details.some((text) => text?.includes(id(8)) && text.includes('CANCEL_CANDIDATE_AND_REPREVIEW'))).toBe(true)
})
it('preserves an actual rejecting result and its delayed cleanup instead of reporting rejection complete', async () => {
  await render()
  await click('[data-testid="gate-preview-reject"]')
  expect(fixture.rejectPreview).toHaveBeenCalledWith({ vaultId: 'vault', candidateManifestId: id(1), expectedCandidateVersion: 3 })
  expect(fixture.rejectConfirm).not.toHaveBeenCalled()
  await click('[data-testid="gate-confirm"]')
  expect(container.querySelector('[data-testid="gate-rejection-receipt"]')?.getAttribute('data-state')).toBe('rejecting')
  expect(container.textContent).toContain('waiting_for_safe_cancel')
})
it('clears a preview on authority invalidation and ignores its delayed replacement', async () => {
  let resolve!: (value: unknown) => void
  fixture.publishPreview.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await click('[data-testid="gate-preview-publish"]')
  await act(async () => {
    healthLocation.invalidateSession()
    ;[...(fixture.events.get('knowledge:invalidated') ?? [])].forEach((cb) => cb())
    resolve({ ok: true, data: preview })
  })
  expect(container.querySelector('[data-testid="gate-confirm"]')).toBeNull()
})
it('retains the committed receipt when its own health notification arrives before the confirm response', async () => {
  fixture.publishPreview.mockResolvedValue({ ok: true, data: { ...preview, gate: { ...preview.gate, decision: 'pass' } } })
  fixture.publishConfirm.mockImplementation(async () => {
    ;[...(fixture.events.get('knowledgeHealth:changed') ?? [])].forEach((cb) => cb())
    return { ok: true, data: { fromManifestId: id(2), toManifestId: id(1), sequence: 8, auditId: id(6) } }
  })
  await render()
  await click('[data-testid="gate-preview-publish"]')
  await click('[data-testid="gate-confirm"]')
  const receipt = container.querySelector('[data-testid="gate-publication-receipt"]')!
  expect(receipt.textContent).toContain('publicationRecorded')
  await act(async () => healthLocation.update({ mode: 'advanced' }))
  expect(receipt.querySelector('details')?.textContent).toContain(id(6))
})
it('does not invent an active sequence when the actual pointer is unavailable', async () => {
  await render({ ...context, active: null })
  expect(container.querySelector<HTMLButtonElement>('[data-testid="gate-preview-publish"]')!.disabled).toBe(true)
  expect(container.querySelector<HTMLButtonElement>('[data-testid="gate-preview-reject"]')!.disabled).toBe(true)
  expect(fixture.publishPreview).not.toHaveBeenCalled()
})
