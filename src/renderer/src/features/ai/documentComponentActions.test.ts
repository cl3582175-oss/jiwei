import { afterEach, expect, it, vi } from 'vitest'
import { createDocumentComponentActions, watchDocumentComponentJobs } from './documentComponentActions'

afterEach(() => vi.useRealTimers())

it('waits for an explicit gesture, sends only the fixed engine, then tracks the returned formal job before refreshing', async () => {
  const order: string[] = [],
    bridge = { install: vi.fn(async () => ({ ok: true as const, data: { jobId: 'opaque-job' } })), cancel: vi.fn() },
    effects = {
      changed: () => {
        order.push('refresh')
      },
      queued: (id: string) => {
        order.push(id)
      },
      error: vi.fn()
    },
    actions = createDocumentComponentActions(bridge, effects)
  expect(bridge.install).not.toHaveBeenCalled()
  await actions.install('native')
  expect(bridge.install.mock.calls).toEqual([['native']])
  expect(order).toEqual(['opaque-job', 'refresh'])
  expect(bridge.cancel).not.toHaveBeenCalled()
  expect(effects.error).not.toHaveBeenCalled()
})

it('does not report a canceled folder picker as installation success', async () => {
  const queued = vi.fn(),
    changed = vi.fn(),
    error = vi.fn(),
    actions = createDocumentComponentActions(
      { install: async () => ({ ok: true, data: { jobId: null } }), cancel: vi.fn() },
      { queued, changed, error }
    )
  await actions.install('docling')
  expect(queued).not.toHaveBeenCalled()
  expect(error).not.toHaveBeenCalled()
  expect(changed).toHaveBeenCalledOnce()
})

it('cancels only the returned job and refreshes actual component status', async () => {
  const cancel = vi.fn(async () => ({ ok: true as const, data: undefined })),
    changed = vi.fn(),
    actions = createDocumentComponentActions({ install: vi.fn(), cancel }, { queued: vi.fn(), changed, error: vi.fn() })
  await actions.cancel('opaque-job')
  expect(cancel.mock.calls).toEqual([['opaque-job']])
  expect(changed).toHaveBeenCalledOnce()
})

it('reports fixed rejection codes and redacts unexpected infrastructure errors while consuming rejected promises', async () => {
  const error = vi.fn(),
    changed = vi.fn(),
    install = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reasonCode: 'COMPONENT_SAME_VOLUME_REQUIRED' })
      .mockRejectedValueOnce(new Error('EACCES /private/user/prepared secret')),
    actions = createDocumentComponentActions({ install, cancel: vi.fn() }, { queued: vi.fn(), changed, error })
  await expect(actions.install('docling')).resolves.toBeUndefined()
  await expect(actions.install('native')).resolves.toBeUndefined()
  expect(error.mock.calls).toEqual([['COMPONENT_SAME_VOLUME_REQUIRED'], ['COMPONENT_INSTALL_FAILED']])
  expect(changed).toHaveBeenCalledTimes(2)
})

it('ignores unrelated jobs, coalesces only the owned job events and stops pending probes when unmounted', async () => {
  vi.useFakeTimers()
  let receive!: (event: { ids: string[] }) => void
  const changed = vi.fn(),
    unsubscribe = vi.fn(),
    known = new Set<string>(),
    off = watchDocumentComponentJobs(
      (handler) => {
        receive = handler
        return unsubscribe
      },
      () => known,
      changed
    )
  await vi.advanceTimersByTimeAsync(10000)
  receive({ ids: ['unrelated-source-job'] })
  await vi.advanceTimersByTimeAsync(10000)
  expect(changed).not.toHaveBeenCalled()
  known.add('install-job')
  receive({ ids: ['install-job'] })
  receive({ ids: ['install-job'] })
  await vi.advanceTimersByTimeAsync(150)
  expect(changed).toHaveBeenCalledOnce()
  receive({ ids: ['install-job'] })
  off()
  await vi.advanceTimersByTimeAsync(150)
  expect(changed).toHaveBeenCalledOnce()
  expect(unsubscribe).toHaveBeenCalledOnce()
})
