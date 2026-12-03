import { createHash } from 'node:crypto'
import { z } from 'zod'
import { exceedsUsdBudget } from '../../src/shared/money'

type Purpose = 'generation' | 'judge'
type Amounts = { generation: number; judge: number; usdMicros: number }
type ApprovedCase = { id: string; question: string; originalHashes: readonly string[] }

export type PairedEvaluationLimits = {
  planHash: string
  matrixHash: string
  configurationIds: readonly [string, string]
  cases: readonly ApprovedCase[]
  judgeSystemHash: string
  model: string
  maxOutputTokens: number
  perCell: Record<Purpose, { calls: number; usdMicros: number }>
  prior: Amounts
  cumulative: Amounts
}

export type PairedEvaluationOwner = {
  planHash: string
  matrixHash: string
  runId: string
  jobId: string
  purpose: Purpose
  caseId: string
  configurationId: string
  cellId: string
  attemptId: string
  reservedCalls: number
  reservedUsd: number
}

export type PairedEvaluationSend = PairedEvaluationOwner & {
  kind: 'reserved-before-forward'
  sequence: number
  bodyHash: string
  cumulative: Amounts
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const isHash = (value: string) => /^[a-f0-9]{64}$/.test(value)
const count = (value: number) => Number.isSafeInteger(value) && value >= 0
const request = z.object({
  model: z.string(),
  stream: z.literal(true),
  thinking: z.object({ type: z.literal('disabled') }),
  n: z.literal(1).optional(),
  max_tokens: z.number().int().positive(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })).min(1),
  tools: z.unknown().optional(),
  tool_choice: z.unknown().optional(),
  functions: z.unknown().optional(),
  function_call: z.unknown().optional(),
  response_format: z.unknown().optional()
})
const judgeData = z.object({
  question: z.object({ id: z.string(), q: z.string() }),
  references: z.array(z.object({ original: z.object({ originalHash: z.string() }) })).min(1)
})
const judgeEnvelope = /^<evaluation-data>([\s\S]*)<\/evaluation-data>$/

function checkRequest(raw: string, owner: PairedEvaluationOwner, approved: ApprovedCase, limits: PairedEvaluationLimits) {
  const body = request.safeParse(parseJson(raw, 'PAIRED_REQUEST_CONTRACT'))
  if (!body.success || body.data.model !== limits.model || body.data.max_tokens > limits.maxOutputTokens)
    throw new Error('PAIRED_REQUEST_CONTRACT')
  const wire = body.data,
    system = wire.messages.filter(({ role }) => role === 'system' || role === 'developer'),
    user = wire.messages.filter(({ role }) => role === 'user')
  if (owner.purpose === 'generation') {
    if (
      wire.response_format !== undefined ||
      system.some(({ content }) => typeof content === 'string' && content.includes('knowledge-answer-judge-v')) ||
      !user.some(({ content }) => typeof content === 'string' && content.includes(approved.question))
    )
      throw new Error('PAIRED_GENERATION_SCOPE')
    if (owner.reservedCalls === limits.perCell.generation.calls && wire.tools !== undefined && wire.tool_choice !== 'none')
      throw new Error('PAIRED_FINAL_GENERATION_TOOLS')
    return
  }
  const prompt = system[0]?.content,
    content = user[0]?.content,
    envelope = typeof content === 'string' ? judgeEnvelope.exec(content) : null
  if (
    system.length !== 1 ||
    user.length !== 1 ||
    wire.messages.length !== 2 ||
    typeof prompt !== 'string' ||
    sha(prompt) !== limits.judgeSystemHash ||
    wire.tools !== undefined ||
    wire.tool_choice !== undefined ||
    wire.functions !== undefined ||
    wire.function_call !== undefined ||
    JSON.stringify(wire.response_format) !== '{"type":"json_object"}' ||
    !envelope
  )
    throw new Error('PAIRED_JUDGE_CONTRACT')
  const data = judgeData.safeParse(parseJson(envelope[1], 'PAIRED_JUDGE_SCOPE'))
  if (
    !data.success ||
    data.data.question.id !== approved.id ||
    data.data.question.q !== approved.question ||
    data.data.references.some(({ original }) => !approved.originalHashes.includes(original.originalHash))
  )
    throw new Error('PAIRED_JUDGE_SCOPE')
}

function parseJson(raw: string, code: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error(code)
  }
}

/** Meter a single pre-authorized evaluation. Each cell/purpose holds its full
 * native ceiling once. Each physical send needs a new committed reservation. */
export function createPairedEvaluationSpend(input: PairedEvaluationLimits, append: (event: PairedEvaluationSend) => void) {
  const limits = structuredClone(input),
    caseById = new Map(limits.cases.map((item) => [item.id, item])),
    reserved = new Map<string, PairedEvaluationOwner>()
  if (
    !isHash(limits.planHash) ||
    !isHash(limits.matrixHash) ||
    !isHash(limits.judgeSystemHash) ||
    limits.configurationIds.length !== 2 ||
    limits.configurationIds.includes('') ||
    new Set(limits.configurationIds).size !== 2 ||
    caseById.size !== limits.cases.length ||
    !caseById.size ||
    limits.cases.some(({ id, question, originalHashes }) => !id || !question || !originalHashes.length || !originalHashes.every(isHash)) ||
    !limits.model ||
    !count(limits.maxOutputTokens) ||
    limits.maxOutputTokens < 1 ||
    Object.values(limits.perCell).some(({ calls, usdMicros }) => !count(calls) || !calls || !count(usdMicros) || !usdMicros) ||
    (['generation', 'judge', 'usdMicros'] as const).some(
      (key) => !count(limits.prior[key]) || !count(limits.cumulative[key]) || limits.prior[key] > limits.cumulative[key]
    )
  )
    throw new Error('PAIRED_SEND_LIMITS_INVALID')

  let used = { ...limits.prior },
    sequence = 0,
    run: { id: string; jobId: string } | null = null,
    closed = false
  return (owner: PairedEvaluationOwner, body: string): PairedEvaluationSend => {
    if (closed) throw new Error('PAIRED_JOURNAL_CLOSED')
    const approved = caseById.get(owner.caseId),
      ceiling = limits.perCell[owner.purpose]
    if (
      !approved ||
      !ceiling ||
      owner.planHash !== limits.planHash ||
      owner.matrixHash !== limits.matrixHash ||
      !limits.configurationIds.includes(owner.configurationId) ||
      !owner.cellId ||
      !owner.attemptId ||
      !owner.runId ||
      !owner.jobId ||
      (run && (run.id !== owner.runId || run.jobId !== owner.jobId)) ||
      !count(owner.reservedCalls) ||
      owner.reservedCalls < 1 ||
      owner.reservedCalls > ceiling.calls ||
      !Number.isFinite(owner.reservedUsd) ||
      owner.reservedUsd <= 0 ||
      exceedsUsdBudget(owner.reservedUsd, ceiling.usdMicros / 1_000_000)
    )
      throw new Error('PAIRED_RESERVATION_UNVERIFIED')
    checkRequest(body, owner, approved, limits)
    const key = JSON.stringify([owner.configurationId, owner.caseId, owner.purpose]),
      previous = reserved.get(key)
    if (
      previous &&
      (previous.cellId !== owner.cellId ||
        previous.attemptId !== owner.attemptId ||
        previous.reservedCalls >= owner.reservedCalls ||
        previous.reservedUsd >= owner.reservedUsd)
    )
      throw new Error('PAIRED_RESERVATION_REPLAY')
    const next = { ...used, [owner.purpose]: used[owner.purpose] + 1, usdMicros: used.usdMicros + (previous ? 0 : ceiling.usdMicros) }
    if (next[owner.purpose] > limits.cumulative[owner.purpose] || !count(next.usdMicros) || next.usdMicros > limits.cumulative.usdMicros)
      throw new Error('PAIRED_CUMULATIVE_CAP')
    const event: PairedEvaluationSend = {
      ...owner,
      kind: 'reserved-before-forward',
      sequence: sequence + 1,
      bodyHash: sha(body),
      cumulative: { ...next }
    }
    try {
      append(event)
    } catch {
      closed = true
      throw new Error('PAIRED_JOURNAL_WRITE_FAILED')
    }
    run ??= { id: owner.runId, jobId: owner.jobId }
    reserved.set(key, { ...owner })
    used = next
    sequence = event.sequence
    return event
  }
}
