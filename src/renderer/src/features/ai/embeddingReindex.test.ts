import { afterEach, expect, it, vi } from 'vitest'
import { createEmbeddingReindexActions } from './embeddingReindex'

afterEach(() => vi.useRealTimers())

it('consumes a direct rebuild rejection and delivers the original IPC error to the existing UI reporter', async () => {
  const failure = new Error("Error invoking remote method 'embedding:reindex': Error: EMBEDDING_SPACE_UNVERIFIED"),
    reported: unknown[] = [],
    rebuild = vi.fn(async () => {
      throw failure
    }),
    actions = createEmbeddingReindexActions(rebuild, (cause) => reported.push(cause))
  expect(rebuild).not.toHaveBeenCalled()
  await expect(actions.run()).resolves.toBeUndefined()
  expect(reported).toEqual([failure])
  expect(rebuild).toHaveBeenCalledTimes(1)
})

it('reports a delayed settings-triggered rebuild failure after the existing delay without leaking the rejection', async () => {
  vi.useFakeTimers()
  const failure = new Error('EMBEDDING_SPACE_UNVERIFIED'),
    reported: unknown[] = [],
    rebuild = vi.fn(async () => {
      throw failure
    }),
    actions = createEmbeddingReindexActions(rebuild, (cause) => reported.push(cause))
  actions.schedule()
  await vi.advanceTimersByTimeAsync(299)
  expect(rebuild).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(rebuild).toHaveBeenCalledTimes(1)
  expect(reported).toEqual([failure])
})

it('runs successful direct and delayed rebuilds without an error report or an automatic request on creation', async () => {
  vi.useFakeTimers()
  const reported: unknown[] = [],
    rebuild = vi.fn(async () => {}),
    actions = createEmbeddingReindexActions(rebuild, (cause) => reported.push(cause))
  expect(rebuild).not.toHaveBeenCalled()
  await actions.run()
  actions.schedule()
  await vi.advanceTimersByTimeAsync(300)
  expect(rebuild).toHaveBeenCalledTimes(2)
  expect(reported).toEqual([])
})
