import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { generateText, type ModelMessage } from 'ai'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import type { ProviderKind } from '@shared/ai'
import { resolveCaps } from '@shared/ai'
import { ModelEvidenceAttemptSchema } from '@shared/modelDiagnostics'
import { contextProfile, createContextPlanner, type BudgetEvidence } from '../contextPlan'

const fixture = vi.hoisted(() => ({ kind: 'openai' as ProviderKind, transport: null as typeof fetch | null }))
vi.mock('electron', () => ({
  net: {
    fetch: (...args: Parameters<typeof fetch>) => {
      if (!fixture.transport) throw new Error('UNGUARDED_TRANSPORT')
      return fixture.transport(...args)
    }
  }
}))
vi.mock('../providers', () => ({
  getProviderRow: () => ({
    kind: fixture.kind,
    name: 'Controlled protocol',
    baseUrl: fixture.kind === 'deepseek' ? 'https://api.deepseek.com/v1' : 'http://127.0.0.1/v1',
    sendEffort: false,
    modelCaps: '{}'
  }),
  decryptKey: () => 'controlled-secret-key',
  learnOutputLimit() {}
}))
vi.mock('../../agent/usage', () => ({ checkBudget() {}, recordUsage() {} }))
vi.mock('../../agent/context', () => ({ currentRun: () => null }))
vi.mock('../../settings', () => ({ getSettings: () => ({ language: 'en' }) }))
vi.mock('electron-log/main', () => ({ default: { warn() {} } }))
const connection = new Database(':memory:')
vi.mock('../../../db', () => ({ getSqlite: () => connection }))
afterAll(() => connection.close())
beforeEach(() => {
  fixture.kind = 'openai'
  fixture.transport = null
})
import { buildModel } from '../model'
import { createModelEvidenceCapture, readModelPhysicalSend, type ModelPhysicalSend } from '../evidenceCapture'
import { createModelRequest } from '../request'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const evidence: BudgetEvidence[] = [
  { key: sha('A'), text: 'Authorized A\nApproval is not waived.', versionId: 'revision-A', unitId: 'unit-A', sourceSpans: [] },
  { key: sha('B'), text: 'Authorized B: retention 13 days.', versionId: 'revision-B', unitId: 'unit-B', sourceSpans: [] }
]
const profile = contextProfile({
  kind: 'deepseek',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-flash',
  caps: resolveCaps('deepseek-flash')
})
const messages: ModelMessage[] = [{ role: 'user', content: `${evidence[1].text}\n${evidence[0].text}\nUNRELATED_MEMORY_SECRET` }]
const planner = () => createContextPlanner(profile)
const prepared = () => ({
  record: planner().prepare({ system: 'SYSTEM_PROMPT_SECRET', messages, evidence, built: { maxOutputTokens: 1024 } }),
  evidence
})
const completion = () =>
  new Response(
    JSON.stringify({
      id: 'controlled',
      object: 'chat.completion',
      created: 1,
      model: 'controlled',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Actual SDK response' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
    }),
    { headers: { 'content-type': 'application/json' } }
  )

it('T042 observes the actual SDK fetch and keeps HTTP acceptance separate from missing snapshot and citation bindings', async () => {
  const attempts: unknown[] = [],
    owner = prepared()
  let sent = ''
  const transport: typeof fetch = async (_input, init) => {
    sent = String(init?.body)
    return completion()
  }
  const built = buildModel({
    providerId: 'controlled',
    model: 'controlled',
    effort: 'off',
    fetch: transport,
    capture: { prepared: () => owner, guard() {}, onAttempt: (attempt: unknown) => attempts.push(attempt) }
  })
  const result = await generateText({ model: built.model, system: 'SYSTEM_PROMPT_SECRET', messages, maxRetries: 0 })
  expect(result.text).toBe('Actual SDK response')
  expect(sent).toContain('Authorized B')
  expect(attempts).toHaveLength(2)
  expect(attempts[0]).toMatchObject({ sendStatus: 'attempted', httpStatus: null })
  expect(attempts[1]).toMatchObject({
    protocol: 'openai',
    contextPlanId: owner.record.plan.id,
    sendStatus: 'accepted',
    httpStatus: 200,
    captureState: 'partial',
    matchState: 'verified',
    citationNos: null,
    reasonCodes: expect.arrayContaining(['EVIDENCE_SNAPSHOT_UNAVAILABLE', 'CITATION_LEDGER_UNAVAILABLE'])
  })
  expect(JSON.stringify(attempts)).not.toMatch(/SYSTEM_PROMPT_SECRET|UNRELATED_MEMORY_SECRET|controlled-secret-key|Approval is not waived/)
})

it('propagates a physical-send authorization rejection before the actual SDK transport sees any bytes', async () => {
  const owner = prepared(),
    transport = vi.fn(async () => completion()),
    built = buildModel({
      providerId: 'controlled',
      model: 'controlled',
      effort: 'off',
      fetch: transport,
      capture: {
        prepared: () => owner,
        guard() {},
        beforePhysicalSend() {
          throw new Error('PHYSICAL_SEND_NOT_AUTHORIZED')
        }
      }
    })
  await expect(generateText({ model: built.model, system: 'SYSTEM_PROMPT_SECRET', messages, maxRetries: 0 })).rejects.toThrow(
    'PHYSICAL_SEND_NOT_AUTHORIZED'
  )
  expect(transport).not.toHaveBeenCalled()
})
it('never turns cancellation of a pending response read into a completed physical response', async () => {
  let lease: ModelPhysicalSend | undefined
  const capture = createModelEvidenceCapture({
      prepared,
      guard() {},
      beforePhysicalSend: (send) => {
        lease = send
      }
    }),
    response = await capture.wrap(async () => new Response(new ReadableStream({ pull() {} }), { status: 200 }), 'openai')(
      'https://controlled.invalid',
      { method: 'POST', body: JSON.stringify({ messages }) }
    )
  const reader = response.body!.getReader(),
    pending = reader.read()
  await Promise.resolve()
  await reader.cancel()
  await pending
  await Promise.resolve()
  expect(readModelPhysicalSend(lease!)).toEqual({ state: 'failed', httpStatus: 200, bodyComplete: false })
})

it.each(['anthropic', 'google'] as const)(
  'T042 observes actual %s SDK text and tool result fields without saving prompts',
  async (kind) => {
    fixture.kind = kind
    const modelMessages: ModelMessage[] = [
      { role: 'user', content: 'Read the authorized ranges' },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'read-1', toolName: 'source_read', input: {} }] },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'read-1',
            toolName: 'source_read',
            output: {
              type: 'json',
              value: {
                second: evidence[1].text,
                first: evidence[0].text
              }
            }
          }
        ]
      }
    ]
    const record = planner().prepare({
      system: 'SYSTEM_PROMPT_SECRET',
      messages: modelMessages,
      evidence,
      step: 2,
      built: { maxOutputTokens: 1024 }
    })
    const built = buildModel({
      providerId: 'controlled',
      model: kind === 'anthropic' ? 'claude-sonnet-4-5' : 'gemini-2.5-flash',
      effort: 'off',
      capture: { prepared: () => ({ record, evidence }), guard() {} },
      fetch: async () =>
        new Response(
          JSON.stringify(
            kind === 'anthropic'
              ? {
                  id: 'controlled',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4-5',
                  content: [{ type: 'text', text: 'SDK tool response' }],
                  stop_reason: 'end_turn',
                  stop_sequence: null,
                  usage: { input_tokens: 10, output_tokens: 3 }
                }
              : {
                  candidates: [{ content: { role: 'model', parts: [{ text: 'SDK tool response' }] }, finishReason: 'STOP' }],
                  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 }
                }
          ),
          { headers: { 'content-type': 'application/json' } }
        )
    })
    const result = await generateText({ model: built.model, system: 'SYSTEM_PROMPT_SECRET', messages: modelMessages, maxRetries: 0 })
    expect(result.text).toBe('SDK tool response')
    const attempt = built.capture!.snapshot()[0]
    expect(attempt).toMatchObject({ protocol: kind, step: 2, matchState: 'verified', sendStatus: 'accepted' })
    expect(attempt.evidence.map((item) => item.unitId)).toEqual(['unit-B', 'unit-A'])
    expect(attempt.budget).toEqual(record.plan.tokenLedger)
    expect(JSON.stringify(attempt)).not.toMatch(/SYSTEM_PROMPT_SECRET|Approval is not waived|controlled-secret-key/)
  }
)

it('T042 compares the selected plan hashes with its whitelist instead of accepting a substituted version', async () => {
  const owner = prepared(),
    substituted = evidence.map((item) => ({ ...item, text: item.text + ' CHANGED', versionId: 'substituted' }))
  const capture = createModelEvidenceCapture({ prepared: () => ({ record: owner.record, evidence: substituted }), guard() {} })
  await capture.wrap(async () => completion(), 'openai')('http://127.0.0.1', {
    body: JSON.stringify({ messages: [{ role: 'user', content: substituted.map((item) => item.text).join('\n') }] })
  })
  expect(capture.snapshot()[0]).toMatchObject({ matchState: 'unknown', captureState: 'not_collected', evidenceDigest: null })
  expect(capture.snapshot()[0].reasonCodes).toContain('CONTEXT_EVIDENCE_BINDING_MISMATCH')
})

it.each(['openai', 'anthropic', 'google'] as const)(
  'T055 binds exact numbered tool evidence through the actual %s SDK serialization',
  async (kind) => {
    fixture.kind = kind
    const items = evidence.map((item, index) => {
      const evidenceRef = { type: 'evidence' as const, evidenceId: uuidv7(), contentHash: sha(item.text) },
        n = index + 4
      return {
        ...item,
        citation: {
          messageId: 'wire-message',
          n,
          evidenceRef,
          witness: `<jiwei-evidence id="${evidenceRef.evidenceId}" n="${n}" hash="${evidenceRef.contentHash}">\n${item.text}\n</jiwei-evidence id="${evidenceRef.evidenceId}">`
        }
      }
    })
    const actualMessages: ModelMessage[] = [
      { role: 'user', content: 'Read the authorized ranges' },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'read-1', toolName: 'source_read', input: {} }] },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'read-1',
            toolName: 'source_read',
            output: { type: 'json', value: { second: items[1].citation.witness, first: items[0].citation.witness } }
          }
        ]
      }
    ]
    const record = planner().prepare({
      system: 'SYSTEM_PROMPT_SECRET',
      messages: actualMessages,
      evidence: items,
      step: 2,
      built: { maxOutputTokens: 1024 }
    })
    const built = buildModel({
      providerId: 'controlled',
      model: kind === 'anthropic' ? 'claude-sonnet-4-5' : kind === 'google' ? 'gemini-2.5-flash' : 'controlled',
      effort: 'off',
      capture: { prepared: () => ({ record, evidence: items, citationScopeId: 'wire-message' }), guard() {} },
      fetch: async () =>
        kind === 'openai'
          ? completion()
          : new Response(
              JSON.stringify(
                kind === 'anthropic'
                  ? {
                      id: 'controlled',
                      type: 'message',
                      role: 'assistant',
                      model: 'claude-sonnet-4-5',
                      content: [{ type: 'text', text: 'SDK bound response' }],
                      stop_reason: 'end_turn',
                      stop_sequence: null,
                      usage: { input_tokens: 10, output_tokens: 3 }
                    }
                  : {
                      candidates: [{ content: { role: 'model', parts: [{ text: 'SDK bound response' }] }, finishReason: 'STOP' }],
                      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 }
                    }
              ),
              { headers: { 'content-type': 'application/json' } }
            )
    })
    await generateText({ model: built.model, messages: actualMessages, maxRetries: 0 })
    const attempt = built.capture!.snapshot()[0]
    expect(attempt).toMatchObject({
      protocol: kind,
      sendStatus: 'accepted',
      captureState: 'complete',
      matchState: 'verified',
      citationScopeId: 'wire-message',
      citationNos: [5, 4]
    })
    expect(attempt.evidence.map((value) => value.evidenceRef)).toEqual([items[1].citation.evidenceRef, items[0].citation.evidenceRef])
    expect(record.plan.evidenceSelection.map((value) => value.evidenceRef)).toEqual(items.map((value) => value.citation.evidenceRef))
    expect(ModelEvidenceAttemptSchema.safeParse({ ...attempt, citationNos: null }).success).toBe(false)
    expect(ModelEvidenceAttemptSchema.safeParse({ ...attempt, citationNos: [5, 5] }).success).toBe(false)
    expect(
      ModelEvidenceAttemptSchema.safeParse({
        ...attempt,
        evidence: attempt.evidence.map((item) => ({ ...item, contentHash: sha('changed') }))
      }).success
    ).toBe(false)
    expect(JSON.stringify([attempt, record])).not.toMatch(
      /SYSTEM_PROMPT_SECRET|Approval is not waived|controlled-secret-key|<jiwei-evidence/
    )
  }
)

it('T042 detects evidence unexpectedly present after its plan omitted it and does not count assistant echoes or tool definitions', async () => {
  const record = planner().prepare({
    system: 'System',
    messages: [{ role: 'user', content: 'No evidence' }],
    evidence,
    built: { maxOutputTokens: 1024 }
  })
  const capture = createModelEvidenceCapture({ prepared: () => ({ record, evidence }), guard() {} })
  const send = capture.wrap(async () => completion(), 'openai')
  await send('http://127.0.0.1', { body: JSON.stringify({ messages: [{ role: 'user', content: evidence[0].text }] }) })
  expect(capture.snapshot()[0].matchState).toBe('partial')
  expect(capture.snapshot()[0].reasonCodes).toContain('UNPLANNED_EVIDENCE_PRESENT')
  await send('http://127.0.0.1', {
    body: JSON.stringify({ messages: [{ role: 'assistant', content: evidence[0].text }], tools: [{ description: evidence[1].text }] })
  })
  expect(capture.snapshot()[1]).toMatchObject({ matchState: 'verified', evidence: [] })
})

it('T042 never merges identical text from different evidence identities into an unambiguous proof', async () => {
  const items = [evidence[0], { ...evidence[0], key: sha('other'), unitId: 'other-unit' }]
  const record = planner().prepare({ system: 'System', messages, evidence: items, built: { maxOutputTokens: 1024 } })
  const capture = createModelEvidenceCapture({ prepared: () => ({ record, evidence: items }), guard() {} })
  await capture.wrap(async () => completion(), 'openai')('http://127.0.0.1', { body: JSON.stringify({ messages }) })
  expect(capture.snapshot()[0].matchState).toBe('partial')
  expect(capture.snapshot()[0].reasonCodes).toContain('AMBIGUOUS_EVIDENCE_MATCH')
})

it('T042 authorization remains mandatory when the prepared collector and its sink both fail', async () => {
  let sends = 0
  const failure = new Error('OWNER_REVOKED')
  const capture = createModelEvidenceCapture({
    prepared: () => {
      throw new Error('capture fault')
    },
    guard: () => {
      throw failure
    },
    onAttempt: () => {
      throw new Error('disk fault')
    }
  })
  await expect(
    capture.wrap(async () => {
      sends++
      return completion()
    }, 'openai')('http://127.0.0.1', { body: '{}' })
  ).rejects.toBe(failure)
  expect(sends).toBe(0)
  expect(capture.snapshot()[0]).toMatchObject({ sendStatus: 'rejected', captureState: 'not_collected', httpStatus: null })
})

it('T042 refuses an asynchronous authorization guard whose result cannot be verified synchronously', async () => {
  let sends = 0
  const capture = createModelEvidenceCapture({ prepared, guard: async () => {} })
  await expect(
    capture.wrap(async () => {
      sends++
      return completion()
    }, 'openai')('http://127.0.0.1', { body: JSON.stringify({ messages }) })
  ).rejects.toThrow('SEND_GUARD_UNVERIFIABLE')
  expect(sends).toBe(0)
})

it('T042 marks asynchronous sink delivery not collected and still sends only after checking authority', async () => {
  const owner = prepared()
  const capture = createModelEvidenceCapture({ prepared: () => owner, guard() {}, onAttempt: async () => {} })
  await capture.wrap(async () => completion(), 'openai')('http://127.0.0.1', { body: JSON.stringify({ messages }) })
  expect(capture.snapshot()[0].captureState).toBe('not_collected')
  expect(capture.snapshot()[0].reasonCodes).toContain('CAPTURE_SINK_FAILED')
})

it('T042 bounds in-memory attempt retention without calling a dropped capture complete', async () => {
  const owner = prepared(),
    capture = createModelEvidenceCapture({ prepared: () => owner, guard() {} })
  const send = capture.wrap(async () => completion(), 'openai')
  for (let i = 0; i < 257; i++) await send('http://127.0.0.1', { body: JSON.stringify({ messages }) })
  expect(capture.snapshot()).toHaveLength(256)
  expect(capture.receipt()).toMatchObject({
    captureState: 'not_collected',
    attempted: 257,
    retained: 256,
    reasonCode: 'CAPTURE_LIMIT_REACHED'
  })
})

it('T042 the production request owner binds every streaming physical attempt to its prepared budget', async () => {
  fixture.kind = 'deepseek'
  fixture.transport = async () =>
    new Response(
      [
        {
          id: 'stream-1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'deepseek-flash',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Actual streamed text' }, finish_reason: null }]
        },
        {
          id: 'stream-1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'deepseek-flash',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
        }
      ]
        .map((part) => `data: ${JSON.stringify(part)}\n\n`)
        .join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    )
  const attempts: unknown[] = []
  const request = createModelRequest({
    providerId: 'controlled',
    model: 'deepseek-flash',
    system: 'SYSTEM_PROMPT_SECRET',
    prompt: `${evidence[1].text}\n${evidence[0].text}`,
    evidence,
    onModelEvidence: (attempt: unknown) => attempts.push(attempt)
  })
  expect((await request.generate('text')).text).toBe('Actual streamed text')
  expect(attempts).toHaveLength(2)
  expect(attempts[1]).toMatchObject({ contextPlanId: request.state.plans[0].plan.id, matchState: 'verified', sendStatus: 'accepted' })
  expect(request.state.transportAttempts).toHaveLength(1)
})

it('T042 a malformed capture cannot prevent a separately authorized send or skip its guard', async () => {
  const owner = prepared()
  let guarded = 0,
    sends = 0
  const capture = createModelEvidenceCapture({
    prepared: () => ({ ...owner, record: { ...owner.record, evidence: undefined } as never }),
    guard: () => {
      guarded++
    }
  })
  await capture.wrap(async () => {
    sends++
    return completion()
  }, 'openai')('http://127.0.0.1', { body: JSON.stringify({ messages }) })
  expect([guarded, sends]).toEqual([1, 1])
  expect(capture.snapshot()[0]).toMatchObject({ captureState: 'not_collected', matchState: 'unknown', evidenceDigest: null })
  expect(capture.snapshot()[0].reasonCodes).toContain('CAPTURE_FAILED')
})

it('T042 retains both real SDK retries instead of treating a rejected first attempt as accepted', async () => {
  let sends = 0,
    guards = 0
  const owner = prepared(),
    built = buildModel({
      providerId: 'controlled',
      model: 'controlled',
      effort: 'off',
      capture: {
        prepared: () => owner,
        guard: () => {
          guards++
        }
      },
      fetch: async () => (++sends === 1 ? new Response('{"error":{"message":"controlled retry"}}', { status: 503 }) : completion())
    })
  await generateText({ model: built.model, messages, maxRetries: 1 })
  expect([sends, guards]).toEqual([2, 2])
  const attempts = built.capture!.snapshot()
  expect(attempts.map((attempt) => [attempt.sequence, attempt.sendStatus, attempt.httpStatus])).toEqual([
    [0, 'rejected', 503],
    [1, 'accepted', 200]
  ])
  expect(attempts[0].id).not.toBe(attempts[1].id)
  expect(attempts[0].contextPlanId).toBe(attempts[1].contextPlanId)
})

it('T042 preserves missing evidence and HTTP errors, network failure and cancellation as different facts', async () => {
  const owner = prepared(),
    controller = new AbortController()
  const capture = createModelEvidenceCapture({ prepared: () => owner, guard() {} })
  const body = JSON.stringify({ messages: [{ role: 'user', content: evidence[0].text }] })
  await capture.wrap(async () => new Response('sensitive-provider-body', { status: 400 }), 'openai')('http://127.0.0.1', { body })
  await expect(
    capture.wrap(async () => {
      throw new Error('sensitive-key-network-error')
    }, 'openai')('http://127.0.0.1', { body })
  ).rejects.toThrow('sensitive-key-network-error')
  await expect(
    capture.wrap(async () => {
      controller.abort()
      throw controller.signal.reason
    }, 'openai')('http://127.0.0.1', { body, signal: controller.signal })
  ).rejects.toBeDefined()
  expect(capture.snapshot().map((attempt) => attempt.sendStatus)).toEqual(['rejected', 'transport_failed', 'canceled'])
  for (const attempt of capture.snapshot()) {
    expect(attempt.matchState).toBe('partial')
    expect(attempt.missingKeyHashes).toEqual([sha(evidence[1].key)])
  }
  expect(JSON.stringify(capture.snapshot())).not.toMatch(/sensitive-provider-body|sensitive-key-network-error/)
})

it('T042 does not consume a Request body or invent a verified result for an unsupported transport', async () => {
  const owner = prepared(),
    capture = createModelEvidenceCapture({ prepared: () => owner, guard() {} })
  const request = new Request('http://127.0.0.1', { method: 'POST', body: JSON.stringify({ messages }) })
  await capture.wrap(async (input) => {
    expect((input as Request).bodyUsed).toBe(false)
    return completion()
  }, 'openai')(request)
  const attempt = capture.snapshot()[0]
  expect(attempt).toMatchObject({ captureState: 'not_collected', matchState: 'unknown', evidenceDigest: null, sendStatus: 'accepted' })
  expect(attempt.reasonCodes).toContain('TRANSPORT_BODY_UNAVAILABLE')
})

it('T042 closes over each physical attempt during concurrent sends and freezes delivered metadata', async () => {
  const owner = prepared(),
    p = planner()
  const second = { record: p.prepare({ system: 'System', messages, evidence, step: 3, built: { maxOutputTokens: 1024 } }), evidence }
  let current = owner,
    release: (() => void) | undefined
  const delivered: unknown[] = [],
    capture = createModelEvidenceCapture({ prepared: () => current, guard() {}, onAttempt: (attempt) => delivered.push(attempt) })
  const first = capture.wrap(async () => {
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return completion()
  }, 'openai')('http://127.0.0.1', { body: JSON.stringify({ messages }) })
  current = second
  await capture.wrap(async () => completion(), 'openai')('http://127.0.0.1', { body: JSON.stringify({ messages }) })
  release!()
  await first
  expect(capture.snapshot().map((attempt) => attempt.contextPlanId)).toEqual([owner.record.plan.id, second.record.plan.id])
  expect(capture.snapshot().every((attempt) => attempt.sendStatus === 'accepted')).toBe(true)
  expect(Object.isFrozen(delivered[0])).toBe(true)
  expect(Object.isFrozen(capture.snapshot()[0].budget)).toBe(true)
})

it('T042 rechecks authorization after a successful plan callback, immediately before the request owner sends', async () => {
  fixture.kind = 'deepseek'
  let permitted = true,
    sends = 0
  fixture.transport = async () => {
    sends++
    return completion()
  }
  const request = createModelRequest({
    providerId: 'controlled',
    model: 'deepseek-flash',
    system: 'System',
    prompt: messages[0].content as string,
    evidence,
    guard: () => {
      if (!permitted) throw new Error('REVOKED_AFTER_PLAN')
    },
    onContextPlan: () => {
      permitted = false
    }
  })
  await expect(request.generate('text')).rejects.toThrow('REVOKED_AFTER_PLAN')
  expect(sends).toBe(0)
  expect(request.state.transportAttempts[0]).toMatchObject({ sendStatus: 'rejected', httpStatus: null })
})

it('T042 a stopped request before fetch has no HTTP acceptance even with a fully prepared evidence plan', async () => {
  const owner = prepared(),
    controller = new AbortController()
  controller.abort()
  let sends = 0
  const capture = createModelEvidenceCapture({ prepared: () => owner, guard() {} })
  await expect(
    capture.wrap(async () => {
      sends++
      return completion()
    }, 'openai')('http://127.0.0.1', {
      body: JSON.stringify({ messages }),
      signal: controller.signal
    })
  ).rejects.toBeDefined()
  expect(sends).toBe(0)
  expect(capture.snapshot()[0]).toMatchObject({ sendStatus: 'canceled', httpStatus: null, matchState: 'verified' })
  expect(capture.summary().httpAcceptedAttempts).toBe(0)
})
