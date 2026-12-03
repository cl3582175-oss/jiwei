import { expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { createSemanticVisualJudgeBoundary, SEMANTIC_JUDGE_SYSTEM } from './ragSemanticVisualJudgeBoundary'

const endpoint = 'https://api.deepseek.com/v1/chat/completions',
  prompt = 'Frozen independent unit-test input',
  sha = (value: string) => createHash('sha256').update(value).digest('hex'),
  request = (url = endpoint, patch: object = {}) =>
    new Request(url, {
      method: 'POST',
      headers: { authorization: 'unit-secret-never-audited' },
      body: JSON.stringify({
        model: 'deepseek-flash',
        messages: [
          { role: 'system', content: SEMANTIC_JUDGE_SYSTEM },
          { role: 'user', content: prompt }
        ],
        ...patch
      })
    }),
  owner = (index: number) => ({ id: 'owner-' + index, inputHash: sha('input-' + index), promptHash: sha(prompt) })

it('admits only one physical attempt for each of three frozen owners, including failed-response retries', async () => {
  const audit = vi.fn(),
    forward = vi.fn(async () => new Response('controlled transport failure', { status: 503 })),
    gate = createSemanticVisualJudgeBoundary('https://api.deepseek.com/v1', audit)
  for (let index = 0; index < 3; index++) {
    gate.activate(owner(index))
    expect((await gate.handle(request(), forward)).status).toBe(503)
    expect((await gate.handle(request(), forward)).status).toBe(403)
    gate.finish(owner(index).id, 'error')
    expect((await gate.handle(request(), forward)).status).toBe(403)
  }
  expect(forward).toHaveBeenCalledTimes(3)
  expect(() => gate.activate(owner(3))).toThrow('SEMANTIC_JUDGE_OWNER_BUDGET_EXCEEDED')
  expect(gate.snapshot()).toMatchObject({ maxOwners: 3, maxPhysicalSendsPerOwner: 1, physicalSendAttempts: 3 })
  expect(gate.snapshot().owners.every((value) => value.physicalSendAttempts === 1 && value.status === 'error')).toBe(true)
  expect(audit.mock.calls.filter(([row]) => row.kind === 'visual-judge-send-attempt')).toHaveLength(3)
})

it('rechecks ownership after asynchronous body reads so concurrent requests share the same single send', async () => {
  const gate = createSemanticVisualJudgeBoundary('https://api.deepseek.com/v1', vi.fn()),
    forward = vi.fn(async () => new Response('offline response'))
  gate.activate(owner(0))
  const responses = await Promise.all([gate.handle(request(), forward), gate.handle(request(), forward)])
  expect(responses.map((value) => value.status).sort()).toEqual([200, 403])
  expect(forward).toHaveBeenCalledTimes(1)
})

it('rejects cancellation during the asynchronous body read without consuming a physical send', async () => {
  const gate = createSemanticVisualJudgeBoundary('https://api.deepseek.com/v1', vi.fn()),
    forward = vi.fn(async () => new Response('must not forward after cancellation')),
    abort = new AbortController(),
    bytes = new TextEncoder().encode(await request().text())
  let complete!: ReadableStreamDefaultController<Uint8Array>
  const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start: (controller) => {
          complete = controller
        }
      }),
      signal: abort.signal,
      duplex: 'half'
    },
    pendingRequest = new Request(endpoint, init)
  gate.activate(owner(0))
  const pending = gate.handle(pendingRequest, forward)
  expect(pendingRequest.bodyUsed).toBe(true)
  abort.abort()
  complete.enqueue(bytes)
  complete.close()
  expect((await pending).status).toBe(403)
  expect(forward).not.toHaveBeenCalled()
  expect(gate.snapshot().physicalSendAttempts).toBe(0)
})

it.each([
  { model: 'other-model' },
  {
    messages: [
      { role: 'system', content: SEMANTIC_JUDGE_SYSTEM },
      { role: 'user', content: 'unrelated briefing' }
    ]
  },
  {
    messages: [
      { role: 'system', content: 'different system' },
      { role: 'user', content: prompt }
    ]
  },
  { tools: [{ type: 'function', function: { name: 'unreviewed' } }] }
])('rejects a changed model, prompt, system or tool route before physical I/O: %j', async (patch) => {
  const gate = createSemanticVisualJudgeBoundary('https://api.deepseek.com/v1', vi.fn()),
    forward = vi.fn()
  gate.activate(owner(0))
  expect((await gate.handle(request(endpoint, patch), forward)).status).toBe(403)
  expect(forward).not.toHaveBeenCalled()
  expect(gate.snapshot().physicalSendAttempts).toBe(0)
})

it('denies unknown/query/credential URLs and logs only safe metadata while leaving the selected route available', async () => {
  const audit = vi.fn(),
    gate = createSemanticVisualJudgeBoundary('https://api.deepseek.com/v1', audit),
    forward = vi.fn(async () => new Response('offline response'))
  gate.activate(owner(0))
  for (const url of [
    endpoint + '?key=unit-private',
    'https://other.invalid/private-path?key=unit-private',
    'https://api.deepseek.com/v1/responses'
  ])
    expect((await gate.handle(request(url), forward)).status).toBe(403)
  expect((await gate.handle(request(), forward)).status).toBe(200)
  const recorded = JSON.stringify(audit.mock.calls)
  expect(recorded).not.toMatch(/unit-private|unit-secret|authorization|private-path|key=|Frozen independent/)
  expect(audit.mock.calls.every(([row]) => /^[a-f0-9]{64}$/.test(row.urlHash))).toBe(true)
  expect(forward).toHaveBeenCalledTimes(1)
  expect(() => createSemanticVisualJudgeBoundary('https://user:unit-private@other.invalid/v1', audit)).toThrow(
    'SEMANTIC_JUDGE_ENDPOINT_UNAVAILABLE'
  )
})

it('rejects a duplicate frozen input owner instead of granting a fresh physical budget', () => {
  const gate = createSemanticVisualJudgeBoundary('https://api.deepseek.com/v1', vi.fn())
  gate.activate(owner(0))
  gate.finish(owner(0).id, 'done')
  expect(() => gate.activate({ ...owner(0), id: 'replacement-owner' })).toThrow('SEMANTIC_JUDGE_OWNER_ALREADY_CLAIMED')
})
