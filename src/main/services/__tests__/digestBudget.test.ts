import { expect, it } from 'vitest'
import { f, settle, source, start } from './digestFixture'

it('T049 pages a multilingual native unit without losing its tail, then budgets every map and reduce', async () => {
  const [id] = await source(false)
  const original = '开始-' + '汉'.repeat(6000) + '-结束'
  f.sql!.prepare('UPDATE source_segments SET text=? WHERE id=?').run(original, id)
  f.context = 16384
  const { jobId } = await start()
  const result = await settle(jobId)
  expect(result.status, result.error ?? '').toBe('done')
  const pieces = f.calls.flatMap((prompt) =>
    prompt
      .split('\n')
      .filter((line) => line.startsWith(`[${id}] `))
      .map((line) => line.slice(id.length + 3))
  )
  expect(pieces.length).toBeGreaterThan(1)
  expect(pieces.join('')).toBe(original)
  expect(f.model!.doStreamCalls.every((call) => (call.maxOutputTokens ?? 0) >= 1024)).toBe(true)
})

it('T049 fee preview refuses unknown capacity before any external request', async () => {
  await source(false)
  f.context = 0
  const { estimateDigest } = await import('../digest')
  expect(() => estimateDigest({ sourceId: 'source', task: 'summary', providerId: 'controlled', model: 'controlled' })).toThrow(
    'BUDGET_UNVERIFIABLE'
  )
  expect(f.model!.doStreamCalls).toHaveLength(0)
})

it('T049 hierarchically reduces whole map results when one final request cannot fit', async () => {
  await source(false, 12)
  f.context = 16384
  f.pointsPerMap = 12
  const { jobId } = await start()
  const result = await settle(jobId)
  expect(result.status, result.error ?? '').toBe('done')
  expect(f.calls.length).toBeGreaterThan(13)
  expect(f.calls.at(-1)).toContain('## 1.')
}, 15000)
