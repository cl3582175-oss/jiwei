import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import type { JobHandle, ReexecutionContext, ReexecutionJobStatus, WorkPreview } from '@shared/knowledgeHealth'
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))

const fixture = vi.hoisted(() => ({ preview: vi.fn(), confirm: vi.fn(), status: vi.fn(), open: vi.fn() }))
const id = '00000000-0000-7000-8000-000000000001',
  runId = '00000000-0000-7000-8000-000000000002'
const context: ReexecutionContext = {
  state: 'ready',
  request: {
    type: 'reexecute',
    origin: { type: 'query', query: 'Independent test query' },
    scope: { vaultId: 'vault', hardScope: [], conversationId: null, projectId: null },
    configuration: { manifestId: id, embeddingProfileId: null, modelProfileId: null, strategyHash: 'a'.repeat(64) },
    includeAnswer: false
  },
  reasonCodes: [],
  answer: { state: 'blocked', modelTarget: null, reasonCodes: [] },
  externalStateReproduced: false
}
const preview: WorkPreview = {
  previewToken: id,
  expiresAt: Date.now() + 600000,
  vaultId: 'vault',
  scopeHash: 'a'.repeat(64),
  baseManifestId: id,
  permissionHash: 'a'.repeat(64),
  configurationHash: 'a'.repeat(64),
  work: context.request!,
  actualTargets: [],
  requiredCapabilities: [],
  unprocessed: [],
  authorizations: [],
  cost: { state: 'unknown', value: null, reasonCode: 'NOT_EXECUTED' },
  budget: { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 1, maxCost: 0, currency: 'USD' },
  budgetState: 'within',
  evaluation: null
}
const job: JobHandle = { vaultId: 'vault', jobId: id, status: 'queued', actualTargets: [], unprocessed: [] }
let domRoot: Root, client: QueryClient, container: HTMLElement
beforeEach(() => {
  notifyManager.setNotifyFunction((callback) => {
    void act(callback)
  })
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: { knowledgeHealth: { previewWork: fixture.preview, confirmWork: fixture.confirm, workStatus: fixture.status } }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', { configurable: true, value: { on: () => () => {} } })
  fixture.preview.mockResolvedValue({ ok: true, data: preview })
  fixture.confirm.mockResolvedValue({ ok: true, data: job })
  fixture.status.mockResolvedValue({ ok: true, data: { jobId: id, status: 'complete', runId, parentRunId: null, reasonCodes: [] } })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = document.getElementById('root')!
  domRoot = createRoot(container)
})
afterEach(async () => {
  await act(async () => domRoot.unmount())
  client.clear()
  notifyManager.setNotifyFunction((callback) => callback())
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})
async function click(selector: string) {
  await act(async () => container.querySelector(selector)!.dispatchEvent(new window.Event('click', { bubbles: true })))
}
async function start() {
  const { ReexecutionPanel } = await import('./ReexecutionPanel')
  await act(async () =>
    domRoot.render(createElement(QueryClientProvider, { client }, createElement(ReexecutionPanel, { context, onOpenRun: fixture.open })))
  )
  await click('[data-testid="health-reexecution-preview-button"]')
  await click('[data-testid="health-reexecution-confirm"]')
}
async function rendered(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {})
    check()
  })
}
it('keeps the existing reexecution response shape and opens only its actual run identity', async () => {
  await start()
  expect(fixture.preview.mock.calls[0][0].includeAnswer).toBe(false)
  await rendered(() => expect(container.textContent).toContain('openNewRun'))
  const open = [...container.querySelectorAll('button')].find((button) => button.textContent === 'openNewRun')!
  await act(async () => open.dispatchEvent(new window.Event('click', { bubbles: true })))
  expect(fixture.open).toHaveBeenCalledWith(runId)
})
it('rejects an unexpected evaluation status instead of displaying it as a completed reexecution', async () => {
  fixture.status.mockResolvedValue({
    ok: true,
    data: { kind: 'evaluate', jobId: id, evalRunId: runId, evalPlanId: id, status: 'complete', reasonCodes: [] }
  })
  await start()
  await rendered(() => expect(container.textContent).toContain('UNSUPPORTED'))
  expect(container.textContent).not.toContain('openNewRun')
  expect(fixture.open).not.toHaveBeenCalled()
})
it('uses the explicit ready answer request as the initial mode and reports only actual confirmed job and status observations', async () => {
  const onJobCreated = vi.fn(),
    onJobStatus = vi.fn(),
    target = { providerId: 'configured-provider', model: 'configured-model', effort: 'off' as const },
    answerContext: ReexecutionContext = {
      ...context,
      request: { ...context.request!, includeAnswer: true, configuration: { ...context.request!.configuration, modelTarget: target } },
      answer: { state: 'available', modelTarget: target, reasonCodes: [] }
    },
    { ReexecutionPanel } = await import('./ReexecutionPanel')
  await act(async () =>
    domRoot.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(ReexecutionPanel, { context: answerContext, onOpenRun: fixture.open, onJobCreated, onJobStatus })
      )
    )
  )
  expect(container.querySelector<HTMLSelectElement>('[data-testid="health-reexecution-mode"]')!.value).toBe('answer')
  expect(fixture.preview).not.toHaveBeenCalled()
  expect(onJobCreated).not.toHaveBeenCalled()
  await click('[data-testid="health-reexecution-preview-button"]')
  expect(fixture.preview).toHaveBeenCalledExactlyOnceWith(answerContext.request)
  expect(onJobCreated).not.toHaveBeenCalled()
  await click('[data-testid="health-reexecution-confirm"]')
  expect(onJobCreated).toHaveBeenCalledExactlyOnceWith(job)
  await rendered(() =>
    expect(onJobStatus).toHaveBeenCalledWith({ jobId: id, status: 'complete', runId, parentRunId: null, reasonCodes: [] })
  )
})
it('does not publish a late job status to a retired parent owner', async () => {
  let resolve!: (value: { ok: true; data: ReexecutionJobStatus }) => void
  fixture.status.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  const onJobStatus = vi.fn(),
    { ReexecutionPanel } = await import('./ReexecutionPanel')
  await act(async () =>
    domRoot.render(
      createElement(QueryClientProvider, { client }, createElement(ReexecutionPanel, { context, onOpenRun: fixture.open, onJobStatus }))
    )
  )
  await click('[data-testid="health-reexecution-preview-button"]')
  await click('[data-testid="health-reexecution-confirm"]')
  await rendered(() => expect(fixture.status).toHaveBeenCalledTimes(1))
  await act(async () => domRoot.render(null))
  await act(async () => resolve({ ok: true, data: { jobId: id, status: 'complete', runId, parentRunId: null, reasonCodes: [] } }))
  expect(onJobStatus).not.toHaveBeenCalled()
})
