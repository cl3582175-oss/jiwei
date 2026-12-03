import { expect, it } from 'vitest'
import { CloneExperimentInputSchema, ReadExperimentComparisonInputSchema } from '../knowledgeExperiments'

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`
it('accepts actual frozen selectors but rejects renderer-declared controls, actors and oversized reads', () => {
  expect(CloneExperimentInputSchema.safeParse({ vaultId: 'vault', sourceRunId: id(1), change: { type: 'none' } }).success).toBe(true)
  expect(
    CloneExperimentInputSchema.safeParse({
      vaultId: 'vault',
      sourceRunId: id(1),
      change: { type: 'manifest', configurationId: id(2), manifestId: id(3) }
    }).success
  ).toBe(true)
  for (const extra of [
    { actor: 'caller' },
    { controlHash: 'a'.repeat(64) },
    { changedVariables: ['strategy'] },
    { change: { type: 'model', configured: true } }
  ])
    expect(CloneExperimentInputSchema.safeParse({ vaultId: 'vault', sourceRunId: id(1), change: { type: 'none' }, ...extra }).success).toBe(
      false
    )
  const read = { vaultId: 'vault', left: { evalRunId: id(1), configurationId: id(2) }, right: { evalRunId: id(1), configurationId: id(3) } }
  expect(ReadExperimentComparisonInputSchema.safeParse(read).success).toBe(true)
  for (const extra of [
    { pageSize: 101 },
    { cursor: 'x'.repeat(2049) },
    { permission: true },
    { right: { ...read.right, basisHash: 'a'.repeat(64) } }
  ])
    expect(ReadExperimentComparisonInputSchema.safeParse({ ...read, ...extra }).success).toBe(false)
})
