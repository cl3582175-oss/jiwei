import type { HealthFilters, HealthScope, SourceStatus } from '@shared/knowledgeHealth'
/** Summary counts already include every active filter. A drill may only narrow that membership. */
export function statusDrill(
  filters: HealthFilters,
  scope: HealthScope,
  vaultId: string,
  statuses: SourceStatus[] | undefined,
  count: number | null
) {
  const intersection = statuses && (filters.status?.length ? filters.status.filter((status) => statuses.includes(status)) : statuses)
  const enabled = count !== 0 && (!intersection || intersection.length > 0)
  return {
    enabled,
    // Empty restrictions mean "all" at the service boundary: never emit them for an empty drill.
    filters: enabled && intersection ? { ...filters, status: intersection } : filters,
    scope: scope.type === 'current' ? scope : { type: 'vault' as const, vaultId }
  }
}
