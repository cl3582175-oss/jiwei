import { expect, it } from 'vitest'

const known = (text: string) => ({ state: 'known' as const, text, origin: 'human' as const }),
  context = (value = '4小时') => ({
    entity: known('XJ-017'),
    field: known('响应时间'),
    value: known(value),
    condition: known('保修期内'),
    version: known('服务合同2026版'),
    effectiveTime: { state: 'range' as const, from: '2026-01-01', to: '2026-12-31', origin: 'human' as const }
  }),
  compare = async (left: unknown, right: unknown) => {
    const owner = await import('../conflicts').catch(() => null)
    expect(owner?.compareClaimContexts).toBeTypeOf('function')
    return owner!.compareClaimContexts(left, right)
  }
it('reports only a potential conflict for differing values under the same explicit object, field, condition, version and overlapping dates', async () => {
  const left = context(),
    right = context('8小时'),
    before = JSON.stringify([left, right]),
    result = await compare(left, right)
  expect(result).toMatchObject({
    state: 'potential_conflict',
    semanticSupport: 'unverified',
    requiresHumanReview: true,
    automaticResolution: null
  })
  expect(result.axes.find((axis) => axis.axis === 'value')?.relation).toBe('different')
  expect(JSON.stringify([left, right])).toBe(before)
})
it('keeps different application conditions distinct instead of declaring their values contradictory', async () => {
  const result = await compare(context(), { ...context('8小时'), condition: known('保修期外') })
  expect(result.state).toBe('conditions_differ')
  expect(result.automaticResolution).toBeNull()
})
it('keeps disjoint effective periods distinct without averaging values or picking the newer one', async () => {
  const result = await compare(context(), {
    ...context('8小时'),
    effectiveTime: { state: 'range', from: '2027-01-01', to: '2027-12-31', origin: 'human' }
  })
  expect(result.state).toBe('times_disjoint')
  expect(result.axes.find((axis) => axis.axis === 'effective_time')?.relation).toBe('disjoint')
  expect(result.automaticResolution).toBeNull()
})
it('keeps recorded version differences explicit instead of silently treating the newest version as authoritative', async () => {
  const result = await compare(context(), { ...context('8小时'), version: known('服务合同2027版') })
  expect(result.state).toBe('versions_differ')
  expect(result.requiresHumanReview).toBe(true)
})
it('keeps unknown conditions and different subjects pending or separate rather than manufacturing a contradiction', async () => {
  expect(
    (await compare(context(), { ...context('8小时'), condition: { state: 'unknown', reasonCode: 'CONDITION_NOT_VERIFIED' } })).state
  ).toBe('pending')
  expect((await compare(context(), { ...context('8小时'), entity: known('XJ-0177') })).state).toBe('different_subjects')
})
it('rejects impossible dates and inverted ranges while retaining an explicitly recorded zero value', async () => {
  await expect(
    compare(context(), { ...context(), effectiveTime: { state: 'range', from: '2026-02-30', to: '2026-03-01', origin: 'human' } })
  ).rejects.toThrow()
  await expect(
    compare(context(), { ...context(), effectiveTime: { state: 'range', from: '2026-12-31', to: '2026-01-01', origin: 'human' } })
  ).rejects.toThrow()
  expect((await compare(context('0'), context('0'))).state).toBe('same_recorded_value')
})
