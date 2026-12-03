import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import type { ModelMessage } from 'ai'
import { ContextPlanSchema } from '@shared/ragCore'
import { resolveCaps } from '@shared/ai'
import {
  assertPreparedContextPlan,
  contextProfile,
  createContextPlanner,
  replaceBudgetedUserText,
  tokenTotal,
  type BudgetEvidence
} from '../contextPlan'
import { renderEvidenceWitness } from '../evidenceWitness'
import calibrationRecord from '../contextCalibration.json'
import { textTokenUpperBound } from '../../../lib/sourceContext'

const profile = (capacity = 32768) =>
  contextProfile({
    kind: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    caps: resolveCaps('deepseek-flash', { 'deepseek-flash': { context: capacity } }, 'deepseek')
  })
const request = (messages: ModelMessage[]) => ({ system: 'System', messages, built: { maxOutputTokens: 4096 } })

it('T049 the conservative text bound dominates all 37 hash-bound real Flash observations', () => {
  expect(calibrationRecord.receipt.observations).toBe(37)
  expect(calibrationRecord.receipt.maxTokensPerThousandInputBytes).toBeLessThan(1000 * calibrationRecord.tokensPerByte)
  expect(textTokenUpperBound('ﷺ 가 e\u0301 😀\n编号 123')).toBeGreaterThanOrEqual(Buffer.byteLength('ﷺ 가 e\u0301 😀\n编号 123'))
})

it('T049 counts multilingual, code, system, memory, schemas, evidence and inclusive output in token units', () => {
  const planner = createContextPlanner(profile())
  const body = '编号 REF-17：中文 / English / العربية / 😀\nconst x = a && b'
  const record = planner.prepare({
    ...request([{ role: 'user', content: body + '\nMEMORY' }]),
    memory: ['MEMORY'],
    tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }],
    evidence: [{ key: 'frozen-unit', text: body, versionId: 'selected-v1', unitId: 'unit-1', sourceSpans: [] }]
  })
  expect(record.unit).toBe('tokens')
  expect(record.plan.budgetState).toBe('verified')
  expect(record.plan.capabilitySource).toBe('calibrated_bound')
  expect(ContextPlanSchema.safeParse(record.plan).success).toBe(true)
  expect(tokenTotal(record.plan.tokenLedger)).toBeLessThanOrEqual(32768)
  expect(record.plan.tokenLedger.evidence).toMatchObject({ state: 'estimated', upperBound: Buffer.byteLength(body) })
  expect(record.plan.tokenLedger.memory).toMatchObject({ state: 'estimated', upperBound: 6 })
  expect(record.plan.tokenLedger.tools).toMatchObject({ state: 'estimated', calibrationHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(record.plan.tokenLedger.output).toMatchObject({ state: 'exact', tokens: 4096 })
  expect(record.reasoning).toBe('included-in-output')
  expect(JSON.stringify(record)).not.toContain(body)
  expect(record.evidence[0]).toMatchObject({ versionId: 'selected-v1', included: true })
})

it('T049 rechecks two large tool rounds without dropping their results or executing them again', () => {
  const planner = createContextPlanner(profile(16384))
  const messages: ModelMessage[] = [{ role: 'user', content: 'read selected pages' }]
  planner.prepare(request(messages))
  for (let i = 0; i < 2; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: `read-${i}`, toolName: 'read', input: {} }] })
    messages.push({
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: `read-${i}`, toolName: 'read', output: { type: 'text', value: 'z'.repeat(8000) } }]
    })
    if (i === 0) expect(planner.prepare({ ...request(messages), step: 1 }).plan.budgetState).toBe('verified')
    else expect(() => planner.prepare({ ...request(messages), step: 2 })).toThrow('BUDGET_CANNOT_FIT')
  }
  expect(messages).toHaveLength(5)
  expect(planner.records.map((r) => [r.plan.step, r.plan.budgetState])).toEqual([
    [0, 'verified'],
    [1, 'verified'],
    [2, 'cannot_fit']
  ])
})

it('T049 an unknown model or unverified default capacity fails before transport', () => {
  const p = contextProfile({ kind: 'custom', baseUrl: 'https://custom.invalid', model: 'unknown', caps: resolveCaps('unknown') })
  const planner = createContextPlanner(p)
  expect(() => planner.prepare(request([{ role: 'user', content: 'hello' }]))).toThrow('BUDGET_UNVERIFIABLE')
  expect(planner.records[0].plan.contextCapacity.state).toBe('unknown')
  expect(planner.records[0].plan.tokenLedger.user.state).toBe('unknown')
})

it('T049 a model name at another endpoint does not inherit the official calibration', () => {
  const p = contextProfile({
    kind: 'custom',
    baseUrl: 'https://proxy.invalid/v1',
    model: 'deepseek-flash',
    caps: resolveCaps('deepseek-flash')
  })
  expect(() => createContextPlanner(p).prepare(request([{ role: 'user', content: 'hello' }]))).toThrow('BUDGET_UNVERIFIABLE')
})

it('T049 counts Flash images by its actual protocol upper bound rather than base64 length', () => {
  const planner = createContextPlanner(profile())
  const image = 'data:image/png;base64,' + 'A'.repeat(20000)
  const record = planner.prepare(
    request([
      {
        role: 'user',
        content: [
          { type: 'image', image },
          { type: 'text', text: 'Read' }
        ]
      }
    ])
  )
  expect(record.plan.tokenLedger.images).toMatchObject({ state: 'estimated', upperBound: 1024 })
  expect(tokenTotal(record.plan.tokenLedger)).toBeLessThan(10000)
  expect(JSON.stringify(record)).not.toContain('A'.repeat(100))
  expect(() =>
    planner.prepare(request([{ role: 'user', content: [{ type: 'file', data: new Uint8Array(32), mediaType: 'application/pdf' }] }]))
  ).toThrow('BUDGET_UNVERIFIABLE')
  expect(planner.records.at(-1)?.plan.tokenLedger.images.state).toBe('unknown')
})

it('T049 retries retain a fixed manifest and distinct attempt plans, with no silent slice', () => {
  const planner = createContextPlanner(profile())
  const input = { ...request([{ role: 'user', content: 'whole selected unit' }]), manifestId: 'fixed-manifest' }
  const first = planner.prepare(input)
  const second = planner.prepare({ ...input, attempt: 1, context: 8192, contextSource: 'error' })
  expect(first.plan.runId).toBe(second.plan.runId)
  expect(first.plan.id).not.toBe(second.plan.id)
  expect(second.manifestId).toBe(first.manifestId)
  expect(second.inputHash).toBe(first.inputHash)
  expect(second.contextSource).toBe('error')
  expect(second.plan.attempt).toBe(1)
  expect(second.budget.maxOutputTokens).toBeGreaterThanOrEqual(1024)
})

it.each(['text', 'json'] as const)('T050 keeps evidence mappings for multiline %s tool results', (type) => {
  const text = 'AAA-1\n响应时间：4h\n例外：未满一年'
  const planner = createContextPlanner(profile())
  const record = planner.prepare({
    ...request([
      { role: 'user', content: 'Read the selected source' },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'read', toolName: 'source_read', output: { type, value: text } }] }
    ]),
    evidence: [{ key: 'selected-range', text, versionId: 'frozen-version', unitId: 'unit', sourceSpans: [] }]
  })
  expect(record.evidence[0].included).toBe(true)
  expect(record.plan.evidenceSelection[0].included).toBe(true)
  expect(record.plan.tokenLedger.evidence.state).toBe('estimated')
})

it('keeps identical bodies bound to the exact prepared citation witness', () => {
  const body = 'The same evidence text from different original units.'
  const contentHash = createHash('sha256').update(body).digest('hex')
  const messageId = '00000000-0000-7000-8000-000000000001'
  const evidence = [1, 2].map((n): BudgetEvidence => {
    const evidenceId = `00000000-0000-7000-8000-00000000000${n + 1}`
    return {
      key: evidenceId,
      text: body,
      versionId: `selected-${n}`,
      unitId: `unit-${n}`,
      sourceSpans: [],
      citation: {
        messageId,
        n,
        evidenceRef: { type: 'evidence', evidenceId, contentHash },
        witness: renderEvidenceWitness(evidenceId, n, contentHash, body)
      }
    }
  })
  const record = createContextPlanner(profile()).prepare({
    ...request([{ role: 'user', content: evidence[0].citation!.witness }]),
    evidence
  })
  expect(record.plan.evidenceSelection.map((item) => item.included)).toEqual([true, false])
  expect(record.plan.evidenceSelection[1]).toMatchObject({
    evidenceRef: evidence[1].citation!.evidenceRef,
    reasonCode: 'NOT_IN_THIS_REQUEST'
  })
})

it('rewrites the owned user text with a file while preserving the assistant and tool frames byte for byte', () => {
  const text = 'Owned request text and numbered excerpts'
  const file = { type: 'file' as const, data: 'data:image/png;base64,AAAA', mediaType: 'image/png' }
  const assistant = { role: 'assistant', content: [{ type: 'text', text }] }
  const tool = { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'retained-call', output: { type: 'text', value: text } }] }
  const messages = [
    { role: 'user', content: 'Earlier question' },
    { role: 'user', content: [file, { type: 'text', text }] },
    assistant,
    tool
  ]
  const revised = replaceBudgetedUserText(messages, text, 'Owned request text')
  expect(revised[0]).toBe(messages[0])
  expect(revised[1]).toEqual({ role: 'user', content: [file, { type: 'text', text: 'Owned request text' }] })
  expect(revised[2]).toBe(assistant)
  expect(revised[3]).toBe(tool)
  expect(messages[1].content).toEqual([file, { type: 'text', text }])
})

it('requires an unambiguous owned user text before rewriting any request frame', () => {
  const text = 'Exact assembled user text'
  expect(() => replaceBudgetedUserText([{ role: 'assistant', content: text }], text, 'Trimmed')).toThrow('BUDGET_UNVERIFIABLE')
  expect(() =>
    replaceBudgetedUserText(
      [
        { role: 'user', content: text },
        { role: 'user', content: [{ type: 'text', text }] }
      ],
      text,
      'Trimmed'
    )
  ).toThrow('BUDGET_UNVERIFIABLE')
})

it.each(['gpt-6.1-terra', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5-pro'])(
  'integration budgets an exact official %s count within the existing conservative default',
  (model) => {
    const p = contextProfile({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', model, caps: resolveCaps(model, {}, 'openai') })
    const planner = createContextPlanner(p)
    const input = request([{ role: 'user', content: 'Public counted input' }])
    const record = planner.prepare(input, true, { tokens: 100, requestHash: 'b'.repeat(64) })
    expect(record.plan.budgetState).toBe('verified')
    expect(record.plan.contextCapacity).toMatchObject({ state: 'known', value: 128000 })
    expect(tokenTotal(record.plan.tokenLedger, record.plan.inputTotal)).toBe(4196)
    expect(() => assertPreparedContextPlan(record)).toThrow('UNOWNED_CONTEXT_PLAN')
    expect(planner.records).toHaveLength(0)
    expect(record.plan.tokenLedger.user.state).toBe('unknown')
    expect(ContextPlanSchema.safeParse({ ...record.plan, inputTotal: undefined }).success).toBe(false)
    expect(
      ContextPlanSchema.safeParse({
        ...record.plan,
        tokenLedger: { ...record.plan.tokenLedger, output: { state: 'unknown', reasonCode: 'UNKNOWN' } }
      }).success
    ).toBe(false)
  }
)

it('integration selection previews retain only output controls and never retain or freeze a model', () => {
  const p = contextProfile({
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-6.1-terra',
    caps: resolveCaps('gpt-6.1-terra', {}, 'openai')
  })
  const model = { marker: 'model-configuration-must-stay-out-of-records' }
  const built = { model, maxOutputTokens: 4096, providerOptions: { openai: { store: false } } }
  const planner = createContextPlanner(p)
  const preview = planner.preview({ ...request([{ role: 'user', content: 'Public' }]), built })
  expect(preview.plan.budgetState).toBe('unverifiable')
  expect(JSON.stringify(preview)).not.toContain(model.marker)
  expect(Object.isFrozen(model)).toBe(false)
  expect(planner.records).toHaveLength(0)
})
