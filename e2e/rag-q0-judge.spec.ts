import { test, expect, type ElectronApplication } from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { launchRagApp } from './fixtures/ragApp'
import { assessQ0Judgement, q0JudgeRequest, Q0_JUDGE_PROTOCOL, Q0_JUDGE_MODEL } from './fixtures/ragQ0Judge'
import {
  judgeQ0Request,
  prepareQ0JudgeOwner,
  closeQ0JudgeOwner,
  type Q0JudgeOwnerHandle,
  type Q0JudgeAttempt,
  type Q0JudgeProgress
} from './fixtures/ragQ0JudgeTransport'
import { UnsettledAnswerError } from './fixtures/ragChat'

const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const outside = (path: string) => {
  if (!isAbsolute(path) || !relative(resolve('.'), path).startsWith('..')) throw new Error('Q0_JUDGE_EXTERNAL_PATH_REQUIRED')
}
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const planSchema = z.strictObject({
  schemaVersion: z.literal(1),
  protocol: z.literal(Q0_JUDGE_PROTOCOL),
  label: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  purpose: z.string(),
  datasetHash: digest,
  outputRoot: z.string(),
  judgeModel: z.literal(Q0_JUDGE_MODEL),
  judgeEffort: z.literal('high'),
  transport: z.literal('production-model-request'),
  ownerBundle: z.strictObject({ path: z.string(), sha256: digest }),
  judgeAppSha256: digest,
  harnessSha256: z.record(z.string(), digest),
  originals: z.array(z.strictObject({ path: z.string(), sha256: digest })),
  cases: z
    .array(
      z.strictObject({
        key: z.string(),
        side: z.enum(['main', 'branch']),
        questionId: z.string(),
        applicationCommit: z.string().regex(/^[a-f0-9]{40}$/),
        inputPath: z.string(),
        inputFileSha256: digest,
        inputHash: digest
      })
    )
    .nonempty()
})
type Plan = z.infer<typeof planSchema>
type Result = {
  key: string
  inputHash: string
  score: ReturnType<typeof assessQ0Judgement>['score']
  error: string | null
  attempts: Q0JudgeAttempt[]
  pendingOwner?: Q0JudgeProgress['pendingOwner']
}
let app: ElectronApplication, plan: Plan, planPath: string, planHash: string, directory: string
let judgeOwner: Q0JudgeOwnerHandle

test.skip(!process.env.JIWEI_Q0_JUDGE_PLAN, 'Explicit frozen judge-only Q0 plan required')
test.beforeAll(async () => {
  test.setTimeout(120_000)
  planPath = resolve(process.env.JIWEI_Q0_JUDGE_PLAN!)
  outside(planPath)
  planHash = hash(planPath)
  plan = planSchema.parse(JSON.parse(readFileSync(planPath, 'utf8')))
  outside(plan.outputRoot)
  if (new Set(plan.cases.map((c) => c.key)).size !== plan.cases.length) throw new Error('Q0_JUDGE_DUPLICATE_CASE')
  for (const original of plan.originals) {
    outside(original.path)
    if (hash(original.path) !== original.sha256) throw new Error('Q0_JUDGE_SAVED_ANSWER_CHANGED')
  }
  if (hash(resolve('out/main/index.js')) !== plan.judgeAppSha256) throw new Error('Q0_JUDGE_APPLICATION_CHANGED')
  for (const [path, expected] of Object.entries(plan.harnessSha256))
    if (hash(resolve(path)) !== expected) throw new Error('Q0_JUDGE_HARNESS_CHANGED:' + path)
  if (process.env.JIWEI_Q0_ALLOW_PROVIDER_IMPORT !== '1' || !process.env.JIWEI_IMPORT_PROVIDERS_FROM)
    throw new Error('Q0_EXPLICIT_PROVIDER_IMPORT_AUTHORIZATION_REQUIRED')
  directory = mkdtempSync(join(tmpdir(), 'rag-q0-judge-'))
  app = await launchRagApp(directory, process.env.JIWEI_IMPORT_PROVIDERS_FROM)
  await (await app.firstWindow()).waitForSelector('nav')
  judgeOwner = await prepareQ0JudgeOwner(app, directory, plan.ownerBundle)
})
test.afterAll(async () => {
  if (judgeOwner) await closeQ0JudgeOwner(judgeOwner)
  await app?.close()
})

test('uniformly score immutable real Q0 answers against original gold without generating answers again', async () => {
  test.setTimeout(4 * 60 * 60 * 1000)
  const page = await app.firstWindow()
  const provider = (await page.evaluate(() => window.jiwei.providers.list())).find((p) => p.kind === 'deepseek' && p.enabled && p.hasKey)
  expect(provider, 'Already authorized evaluation provider required').toBeTruthy()
  expect(provider!.models).toContain(plan.judgeModel)
  const folder = join(plan.outputRoot, plan.label)
  mkdirSync(folder, { recursive: true })
  const output = join(folder, `judgements-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  const results: Result[] = []
  let resumedFrom: { path: string; sha256: string } | null = null
  if (process.env.JIWEI_Q0_JUDGE_RESUME) {
    const path = resolve(process.env.JIWEI_Q0_JUDGE_RESUME)
    outside(path)
    const saved = JSON.parse(readFileSync(path, 'utf8')) as { planHash: string; results: Result[] }
    if (
      saved.planHash !== planHash ||
      new Set(saved.results.map((r) => r.key)).size !== saved.results.length ||
      saved.results.some((r) => !plan.cases.some((c) => c.key === r.key && c.inputHash === r.inputHash))
    )
      throw new Error('Q0_JUDGE_RESUME_MISMATCH')
    results.push(...saved.results)
    resumedFrom = { path, sha256: hash(path) }
  }
  const save = () =>
    writeFileSync(
      output,
      JSON.stringify(
        {
          protocol: Q0_JUDGE_PROTOCOL,
          planPath,
          planHash,
          label: plan.label,
          datasetHash: plan.datasetHash,
          judgeModel: plan.judgeModel,
          judgeEffort: plan.judgeEffort,
          transport: plan.transport,
          userData: directory,
          expected: plan.cases.length,
          resumedFrom,
          date: new Date().toISOString(),
          results
        },
        null,
        2
      )
    )
  save()
  console.log(JSON.stringify({ output, expected: plan.cases.length, protocol: Q0_JUDGE_PROTOCOL }))
  for (const item of plan.cases) {
    const prior = results.find((r) => r.key === item.key)
    if ((prior?.score && !prior.error) || prior?.error === 'Q0_JUDGE_UNKNOWN') continue
    outside(item.inputPath)
    if (hash(item.inputPath) !== item.inputFileSha256) throw new Error('Q0_JUDGE_INPUT_FILE_CHANGED')
    const input = JSON.parse(readFileSync(item.inputPath, 'utf8')) as { inputHash: string; data: Parameters<typeof q0JudgeRequest>[0] }
    if (input.inputHash !== item.inputHash || input.data.question.id !== item.questionId) throw new Error('Q0_JUDGE_CASE_MISMATCH')
    const request = q0JudgeRequest(input.data, item.inputHash)
    const row: Result = {
      key: item.key,
      inputHash: item.inputHash,
      score: null,
      error: 'Q0_JUDGE_PENDING',
      attempts: [...(prior?.attempts ?? [])]
    }
    const existing = results.findIndex((r) => r.key === row.key)
    if (existing < 0) results.push(row)
    else results[existing] = row
    save()
    try {
      const scored = await judgeQ0Request(
        judgeOwner,
        { providerId: provider!.id, model: plan.judgeModel },
        request,
        (state) => {
          Object.assign(row, state)
          save()
        },
        row.attempts
      )
      Object.assign(row, scored)
      save()
    } catch (error) {
      row.error = String(error)
      save()
      if (error instanceof UnsettledAnswerError) throw error
    }
    console.log(
      JSON.stringify({
        key: row.key,
        measured: !!row.score && !row.error,
        passed: row.score ? row.score.correct === 2 && row.score.complete === 2 : null,
        error: row.error
      })
    )
  }
  expect(results).toHaveLength(plan.cases.length)
  expect(
    results.filter((r) => !r.score || r.error).map(({ key, error }) => ({ key, error })),
    'Unknown/invalid judgements remain unmeasured'
  ).toEqual([])
})
