import { expect, it } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import type { JiweiEvents } from '@shared/types'
import { subscribeKnowledgeCache } from '../knowledgeCache'

it.each([
  ['projectSources', 'private-project'],
  ['source', 'private-source', 'index'],
  ['knowledgeHealth', 'vault', 'answer', 'message']
])('clears mounted observer data and cancels a late response through the typed event subscription: %j', async (...key) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  let listener: ((payload: JiweiEvents['knowledge:invalidated']) => void) | undefined
  const stop = subscribeKnowledgeCache(client, {
    on: (event, cb) => {
      if (event !== 'knowledge:invalidated') return () => {}
      listener = cb as typeof listener
      return () => {
        listener = undefined
      }
    }
  })
  client.setQueryData(key, ['private cached body'])
  let resolveOld!: (value: string[]) => void
  let resolveNew!: (value: string[]) => void
  let aborted = false
  let count = 0
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: ({ signal }) => {
      count++
      if (count === 1) {
        signal.addEventListener('abort', () => {
          aborted = true
        })
        return new Promise<string[]>((resolve) => {
          resolveOld = resolve
        })
      }
      return new Promise<string[]>((resolve) => {
        resolveNew = resolve
      })
    }
  })
  const off = observer.subscribe(() => {})
  expect(observer.getCurrentResult().data).toEqual(['private cached body'])
  listener!({ reason: 'authority_changed' })
  expect(aborted).toBe(true)
  expect(observer.getCurrentResult().data).toBeUndefined()
  resolveOld(['late restricted body'])
  await Promise.resolve()
  expect(observer.getCurrentResult().data).toBeUndefined()
  resolveNew([])
  await new Promise((resolve) => setImmediate(resolve))
  expect(observer.getCurrentResult().data).toEqual([])
  stop()
  off()
  client.clear()
  expect(listener).toBeUndefined()
})

it('resets mounted health results on real review, job and source notifications without touching unrelated caches', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } })
  const listeners = new Map<keyof JiweiEvents, () => void>()
  let resets = 0
  const stop = subscribeKnowledgeCache(
    client,
    {
      on: (event, cb) => {
        listeners.set(event, () => cb({} as never))
        return () => {
          listeners.delete(event)
        }
      }
    },
    {
      onInvalidated: () => {},
      onHealthChange: () => {
        resets++
      }
    }
  )
  client.setQueryData(['unrelated'], 'preserved')
  const key = ['knowledgeHealth', 'vault', 'detail']
  const observer = new QueryObserver(client, { queryKey: key, queryFn: () => new Promise<never>(() => {}) })
  const off = observer.subscribe(() => {})
  const indexKey = ['source', 'source-id', 'index'],
    indexObserver = new QueryObserver(client, { queryKey: indexKey, queryFn: () => new Promise<never>(() => {}) }),
    offIndex = indexObserver.subscribe(() => {})
  for (const event of ['knowledgeHealth:changed', 'jobs:changed', 'sources:changed', 'notes:changed'] as const) {
    client.setQueryData(key, 'old authorized title')
    expect(observer.getCurrentResult().data).toBe('old authorized title')
    client.setQueryData(indexKey, { serving: 'ready' })
    expect(indexObserver.getCurrentResult().data).toEqual({ serving: 'ready' })
    listeners.get(event)!()
    expect(observer.getCurrentResult().data).toBeUndefined()
    expect(indexObserver.getCurrentResult().data).toBeUndefined()
  }
  expect(resets).toBe(4)
  expect(client.getQueryData(['unrelated'])).toBe('preserved')
  stop()
  off()
  offIndex()
  client.clear()
  expect(listeners.size).toBe(0)
})

it.each(['jobs:changed', 'knowledge:invalidated'] as const)(
  'keeps a replacement health read pending without surfacing the retired read after %s',
  async (event) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
    let notify: (() => void) | undefined
    const stop = subscribeKnowledgeCache(client, {
      on: (name, listener) => {
        if (name === event) notify = () => listener({ reason: 'authority_changed' } as never)
        return () => {}
      }
    })
    const key = ['knowledgeHealth', 'vault', 'detail'],
      reads: { signal: AbortSignal; resolve: (data: string) => void }[] = [],
      observer = new QueryObserver(client, {
        queryKey: key,
        queryFn: ({ signal }) => new Promise<string>((resolve) => reads.push({ signal, resolve }))
      }),
      unsubscribe = observer.subscribe(() => {})
    try {
      expect(reads).toHaveLength(1)
      notify!()
      expect(reads).toHaveLength(2)
      expect(reads[0].signal.aborted).toBe(true)
      reads[0].resolve('Retired graph')
      await new Promise((resolve) => setImmediate(resolve))
      expect(observer.getCurrentResult()).toMatchObject({ data: undefined, error: null, fetchStatus: 'fetching' })
      reads[1].resolve('Current resolved graph')
      await new Promise((resolve) => setImmediate(resolve))
      expect(observer.getCurrentResult()).toMatchObject({ data: 'Current resolved graph', error: null })
    } finally {
      stop()
      unsubscribe()
      client.clear()
    }
  }
)

it('refreshes the graph on committed health changes without querying it for queue progress alone', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } }),
    listeners = new Map<keyof JiweiEvents, () => void>(),
    stop = subscribeKnowledgeCache(client, {
      on: (event, listener) => {
        listeners.set(event, () => listener({} as never))
        return () => listeners.delete(event)
      }
    }),
    key = ['knowledgeHealth', 'vault', 'graph-quality'],
    settle = () => new Promise((resolve) => setImmediate(resolve))
  client.setQueryData(key, 'Last authorized projection')
  let reads = 0
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => {
      reads++
      return 'New committed projection'
    }
  })
  const off = observer.subscribe(() => {})
  try {
    for (let index = 0; index < 20; index++) listeners.get('jobs:changed')!()
    await settle()
    expect(reads).toBe(0)
    expect(observer.getCurrentResult().data).toBe('Last authorized projection')
    listeners.get('knowledgeHealth:changed')!()
    await settle()
    expect(reads).toBe(1)
    expect(observer.getCurrentResult().data).toBe('New committed projection')
  } finally {
    stop()
    off()
    client.clear()
  }
})

it('finishes the authorized graph read under job notifications and refreshes the latest state after the burst', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } }),
    listeners = new Map<keyof JiweiEvents, () => void>(),
    stop = subscribeKnowledgeCache(client, {
      on: (event, listener) => {
        listeners.set(event, () => listener({ reason: 'authority_changed' } as never))
        return () => listeners.delete(event)
      }
    }),
    reads: { signal: AbortSignal; resolve: (data: string) => void }[] = [],
    observer = new QueryObserver(client, {
      queryKey: ['knowledgeHealth', 'vault', 'graph-quality'],
      queryFn: ({ signal }) => new Promise<string>((resolve) => reads.push({ signal, resolve }))
    }),
    unsubscribe = observer.subscribe(() => {}),
    settle = () => new Promise((resolve) => setImmediate(resolve))
  try {
    for (let index = 0; index < 10; index++) {
      listeners.get('jobs:changed')!()
      listeners.get('knowledgeHealth:changed')!()
    }
    expect(reads).toHaveLength(1)
    expect(reads[0].signal.aborted).toBe(false)
    reads[0].resolve('First authorized graph')
    await settle()
    expect(observer.getCurrentResult().data).toBe('First authorized graph')
    expect(reads).toHaveLength(2)

    listeners.get('knowledgeHealth:changed')!()
    expect(reads[1].signal.aborted).toBe(false)
    reads[1].resolve('Graph before final commit')
    await settle()
    expect(reads).toHaveLength(3)

    listeners.get('knowledge:invalidated')!()
    expect(reads[2].signal.aborted).toBe(true)
    expect(observer.getCurrentResult().data).toBeUndefined()
    reads[2].resolve('Retired graph')
    reads[3].resolve('Graph after revocation')
    await settle()
    expect(observer.getCurrentResult().data).toBe('Graph after revocation')
  } finally {
    stop()
    unsubscribe()
    client.clear()
  }
})

it.each(['parsing', 'run', 'gate-context', 'judge-study', 'evaluation-report', 'claims', 'answer'] as const)(
  'refreshes an authorized %s form without unmounting it on a job event, but clears it immediately on revocation',
  async (kind) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } })
    const listeners = new Map<keyof JiweiEvents, () => void>()
    const stop = subscribeKnowledgeCache(client, {
      on: (event, cb) => {
        listeners.set(event, () => cb({ reason: 'authority_changed' } as never))
        return () => {
          listeners.delete(event)
        }
      }
    })
    const key = ['knowledgeHealth', 'vault', kind, 'draft', 'source'],
      body =
        kind === 'answer'
          ? { answer: 'Authorized answer', feedback: [{ feedbackId: 'feedback', note: 'Retained feedback comparison' }] }
          : { original: 'Authorized manual correction' }
    client.setQueryData(key, body)
    let aborted = false
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: ({ signal }) => {
        signal.addEventListener('abort', () => {
          aborted = true
        })
        return new Promise<never>(() => {})
      }
    })
    const off = observer.subscribe(() => {})
    listeners.get('jobs:changed')!()
    expect(observer.getCurrentResult().data).toEqual(body)
    expect(observer.getCurrentResult().isFetching).toBe(true)
    listeners.get('knowledge:invalidated')!()
    expect(aborted).toBe(true)
    expect(observer.getCurrentResult().data).toBeUndefined()
    stop()
    off()
    client.clear()
  }
)
