import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import type { ElectronApplication } from '@playwright/test'
import * as client from './ragSemanticJudgeClient'

let directory: string, helper: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'semantic-judge-client-'))
  helper = join(directory, 'owner.cjs')
  // A protocol owner for this client unit test, not an inference provider.
  // The callback runs without the client's lexical scope, as across app.evaluate.
  await writeFile(
    helper,
    `const fs = require('node:fs'), path = require('node:path');
    const plan = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'plan.json'), 'utf8'));
    const log = event => fs.appendFileSync(path.join(__dirname, 'calls.txt'), event + '\\n');
    exports.startSemanticJudge = async () => {
      log('start'); const value = plan();
      if (value.startError) throw new Error(value.startError);
      return { id: 'actual-owner-job', status: value.initialStatus || 'done', inputHash: 'input', promptHash: 'prompt', error: value.jobError };
    };
    exports.readSemanticJudge = id => {
      log('read:' + id); const value = plan();
      if (value.readError) throw new Error(value.readError);
      return { id, status: value.finalStatus || 'error', inputHash: 'input', promptHash: 'prompt', error: value.jobError };
    };`
  )
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})
const app = {
  evaluate: async (callback: (...args: unknown[]) => unknown, data: unknown) => {
    const remote = runInNewContext('(' + callback.toString() + ')', { process })
    return remote({}, data)
  }
} as unknown as ElectronApplication
function input() {
  return {
    directory,
    providerId: 'test-provider',
    model: 'deepseek-flash' as const,
    inputPath: join(directory, 'input.json'),
    inputFileSha256: 'input-file',
    inputHash: 'input'
  }
}
async function plan(value: object) {
  await writeFile(join(directory, 'plan.json'), JSON.stringify(value))
}
async function calls() {
  return (await readFile(join(directory, 'calls.txt'), 'utf8')).trim().split('\n')
}

it.each(['SEMANTIC_JUDGE_NATIVE_BINDING_UNVERIFIED', 'SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED', 'SEMANTIC_JUDGE_PROVIDER_CHANGED'])(
  'preserves a %s preflight rejection without inventing a job or score',
  async (reasonCode) => {
    await plan({ startError: reasonCode })
    const observe = vi.fn()
    expect(await client.runSemanticJudgeAttempt(app, helper, input(), observe)).toEqual({ status: 'blocked', reasonCode, job: null })
    expect(observe).not.toHaveBeenCalled()
    expect(await calls()).toEqual(['start'])
  }
)

it.each(['UNTRUSTED_VAULT', 'SEMANTIC_JUDGE_INPUT_CHANGED', 'prefix SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED suffix'])(
  'keeps unexpected or malformed start errors as failures: %s',
  async (startError) => {
    await plan({ startError })
    await expect(client.runSemanticJudgeAttempt(app, helper, input())).rejects.toThrow(startError)
    expect(await calls()).toEqual(['start'])
  }
)

it('preserves an actual failed owner job even when its error resembles a preflight rejection', async () => {
  await plan({ initialStatus: 'running', finalStatus: 'error', jobError: 'SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED' })
  const observed: client.SemanticJudgeJob[] = [],
    result = await client.runSemanticJudgeAttempt(app, helper, input(), async (job) => {
      observed.push(job)
    })
  expect(result).toMatchObject({
    status: 'completed',
    job: { id: 'actual-owner-job', status: 'error', error: 'SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED' }
  })
  expect(observed.map((job) => job.status)).toEqual(['running', 'error'])
  expect(await calls()).toEqual(['start', 'read:actual-owner-job'])
})

it('does not classify a later read failure as a rejected start or start a replacement', async () => {
  await plan({ initialStatus: 'running', readError: 'SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED' })
  await expect(client.runSemanticJudgeAttempt(app, helper, input())).rejects.toThrow('SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED')
  expect(await calls()).toEqual(['start', 'read:actual-owner-job'])
})

it('keeps the original client throwing contract for existing controllers', async () => {
  await plan({ startError: 'SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED' })
  await expect(client.runSemanticJudge(app, helper, input())).rejects.toThrow('SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED')
  expect(await calls()).toEqual(['start'])
})
