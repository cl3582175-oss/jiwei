import { queryOptions } from '@tanstack/react-query'
import type { HealthFilters, HealthResult, HealthScope, SourceRef } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'

export const sourceKey = (ref: SourceRef) => JSON.stringify([ref.vaultId, ref.entityType, ref.entityId])
export class HealthRequestError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}
/** IPC has no transport cancellation. Consume the query signal and suppress both late outcomes. */
export async function healthRequest<T>(signal: AbortSignal, read: () => Promise<HealthResult<T>>): Promise<T> {
  try {
    signal.throwIfAborted()
    const result = await read()
    signal.throwIfAborted()
    if (!result.ok) throw new HealthRequestError(result.error.code)
    return result.data
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof HealthRequestError) throw error
    throw new HealthRequestError('INTERNAL')
  }
}
const options = { staleTime: 0, gcTime: 0, retry: false } as const
export function summaryQuery(vaultId: string, scope: HealthScope, filters: HealthFilters) {
  return queryOptions({
    ...options,
    queryKey: ['knowledgeHealth', vaultId, 'summary', scope, filters],
    queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.summary({ scope, filters }))
  })
}
export function sourcesQuery(vaultId: string, input: HealthInput<'listSources'>) {
  return queryOptions({
    ...options,
    queryKey: ['knowledgeHealth', vaultId, 'sources', input],
    queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.listSources(input))
  })
}
export function issuesQuery(vaultId: string, input: HealthInput<'listIssues'>) {
  return queryOptions({
    ...options,
    queryKey: ['knowledgeHealth', vaultId, 'issues', input],
    queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.listIssues(input))
  })
}
export function detailQuery(vaultId: string, scope: HealthScope, ref: SourceRef | null) {
  return queryOptions({
    ...options,
    queryKey: ['knowledgeHealth', vaultId, 'detail', scope, ref && sourceKey(ref)],
    enabled: !!ref,
    queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.sourceDetail({ ref: ref! }))
  })
}
