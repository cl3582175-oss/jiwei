import { expect, it } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { healthRequest, sourceKey } from './queries'

it('qualifies source identities by vault and entity type', () => {
  expect(sourceKey({ vaultId: 'one', entityType: 'source', entityId: 'same' })).not.toEqual(
    sourceKey({ vaultId: 'two', entityType: 'source', entityId: 'same' })
  )
  expect(sourceKey({ vaultId: 'one', entityType: 'note', entityId: 'same' })).not.toEqual(
    sourceKey({ vaultId: 'one', entityType: 'source', entityId: 'same' })
  )
})
it.each(['resolve', 'reject'] as const)('suppresses late %s from canceled health bridge work', async (outcome) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  let resolve!: (value: { ok: true; data: string }) => void
  let reject!: (reason: Error) => void
  const observer = new QueryObserver(client, {
    queryKey: ['knowledgeHealth', 'vault', 'detail'],
    queryFn: ({ signal }) =>
      healthRequest(
        signal,
        () =>
          new Promise<{ ok: true; data: string }>((yes, no) => {
            resolve = yes
            reject = no
          })
      )
  })
  const off = observer.subscribe(() => {})
  await client.cancelQueries({ queryKey: ['knowledgeHealth'] }, { revert: false })
  if (outcome === 'resolve') resolve({ ok: true, data: 'old authorized title' })
  else reject(new Error('old private error body'))
  await new Promise((done) => setImmediate(done))
  expect(observer.getCurrentResult().data).toBeUndefined()
  expect(String(observer.getCurrentResult().error)).not.toContain('private error body')
  off()
  client.clear()
})
