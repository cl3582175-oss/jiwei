import type { ElectronApplication } from '@playwright/test'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import {
  assessQ0Judgement,
  q0JudgeModel,
  Q0_JUDGE_RUNTIME_PROTOCOL,
  Q0_JUDGE_START_BLOCKS,
  type Q0_JUDGE_MODEL,
  type q0JudgeRequest
} from './ragQ0Judge'
import type * as Owner from './ragQ0JudgeOwner'
import type { Q0JudgeRuntimeBinding } from './ragQ0JudgeRuntime'
import { Q0_JUDGE_PLAN_PROTOCOL, type Q0JudgeFileRef } from './ragQ0JudgePlan'
import { Q0JudgeAttemptIdSchema } from './ragQ0JudgeAttempt'

type Request = ReturnType<typeof q0JudgeRequest>
type Job = ReturnType<typeof Owner.readQ0Judge>
export interface Q0JudgeOwnerHandle {
  app: ElectronApplication
  helper: string
  directory: string
  packageFile: string
  runtimeProtocol: typeof Q0_JUDGE_RUNTIME_PROTOCOL
}
export type Q0JudgeAttempt = ReturnType<typeof assessQ0Judgement> & {
  judgement: {
    job: Job
    transport: { kind: 'production-model-request'; inputHash: string; effort: 'high'; systemSha256: string; userSha256: string }
  }
}
export interface Q0JudgeProgress {
  attempts: Q0JudgeAttempt[]
  score: Q0JudgeAttempt['score']
  error: string | null
  pendingOwner: { id: string; startedAt: string } | null
  blocked?: { state: 'blocked'; reasonCode: string }
}
export type Q0JudgePlanHandle = Awaited<ReturnType<typeof Owner.prepareQ0JudgeRun>>
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')

/** Uses the main-only production request owner without conversation memory,
 * skills or tool routing. No product API is added. */
export async function prepareQ0JudgeOwner(
  app: ElectronApplication,
  directory: string,
  frozen: { path: string; sha256: string; runtimeProtocol?: string },
  attemptId?: string
): Promise<Q0JudgeOwnerHandle> {
  if (frozen.runtimeProtocol !== Q0_JUDGE_RUNTIME_PROTOCOL) throw new Error('Q0_JUDGE_RUNTIME_OWNER_REQUIRED')
  const helper = join(
      directory,
      attemptId === undefined ? 'q0-judge-owner.cjs' : `q0-judge-owner-${Q0JudgeAttemptIdSchema.parse(attemptId)}.cjs`
    ),
    packageFile = resolve('package.json')
  if (!isAbsolute(frozen.path) || !relative(resolve('.'), frozen.path).startsWith('..')) throw new Error('Q0_JUDGE_EXTERNAL_OWNER_REQUIRED')
  const bytes = readFileSync(frozen.path)
  if (sha(bytes) !== frozen.sha256) throw new Error('Q0_JUDGE_FROZEN_OWNER_CHANGED')
  writeFileSync(helper, bytes, { flag: 'wx', mode: 0o600 })
  const state = await app.evaluate(
    (_electron, p) => {
      const owner = process.getBuiltinModule('module').createRequire(p.packageFile)(p.helper) as typeof Owner
      return typeof owner.q0JudgeOwnerState === 'function' ? owner.q0JudgeOwnerState() : null
    },
    { helper, packageFile }
  )
  if (state?.runtimeProtocol !== Q0_JUDGE_RUNTIME_PROTOCOL || state.activeJobId !== null || state.completedJobs !== 0)
    throw new Error('Q0_JUDGE_RUNTIME_OWNER_REQUIRED')
  return { app, helper, directory, packageFile, runtimeProtocol: Q0_JUDGE_RUNTIME_PROTOCOL }
}
export async function closeQ0JudgeOwner(owner: Q0JudgeOwnerHandle) {
  await owner.app.evaluate(
    async (_electron, p) => {
      await (process.getBuiltinModule('module').createRequire(p.packageFile)(p.helper) as typeof Owner).closeQ0Judge()
    },
    { helper: owner.helper, packageFile: owner.packageFile }
  )
}
/** Prepare and observe the genuine Main owner. The returned JSON is metadata;
 * all authority and all native/physical receipts stay inside the same helper. */
export async function prepareQ0JudgePlan(
  owner: Q0JudgeOwnerHandle,
  providerId: string,
  collection: Q0JudgeFileRef
): Promise<Q0JudgePlanHandle> {
  const plan = await owner.app.evaluate(
    async (_electron, p) => {
      const loaded = process.getBuiltinModule('module').createRequire(p.packageFile)(p.helper) as typeof Owner
      if (loaded.q0JudgeOwnerState().planProtocol !== p.planProtocol || typeof loaded.prepareQ0JudgeRun !== 'function')
        throw new Error('Q0_JUDGE_MAIN_OWNER_REQUIRED')
      return loaded.prepareQ0JudgeRun(p.input)
    },
    {
      helper: owner.helper,
      packageFile: owner.packageFile,
      planProtocol: Q0_JUDGE_PLAN_PROTOCOL,
      input: { directory: owner.directory, providerId, collection }
    }
  )
  if (
    plan.protocol !== Q0_JUDGE_PLAN_PROTOCOL ||
    plan.metadata.expected !== 35 ||
    plan.metadata.cases.length !== 35 ||
    sha(readFileSync(plan.planRef.path)) !== plan.planRef.sha256
  )
    throw new Error('Q0_JUDGE_MAIN_OWNER_REQUIRED')
  return plan
}
export async function authorizeQ0JudgePlan(owner: Q0JudgeOwnerHandle, plan: Q0JudgePlanHandle) {
  return owner.app.evaluate(
    async (_electron, p) => {
      const loaded = process.getBuiltinModule('module').createRequire(p.packageFile)(p.helper) as typeof Owner
      return loaded.authorizeQ0JudgeRun(p.id)
    },
    { helper: owner.helper, packageFile: owner.packageFile, id: plan.id }
  )
}
export async function readQ0JudgePlannedCase(owner: Q0JudgeOwnerHandle, plan: Q0JudgePlanHandle, caseId: string) {
  return owner.app.evaluate(
    (_electron, p) => {
      const loaded = process.getBuiltinModule('module').createRequire(p.packageFile)(p.helper) as typeof Owner
      return loaded.readPlannedQ0JudgeCase(p.id, p.caseId)
    },
    { helper: owner.helper, packageFile: owner.packageFile, id: plan.id, caseId }
  )
}

/** First valid score wins, including failures. One repair is only for malformed
 * or inconsistent output. Unknown facts stay unknown and are not retried. */
export async function judgeQ0Request(
  owner: Q0JudgeOwnerHandle,
  target: { providerId: string; model: typeof Q0_JUDGE_MODEL },
  request: Request,
  onProgress?: (state: Q0JudgeProgress) => void,
  priorAttempts: Q0JudgeAttempt[] = [],
  runtimeBinding?: Q0JudgeRuntimeBinding,
  planned?: { runId: string; caseId: string }
): Promise<Q0JudgeProgress> {
  q0JudgeModel(target.model)
  if (planned && priorAttempts.length) throw new Error('Q0_JUDGE_FRESH_MAIN_RUN_REQUIRED')
  const state: Q0JudgeProgress = { attempts: [...priorAttempts], score: null, error: 'Q0_JUDGE_PENDING', pendingOwner: null }
  for (const prior of state.attempts) {
    q0JudgeModel(prior.judgement.job.model)
    if (prior.judgement.job.inputHash !== request.inputHash) throw new Error('Q0_JUDGE_PRIOR_INPUT_CHANGED')
  }
  const blocked = (reasonCode: string) => {
    state.error = reasonCode
    state.blocked = { state: 'blocked' as const, reasonCode }
    onProgress?.(state)
    return state
  }
  if (owner.runtimeProtocol !== Q0_JUDGE_RUNTIME_PROTOCOL) return blocked('Q0_JUDGE_RUNTIME_OWNER_REQUIRED')
  if (!runtimeBinding) return blocked('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  const preflight = await owner.app.evaluate(
    async (_electron, p) => {
      const loaded = process.getBuiltinModule('module').createRequire(p.packageFile)(p.helper) as typeof Owner
      try {
        await loaded.preflightQ0Judge(p.input)
        return { status: 'ready' as const }
      } catch (error) {
        const message = error && typeof error === 'object' && 'message' in error ? error.message : null
        if (typeof message === 'string' && (p.startBlocks as readonly string[]).includes(message))
          return { status: 'blocked' as const, reasonCode: message }
        throw error
      }
    },
    {
      helper: owner.helper,
      packageFile: owner.packageFile,
      startBlocks: Q0_JUDGE_START_BLOCKS,
      input: {
        directory: owner.directory,
        providerId: target.providerId,
        model: target.model,
        runtimeBinding,
        request: { data: request.data, inputHash: request.inputHash },
        ...(planned ?? {})
      }
    }
  )
  if (preflight.status === 'blocked') return blocked(preflight.reasonCode)
  for (const prior of state.attempts)
    if (prior.score || prior.error === 'Q0_JUDGE_UNKNOWN') return { ...state, score: prior.score, error: prior.error }
  const bytes = JSON.stringify({ inputHash: request.inputHash, data: request.data, runtimeBinding })
  const inputPath = join(owner.directory, `judge-input-${request.inputHash}.json`)
  if (existsSync(inputPath)) {
    if (sha(readFileSync(inputPath)) !== sha(bytes)) throw new Error('Q0_JUDGE_INPUT_CHANGED')
  } else writeFileSync(inputPath, bytes, { flag: 'wx', mode: 0o600 })
  if (state.attempts.length) state.error = state.attempts.at(-1)!.error
  while (state.attempts.length < 2) {
    const started = await owner.app.evaluate(
      async (_electron, p) => {
        const loaded = process.getBuiltinModule('module').createRequire(p.packageFile)(p.helper) as typeof Owner
        try {
          return { status: 'started' as const, job: await loaded.startQ0Judge(p.input) }
        } catch (error) {
          const message = error && typeof error === 'object' && 'message' in error ? error.message : null
          if (typeof message === 'string' && (p.startBlocks as readonly string[]).includes(message))
            return { status: 'blocked' as const, reasonCode: message }
          throw error
        }
      },
      {
        helper: owner.helper,
        packageFile: owner.packageFile,
        startBlocks: Q0_JUDGE_START_BLOCKS,
        input: {
          directory: owner.directory,
          providerId: target.providerId,
          model: target.model,
          inputPath,
          inputFileSha256: sha(bytes),
          inputHash: request.inputHash,
          runtimeBinding,
          ...(planned
            ? { ...planned, ...(state.attempts.length ? { priorJobId: state.attempts.at(-1)!.judgement.job.id } : {}) }
            : { repairError: state.attempts.length ? (state.error ?? undefined) : undefined })
        }
      }
    )
    if (started.status === 'blocked') return blocked(started.reasonCode)
    const job = started.job
    state.pendingOwner = { id: job.id, startedAt: job.startedAt }
    onProgress?.(state)
    let current: Job = job
    // The production owner enforces cancellation and a 15-minute hard limit.
    // Observation timeouts never authorize a duplicate request.
    while (current.status === 'running') {
      await wait(500)
      current = await owner.app.evaluate(
        (_electron, p) => (process.getBuiltinModule('module').createRequire(p.packageFile)(p.helper) as typeof Owner).readQ0Judge(p.id),
        { helper: owner.helper, packageFile: owner.packageFile, id: job.id }
      )
    }
    if (
      planned &&
      (current.runId !== planned.runId || current.caseId !== planned.caseId || (current.status === 'done' && !current.assessed))
    )
      throw new Error('Q0_JUDGE_MAIN_OUTCOME_REQUIRED')
    const assessed =
      current.status === 'done' && current.result
        ? planned
          ? current.assessed!
          : assessQ0Judgement(current.result.text, request.context)
        : { assessment: null, score: null, error: current.error ?? 'Q0_JUDGE_OWNER_FAILED' }
    state.attempts.push({
      judgement: {
        job: current,
        transport: {
          kind: 'production-model-request',
          effort: 'high',
          inputHash: request.inputHash,
          systemSha256: current.systemSha256,
          userSha256: current.userSha256
        }
      },
      ...assessed
    })
    state.score = assessed.score
    state.error = assessed.error
    state.pendingOwner = null
    onProgress?.(state)
    if (state.score || state.error === 'Q0_JUDGE_UNKNOWN' || current.status !== 'done') break
  }
  return state
}
