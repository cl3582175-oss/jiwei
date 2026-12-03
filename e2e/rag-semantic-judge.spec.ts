import { test, expect } from '@playwright/test'
import { appendFile, readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type * as JudgeOwner from './fixtures/ragSemanticJudgeOwner'
import {
  prepareSemanticJudgeOwner,
  freezeSemanticJudgeRequest,
  runSemanticJudge,
  closeSemanticJudgeOwner
} from './fixtures/ragSemanticJudgeClient'
import { SourceRefSchema, SourceSpanRefSchema } from '../src/shared/ragCore'
import { freezeSemanticCorpus, type SemanticCorpus } from './fixtures/ragSemanticCorpus'
import { createSemanticJudgeInputV2, createSemanticOfficeJudgeInputV3, parseSemanticOfficeJudgementV3 } from './fixtures/ragSemanticJudge'
import { createSemanticVisualJudgeInputV5, parseSemanticVisualJudgementV5, VISUAL_JUDGE_PROTOCOL } from './fixtures/ragVisualOriginalJudge'
import { launchRagApp } from './fixtures/ragApp'
import { parseJudgement } from './fixtures/ragJudge'
import { semanticJudgeInputsStillMatch } from './fixtures/ragSemanticOriginal'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { VISUAL_JUDGE_MAX_OWNERS, VISUAL_JUDGE_MAX_PHYSICAL_SENDS } from './fixtures/ragSemanticVisualJudgeBoundary'

const answerSchema = z.looseObject({
  model: z.literal('deepseek-flash'),
  revisionId: z.string().min(1),
  answer: z.looseObject({
    id: z.string().min(1),
    content: z.string(),
    status: z.enum(['done', 'error', 'stopped', 'streaming']),
    citations: z.array(
      z.looseObject({
        n: z.number().int().positive(),
        parentType: z.enum(['source', 'note', 'web']),
        parentId: z.string(),
        snippet: z.string().optional(),
        evidence: z
          .looseObject({
            bindingKind: z.enum(['durable_manifest', 'transient_snapshot']),
            versionId: z.string(),
            nativeRefs: z.array(SourceSpanRefSchema),
            textRange: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).optional()
          })
          .optional()
      })
    )
  })
})
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
test.skip(
  !process.env.JIWEI_SEMANTIC_REJUDGE_REPORT || !process.env.JIWEI_SEMANTIC_REJUDGE_OUTPUT,
  'Explicit saved-answer re-evaluation only'
)
test('versioned independent originals re-evaluate saved answers without generating replacements or overwriting their first grades', async () => {
  test.setTimeout(1_800_000)
  const protocol = z
      .enum(['q3-original-text-judge-v2', 'q3-independent-office-judge-v3', VISUAL_JUDGE_PROTOCOL])
      .parse(process.env.JIWEI_SEMANTIC_JUDGE_PROTOCOL ?? 'q3-original-text-judge-v2'),
    office = protocol === 'q3-independent-office-judge-v3',
    visual = protocol === VISUAL_JUDGE_PROTOCOL,
    visualReference = visual
      ? z.object({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).parse({
          path: process.env.JIWEI_SEMANTIC_VISUAL_REFERENCE_PATH,
          sha256: process.env.JIWEI_SEMANTIC_VISUAL_REFERENCE_SHA256
        })
      : undefined,
    reportPath = resolve(process.env.JIWEI_SEMANTIC_REJUDGE_REPORT!),
    output = resolve(process.env.JIWEI_SEMANTIC_REJUDGE_OUTPUT!),
    offset = relative(resolve('.'), output)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('SEMANTIC_EVIDENCE_MUST_BE_EXTERNAL')
  await mkdir(output, { recursive: false })
  const reportBytes = await readFile(reportPath),
    corpusPath = join(dirname(reportPath), 'corpus.json'),
    corpusBytes = await readFile(corpusPath),
    previousCorpus = JSON.parse(corpusBytes.toString('utf8')) as SemanticCorpus,
    { schemaVersion: _schema, corpusHash, ...input } = previousCorpus,
    corpus = await freezeSemanticCorpus(input),
    previous = z
      .looseObject({
        corpusHash: z.string(),
        runId: z.string(),
        bindings: z.record(z.string(), SourceRefSchema),
        details: z.record(z.string(), z.unknown())
      })
      .parse(JSON.parse(reportBytes.toString('utf8')))
  expect(corpus.corpusHash).toBe(corpusHash)
  expect(previous.corpusHash).toBe(corpusHash)
  const selected = process.env.JIWEI_SEMANTIC_CASES ? new Set(process.env.JIWEI_SEMANTIC_CASES.split(',')) : null,
    cases = corpus.cases.filter((item) => (!selected || selected.has(item.id)) && previous.details[item.id + ':answer']),
    results: Record<string, unknown>[] = [],
    runId = uuidv7(),
    runtime = join(output, 'runtime'),
    auditFile = join(runtime, 'visual-judge-network-audit.jsonl'),
    ownerJournal = join(output, 'visual-judge-owner-observations.jsonl')
  expect(cases.length).toBeGreaterThan(0)
  if (visual) {
    expect(cases).toHaveLength(VISUAL_JUDGE_MAX_OWNERS)
    expect(new Set(cases.map((item) => item.id)).size).toBe(VISUAL_JUDGE_MAX_OWNERS)
  }
  await mkdir(runtime)
  if (visual) await writeFile(auditFile, '', { flag: 'wx', mode: 0o600 })
  const ownerHelper = await prepareSemanticJudgeOwner(runtime)
  const app = await launchRagApp(
      runtime,
      process.env.JIWEI_IMPORT_PROVIDERS_FROM ?? '',
      visual ? { denyExternalNetworkUntilRouted: true, deniedModelAuditFile: auditFile } : {}
    ),
    page = await app.firstWindow(),
    setup: Record<string, unknown> = {}
  try {
    await page.waitForSelector('nav')
    setup.personalization = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      return {
        initialMemoryCount: (await window.jiwei.memory.list({})).length,
        hasProfile: Object.values(await window.jiwei.memory.profile()).some((value) => !!value?.trim())
      }
    })
    expect(setup.personalization).toEqual({ initialMemoryCount: 0, hasProfile: false })
    const providerId = await page.evaluate(async (visual) => {
      const model = 'deepseek-flash',
        provider = (await window.jiwei.providers.list()).find(
          (provider) => provider.enabled && provider.hasKey && provider.models.includes(model) && (!visual || provider.kind === 'deepseek')
        )
      if (!provider) throw new Error('ANSWER_PROVIDER_UNCONFIGURED')
      await window.jiwei.providers.save({
        id: provider.id,
        kind: provider.kind,
        name: provider.name,
        baseUrl: provider.baseUrl,
        enabled: true,
        models: [model],
        modelCaps: provider.modelCaps?.[model] ? { [model]: provider.modelCaps[model] } : {},
        sendEffort: provider.sendEffort
      })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId: provider.id, model }, effort: 'off' } })
      return provider.id
    }, visual)
    setup.model = 'deepseek-flash'
    setup.transport = { kind: 'production-model-request', ownerSha256: ownerHelper.sha256, effort: 'off' }
    if (visual) {
      setup.visualJudgeBoundary = await app.evaluate(
        async (_electron, value) => {
          const owner = process.getBuiltinModule('module').createRequire(value.helper)(value.helper) as typeof JudgeOwner
          return owner.installSemanticVisualJudgeBoundary(value.input)
        },
        { helper: ownerHelper.path, input: { directory: runtime, providerId, auditFile } }
      )
      setup.physicalSendBudget = {
        ownerCount: VISUAL_JUDGE_MAX_OWNERS,
        maxPhysicalSendsPerOwner: VISUAL_JUDGE_MAX_PHYSICAL_SENDS,
        scope: 'three-selected-V5-owners-only-including-retries-and-remote-counts'
      }
    }
    for (const item of cases) {
      const source = corpus.sources.find((source) => source.key === item.sourceKey)!,
        saved = answerSchema.parse(previous.details[item.id + ':answer']),
        binding = { ref: previous.bindings[source.key], revisionId: saved.revisionId },
        prepared = await (visual
          ? createSemanticVisualJudgeInputV5(corpus, item.id, saved.answer, binding, visualReference)
          : (office ? createSemanticOfficeJudgeInputV3 : createSemanticJudgeInputV2)(corpus, item.id, saved.answer, binding))
      const base = {
        caseId: item.id,
        originalAnswerId: saved.answer.id,
        originalAnswerHash: hash(saved.answer.content),
        ...(visual ? { score: null, factualDiagnostic: null, fullSourceAssessment: { semantics: 'unscored', coverage: 'unscored' } } : {})
      }
      if (prepared.status !== 'ready') {
        results.push({ ...base, status: 'blocked', reasonCode: prepared.reasonCode })
        continue
      }
      const inputFile = hash(item.id) + '-judge-input-' + (visual ? 'v5' : office ? 'v3' : 'v2') + '.json'
      await writeFile(join(output, inputFile), JSON.stringify(prepared.package, null, 2) + '\n', { flag: 'wx' })
      let judgement, ownerJob: ReturnType<typeof JudgeOwner.readSemanticJudge> | undefined
      try {
        const input = await freezeSemanticJudgeRequest(runtime, providerId, prepared)
        // A mismatched artifact must fail before reaching any provider.
        await expect(
          app.evaluate(
            async (_electron, data) => {
              const owner = process.getBuiltinModule('module').createRequire(data.helper)(data.helper) as typeof JudgeOwner
              return owner.startSemanticJudge({ ...data.input, inputFileSha256: '0'.repeat(64) })
            },
            { helper: ownerHelper.path, input }
          )
        ).rejects.toThrow('SEMANTIC_JUDGE_INPUT_CHANGED')
        ownerJob = await runSemanticJudge(app, ownerHelper.path, input, async (job) => {
          ownerJob = job
          if (visual)
            await appendFile(ownerJournal, JSON.stringify({ caseId: item.id, inputHash: prepared.packageHash, job }) + '\n', {
              mode: 0o600
            })
        })
        if (ownerJob.status !== 'done' || !ownerJob.result) throw new Error(ownerJob.error ?? 'SEMANTIC_JUDGE_OWNER_FAILED')
        judgement = {
          id: ownerJob.id,
          conversationId: null,
          status: 'done' as const,
          content: ownerJob.result.text,
          uiText: undefined,
          usage: ownerJob.result.usage
        }
      } catch (error) {
        results.push({
          ...base,
          inputFile,
          inputHash: prepared.packageHash,
          status: 'failed',
          ...(ownerJob ? { transport: { kind: 'production-model-request', job: ownerJob } } : {}),
          reasonCode: 'JUDGE_EXECUTION_FAILED',
          error: error instanceof Error && /^SEMANTIC_JUDGE_[A-Z_]+$/.test(error.message) ? error.message : 'JUDGE_OWNER_FAILED'
        })
        throw error
      }
      const response = judgement.content || judgement.uiText || '',
        factualDiagnostic = visual ? parseSemanticVisualJudgementV5(response) : null,
        score = visual ? (factualDiagnostic?.score ?? null) : office ? parseSemanticOfficeJudgementV3(response) : parseJudgement(response),
        { originalStillMatches, referenceStillMatches } = await semanticJudgeInputsStillMatch(source, visualReference),
        assessment = visual ? factualDiagnostic : score
      results.push({
        ...base,
        inputFile,
        inputHash: prepared.packageHash,
        status:
          !originalStillMatches || !referenceStillMatches
            ? 'invalidated'
            : judgement.status !== 'done'
              ? 'failed'
              : !assessment
                ? 'unscored'
                : visual
                  ? (factualDiagnostic?.status ?? 'unscored')
                  : 'graded',
        score,
        ...(visual ? { factualDiagnostic } : {}),
        judgement: {
          id: judgement.id,
          conversationId: judgement.conversationId,
          status: judgement.status,
          content: response,
          usage: judgement.usage
        },
        ...(ownerJob ? { transport: { kind: 'production-model-request', job: ownerJob } } : {})
      })
    }
    setup.finalMemoryCount = await page.evaluate(async () => (await window.jiwei.memory.list({})).length)
    expect(setup.finalMemoryCount).toBe(0)
    expect(hash(await readFile(reportPath))).toBe(hash(reportBytes))
    expect(hash(await readFile(corpusPath))).toBe(hash(corpusBytes))
    if (visualReference) expect(hash(await readFile(visualReference.path))).toBe(visualReference.sha256)
    expect(results).toHaveLength(cases.length)
  } finally {
    await closeSemanticJudgeOwner(app, ownerHelper.path).catch(() => {
      setup.judgeCleanupFailure = 'SEMANTIC_JUDGE_CLEANUP_FAILED'
    })
    let unexpectedBoundary: unknown[] = []
    if (visual) {
      try {
        setup.finalVisualJudgeBoundary = await app.evaluate((_electron, helper) => {
          const owner = process.getBuiltinModule('module').createRequire(helper)(helper) as typeof JudgeOwner
          return owner.readSemanticVisualJudgeBoundary()
        }, ownerHelper.path)
      } catch {
        setup.visualJudgeBoundaryFailure = 'SEMANTIC_JUDGE_BOUNDARY_OBSERVATION_FAILED'
      }
      await closeHealthApplication(app).catch(() => {
        setup.appCloseFailure = 'SEMANTIC_JUDGE_APP_CLOSE_FAILED'
      })
      const audit = (await readFile(auditFile, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { kind: string })
      unexpectedBoundary = audit.filter((row) => !['optional-capability', 'visual-judge-send-attempt'].includes(row.kind))
      setup.networkAudit = { file: auditFile, rows: audit, unexpectedRequests: unexpectedBoundary.length }
    }
    await writeFile(
      join(output, runId + '.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          protocol,
          ...(visual
            ? {
                evaluationKind: 'independent-visible-layer-factual-diagnostic',
                visualReference,
                fullSourceAssessment: { semantics: 'unscored', coverage: 'unscored' },
                rasterBytesVerified: false
              }
            : {}),
          runId,
          sourceRunId: previous.runId,
          sourceReportHash: hash(reportBytes),
          corpusHash,
          setup,
          results,
          replacementsGenerated: 0,
          oldGradesOverwritten: false,
          qualityAccepted: false,
          humanAcceptance: false
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
    if (visual) {
      expect(unexpectedBoundary).toEqual([])
      expect(setup.judgeCleanupFailure).toBeUndefined()
      expect(setup.visualJudgeBoundaryFailure).toBeUndefined()
      expect(setup.appCloseFailure).toBeUndefined()
      const boundary = setup.finalVisualJudgeBoundary as ReturnType<typeof JudgeOwner.readSemanticVisualJudgeBoundary>
      const sends = (setup.networkAudit as { rows: { kind: string; ownerId?: string }[] }).rows.filter(
        (row) => row.kind === 'visual-judge-send-attempt'
      )
      expect(sends).toHaveLength(boundary.physicalSendAttempts)
      expect(boundary.owners.length).toBeLessThanOrEqual(VISUAL_JUDGE_MAX_OWNERS)
      expect(boundary.physicalSendAttempts).toBeLessThanOrEqual(VISUAL_JUDGE_MAX_OWNERS)
      expect(
        boundary.owners.every((owner) => owner.physicalSendAttempts <= VISUAL_JUDGE_MAX_PHYSICAL_SENDS && owner.status !== 'running')
      ).toBe(true)
      for (const owner of boundary.owners) expect(sends.filter((row) => row.ownerId === owner.id)).toHaveLength(owner.physicalSendAttempts)
    } else await app.close()
  }
})
