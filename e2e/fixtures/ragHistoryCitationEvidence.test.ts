import { afterEach, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { SearchHit } from '../../src/shared/types'
vi.mock('../../src/main/services/ai/requestReadSession', () => ({
  assertOwnedReadSession() {
    throw new Error('UNEXPECTED_READER')
  }
}))
vi.mock('../../src/main/services/ai/evidenceReader', () => ({
  readEvidenceText() {
    throw new Error('UNEXPECTED_READER')
  }
}))
import { createMessageCitationLedger } from '../../src/main/services/ai/evidenceLedger'
import { HISTORY_NAVIGATION_TEXT, deliverHistoryNavigationWitness } from './historyNavigationTransport'

let server: Server | undefined
afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((error) => (error ? reject(error) : resolve())))
  server = undefined
})
async function sink(status = 204) {
  const bodies: string[] = []
  server = createServer(async (request, response) => {
    const parts: Buffer[] = []
    for await (const part of request) parts.push(Buffer.from(part))
    bodies.push(Buffer.concat(parts).toString())
    response.writeHead(status).end()
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('OWNED_TEST_RECEIVER_REQUIRED')
  return { endpoint: `http://127.0.0.1:${address.port}/history-receipt`, bodies }
}
function ledger() {
  const ledger = createMessageCitationLedger('engineering-history-message'),
    hit: SearchHit = {
      parentType: 'web',
      parentId: 'engineering-unit',
      ownerId: 'range-1',
      title: 'Generated unit input',
      text: 'Generated original 😀 fact.',
      locator: null,
      url: 'https://example.invalid/generated-only',
      learnedAt: null,
      updatedAt: 1,
      status: null,
      origin: null,
      score: 1
    }
  ledger.register(hit)
  return ledger
}
it('observes a real localhost 204 byte delivery without receiving or fabricating a model answer', async () => {
  const receiver = await sink(),
    actual = ledger(),
    guard = vi.fn(),
    result = await deliverHistoryNavigationWitness(actual, receiver.endpoint, guard)
  expect(receiver.bodies).toHaveLength(1)
  expect(receiver.bodies[0]).toContain('Generated original 😀 fact.')
  expect(result.receipt).toMatchObject({
    nonModelHttpDeliveries: 1,
    modelInferenceRequests: 0,
    modelCompletion: 'not_requested',
    httpStatus: 204,
    matchState: 'verified'
  })
  expect(result.citations).toHaveLength(1)
  expect(result.citations[0].binding).toMatchObject({ state: 'sent', snapshotState: 'not_retained' })
  expect(HISTORY_NAVIGATION_TEXT).toContain('未生成模型回答')
  expect(guard).toHaveBeenCalled()
  actual.close()
})
it('rejects a nonlocal receiver before any delivery', async () => {
  const receiver = await sink(),
    actual = ledger()
  await expect(deliverHistoryNavigationWitness(actual, 'https://example.invalid/history-receipt', () => {})).rejects.toThrow(
    'OWNED_LOCAL_RECEIVER_REQUIRED'
  )
  expect(receiver.bodies).toEqual([])
  expect(actual.citations(HISTORY_NAVIGATION_TEXT, () => true)).toEqual([])
  actual.close()
})
it('honors the source guard before the real HTTP request', async () => {
  const receiver = await sink(),
    actual = ledger()
  await expect(
    deliverHistoryNavigationWitness(actual, receiver.endpoint, () => {
      throw new Error('STALE_INPUT')
    })
  ).rejects.toThrow('STALE_INPUT')
  expect(receiver.bodies).toEqual([])
  expect(actual.citations(HISTORY_NAVIGATION_TEXT, () => true)).toEqual([])
  actual.close()
})
it('does not turn a real rejection into a navigation success', async () => {
  const receiver = await sink(503),
    actual = ledger()
  await expect(deliverHistoryNavigationWitness(actual, receiver.endpoint, () => {})).rejects.toThrow('EMPTY_BYTE_RECEIPT_REQUIRED')
  expect(receiver.bodies).toHaveLength(1)
  expect(actual.citations(HISTORY_NAVIGATION_TEXT, () => true)).toEqual([])
  actual.close()
})
