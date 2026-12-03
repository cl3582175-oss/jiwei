import { beforeEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { f, settle, source } from './digestFixture'
import { describeDigest, estimateDigest, registerDigestJob, startDigest } from '../digest'
import { startJobs, cancelJob } from '../jobs'
import { EvidenceDependencyGraphSchema } from '@shared/ragCore'

const meter = vi.hoisted(() => ({ checkBudget: vi.fn(), recordUsage: vi.fn() }))
vi.mock('../agent/usage', () => meter)

type Wire = Record<string, unknown>
const native = {
  requests: [] as { url: string; body: Wire; serialized: string }[],
  beforeCount: () => {},
  countFailure: false,
  nativeFinish: [] as string[],
  fallback: false,
  count: (body: Wire) => JSON.stringify(body).length
}
const input = { sourceId: 'source', conversationId: 'own', providerId: 'controlled', model: 'gemini-2.5-flash', task: 'summary' as const }
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const generations = () => native.requests.filter((request) => request.url.includes(':streamGenerateContent'))
const counts = () => native.requests.filter((request) => request.url.includes(':countTokens'))
function capacity(tokens: number) {
  f.sql!.prepare("UPDATE providers SET model_caps=? WHERE id='controlled'").run(JSON.stringify({ 'gemini-2.5-flash': { context: tokens } }))
}
function textOf(body: Wire, system = false): string {
  const messages = system ? [body.systemInstruction] : (body.contents as unknown[])
  return messages
    .flatMap((message) => ((message as { parts?: { text?: string }[] } | undefined)?.parts ?? []).flatMap((part) => part.text ?? []))
    .join('\n')
}
beforeEach(() => {
  meter.checkBudget.mockReset()
  meter.recordUsage.mockReset()
  f.native = true
  f.sql!.prepare(
    "UPDATE providers SET kind='google',base_url='https://generativelanguage.googleapis.com/v1beta',models='[\"gemini-2.5-flash\"]' WHERE id='controlled'"
  ).run()
  capacity(32768)
  native.requests = []
  native.beforeCount = () => {}
  native.countFailure = false
  native.nativeFinish = []
  native.fallback = false
  native.count = (body) => JSON.stringify(body).length
  f.nativeFetch = async (target, init) => {
    const url = String(target),
      serialized = init!.body as string,
      body = JSON.parse(serialized) as Wire
    native.requests.push({ url, serialized, body })
    if (url.includes(':countTokens')) {
      native.beforeCount()
      return new Response(JSON.stringify(native.countFailure ? {} : { totalTokens: native.count(body.generateContentRequest as Wire) }), {
        headers: { 'content-type': 'application/json' }
      })
    }
    if (!url.includes(':streamGenerateContent')) throw new Error('Unexpected native digest endpoint')
    const prompt = textOf(body),
      system = textOf(body, true),
      map = /5[～–]12/.test(system)
    f.calls.push(prompt)
    f.beforeOutput(prompt, map)
    const id = (map ? /^\[([^\s\]]+)/m.exec(prompt)?.[1] : /\{([0-9a-f-]{36})\}/.exec(prompt)?.[1]) ?? ''
    const declarations = (body.tools as { functionDeclarations?: { name: string }[] }[] | undefined)?.flatMap(
      (tool) => tool.functionDeclarations ?? []
    )
    const result =
      f.task === 'mindmap'
        ? { tree: { text: '主题', children: [{ text: '要点', segmentId: id }] } }
        : { rows: [{ cue: '复习问题', body: '核心要点', segmentIds: [id] }] }
    let parts: unknown[]
    if (map)
      parts = [
        {
          text: `# 主题\n${Array.from({ length: f.pointsPerMap }, () => `- ${'核心要点'.repeat(f.pointsPerMap > 1 ? 12 : 1)} {${id}}`).join('\n')}`
        }
      ]
    else if (declarations?.some((tool) => tool.name === 'submit')) {
      parts = native.fallback
        ? [{ text: 'No submitted tool output' }]
        : [{ functionCall: { name: 'submit', args: result, id: 'native-digest-submit' } }]
      native.fallback = false
    } else parts = [{ text: system.includes('JSON Schema') ? JSON.stringify(result) : '# 总结\n\n完整的受控摘要结果。' }]
    return new Response(
      'data: ' +
        JSON.stringify({
          candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: native.nativeFinish.shift() ?? 'STOP' }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 30, totalTokenCount: 50 }
        }) +
        '\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    )
  }
})
function cache() {
  return (f.sql!.prepare('SELECT bytes FROM derived_payloads').all() as { bytes: Buffer }[])
    .map(({ bytes }) => JSON.parse(bytes.toString()))
    .filter((value) => value.points || value.ops)
}
async function run(task: 'summary' | 'mindmap' | 'outline' = 'summary') {
  f.task = task
  if (task === 'mindmap') {
    const actual = await vi.importActual<typeof import('../ai/tools')>('../ai/tools')
    vi.mocked((await import('../ai/tools')).buildMindmap).mockImplementation(actual.buildMindmap)
  }
  registerDigestJob()
  const result = startDigest({ ...input, task })
  startJobs()
  return result
}
function assertActualCountsAndPlans() {
  const plans = cache().flatMap((value) => value.plans)
  expect(plans).toHaveLength(generations().length)
  for (const generation of generations()) {
    const before = native.requests.slice(0, native.requests.indexOf(generation))
    const count = before.filter((request) => request.url.includes(':countTokens')).at(-1)!
    expect(count.body.generateContentRequest).toEqual({ model: 'models/gemini-2.5-flash', ...generation.body })
    expect(plans.some((record) => record.providerInputCount?.serializedInputHash === sha(generation.serialized))).toBe(true)
  }
  for (const record of plans) {
    expect(record.plan).toMatchObject({ budgetState: 'verified', capabilitySource: 'provider_count', inputTotal: { state: 'exact' } })
    expect(record.plan.tokenLedger.user.state).toBe('unknown')
    expect(record.budget.maxOutputTokens).toBeGreaterThanOrEqual(1024)
  }
}

it('keeps native preconfirmation local, with genuinely unknown batch count and cost', async () => {
  await source(false)
  expect(estimateDigest(input)).toMatchObject({ segments: 1, batches: null, cost: null })
  const description = describeDigest(input, true)
  expect(description.detail).toContain('价格未知')
  expect(description.detail).not.toMatch(/null|分 0 批|费用 0/)
  expect(native.requests).toHaveLength(0)
  expect(meter.recordUsage).not.toHaveBeenCalled()
  expect(f.sql!.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
})

it.each(['summary', 'mindmap', 'outline'] as const)(
  'runs actual native %s map/reduce with final-wire counts and complete original dependencies',
  async (task) => {
    await source(false, 2)
    if (task === 'outline') native.fallback = true
    const { jobId } = await run(task)
    const result = await settle(jobId)
    expect(result.status, result.error ?? '').toBe('done')
    expect(generations()).toHaveLength(task === 'outline' ? 4 : 3)
    expect(counts().length).toBeGreaterThan(generations().length)
    assertActualCountsAndPlans()
    const final = cache().find((value) => value.ops)
    const graph = EvidenceDependencyGraphSchema.parse(final.evidenceDependencies)
    expect(graph.completeness).toBe('complete')
    expect(graph.dependencies.filter((dependency) => dependency.parent.type === 'snapshot')).toHaveLength(2)
    expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 1 })
  }
)

it('paginates a long native unit by actual counts without dropping its tail', async () => {
  const [id] = await source(false)
  const original = '开始-' + '汉😀'.repeat(2500) + '-最后必须保留'
  f.sql!.prepare('UPDATE source_segments SET text=? WHERE id=?').run(original, id)
  capacity(4096)
  const { jobId } = await run()
  const result = await settle(jobId)
  expect(result.status, result.error ?? '').toBe('done')
  const pieces = generations().flatMap(({ body }) =>
    textOf(body)
      .split('\n')
      .filter((line) => line.startsWith(`[${id}] `))
      .map((line) => line.slice(id.length + 3))
  )
  expect(pieces.length).toBeGreaterThan(1)
  expect(pieces.join('')).toBe(original)
  assertActualCountsAndPlans()
}, 15000)

it('counts intermediate compression and keeps every consumed map dependency', async () => {
  await source(false, 12)
  capacity(8192)
  f.pointsPerMap = 12
  const { jobId } = await run()
  const result = await settle(jobId)
  expect(result.status, result.error ?? '').toBe('done')
  const values = cache()
  const maps = values.filter((value) => value.points)
  const compressed = maps.filter((value) =>
    EvidenceDependencyGraphSchema.parse(value.evidenceDependencies).dependencies.some((dependency) => dependency.parent.type === 'artifact')
  )
  expect(compressed.length).toBeGreaterThan(0)
  const final = EvidenceDependencyGraphSchema.parse(values.find((value) => value.ops).evidenceDependencies)
  const hashes = new Set(
    final.dependencies.flatMap((dependency) => (dependency.parent.type === 'snapshot' ? [dependency.parent.originalTextHash] : []))
  )
  for (const value of maps)
    for (const dependency of value.evidenceDependencies.dependencies)
      if (dependency.parent.type === 'snapshot') expect(hashes.has(dependency.parent.originalTextHash)).toBe(true)
  assertActualCountsAndPlans()
}, 20000)

it('recounts an actual native map length retry before accepting the later map output', async () => {
  await source(false)
  native.nativeFinish.push('MAX_TOKENS')
  const { jobId } = await run()
  const result = await settle(jobId)
  expect(result.status, result.error ?? '').toBe('done')
  expect(
    generations()
      .slice(0, 2)
      .map(({ body }) => (body.generationConfig as { maxOutputTokens: number }).maxOutputTokens)
  ).toEqual([8192, 16384])
  assertActualCountsAndPlans()
})

it.each(['revoke', 'failure', 'cost'] as const)('rejects native planning %s before any generation or proposal', async (failure) => {
  await source(false)
  if (failure === 'failure') native.countFailure = true
  native.beforeCount = () => {
    if (failure === 'revoke') f.sql!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    if (failure === 'cost')
      meter.checkBudget.mockImplementation(() => {
        throw new Error('COST_LIMIT_REACHED')
      })
  }
  const { jobId } = await run()
  expect((await settle(jobId)).status).toBe('failed')
  expect(counts().length).toBeGreaterThan(0)
  expect(generations()).toHaveLength(0)
  expect(meter.recordUsage).not.toHaveBeenCalled()
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
  expect(cache()).toHaveLength(0)
})

it('cancellation during native planning cannot generate or cache a digest', async () => {
  await source(false)
  let jobId = ''
  native.beforeCount = () => cancelJob(jobId)
  jobId = (await run()).jobId
  await vi.advanceTimersByTimeAsync(1000)
  expect(f.sql!.prepare('SELECT status FROM jobs WHERE id=?').get(jobId)).toEqual({ status: 'canceled' })
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
  expect(cache()).toHaveLength(0)
  expect(meter.recordUsage).not.toHaveBeenCalled()
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
})
