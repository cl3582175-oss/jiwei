import { expect, it } from 'vitest'
import { CollectKnowledgeGapsInputSchema, ReadKnowledgeGapsInputSchema } from '../knowledgeGaps'
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`
it('collects only explicit bounded trace selectors and never accepts copied questions, scores, actors or retention grants', () => {
  const input = { vaultId: 'vault', runIds: [id(1)] }
  expect(CollectKnowledgeGapsInputSchema.safeParse(input).success).toBe(true)
  for (const extra of [
    { question: 'PRIVATE COPY' },
    { actor: 'caller' },
    { coverage: 0 },
    { retention: { mode: 'persistent' } },
    { runIds: [] },
    { runIds: [id(1), id(1)] },
    { runIds: Array.from({ length: 51 }, (_, i) => id(i + 1)) }
  ])
    expect(CollectKnowledgeGapsInputSchema.safeParse({ ...input, ...extra }).success).toBe(false)
  expect(ReadKnowledgeGapsInputSchema.safeParse({ vaultId: 'vault', status: 'resolved' }).success).toBe(true)
  for (const extra of [{ collect: true }, { pageSize: 51 }, { cursor: 'x'.repeat(2049) }, { actor: 'caller' }])
    expect(ReadKnowledgeGapsInputSchema.safeParse({ vaultId: 'vault', ...extra }).success).toBe(false)
})
