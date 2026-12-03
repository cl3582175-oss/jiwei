import { app } from 'electron'
import { realpathSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { openDatabase, closeDatabase, dataDir, getSqlite } from '../../src/main/db'
import { createModelRequest } from '../../src/main/services/ai/request'
import { getProviderRow } from '../../src/main/services/ai/providers'
import type { ModelEvidenceAttempt } from '../../src/main/services/ai/evidenceCapture'
import { assessQ0Judgement, q0JudgeRequest, q0JudgeModel, redactQ0JudgeOwnerError, type Q0_JUDGE_MODEL } from './ragQ0Judge'
import { hashQ0 } from './ragQ0'
import { endpointIdentity } from '../../src/main/services/knowledgeHealth/access'
import { assertQ0JudgeRuntime, Q0_JUDGE_RUNTIME_PROTOCOL, type Q0JudgeRuntimeBinding } from './ragQ0JudgeRuntime'
import { Q0_JUDGE_PLAN_PROTOCOL, type Q0JudgeFileRef } from './ragQ0JudgePlan'
import { prepareQ0JudgeRunOwner, verifyQ0JudgeRunOwner, readQ0JudgeRunCase, closeQ0JudgeRunOwner } from './ragQ0JudgePlanOwner'
import {
  createEvaluationJudgeGrantIssuer,
  type EvaluationJudgeGrant,
  type EvaluationJudgeOutcome
} from '../../src/main/services/knowledgeHealth/evaluationJudgeGrant'

export const q0JudgeOwnerRuntimeProtocol = Q0_JUDGE_RUNTIME_PROTOCOL

type ModelResult = Awaited<ReturnType<ReturnType<typeof createModelRequest>['generate']>>
type Job = {
  id: string
  status: 'running' | 'done' | 'error'
  startedAt: string
  endedAt?: string
  inputHash: string
  providerId: string
  model: string
  effort: 'high'
  runtimeProtocol: typeof Q0_JUDGE_RUNTIME_PROTOCOL
  runtimeBindingHash: string
  systemSha256: string
  userSha256: string
  runId?: string
  caseId?: string
  physicalSendId?: string
  transportObservations?: Pick<ModelEvidenceAttempt, 'id' | 'sendStatus' | 'httpStatus' | 'reasonCodes'>[]
  assessed?: ReturnType<typeof assessQ0Judgement>
  result?: ModelResult
  error?: string
}
let active: { job: Job; controller: AbortController; settled: Promise<void> } | undefined
const completed = new Map<string, Job>()
type Run = {
  owner: object
  controller: AbortController
  grant: EvaluationJudgeGrant | null
  authorizationAttempted: boolean
  directory: string
  providerId: string
}
const runs = new Map<string, Run>(),
  jobOutcomes = new Map<string, object>(),
  outcomes = new WeakMap<object, { owner: object; outcome: EvaluationJudgeOutcome }>(),
  issuer = createEvaluationJudgeGrantIssuer({
    verifyRun: verifyQ0JudgeRunOwner,
    verifyOutcome(owner, outcome) {
      const record = outcomes.get(outcome)
      if (!record || record.owner !== owner) throw new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
      return record.outcome
    }
  }),
  repairCodes = new Set([
    'Q0_JUDGE_SCHEMA',
    'Q0_JUDGE_ATOM_SET',
    'Q0_JUDGE_ANSWER_QUOTE',
    'Q0_JUDGE_REFERENCE',
    'Q0_JUDGE_COMPLETENESS',
    'Q0_JUDGE_CORRECTNESS',
    'Q0_JUDGE_UNKNOWN_CORRECTNESS',
    'Q0_JUDGE_CITATIONS'
  ]),
  hashText = (text: string) => createHash('sha256').update(text).digest('hex')
const authorizationBlocks = new Set([
  'EVALUATION_JUDGE_NOT_AUTHORIZED',
  'EVALUATION_JUDGE_INPUT_CHANGED',
  'EVALUATION_JUDGE_BUDGET_UNVERIFIABLE',
  'EVALUATION_JUDGE_OWNER_CHANGED',
  'EVALUATION_JUDGE_RESTRICTED',
  'EVALUATION_JUDGE_LINEAGE_UNVERIFIED',
  'EVALUATION_JUDGE_EXPIRED',
  'EVALUATION_JUDGE_ENDPOINT_CHANGED',
  'EVALUATION_JUDGE_SCOPE_CHANGED',
  'EVALUATION_JUDGE_REPAIR_NOT_AUTHORIZED',
  'EVALUATION_JUDGE_SLOT_CONSUMED',
  'EVALUATION_JUDGE_OWNER_CONSUMED'
])
function authorizationCode(error: unknown) {
  if (error instanceof Error && error.name === 'Error') {
    if (error.message === 'Q0_JUDGE_MAIN_RUN_CHANGED' || error.message === 'Q0_JUDGE_MAIN_OWNER_REQUIRED')
      return 'Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED' as const
    if (authorizationBlocks.has(error.message)) return 'Q0_JUDGE_RUNTIME_NOT_AUTHORIZED' as const
  }
  return null
}
function mapAuthorizationError(error: unknown): never {
  const code = authorizationCode(error)
  if (code) throw new Error(code)
  throw error
}
function repairPrompt(user: string, error?: string) {
  return (
    user +
    (error
      ? '\n评分格式/一致性校验未通过：' +
        error +
        '。重新核对同一输入；referenceIds使用ref-*，answerQuotes必须是回答原文，complete按全部atom状态计算。不得修改题目、答案或事实。'
      : '')
  )
}
function runFor(input: { directory: string; providerId: string; runId?: string; caseId?: string }) {
  if (!input.runId && !input.caseId) return undefined
  const run = input.runId ? runs.get(input.runId) : undefined
  if (!run || !input.caseId || realpathSync(run.directory) !== realpathSync(input.directory) || run.providerId !== input.providerId)
    throw new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  try {
    verifyQ0JudgeRunOwner(run.owner)
  } catch (error) {
    mapAuthorizationError(error)
  }
  return run
}
function assertPlanned(
  run: Run,
  caseId: string,
  runtimeBinding: unknown,
  request?: Pick<ReturnType<typeof q0JudgeRequest>, 'data' | 'inputHash'>
) {
  let prepared: ReturnType<typeof readQ0JudgeRunCase>
  try {
    prepared = readQ0JudgeRunCase(run.owner, caseId)
  } catch (error) {
    mapAuthorizationError(error)
  }
  if (
    hashQ0(prepared.runtimeBinding) !== hashQ0(runtimeBinding) ||
    (request && (prepared.request.inputHash !== request.inputHash || hashQ0(request.data) !== prepared.request.inputHash))
  )
    throw new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  if (!run.grant) throw new Error('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
  return prepared
}

/** Main creates the owner and plan in the same helper/module as the issuer,
 * production preview, physical send hook and parser outcomes. */
export async function prepareQ0JudgeRun(input: { directory: string; providerId: string; collection: Q0JudgeFileRef }) {
  if (active) throw new Error('Q0_JUDGE_OWNER_BUSY')
  isolated(input.directory)
  const id = randomUUID(),
    controller = new AbortController(),
    ownerPath = realpathSync(__filename),
    prepared = await prepareQ0JudgeRunOwner({
      ...input,
      ownerFile: { path: ownerPath, sha256: createHash('sha256').update(readFileSync(ownerPath)).digest('hex') },
      planPath: join(realpathSync(input.directory), `q0-judge-plan-${id}.v1.json`),
      signal: controller.signal,
      expiresAt: Date.now() + 2 * 60 * 60_000
    })
  runs.set(id, {
    owner: prepared.owner,
    controller,
    grant: null,
    authorizationAttempted: false,
    directory: input.directory,
    providerId: input.providerId
  })
  return { id, protocol: Q0_JUDGE_PLAN_PROTOCOL, planRef: prepared.planRef, metadata: prepared.metadata }
}
/** Returns metadata only; the nonserializable receipt never leaves Main. */
export async function authorizeQ0JudgeRun(id: string) {
  const run = runs.get(id)
  if (!run || run.authorizationAttempted) throw new Error('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
  run.authorizationAttempted = true
  try {
    run.grant = await issuer.confirm(run.owner)
  } catch (error) {
    const reasonCode = authorizationCode(error)
    if (reasonCode) return { state: 'blocked' as const, reasonCode }
    throw error
  }
  return run.grant ? { state: 'authorized' as const } : { state: 'blocked' as const, reasonCode: 'Q0_JUDGE_RUNTIME_NOT_AUTHORIZED' }
}
export function readPlannedQ0JudgeCase(id: string, caseId: string) {
  const run = runs.get(id)
  if (!run) throw new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  return readQ0JudgeRunCase(run.owner, caseId)
}

function isolated(expectedDirectory: string) {
  const directory = realpathSync(expectedDirectory)
  if (directory !== realpathSync(app.getPath('userData')) || !directory.startsWith(realpathSync(tmpdir()) + sep))
    throw new Error('Q0_JUDGE_TEMP_APP_REQUIRED')
  const data = relative(directory, realpathSync(dataDir()))
  if (!data || data.startsWith('..') || isAbsolute(data)) throw new Error('Q0_JUDGE_TEMP_DATABASE_REQUIRED')
}

/** E2E-only main-process adapter. Reuses production provider decryption, budget,
 * metering, cancellation and timeout owner; no key or new product API is exposed. */
export async function startQ0Judge(input: {
  directory: string
  providerId: string
  model: typeof Q0_JUDGE_MODEL
  inputPath: string
  inputFileSha256: string
  inputHash: string
  repairError?: string
  runtimeBinding?: Q0JudgeRuntimeBinding
  runId?: string
  caseId?: string
  priorJobId?: string
}) {
  q0JudgeModel(input.model)
  isolated(input.directory)
  if (active) throw new Error('Q0_JUDGE_OWNER_BUSY')
  const inputPath = realpathSync(input.inputPath)
  if (!inputPath.startsWith(realpathSync(input.directory) + sep) || statSync(inputPath).size > 16 * 1024 * 1024)
    throw new Error('Q0_JUDGE_INPUT_CHANGED')
  const bytes = readFileSync(input.inputPath)
  if (createHash('sha256').update(bytes).digest('hex') !== input.inputFileSha256) throw new Error('Q0_JUDGE_INPUT_CHANGED')
  const frozen = JSON.parse(bytes.toString('utf8')) as {
    inputHash: string
    data: Parameters<typeof q0JudgeRequest>[0]
    runtimeBinding?: Q0JudgeRuntimeBinding
  }
  if (frozen.inputHash !== input.inputHash) throw new Error('Q0_JUDGE_INPUT_CHANGED')
  if (!input.runtimeBinding || !frozen.runtimeBinding || hashQ0(frozen.runtimeBinding) !== hashQ0(input.runtimeBinding))
    throw new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  const runtimeBinding = structuredClone(frozen.runtimeBinding)
  const request = q0JudgeRequest(frozen.data, input.inputHash)
  await openDatabase()
  const provider = getProviderRow(input.providerId)
  if (!provider.enabled || provider.kind !== 'deepseek' || !provider.sendEffort) throw new Error('Q0_JUDGE_REASONING_PROVIDER_REQUIRED')
  if (!(JSON.parse(provider.models) as string[]).includes(input.model)) throw new Error('Q0_JUDGE_MODEL_UNAVAILABLE')
  if (input.repairError && !repairCodes.has(input.repairError)) throw new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  const run = runFor(input)
  let repairError = input.repairError,
    outcome: object | undefined
  if (run) {
    assertPlanned(run, input.caseId!, runtimeBinding, request)
    if (input.priorJobId) {
      const prior = completed.get(input.priorJobId)
      outcome = jobOutcomes.get(input.priorJobId)
      if (
        !prior ||
        prior.runId !== input.runId ||
        prior.caseId !== input.caseId ||
        prior.inputHash !== input.inputHash ||
        !outcome ||
        (input.repairError && prior.assessed?.error !== input.repairError)
      )
        throw new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
      repairError = prior.assessed?.error ?? undefined
    } else if (input.repairError) throw new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  } else if (input.priorJobId) throw new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  const slot = run
    ? (() => {
        try {
          return issuer.claim(run.grant!, input.caseId!, input.inputHash, outcome)
        } catch (error) {
          mapAuthorizationError(error)
        }
      })()
    : undefined
  const initialEndpoint = endpointIdentity(provider.baseUrl),
    assertRuntime = () => {
      const current = getProviderRow(input.providerId)
      if (
        !current.enabled ||
        current.kind !== 'deepseek' ||
        !current.sendEffort ||
        endpointIdentity(current.baseUrl) !== initialEndpoint ||
        !(JSON.parse(current.models) as string[]).includes(input.model)
      )
        throw new Error('Q0_JUDGE_PROVIDER_CHANGED')
      if (createHash('sha256').update(readFileSync(input.inputPath)).digest('hex') !== input.inputFileSha256)
        throw new Error('Q0_JUDGE_INPUT_CHANGED')
      assertQ0JudgeRuntime(getSqlite(), input.providerId, initialEndpoint, runtimeBinding, request, slot)
    }
  assertRuntime() // No job ID, request object, model invocation or usage before this proof.
  const controller = run?.controller ?? new AbortController(),
    signal = run ? verifyQ0JudgeRunOwner(run.owner).signal : controller.signal,
    prompt = repairPrompt(request.user, repairError)
  const job: Job = {
    id: randomUUID(),
    status: 'running',
    startedAt: new Date().toISOString(),
    inputHash: input.inputHash,
    providerId: input.providerId,
    model: input.model,
    effort: 'high',
    runtimeProtocol: Q0_JUDGE_RUNTIME_PROTOCOL,
    runtimeBindingHash: hashQ0(runtimeBinding),
    systemSha256: hashText(request.system),
    userSha256: hashText(prompt),
    ...(run ? { runId: input.runId, caseId: input.caseId } : {})
  }
  const model = createModelRequest({
    providerId: input.providerId,
    model: input.model,
    effort: 'high',
    system: request.system,
    prompt,
    signal,
    guard: () => {
      isolated(input.directory)
      controller.signal.throwIfAborted()
      assertRuntime() // Production request checks every physical send, including SDK retries.
    },
    purpose: 'rag-q0-judge',
    sensitive: true,
    ...(slot ? { evaluationJudgeSlot: slot } : {})
  })
  const settled = model
    .generate('text')
    .then((result) => {
      if (result.toolCalls.length) throw new Error('Q0_JUDGE_UNEXPECTED_TOOLS')
      if (result.finishReason !== 'stop') throw new Error('Q0_JUDGE_UNCONFIRMED_COMPLETION')
      job.result = result
      job.assessed = assessQ0Judgement(result.text, request.context)
      if (run) {
        const attempts = model.state.transportAttempts.filter((attempt) => attempt.sendStatus === 'accepted')
        if (attempts.length !== 1) throw new Error('Q0_JUDGE_UNEXPECTED_PHYSICAL_SENDS')
        job.physicalSendId = attempts[0].id
        const verdict: EvaluationJudgeOutcome = {
          caseId: input.caseId!,
          inputHash: input.inputHash,
          physicalSendId: attempts[0].id,
          finishReason: result.finishReason,
          kind: job.assessed.score ? 'valid' : job.assessed.error === 'Q0_JUDGE_UNKNOWN' ? 'unknown' : 'malformed',
          ...(job.assessed.error ? { errorCode: job.assessed.error } : {})
        }
        if (!input.priorJobId && job.assessed.error && repairCodes.has(job.assessed.error)) {
          const prompt = repairPrompt(request.user, job.assessed.error)
          try {
            const plan = createModelRequest({
              providerId: input.providerId,
              model: input.model,
              effort: 'high',
              system: request.system,
              prompt,
              signal,
              guard: () => {
                verifyQ0JudgeRunOwner(run.owner)
              },
              purpose: 'rag-q0-judge',
              sensitive: true
            }).preview()
            verdict.repair = { systemHash: hashText(request.system), userHash: hashText(prompt), plan }
          } catch {
            /* A blocked/unverifiable repair is never replaced by another request. */
          }
        }
        const privateOutcome = Object.freeze(Object.create(null))
        outcomes.set(privateOutcome, { owner: run.owner, outcome: verdict })
        jobOutcomes.set(job.id, privateOutcome)
      }
      job.status = 'done'
    })
    .catch((error) => {
      job.status = 'error'
      // Keep protocol/owner errors only; provider failures may contain request metadata.
      job.error = redactQ0JudgeOwnerError(error)
    })
    .finally(() => {
      job.transportObservations = model.state.transportAttempts.map(({ id, sendStatus, httpStatus, reasonCodes }) => ({
        id,
        sendStatus,
        httpStatus,
        reasonCodes: [...reasonCodes]
      }))
      job.endedAt = new Date().toISOString()
      completed.set(job.id, { ...job })
      if (active?.job.id === job.id) active = undefined
    })
  active = { job, controller, settled }
  return structuredClone(job)
}

/** Local-only source preflight. It does not authorize generation, a judge
 * send, provider import, or any future request. */
export async function preflightQ0Judge(input: {
  directory: string
  providerId: string
  model: typeof Q0_JUDGE_MODEL
  runtimeBinding?: Q0JudgeRuntimeBinding
  request?: Pick<ReturnType<typeof q0JudgeRequest>, 'data' | 'inputHash'>
  runId?: string
  caseId?: string
}) {
  q0JudgeModel(input.model)
  isolated(input.directory)
  await openDatabase()
  const provider = getProviderRow(input.providerId)
  if (
    !provider.enabled ||
    provider.kind !== 'deepseek' ||
    !provider.sendEffort ||
    !(JSON.parse(provider.models) as string[]).includes(input.model)
  )
    throw new Error('Q0_JUDGE_REASONING_PROVIDER_REQUIRED')
  const run = runFor(input)
  if (run) assertPlanned(run, input.caseId!, input.runtimeBinding, input.request)
  else assertQ0JudgeRuntime(getSqlite(), input.providerId, endpointIdentity(provider.baseUrl), input.runtimeBinding, input.request)
  return { runtimeProtocol: q0JudgeOwnerRuntimeProtocol }
}

/** E2E transport handshake and lifecycle observation; not a source grant. */
export function q0JudgeOwnerState() {
  return {
    runtimeProtocol: q0JudgeOwnerRuntimeProtocol,
    planProtocol: Q0_JUDGE_PLAN_PROTOCOL,
    activeJobId: active?.job.id ?? null,
    completedJobs: completed.size
  }
}

export function readQ0Judge(id: string): Job {
  const job = active?.job.id === id ? active.job : completed.get(id)
  if (!job) throw new Error('Q0_JUDGE_OWNER_MISSING')
  return structuredClone(job)
}
export async function closeQ0Judge() {
  for (const run of runs.values()) run.controller.abort()
  if (active) {
    active.controller.abort()
    await active.settled
  }
  for (const run of runs.values()) closeQ0JudgeRunOwner(run.owner)
  runs.clear()
  closeDatabase()
}
