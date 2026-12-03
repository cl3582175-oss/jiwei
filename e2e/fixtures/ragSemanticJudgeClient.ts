import type { ElectronApplication } from '@playwright/test'
import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import type * as Owner from './ragSemanticJudgeOwner'
import type { createSemanticJudgeInput } from './ragSemanticJudge'

type ReadyInput = Extract<Awaited<ReturnType<typeof createSemanticJudgeInput>>, { status: 'ready' }>
export type SemanticJudgeJob = ReturnType<typeof Owner.readSemanticJudge>
const startBlocks = [
  'SEMANTIC_JUDGE_NATIVE_BINDING_UNVERIFIED',
  'SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED',
  'SEMANTIC_JUDGE_PROVIDER_CHANGED'
] as const
type StartBlock = (typeof startBlocks)[number]
export type SemanticJudgeAttempt = { status: 'blocked'; reasonCode: StartBlock; job: null } | { status: 'completed'; job: SemanticJudgeJob }
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

export async function prepareSemanticJudgeOwner(directory: string) {
  const path = join(directory, 'semantic-judge-owner.cjs')
  await build({
    entryPoints: ['e2e/fixtures/ragSemanticJudgeOwner.ts'],
    outfile: path,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  return { path, sha256: hash(await readFile(path)) }
}

export async function freezeSemanticJudgeRequest(directory: string, providerId: string, prepared: ReadyInput) {
  const frozen = JSON.stringify({ package: prepared.package, prompt: prepared.prompt }),
    inputPath = join(directory, 'judge-' + prepared.packageHash + '.json')
  await writeFile(inputPath, frozen, { flag: 'wx', mode: 0o600 })
  return {
    directory,
    providerId,
    model: 'deepseek-flash' as const,
    inputPath,
    inputFileSha256: hash(frozen),
    inputHash: prepared.packageHash
  }
}

/** Observation never starts a replacement request. Persist the job identity
 * after start and its terminal result before interpreting any model output. */
export async function runSemanticJudge(
  app: ElectronApplication,
  helper: string,
  input: Parameters<typeof Owner.startSemanticJudge>[0],
  observe: (job: SemanticJudgeJob) => Promise<void> = async () => {}
) {
  const job = await app.evaluate(
    async (_electron, data) => {
      const owner = process.getBuiltinModule('module').createRequire(data.helper)(data.helper) as typeof Owner
      return owner.startSemanticJudge(data.input)
    },
    { helper, input }
  )
  return settleSemanticJudge(app, helper, job, observe)
}

/** Only an explicit rejection before an owner job exists is a blocked cell.
 * Unknown errors, transport failures and failures of a started job stay failures.
 * Catch in Main before IPC wraps the error, never by searching an error body. */
export async function runSemanticJudgeAttempt(
  app: ElectronApplication,
  helper: string,
  input: Parameters<typeof Owner.startSemanticJudge>[0],
  observe: (job: SemanticJudgeJob) => Promise<void> = async () => {}
): Promise<SemanticJudgeAttempt> {
  const started = await app.evaluate(
    async (_electron, data) => {
      const owner = process.getBuiltinModule('module').createRequire(data.helper)(data.helper) as typeof Owner
      try {
        return { status: 'started' as const, job: await owner.startSemanticJudge(data.input) }
      } catch (error) {
        const message = error && typeof error === 'object' && 'message' in error ? error.message : null
        if (typeof message === 'string' && (data.startBlocks as readonly string[]).includes(message))
          return { status: 'blocked' as const, reasonCode: message as StartBlock, job: null }
        throw error
      }
    },
    { helper, input, startBlocks }
  )
  if (started.status === 'blocked') return started
  return { status: 'completed', job: await settleSemanticJudge(app, helper, started.job, observe) }
}

async function settleSemanticJudge(
  app: ElectronApplication,
  helper: string,
  initial: SemanticJudgeJob,
  observe: (job: SemanticJudgeJob) => Promise<void>
) {
  let job = initial
  await observe(job)
  while (job.status === 'running') {
    await new Promise((resolve) => setTimeout(resolve, 500))
    job = await app.evaluate(
      (_electron, data) => {
        const owner = process.getBuiltinModule('module').createRequire(data.helper)(data.helper) as typeof Owner
        return owner.readSemanticJudge(data.id)
      },
      { helper, id: job.id }
    )
  }
  await observe(job)
  return job
}

export async function closeSemanticJudgeOwner(app: ElectronApplication, helper: string) {
  await app.evaluate(async (_electron, helper) => {
    const owner = process.getBuiltinModule('module').createRequire(helper)(helper) as typeof Owner
    await owner.closeSemanticJudge()
  }, helper)
}
