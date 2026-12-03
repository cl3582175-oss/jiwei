import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ElectronApplication } from '@playwright/test'
import { judgeQ0Request, prepareQ0JudgeOwner, type Q0JudgeOwnerHandle } from './ragQ0JudgeTransport'
import { q0JudgePrompt } from './ragQ0Judge'
import * as Protocol from './ragQ0Judge'
import type { Q0JudgeRuntimeBinding } from './ragQ0JudgeRuntime'

let directory: string, handle: Q0JudgeOwnerHandle
const binding: Q0JudgeRuntimeBinding = {
    protocol: 'q0-live-source-judge-v1',
    dataset: { path: '/unused', sha256: 'a'.repeat(64), datasetHash: 'b'.repeat(64) },
    sources: {},
    answer: { conversationId: 'actual-conversation', messageId: 'actual-message' }
  },
  request = q0JudgePrompt(
    {
      id: 'case',
      category: 'identifier',
      q: 'Question',
      scopeSourceIds: [],
      goldAtoms: [{ id: 'atom', sourceIds: ['S1'], quote: 'Fact', requiredFragments: ['Fact'], locators: [] }]
    },
    { content: 'Answer', citations: [], readiness: [] },
    [],
    {}
  )
const job = {
  id: 'actual-job',
  status: 'error',
  startedAt: 'now',
  inputHash: request.inputHash,
  providerId: 'provider',
  model: 'deepseek-flash',
  effort: 'high',
  systemSha256: 'a'.repeat(64),
  userSha256: 'b'.repeat(64),
  error: 'Q0_JUDGE_RUNTIME_NOT_AUTHORIZED'
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'q0-judge-transport-'))
  const helper = join(directory, 'owner.cjs')
  writeFileSync(helper, 'module.exports = globalThis.__q0TransportOwner')
  handle = {
    helper,
    directory,
    packageFile: join(process.cwd(), 'package.json'),
    runtimeProtocol: 'q0-live-source-judge-v1',
    app: { evaluate: async (fn: (_electron: unknown, input: unknown) => unknown, data: unknown) => fn({}, data) } as ElectronApplication
  }
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(directory, { recursive: true, force: true })
})
const run = () => judgeQ0Request(handle, { providerId: 'provider', model: 'deepseek-flash' }, request, undefined, [], binding)

it('creates a new attempt helper with exclusive creation and preserves the old helper bytes', async () => {
  vi.stubGlobal('__q0TransportOwner', {
    q0JudgeOwnerState: () => ({ runtimeProtocol: 'q0-live-source-judge-v1', activeJobId: null, completedJobs: 0 })
  })
  const old = join(directory, 'q0-judge-owner.cjs'),
    bundle = join(directory, 'frozen.cjs'),
    bytes = 'module.exports = globalThis.__q0TransportOwner'
  writeFileSync(old, 'old failed helper bytes')
  writeFileSync(bundle, bytes)
  const frozen = { path: bundle, sha256: createHash('sha256').update(bytes).digest('hex'), runtimeProtocol: 'q0-live-source-judge-v1' }
  const fresh = await prepareQ0JudgeOwner(handle.app, directory, frozen, 'attempt-v2')
  expect(fresh.helper).toBe(join(directory, 'q0-judge-owner-attempt-v2.cjs'))
  expect(readFileSync(old, 'utf8')).toBe('old failed helper bytes')
  await expect(prepareQ0JudgeOwner(handle.app, directory, frozen, 'attempt-v2')).rejects.toThrow('EEXIST')
  await expect(prepareQ0JudgeOwner(handle.app, directory, frozen, '../old')).rejects.toThrow()
})

it('classifies only an exact Main preflight rejection before IPC serialization as blocked', async () => {
  vi.stubGlobal('__q0TransportOwner', {
    preflightQ0Judge: () => {
      throw new Error('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
    }
  })
  await expect(run()).resolves.toMatchObject({
    score: null,
    pendingOwner: null,
    attempts: [],
    blocked: { state: 'blocked', reasonCode: 'Q0_JUDGE_RUNTIME_NOT_AUTHORIZED' }
  })
})
it('does not classify provider text containing a permission code as a pre-start rejection', async () => {
  vi.stubGlobal('__q0TransportOwner', {
    preflightQ0Judge: () => {
      throw new Error('Provider body mentions Q0_JUDGE_RUNTIME_NOT_AUTHORIZED elsewhere')
    }
  })
  await expect(run()).rejects.toThrow('Provider body mentions')
})
it('keeps a revocation between preflight and start blocked with no fabricated attempt', async () => {
  vi.stubGlobal('__q0TransportOwner', {
    preflightQ0Judge() {},
    startQ0Judge: () => {
      throw new Error('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
    }
  })
  await expect(run()).resolves.toMatchObject({
    score: null,
    pendingOwner: null,
    attempts: [],
    blocked: { state: 'blocked', reasonCode: 'Q0_JUDGE_RUNTIME_NOT_AUTHORIZED' }
  })
})
it('keeps a failed started owner job as a failure even when its error is a permission code', async () => {
  vi.stubGlobal('__q0TransportOwner', { preflightQ0Judge() {}, startQ0Judge: () => job })
  const result = await run()
  expect(result.blocked).toBeUndefined()
  expect(result.score).toBeNull()
  expect(result.attempts).toHaveLength(1)
  expect(result.attempts[0].judgement.job.id).toBe('actual-job')
})
it('does not convert an unknown IPC failure into blocked by inspecting its text', async () => {
  handle.app = {
    evaluate: async () => {
      throw new Error('IPC unknown: Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
    }
  } as unknown as ElectronApplication
  await expect(run()).rejects.toThrow('IPC unknown')
})
it('keeps a lost observation after start unknown and retains the actual pending owner', async () => {
  vi.stubGlobal('__q0TransportOwner', {
    preflightQ0Judge() {},
    startQ0Judge: () => ({ ...job, status: 'running' }),
    readQ0Judge: () => {
      throw new Error('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
    }
  })
  const observed: { id: string; startedAt: string }[] = []
  await expect(
    judgeQ0Request(
      handle,
      { providerId: 'provider', model: 'deepseek-flash' },
      request,
      (state) => {
        if (state.pendingOwner) observed.push(state.pendingOwner)
      },
      [],
      binding
    )
  ).rejects.toThrow('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
  expect(observed).toEqual([{ id: 'actual-job', startedAt: 'now' }])
})
it.each([
  [new Error('Q0_JUDGE_INPUT_CHANGED'), 'Q0_JUDGE_INPUT_CHANGED'],
  [Object.assign(new Error('PRIVATE_PROVIDER_BODY'), { name: 'Q0_JUDGE_INPUT_CHANGED' }), 'Q0_JUDGE_PROVIDER_REQUEST_FAILED'],
  [Object.assign(new Error('PRIVATE_PROVIDER_BODY'), { name: 'ModelIdleTimeout' }), 'ModelIdleTimeout'],
  [new Error('Q0_JUDGE_INPUT_CHANGED PRIVATE_PROVIDER_BODY'), 'Q0_JUDGE_PROVIDER_REQUEST_FAILED']
])('redacts owner failures by separately checking the actual name and exact safe message', (error, want) => {
  const redact = (Protocol as unknown as { redactQ0JudgeOwnerError(error: unknown): string }).redactQ0JudgeOwnerError
  expect(redact(error)).toBe(want)
})

it('passes the immutable Main run and case identities into preflight and start without a caller repair permission', async () => {
  const starts: unknown[] = [],
    preflights: unknown[] = [],
    assessed = { assessment: null, score: null, error: 'Q0_JUDGE_UNKNOWN' }
  vi.stubGlobal('__q0TransportOwner', {
    preflightQ0Judge: (input: unknown) => {
      preflights.push(input)
    },
    startQ0Judge: (input: unknown) => {
      starts.push(input)
      return { ...job, runId: 'main-run', caseId: 'case', status: 'done', result: { text: 'not a caller-scored value' }, assessed }
    }
  })
  const result = await (judgeQ0Request as unknown as (...args: unknown[]) => Promise<{ error: string }>)(
    handle,
    { providerId: 'provider', model: 'deepseek-flash' },
    request,
    undefined,
    [],
    binding,
    { runId: 'main-run', caseId: 'case' }
  )
  expect(preflights).toEqual([expect.objectContaining({ runId: 'main-run', caseId: 'case' })])
  expect(starts).toEqual([expect.objectContaining({ runId: 'main-run', caseId: 'case' })])
  expect(starts[0]).not.toHaveProperty('repairError')
  expect(result.error).toBe('Q0_JUDGE_UNKNOWN')
})
it('does not accept a caller restored score as the outcome of a private Main run', async () => {
  const preflight = vi.fn()
  vi.stubGlobal('__q0TransportOwner', { preflightQ0Judge: preflight })
  const prior = { score: { correct: 2, complete: 2 }, error: null, judgement: { job } }
  await expect(
    (judgeQ0Request as unknown as (...args: unknown[]) => Promise<unknown>)(
      handle,
      { providerId: 'provider', model: 'deepseek-flash' },
      request,
      undefined,
      [prior],
      binding,
      { runId: 'main-run', caseId: 'case' }
    )
  ).rejects.toThrow('Q0_JUDGE_FRESH_MAIN_RUN_REQUIRED')
  expect(preflight).not.toHaveBeenCalled()
})
it('keeps a foreign returned job unconfirmed instead of accepting its otherwise valid-looking Main assessment', async () => {
  vi.stubGlobal('__q0TransportOwner', {
    preflightQ0Judge() {},
    startQ0Judge: () => ({
      ...job,
      runId: 'other-run',
      caseId: 'case',
      status: 'done',
      result: { text: 'ignored' },
      assessed: { assessment: null, score: { correct: 2, complete: 2 }, error: null }
    })
  })
  await expect(
    (judgeQ0Request as unknown as (...args: unknown[]) => Promise<unknown>)(
      handle,
      { providerId: 'provider', model: 'deepseek-flash' },
      request,
      undefined,
      [],
      binding,
      { runId: 'main-run', caseId: 'case' }
    )
  ).rejects.toThrow('Q0_JUDGE_MAIN_OUTCOME_REQUIRED')
})
