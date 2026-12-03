import { expect, it } from 'vitest'
import { statusDrill } from './drilldown'
import type { HealthFilters } from '@shared/knowledgeHealth'
it('preserves the full counted membership for total and intersects single/multiple pending status restrictions', () => {
  const filters: HealthFilters = { status: ['queued', 'ready'], format: ['pdf'], search: 'private query', unresolvedOnly: true }
  expect(statusDrill(filters, { type: 'current' }, 'v', undefined, 2)).toEqual({ filters, scope: { type: 'current' }, enabled: true })
  expect(statusDrill(filters, { type: 'current' }, 'v', ['not_started', 'queued', 'running', 'paused'], 1)).toMatchObject({
    filters: { ...filters, status: ['queued'] },
    enabled: true
  })
  expect(statusDrill({ status: ['running'] }, { type: 'current' }, 'v', ['queued', 'running'], 1).filters.status).toEqual(['running'])
  expect(statusDrill({}, { type: 'current' }, 'v', ['queued', 'running'], 3).filters.status).toEqual(['queued', 'running'])
})
it('disables disjoint or known zero membership and binds per-vault drill to the counted vault', () => {
  const result = statusDrill({ status: ['ready'] }, { type: 'all-accessible' }, 'foreign', ['failed'], 0)
  expect(result).toMatchObject({ enabled: false, scope: { type: 'vault', vaultId: 'foreign' } })
  expect(result.filters.status).toEqual(['ready']) // a disabled action cannot accidentally broaden [] into all
  expect(statusDrill({}, { type: 'vault', vaultId: 'a' }, 'b', undefined, 0).enabled).toBe(false)
  expect(statusDrill({ status: ['ready'] }, { type: 'all-accessible' }, 'b', undefined, 1)).toMatchObject({
    enabled: true,
    scope: { type: 'vault', vaultId: 'b' },
    filters: { status: ['ready'] }
  })
  expect(statusDrill({ status: ['ready'] }, { type: 'current' }, 'v', ['failed'], null).enabled).toBe(false)
})
