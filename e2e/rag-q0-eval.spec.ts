import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { launchRagApp, preflightSavedRagProvider } from './fixtures/ragApp'
import { askInApp, terminalAnswer, UnsettledAnswerError, type PendingAnswer } from './fixtures/ragChat'
import { q0JudgePrompt, q0JudgeModel, Q0_JUDGE_PROTOCOL, Q0_JUDGE_MODEL, Q0_JUDGE_RUNTIME_PROTOCOL } from './fixtures/ragQ0Judge'
import type { Q0JudgeRuntimeBinding } from './fixtures/ragQ0JudgeRuntime'
import { readQ0JudgeCorpus, q0JudgeReferences, type Q0JudgeCorpus } from './fixtures/ragQ0JudgeReferences'
import {
  judgeQ0Request,
  prepareQ0JudgeOwner,
  closeQ0JudgeOwner,
  prepareQ0JudgePlan,
  authorizeQ0JudgePlan,
  readQ0JudgePlannedCase,
  type Q0JudgeOwnerHandle,
  type Q0JudgeAttempt
} from './fixtures/ragQ0JudgeTransport'
import { Q0_JUDGE_PLAN_PROTOCOL, readQ0JudgeCollection, assertQ0JudgeCollectionRun, type Q0JudgeFileRef } from './fixtures/ragQ0JudgePlan'
import {
  readQ0JudgeAttempt,
  assertQ0JudgeAttemptRun,
  q0JudgeAttemptDirectory,
  type Q0JudgeAttemptIdentity
} from './fixtures/ragQ0JudgeAttempt'
import { scoreQuestion, type EvalHit } from './fixtures/ragMetrics'
import {
  Q0_INGEST_WAIT_PROTOCOL,
  q0SourceIngestionComplete,
  readQ0Dataset,
  scoreQ0Question,
  summarizeQ0,
  restoreQ0Retrieval,
  resumeQ0Answer,
  assertQ0FrozenIndex,
  hashQ0,
  type Q0AnswerScore,
  type Q0RetrievalScore
} from './fixtures/ragQ0'
import { readQ0IndexState, cancelQ0Builders } from './fixtures/ragQ0Library'
import { collectQ0Answers, assertCompleteQ0Answers, type Q0AnswerCollectionRow } from './fixtures/ragQ0AnswerPhase'

// This is an opt-in reuse of the existing real-app evaluation harness, not the T063–T067 product evaluation system.
test.skip(!process.env.JIWEI_Q0_DATASET, 'Provide a frozen external Q0 dataset to run real quality evaluation')
test.describe.configure({ mode: 'serial' })
const mode = process.env.JIWEI_Q0_MODE ?? 'retrieval'
const generating = mode === 'answers' || mode === 'answers-only'
const judging = mode === 'answers' || mode === 'judge-only'
const root = process.env.JIWEI_Q0_OUTPUT_ROOT ? resolve(process.env.JIWEI_Q0_OUTPUT_ROOT) : ''
const label = process.env.JIWEI_Q0_RUN_LABEL ?? ''
const commit = process.env.JIWEI_Q0_SOURCE_COMMIT ?? ''
const computeMode = process.env.JIWEI_Q0_COMPUTE_MODE
const ANSWER_WAIT_MS = 1_800_000
const freezeIndex = process.env.JIWEI_Q0_FREEZE_INDEX === '1'
let frozenIndex: Awaited<ReturnType<typeof readQ0IndexState>> | null = null
let frozenIndexHash: string | undefined
let frozenIndexSnapshot: { path: string; sha256: string } | null = null
const canceledBuilders = new Set<string>()
let app: ElectronApplication, page: Page, directory: string
let frozen: ReturnType<typeof readQ0Dataset>
let judgeCorpus: Q0JudgeCorpus
let judgeOwner: Q0JudgeOwnerHandle
let judgeAttempt: Q0JudgeAttemptIdentity | undefined
let bindings: Record<string, string> = {}
let libraryFile: string
let savedProviderId: string | null = null
const hashFile = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const outside = (path: string) => {
  const rel = relative(resolve('.'), path)
  if (!isAbsolute(path) || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error('Q0_MUST_BE_OUTSIDE_REPO')
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  if (!root || !/^[a-zA-Z0-9_-]+$/.test(label) || !/^[a-f0-9]{40}$/.test(commit)) throw new Error('Q0_RUN_IDENTITY_REQUIRED')
  if (computeMode && computeMode !== 'cpu') throw new Error('Q0_COMPUTE_MODE_INVALID')
  if (!['retrieval', 'answers', 'answers-only', 'judge-only'].includes(mode)) throw new Error('Q0_UNKNOWN_MODE')
  if (mode === 'answers-only' && (!freezeIndex || process.env.JIWEI_Q0_RESUME_ANSWERS))
    throw new Error('Q0_FRESH_FROZEN_ANSWER_PHASE_REQUIRED')
  if (
    mode === 'judge-only' &&
    (!freezeIndex ||
      process.env.JIWEI_Q0_RESUME_ANSWERS ||
      !process.env.JIWEI_Q0_COLLECTION ||
      !/^[a-f0-9]{64}$/.test(process.env.JIWEI_Q0_COLLECTION_SHA256 ?? ''))
  )
    throw new Error('Q0_FRESH_FROZEN_JUDGE_PHASE_REQUIRED')
  outside(root)
  const dataset = resolve(process.env.JIWEI_Q0_DATASET!)
  outside(dataset)
  frozen = readQ0Dataset(dataset)
  if (mode === 'answers') judgeCorpus = readQ0JudgeCorpus(frozen.payload)
  for (const source of frozen.payload.sources) {
    outside(source.path)
    outside(source.referencePath)
    if (hashFile(source.path) !== source.sha256 || hashFile(source.referencePath) !== source.referenceSha256)
      throw new Error(`Q0_SOURCE_CHANGED:${source.id}`)
    // Independently reread every gold span instead of trusting a stored quote.
    for (const question of frozen.payload.questions)
      for (const atom of question.goldAtoms)
        for (const locator of atom.locators.filter((locator) => locator.sourceId === source.id)) {
          if (locator.rawPath !== source.referencePath || locator.rawSha256 !== source.referenceSha256)
            throw new Error(`Q0_GOLD_REFERENCE_CHANGED:${atom.id}`)
          const ref = JSON.parse(readFileSync(locator.rawPath, 'utf8'))
          const text: string = locator.page && locator.field === 'pages.text' ? ref.pages[locator.page - 1].text : ref.body
          // External builder offsets count Unicode code points; JavaScript strings use UTF-16 code units.
          if ([...text].slice(locator.start, locator.end).join('') !== atom.quote) throw new Error(`Q0_GOLD_SPAN_CHANGED:${atom.id}`)
        }
  }
  mkdirSync(root, { recursive: true })
  libraryFile = join(root, `library-${label}.json`)
  if (process.env.JIWEI_Q0_REUSE_LIBRARY === '1' || generating || mode === 'judge-only') {
    const library = JSON.parse(readFileSync(libraryFile, 'utf8'))
    if (library.datasetHash !== frozen.datasetHash) throw new Error('Q0_LIBRARY_DATASET_MISMATCH')
    directory = resolve(library.userData)
    bindings = library.bindings
  } else {
    if (existsSync(libraryFile)) throw new Error('Q0_LIBRARY_ALREADY_EXISTS_USE_REUSE')
    directory = mkdtempSync(join(tmpdir(), 'rag-q0-frozen-'))
  }
  if (!directory.startsWith(resolve(tmpdir()) + '/')) throw new Error('Q0_TEMP_LIBRARY_REQUIRED')
  if (process.env.JIWEI_Q0_JUDGE_ATTEMPT || process.env.JIWEI_Q0_JUDGE_ATTEMPT_SHA256) {
    if (
      mode !== 'judge-only' ||
      !process.env.JIWEI_Q0_JUDGE_ATTEMPT ||
      !/^[a-f0-9]{64}$/.test(process.env.JIWEI_Q0_JUDGE_ATTEMPT_SHA256 ?? '')
    )
      throw new Error('Q0_JUDGE_ATTEMPT_REQUIRED')
    const path = resolve(process.env.JIWEI_Q0_JUDGE_ATTEMPT)
    outside(path)
    judgeAttempt = readQ0JudgeAttempt({ path, sha256: process.env.JIWEI_Q0_JUDGE_ATTEMPT_SHA256! })
    const indexPath = resolve(process.env.JIWEI_Q0_INDEX_SNAPSHOT ?? '')
    assertQ0JudgeAttemptRun(judgeAttempt, {
      root,
      applicationCommit: commit,
      label,
      userData: directory,
      collection: { path: resolve(process.env.JIWEI_Q0_COLLECTION!), sha256: process.env.JIWEI_Q0_COLLECTION_SHA256! },
      dataset: { path: dataset, sha256: hashFile(dataset), datasetHash: frozen.datasetHash },
      library: { path: libraryFile, sha256: hashFile(libraryFile) },
      indexSnapshot: { path: indexPath, sha256: hashFile(indexPath) },
      indexFingerprint: assertQ0FrozenIndex(JSON.parse(readFileSync(indexPath, 'utf8')).state, bindings)
    })
  }
  if (mode === 'answers' && (process.env.JIWEI_Q0_ALLOW_PROVIDER_IMPORT !== '1' || !process.env.JIWEI_IMPORT_PROVIDERS_FROM))
    throw new Error('Q0_EXPLICIT_PROVIDER_IMPORT_AUTHORIZATION_REQUIRED')
  app = await launchRagApp(directory, mode === 'answers' ? process.env.JIWEI_IMPORT_PROVIDERS_FROM : '', {
    savedProviderKeychain: mode === 'answers-only' || mode === 'judge-only'
  })
  page = await app.firstWindow()
  await page.waitForSelector('nav')
  if (mode === 'answers-only' || mode === 'judge-only') savedProviderId = (await preflightSavedRagProvider(app, page)).providerId
  if (judging) {
    if (!process.env.JIWEI_Q0_JUDGE_OWNER_BUNDLE || !process.env.JIWEI_Q0_JUDGE_OWNER_SHA256)
      throw new Error('Q0_FROZEN_JUDGE_OWNER_REQUIRED')
    judgeOwner = await prepareQ0JudgeOwner(
      app,
      directory,
      {
        path: process.env.JIWEI_Q0_JUDGE_OWNER_BUNDLE,
        sha256: process.env.JIWEI_Q0_JUDGE_OWNER_SHA256,
        runtimeProtocol: process.env.JIWEI_Q0_JUDGE_RUNTIME_PROTOCOL
      },
      judgeAttempt?.manifest.attemptId
    )
  }
  if (freezeIndex) {
    if (!Object.keys(bindings).length) throw new Error('Q0_EXISTING_LIBRARY_REQUIRED')
    if (!process.env.JIWEI_Q0_INDEX_SNAPSHOT) throw new Error('Q0_INDEX_SNAPSHOT_REQUIRED')
    const path = resolve(process.env.JIWEI_Q0_INDEX_SNAPSHOT)
    outside(path)
    frozenIndexHash = assertQ0FrozenIndex(JSON.parse(readFileSync(path, 'utf8')).state, bindings)
    frozenIndexSnapshot = { path, sha256: hashFile(path) }
    frozenIndex = await readQ0IndexState(app, directory, resolve('package.json'))
    assertQ0FrozenIndex(frozenIndex, bindings, frozenIndexHash)
    for (const id of await cancelQ0Builders(page)) canceledBuilders.add(id)
  }
  // Explicit isolated lifecycle setup with the already admitted component. It
  // performs no source seeding, fake revision publication or calibration.
  if (process.env.JIWEI_Q0_COMPONENT_SOURCE && mode === 'retrieval' && !freezeIndex) {
    const helper = join(directory, 'q0-installed-components.cjs')
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthDocumentEvidence.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': resolve('src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
    })
    await app.evaluate(
      async (_electron, p) => {
        await process.getBuiltinModule('module').createRequire(p.helper)(p.helper).installDocumentEvidenceComponents(p.source)
      },
      { helper, source: resolve(process.env.JIWEI_Q0_COMPONENT_SOURCE) }
    )
  }
  if (mode !== 'judge-only')
    await page.evaluate(async (computeMode) => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: {
          ...settings.ai,
          ...(computeMode === 'cpu' ? { localCompute: 'cpu' as const } : {}),
          embedding: { ...settings.ai.embedding, mode: 'local' },
          recognition: { ...settings.ai.recognition, auto: false, figures: false, mode: 'off', providerId: null, model: null }
        },
        retrieval: { autoUpgrade: false }
      })
      await window.jiwei.embedding.installLocal()
    }, computeMode)
  await verifyFrozenIndex()
})
test.afterAll(async () => {
  if (judgeOwner) await closeQ0JudgeOwner(judgeOwner)
  await app?.close()
})

async function verifyFrozenIndex() {
  if (!frozenIndex) return
  for (const id of await cancelQ0Builders(page)) canceledBuilders.add(id)
  assertQ0FrozenIndex(await readQ0IndexState(app, directory, resolve('package.json')), bindings, frozenIndexHash)
}

test('frozen Q0 real corpus retrieval or real answers through existing application entry points', async () => {
  test.setTimeout(24 * 60 * 60 * 1000)
  const runDirectory = judgeAttempt ? q0JudgeAttemptDirectory(root, judgeAttempt.manifest.attemptId) : join(root, label)
  mkdirSync(runDirectory, { recursive: true })
  if (
    mode === 'answers-only' &&
    readdirSync(runDirectory).some((name) => name.startsWith(`answers-only-${commit.slice(0, 12)}-`) && name.endsWith('.json'))
  )
    throw new Error('Q0_FRESH_ANSWER_COLLECTION_REQUIRED')
  const output = join(runDirectory, `${mode}-${commit.slice(0, 12)}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  const retrievalRows: (Q0RetrievalScore & Record<string, unknown>)[] = []
  const answers: (Q0AnswerScore & Record<string, unknown>)[] = []
  const errors: { id: string; error: string }[] = []
  const imports: { id: string; sourceId?: string; error?: string }[] = []
  let judgeOnly: {
    protocol: typeof Q0_JUDGE_PLAN_PROTOCOL
    collection: Q0JudgeFileRef
    plan?: { id: string; ref: Q0JudgeFileRef; mirror: Q0JudgeFileRef }
    nativeObservation?: string
    attempt?: Q0JudgeAttemptIdentity
  } | null = null
  let resumedFrom: { path: string; sha256: string } | null = null
  const snapshot = () =>
    writeFileSync(
      output,
      JSON.stringify(
        {
          datasetHash: frozen.datasetHash,
          version: frozen.payload.version,
          label,
          commit,
          mode,
          ingestWaitProtocol: Q0_INGEST_WAIT_PROTOCOL,
          resumedFrom,
          answerWaitMs: generating ? ANSWER_WAIT_MS : null,
          phaseProtocol: mode === 'answers-only' ? 'q0-answer-collection-v1' : mode === 'judge-only' ? Q0_JUDGE_PLAN_PROTOCOL : null,
          judgeOnly,
          stageAccepted: false,
          requestedLocalCompute: computeMode ?? 'product-default',
          frozenIndex: frozenIndex
            ? { fingerprint: frozenIndexHash, state: frozenIndex, snapshot: frozenIndexSnapshot, canceledBuilders: [...canceledBuilders] }
            : null,
          date: new Date().toISOString(),
          userData: directory,
          bindings,
          imports,
          errors,
          sameProviderJudgeBias: judging,
          answerModel: generating || mode === 'judge-only' ? 'deepseek-flash' : null,
          judgeModel: judging ? Q0_JUDGE_MODEL : null,
          judgeProtocol: judging ? Q0_JUDGE_PROTOCOL : null,
          judgeRuntimeProtocol: judging ? Q0_JUDGE_RUNTIME_PROTOCOL : null,
          judgeEffort: judging ? 'high' : null,
          judgeTransport: judging ? 'production-model-request' : null,
          judgeOwnerSha256: judging ? process.env.JIWEI_Q0_JUDGE_OWNER_SHA256 : null,
          retrievalRows,
          answers,
          byCategory: summarizeQ0(frozen.payload.questions, retrievalRows, answers)
        },
        null,
        2
      )
    )
  if (mode === 'judge-only') {
    if (judgeAttempt) judgeAttempt = readQ0JudgeAttempt(judgeAttempt.ref)
    const collectionRef = { path: resolve(process.env.JIWEI_Q0_COLLECTION!), sha256: process.env.JIWEI_Q0_COLLECTION_SHA256! }
    outside(collectionRef.path)
    const collection = readQ0JudgeCollection(collectionRef)
    assertQ0JudgeCollectionRun(collection, {
      applicationCommit: commit,
      label,
      dataset: { datasetHash: frozen.datasetHash, sha256: hashFile(resolve(process.env.JIWEI_Q0_DATASET!)) },
      indexFingerprint: frozenIndexHash,
      userData: directory,
      libraryPath: libraryFile,
      bindings
    })
    // This durable identity marker prevents an automatic second run after an
    // unknown interruption. It is never read as a permission or a Main owner.
    writeFileSync(
      join(runDirectory, `judge-only-${collectionRef.sha256}.claim.${judgeAttempt ? 'v2' : 'v1'}.json`),
      JSON.stringify(
        {
          protocol: Q0_JUDGE_PLAN_PROTOCOL,
          collection: collectionRef,
          output,
          commit,
          label,
          createdAt: new Date().toISOString(),
          authority: 'Attempt identity only; no send permission.',
          ...(judgeAttempt ? { attempt: judgeAttempt } : {})
        },
        null,
        2
      ),
      { flag: 'wx', mode: 0o444 }
    )
    judgeOnly = {
      protocol: Q0_JUDGE_PLAN_PROTOCOL,
      collection: collectionRef,
      nativeObservation: 'not-requested',
      ...(judgeAttempt ? { attempt: judgeAttempt } : {})
    }
    answers.push(
      ...collection.rows.map((row) => ({
        ...structuredClone(row),
        score: null,
        error: 'Q0_JUDGE_NOT_STARTED',
        judgeState: 'not_run',
        judge_not_run: true
      }))
    )
    snapshot()
    await verifyFrozenIndex()
    const plan = await prepareQ0JudgePlan(judgeOwner, savedProviderId!, collectionRef)
    if (plan.metadata.ownerHash !== process.env.JIWEI_Q0_JUDGE_OWNER_SHA256) throw new Error('Q0_JUDGE_MAIN_OWNER_REQUIRED')
    const mirror = output.replace(/\.json$/, '.plan.v1.json'),
      bytes = readFileSync(plan.planRef.path)
    writeFileSync(mirror, bytes, { flag: 'wx', mode: 0o444 })
    judgeOnly.plan = { id: plan.id, ref: plan.planRef, mirror: { path: mirror, sha256: hashFile(mirror) } }
    snapshot()
    const authorization = await authorizeQ0JudgePlan(judgeOwner, plan)
    judgeOnly.nativeObservation = authorization.state
    if (authorization.state === 'blocked') {
      for (const row of answers)
        Object.assign(row, {
          error: authorization.reasonCode,
          judgeState: 'blocked',
          judgeBlocked: { state: 'blocked', reasonCode: authorization.reasonCode }
        })
      snapshot()
      expect(authorization.state, 'A genuine current Main native receipt is required').toBe('authorized')
      return
    }
    for (let index = 0; index < frozen.payload.questions.length; index++) {
      const question = frozen.payload.questions[index],
        row = answers.find((row) => row.id === question.id)!
      await verifyFrozenIndex()
      const prepared = await readQ0JudgePlannedCase(judgeOwner, plan, question.id)
      Object.assign(row, {
        judgeInputHash: prepared.request.inputHash,
        judgeRuntimeBinding: prepared.runtimeBinding,
        judgeRuntimeProtocol: Q0_JUDGE_RUNTIME_PROTOCOL,
        judgePlanId: plan.id
      })
      const observe = (state: Awaited<ReturnType<typeof judgeQ0Request>>) => {
        Object.assign(row, {
          judgeProtocolAttempts: state.attempts,
          score: state.score,
          error: state.error,
          pendingJudge: state.pendingOwner,
          judgeBlocked: state.blocked ?? null,
          judgement: state.attempts.at(-1)?.judgement,
          judge_not_run: !state.attempts.length && !state.pendingOwner,
          judgeState: state.blocked
            ? 'blocked'
            : state.pendingOwner
              ? 'running'
              : state.score
                ? 'scored'
                : state.attempts.length
                  ? 'unmeasured'
                  : 'not_run'
        })
        snapshot()
      }
      let result: Awaited<ReturnType<typeof judgeQ0Request>>
      try {
        result = await judgeQ0Request(
          judgeOwner,
          { providerId: savedProviderId!, model: Q0_JUDGE_MODEL },
          prepared.request,
          observe,
          [],
          prepared.runtimeBinding,
          { runId: plan.id, caseId: question.id }
        )
      } catch (error) {
        row.error = 'Q0_JUDGE_MAIN_OBSERVATION_FAILED'
        snapshot()
        throw error
      }
      observe(result)
      await verifyFrozenIndex()
      if (result.blocked) {
        for (const remaining of answers.filter((item) => !item.judgeProtocolAttempts))
          Object.assign(remaining, { error: result.blocked.reasonCode, judgeState: 'blocked', judgeBlocked: result.blocked })
        snapshot()
        break
      }
      console.log(
        JSON.stringify({
          stage: 'judge-only',
          id: question.id,
          scored: !!row.score,
          attempts: result.attempts.length,
          stageAccepted: false
        })
      )
    }
    snapshot()
    expect(answers).toHaveLength(35)
    expect(
      answers.filter((row) => !row.score || row.error),
      'All frozen 35 answers remain in the quality denominator'
    ).toHaveLength(0)
    console.log(
      JSON.stringify({
        output,
        collection: collectionRef,
        plan: judgeOnly.plan,
        judges: 35,
        byCategory: summarizeQ0(frozen.payload.questions, [], answers),
        stageAccepted: false
      })
    )
    return
  }
  if (!Object.keys(bindings).length) {
    for (const source of frozen.payload.sources) {
      try {
        const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), source.path)
        const prior = frozen.payload.sources.find((item) => item.sha256 === source.sha256 && bindings[item.id])
        const sourceId = imported.imported[0]?.id ?? (prior ? bindings[prior.id] : undefined)
        if (!sourceId) throw new Error('Q0_IMPORT_DID_NOT_BIND_ORIGINAL')
        bindings[source.id] = sourceId
        imports.push({ id: source.id, sourceId })
        await expect
          .poll(async () => q0SourceIngestionComplete(await page.evaluate(() => window.jiwei.jobs.list()), sourceId), {
            timeout: 1_500_000,
            intervals: [1000]
          })
          .toBe(true)
      } catch (error) {
        imports.push({ id: source.id, error: String(error) })
      }
      snapshot()
      console.log(JSON.stringify({ stage: 'import', id: source.id, bound: !!bindings[source.id] }))
    }
    writeFileSync(
      libraryFile,
      JSON.stringify({ datasetHash: frozen.datasetHash, userData: directory, bindings, imports, seededCommit: commit }, null, 2)
    )
  }
  await expect
    .poll(
      async () => {
        const status = await page.evaluate(() => window.jiwei.embedding.status())
        return status.state === 'ready' && status.total > 0 && status.indexed === status.total
      },
      { timeout: 600_000, intervals: [2000] }
    )
    .toBe(true)
  // Model installation now returns after actual enqueue. Reused libraries
  // must await their real pending builders as well as legacy UI counters.
  await expect
    .poll(
      async () =>
        !(await page.evaluate(() => window.jiwei.jobs.list())).some(
          (job) => job.kind === 'ingest.project' && ['queued', 'running'].includes(job.status)
        ),
      { timeout: 1_500_000, intervals: [1000] }
    )
    .toBe(true)
  const currentJobs = await page.evaluate(() => window.jiwei.jobs.list())
  for (const id of freezeIndex ? [] : new Set(Object.values(bindings))) {
    const latest = currentJobs
      .filter((job) => job.kind === 'ingest.project' && job.key?.endsWith(id))
      .sort((a, b) => b.createdAt - a.createdAt)[0]
    if (!q0SourceIngestionComplete(currentJobs, id))
      errors.push({
        id: 'ingest:' + id,
        error: latest?.error ?? (latest?.status === 'done' ? 'Q0_SOURCE_PROCESSING_INCOMPLETE' : (latest?.status ?? 'Q0_INGEST_MISSING'))
      })
  }
  snapshot()
  expect(
    imports.filter((item) => item.error),
    'Every frozen source must import successfully'
  ).toHaveLength(0)
  expect(errors, 'Frozen sources must complete genuine ingestion before retrieval/answer scoring').toHaveLength(0)
  if (process.env.JIWEI_Q0_CAPTURE_INDEX === '1' && !frozenIndex) {
    frozenIndex = await readQ0IndexState(app, directory, resolve('package.json'))
    frozenIndexHash = assertQ0FrozenIndex(frozenIndex, bindings)
    const path = join(runDirectory, `index-snapshot-${commit.slice(0, 12)}.json`)
    writeFileSync(
      path,
      JSON.stringify({ datasetHash: frozen.datasetHash, commit, state: frozenIndex, fingerprint: frozenIndexHash }, null, 2),
      { flag: 'wx', mode: 0o444 }
    )
    frozenIndexSnapshot = { path, sha256: hashFile(path) }
    snapshot()
  }
  const scopeFor = (ids: string[]) =>
    ids.length
      ? {
          type: 'items' as const,
          sources: ids.map((id) => {
            if (!bindings[id]) throw new Error(`Q0_SOURCE_UNBOUND:${id}`)
            return bindings[id]
          }),
          notes: []
        }
      : { type: 'all' as const }

  if (mode === 'retrieval') {
    const resume = process.env.JIWEI_Q0_RESUME_RETRIEVAL
    if (resume) {
      const path = resolve(resume)
      outside(path)
      retrievalRows.push(
        ...restoreQ0Retrieval(
          JSON.parse(readFileSync(path, 'utf8')),
          {
            datasetHash: frozen.datasetHash,
            commit,
            label
          },
          frozen.payload.questions,
          bindings
        )
      )
      resumedFrom = { path, sha256: hashFile(path) }
      snapshot()
    }
    for (const question of frozen.payload.questions) {
      if (retrievalRows.some((row) => row.id === question.id)) continue
      try {
        await verifyFrozenIndex()
        const scope = scopeFor(question.scopeSourceIds)
        const query = await page.evaluate(({ q, prev }) => window.jiwei.knowledge.queryFor(q, prev), {
          q: question.q,
          prev: question.prev ?? null
        })
        const start = performance.now()
        const hits8 = (await page.evaluate(({ query, scope }) => window.jiwei.knowledge.search(query, scope, 8), {
          query,
          scope
        })) as EvalHit[]
        const ms8 = performance.now() - start,
          start30 = performance.now()
        const hits30 = (await page.evaluate(({ query, scope }) => window.jiwei.knowledge.search(query, scope, 30), {
          query,
          scope
        })) as EvalHit[]
        const diagnostic = scoreQuestion(
          {
            id: question.id,
            scenario: question.category,
            subtype: question.category,
            q: question.q,
            gold: question.goldAtoms.flatMap((atom) =>
              atom.sourceIds.map((id) => ({
                title: basename(frozen.payload.sources.find((source) => source.id === id)!.filename).replace(/\.[^.]+$/, ''),
                quote: atom.quote
              }))
            ),
            gated: frozen.payload.version,
            scope: question.scopeSourceIds
          },
          hits8,
          hits30,
          { ms8, ms30: performance.now() - start30, scopeIds: scope.type === 'items' ? scope.sources : [] }
        )
        await verifyFrozenIndex()
        retrievalRows.push({ ...scoreQ0Question(question, hits8, hits30, bindings), queryUsed: query, scope, diagnostic, hits8, hits30 })
      } catch (error) {
        errors.push({ id: question.id, error: String(error) })
      }
      snapshot()
      console.log(JSON.stringify({ stage: 'retrieval', done: retrievalRows.length, errors: errors.length, id: question.id }))
    }
    const status = await page.evaluate(() => window.jiwei.embedding.status())
    const stats = await page.evaluate(
      async (ids) =>
        Promise.all(
          [...new Set(ids)].map(async (id) => ({
            id,
            status: await window.jiwei.sources.indexStatus(id),
            segments: (await window.jiwei.segments.list(id)).length
          }))
        ),
      Object.values(bindings)
    )
    writeFileSync(join(runDirectory, `corpus-${commit.slice(0, 12)}.json`), JSON.stringify({ status, stats, imports, bindings }, null, 2))
    snapshot()
    expect(errors).toHaveLength(0)
    expect(retrievalRows).toHaveLength(frozen.payload.questions.length)
  } else if (mode === 'answers-only') {
    expect(savedProviderId, 'Existing saved Flash provider must pass Main keychain preflight').toBeTruthy()
    const collection: Q0AnswerCollectionRow[] = []
    await collectQ0Answers({
      questions: frozen.payload.questions,
      rows: collection,
      verifyIndex: verifyFrozenIndex,
      observe: () => {
        answers.length = 0
        answers.push(...collection)
        snapshot()
      },
      send: (text, ids, conversationId, onSent) =>
        askInApp(
          page,
          { providerId: savedProviderId!, model: 'deepseek-flash', text, scope: scopeFor(ids), conversationId },
          onSent,
          ANSWER_WAIT_MS
        )
    })
    await verifyFrozenIndex()
    snapshot()
    assertCompleteQ0Answers(frozen.payload.questions, collection)
    const collectionPath = output.replace(/\.json$/, '.collection.v1.json')
    writeFileSync(
      collectionPath,
      JSON.stringify(
        {
          protocol: 'q0-answer-collection-v1',
          applicationCommit: commit,
          label,
          userData: directory,
          dataset: {
            path: resolve(process.env.JIWEI_Q0_DATASET!),
            sha256: hashFile(resolve(process.env.JIWEI_Q0_DATASET!)),
            datasetHash: frozen.datasetHash
          },
          library: { path: libraryFile, sha256: hashFile(libraryFile) },
          indexSnapshot: frozenIndexSnapshot,
          indexFingerprint: frozenIndexHash,
          answers: { path: output, sha256: hashFile(output) },
          expected: 35,
          answersGenerated: 35,
          judges: 0,
          answerAccuracy: null,
          stageAccepted: false,
          cases: collection.map((row) => ({
            id: row.id,
            conversationId: row.response!.conversationId,
            messageId: row.response!.message.id,
            capturedResponseHash: hashQ0(row.response),
            judge_not_run: true
          })),
          authority: 'Collection identity only. Judge planning must revalidate all actual stored message owners and dependencies in Main.'
        },
        null,
        2
      ),
      { flag: 'wx', mode: 0o444 }
    )
    chmodSync(output, 0o444)
    console.log(
      JSON.stringify({ stage: 'answers-only-complete', collection: collectionPath, answersGenerated: 35, judges: 0, stageAccepted: false })
    )
  } else if (mode === 'answers') {
    const provider = (await page.evaluate(() => window.jiwei.providers.list())).find((p) => p.kind === 'deepseek' && p.enabled && p.hasKey)
    expect(provider, 'Configured and authorized answer/judge provider is required').toBeTruthy()
    expect(provider!.models).toContain(Q0_JUDGE_MODEL)
    const resume = process.env.JIWEI_Q0_RESUME_ANSWERS
    if (resume) {
      const path = resolve(resume)
      outside(path)
      const saved = JSON.parse(readFileSync(path, 'utf8'))
      if (
        saved.datasetHash !== frozen.datasetHash ||
        saved.commit !== commit ||
        saved.label !== label ||
        saved.mode !== 'answers' ||
        saved.judgeProtocol !== Q0_JUDGE_PROTOCOL ||
        saved.judgeModel !== Q0_JUDGE_MODEL ||
        saved.judgeRuntimeProtocol !== Q0_JUDGE_RUNTIME_PROTOCOL ||
        saved.judgeOwnerSha256 !== process.env.JIWEI_Q0_JUDGE_OWNER_SHA256 ||
        hashQ0(saved.bindings) !== hashQ0(bindings)
      )
        throw new Error('Q0_ANSWER_RESUME_MISMATCH')
      for (const row of saved.answers)
        for (const attempt of (row.judgeProtocolAttempts as Q0JudgeAttempt[] | undefined) ?? []) q0JudgeModel(attempt.judgement.job.model)
      answers.push(...saved.answers)
      resumedFrom = { path, sha256: hashFile(path) }
    }
    for (const question of frozen.payload.questions) {
      const previous = answers.find((row) => row.id === question.id)
      if (previous?.score && !previous.error) continue
      const row = { ...previous, id: question.id, score: null, error: 'judgement-pending' } as Q0AnswerScore & Record<string, unknown>
      const saveRow = () => {
        const at = answers.findIndex((item) => item.id === question.id)
        if (at < 0) answers.push(row)
        else answers[at] = row
        snapshot()
      }
      try {
        await verifyFrozenIndex()
        const scope = scopeFor(question.scopeSourceIds)
        type Answer = Awaited<ReturnType<typeof askInApp>>
        const attempt = resumeQ0Answer(previous as { response?: Answer; answerAttempts?: Answer[] } | undefined)
        row.answerAttempts = attempt.answerAttempts
        let response = attempt.response
        if (!response && previous?.pendingAnswer && !previous.response) {
          const pending = previous.pendingAnswer as PendingAnswer
          const message = await terminalAnswer(page, pending)
          const recovered = { conversationId: pending.conversationId, message }
          const resume = resumeQ0Answer({ response: recovered, answerAttempts: attempt.answerAttempts })
          row.answerAttempts = resume.answerAttempts
          response = resume.response
        }
        if (!response) {
          delete row.response
          let conversationId: string | null = null
          if (question.prev) {
            const prior = await askInApp(
              page,
              { providerId: provider!.id, model: 'deepseek-flash', text: question.prev, scope },
              undefined,
              ANSWER_WAIT_MS
            )
            row.previousResponse = prior
            if (prior.message.status !== 'done') throw new Error('Q0_PREVIOUS_ANSWER_INCOMPLETE')
            conversationId = prior.conversationId
          }
          const start = performance.now()
          response = await askInApp(
            page,
            { providerId: provider!.id, model: 'deepseek-flash', text: question.q, scope, conversationId },
            (identity) => {
              row.pendingAnswer = identity
              saveRow()
            },
            ANSWER_WAIT_MS
          )
          row.answerMs = performance.now() - start
        }
        row.response = response
        const at = answers.findIndex((item) => item.id === question.id)
        if (at < 0) answers.push(row)
        else answers[at] = row
        snapshot()
        if (response.message.status !== 'done') throw new Error(response.message.error ?? 'Q0_ANSWER_INCOMPLETE')
        const references = q0JudgeReferences(question, response.message.citations, bindings, judgeCorpus)
        const request = q0JudgePrompt(
          question,
          {
            content: response.message.content || response.message.uiText || '',
            citations: response.message.citations,
            readiness: response.message.readiness
          },
          references,
          bindings
        )
        row.judgeInputHash = request.inputHash
        const state = await readQ0IndexState(app, directory, resolve('package.json'))
        assertQ0FrozenIndex(state, bindings, frozenIndexHash)
        const runtimeBinding: Q0JudgeRuntimeBinding = {
          protocol: Q0_JUDGE_RUNTIME_PROTOCOL,
          dataset: {
            path: resolve(process.env.JIWEI_Q0_DATASET!),
            sha256: hashFile(resolve(process.env.JIWEI_Q0_DATASET!)),
            datasetHash: frozen.datasetHash
          },
          sources: Object.fromEntries(
            Object.entries(bindings).map(([id, sourceId]) => {
              const revision = state.roots.find((root) => root.type === 'source' && root.id === sourceId)
              if (!revision) throw new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
              return [id, { sourceId, revisionId: revision.revisionId }]
            })
          ),
          answer: { conversationId: response.conversationId, messageId: response.message.id }
        }
        row.judgeRuntimeBinding = runtimeBinding
        const scored = await judgeQ0Request(
          judgeOwner,
          { providerId: provider!.id, model: Q0_JUDGE_MODEL },
          request,
          (state) => {
            row.judgeProtocolAttempts = state.attempts
            row.pendingJudgeOwner = state.pendingOwner
            snapshot()
          },
          (previous?.judgeProtocolAttempts as Q0JudgeAttempt[] | undefined) ?? [],
          runtimeBinding
        )
        row.judgeProtocolAttempts = scored.attempts
        row.pendingJudgeOwner = scored.pendingOwner
        row.judgeBlocked = scored.blocked ?? null
        row.judgeRuntimeProtocol = Q0_JUDGE_RUNTIME_PROTOCOL
        row.judgement = scored.attempts.at(-1)?.judgement
        await verifyFrozenIndex()
        row.score = scored.score
        row.error = scored.error
      } catch (error) {
        row.error = String(error)
        if (error instanceof UnsettledAnswerError || (error instanceof Error && error.message === 'Q0_ANSWER_UNSETTLED')) {
          saveRow()
          throw error
        }
      }
      const at = answers.findIndex((item) => item.id === question.id)
      if (at < 0) answers.push(row)
      else answers[at] = row
      snapshot()
      console.log(JSON.stringify({ stage: 'answer', id: question.id, scored: !!row.score, failed: !!row.error }))
    }
    expect(answers).toHaveLength(frozen.payload.questions.length)
    expect(answers.filter((row) => !row.score || row.error)).toHaveLength(0)
  } else throw new Error('Q0_UNKNOWN_MODE')
  console.log(
    JSON.stringify({ output, datasetHash: frozen.datasetHash, byCategory: summarizeQ0(frozen.payload.questions, retrievalRows, answers) })
  )
})
