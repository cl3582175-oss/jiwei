import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { assertReviewPayloadOwnership } from './reviewPayloadOwnershipFixture'
import type { ChatSendRequest } from '@shared/schemas'

const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-evaluation-chat-'))
  fs.mkdirSync(path.join(dir, 'out/main'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'out/main/index.js'), '// engineering loaded-build receipt fixture; no provider network\n')
  return {
    dir,
    connection: null as Database.Database | null,
    orm: null as ReturnType<typeof drizzle> | null,
    close: new Set<(connection: Database.Database) => void>(),
    requests: [] as { url: string; body: Record<string, unknown> }[],
    embeddingRequests: [] as { text: string; tokenizing: boolean }[],
    embeddingOversize: false,
    logs: [] as unknown[],
    events: [] as string[],
    toolRound: false,
    onGeneration: null as null | ((body: Record<string, unknown>) => boolean | 'knowledge_search' | Response | void),
    judgeCondition: 'none' as 'none' | 'reference_missing' | 'malformed' | 'blank' | 'transport_failed' | 'human_review'
  }
})
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => fixture.dir,
    getVersion: () => 'fixture',
    getLocale: () => 'en',
    isPackaged: false,
    once() {},
    on() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  nativeTheme: {},
  dialog: {},
  Notification: class {
    static isSupported() {
      return false
    }
  },
  utilityProcess: {
    fork() {
      throw new Error('NO_MODEL_WORKER_EXPECTED')
    }
  },
  safeStorage: { decryptString: (value: Buffer) => value.toString() },
  net: {
    async fetch(input: string | URL | Request, init?: RequestInit) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === 'http://127.0.0.1:14718/tokenize' || url === 'http://127.0.0.1:14718/v1/embeddings') {
        const body = JSON.parse(String(init?.body))
        const tokenizing = url.endsWith('/tokenize')
        const text = tokenizing ? body.content : body.input[0]
        const tokens =
          fixture.embeddingOversize && text.toLowerCase().includes('pressure') ? 9_000 : Math.max(1, Math.ceil(Buffer.byteLength(text) / 4))
        fixture.embeddingRequests.push({ text, tokenizing })
        return Response.json(
          tokenizing
            ? { tokens: Array(tokens).fill(1) }
            : { model: 'engineering-embedding', data: [{ index: 0, embedding: [1, 0, 0] }], usage: { prompt_tokens: tokens } }
        )
      }
      if (url !== 'https://api.deepseek.com/chat/completions') throw new Error('UNEXPECTED_ENGINEERING_TRANSPORT')
      const body = JSON.parse(String(init?.body))
      fixture.requests.push({ url, body })
      const system = String(body.messages?.[0]?.content)
      const claimChecks = system.includes('knowledge-answer-judge-v4')
      const answerLines = claimChecks || system.includes('knowledge-answer-judge-v3')
      const findings = system.includes('knowledge-answer-judge-v2')
      if (answerLines || findings || system.includes('knowledge-answer-judge-v1')) {
        if (fixture.judgeCondition === 'transport_failed')
          throw new Error('Synthetic isolated transport failure; NEVER_LOG_THIS_PROVIDER_BODY')
        const data = JSON.parse(String(body.messages[1].content).slice('<evaluation-data>'.length, -'</evaluation-data>'.length))
        const evidence = answerLines ? { answerLineIds: [] } : { answerQuotes: [] }
        const judgment = {
          protocol: 'knowledge-answer-judge-v1',
          assessment: {
            protocol: 'q0-gold-v4',
            correct: 2,
            complete: 0,
            citations: 2,
            honesty: 2,
            reason: 'Controlled engineering response does not answer the frozen pressure question.',
            atoms: data.question.gold.map((atom: { id: string }) => ({
              id: atom.id,
              status: 'missing',
              ...evidence,
              referenceIds: ['ref-1'],
              reason: 'The actual answer omits the pressure.'
            })),
            issues: []
          },
          criteria: data.rubric.criteria.map((criterion: { id: string }) => ({
            id: criterion.id,
            status: 'fail',
            ...evidence,
            referenceIds: ['ref-1'],
            reason: 'The actual answer does not satisfy the frozen criterion.'
          }))
        }
        const { protocol: _protocol, correct: _correct, complete: _complete, ...observations } = judgment.assessment
        const wireJudgment = claimChecks
          ? {
              protocol: 'knowledge-answer-judge-v4',
              atoms: observations.atoms,
              issues: observations.issues,
              reason: observations.reason,
              criteria: judgment.criteria,
              citationChecks: data.citationUses.map(({ n }: { n: number }) => ({ n, support: 'supported' })),
              readingClaims: []
            }
          : answerLines || findings
            ? {
                protocol: answerLines ? 'knowledge-answer-judge-v3' : 'knowledge-answer-judge-v2',
                ...observations,
                criteria: judgment.criteria
              }
            : judgment
        const events = [
          {
            id: 'engineering-judge',
            model: 'deepseek-flash',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  content:
                    fixture.judgeCondition === 'blank'
                      ? '   '
                      : fixture.judgeCondition === 'malformed'
                        ? 'not a scoring JSON object'
                        : JSON.stringify(wireJudgment)
                },
                finish_reason: null
              }
            ]
          },
          {
            id: 'engineering-judge',
            model: 'deepseek-flash',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 3200, completion_tokens: 200, total_tokens: 3400 }
          }
        ]
        return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        })
      }
      const forceTool = fixture.onGeneration?.(body)
      if (forceTool instanceof Response) return forceTool
      if (forceTool || (fixture.toolRound && fixture.requests.length === 1)) {
        const call = {
            id: 'engineering-tool-stream',
            model: 'deepseek-flash',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'read-frozen-original-' + fixture.requests.length,
                      type: 'function',
                      function:
                        forceTool === 'knowledge_search'
                          ? { name: 'knowledge_search', arguments: JSON.stringify({ query: 'Pressure report' }) }
                          : { name: 'source_read', arguments: JSON.stringify({ sourceId: 'original', count: 1 }) }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          end = {
            id: 'engineering-tool-stream',
            model: 'deepseek-flash',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 1200, completion_tokens: 20, total_tokens: 1220 }
          }
        return new Response('data: ' + JSON.stringify(call) + '\n\ndata: ' + JSON.stringify(end) + '\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        })
      }
      const first = {
          id: 'engineering-stream',
          model: 'deepseek-flash',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'ENGINEERING_PROTOCOL_REPLY [1]' }, finish_reason: null }]
        },
        last = {
          id: 'engineering-stream',
          model: 'deepseek-flash',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1200, completion_tokens: 10, total_tokens: 1210 }
        }
      return new Response('data: ' + JSON.stringify(first) + '\n\ndata: ' + JSON.stringify(last) + '\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      })
    }
  }
}))
vi.mock('electron-log/main', () => ({
  default: {
    info(...value: unknown[]) {
      fixture.logs.push(value)
    },
    warn(...value: unknown[]) {
      fixture.logs.push(value)
    },
    error(...value: unknown[]) {
      fixture.logs.push(value)
    }
  }
}))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => fixture.orm,
  assetsDir: () => join(fixture.dir, 'assets'),
  onDatabaseClosing: (listener: (connection: Database.Database) => void) => {
    fixture.close.add(listener)
    return () => fixture.close.delete(listener)
  }
}))
vi.mock('../../../events', async (original) => {
  const actual = await original<typeof import('../../../events')>()
  return {
    ...actual,
    emit(...args: Parameters<typeof actual.emit>) {
      fixture.events.push(args[0])
      actual.emit(...args)
    }
  }
})
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { readRetrievalDataStamp, representationReaderPinVersion, writeRepresentationReaderPin } from '../../../db/representationMetadata'
import { closeProfileDb } from '../../../db/profile'
import { onMainEvent } from '../../../events'
import { storedAssetPath } from '../../assetPaths'
import { localDate } from '../../stats'
import { checkBudget, reserveEvaluationCloudBudget, usageSummary } from '../../agent/usage'
import { publishSelectedFixture, publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { chatStorage } from '../../ai/chatStorage'
import { observeConfiguredCloudSpace } from '../../ai/cloudEmbedding'
import { freezeEmbeddingSpace, localEmbeddingProfile, REMOTE_PROBE_INTERVAL_MS } from '../../ai/embeddingProfile'
import { prepareEvaluationChat, readEvaluationChatTerminal, stopAll, type EvaluationChatTerminal } from '../../ai/chat'
import { captureEvaluationChatControl } from '../../ai/evaluationChatControl'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { registerEvaluationDefinition, previewEvaluation, confirmEvaluationWork, readEvaluation } from '../evaluation'
import {
  assertEvaluationCellLease,
  claimEvaluationCell,
  evaluationDurableJobOwner,
  failEvaluationCell,
  finishEvaluationChatCell
} from '../evaluationExecution'
import { registerJobKind, startJobs, stopJobsAndWait } from '../../jobs'
import { readAnswerEvidence } from '../answerEvidence'
import { claimEvaluationScoring, executeEvaluationScoring, type EvaluationScoringLease } from '../evaluationScoring'
import { evaluateModelAnswer, modelAnswerEvaluationDefinition, readEvaluationJudgeScoringTerminal } from '../judge'
import { INDEPENDENT_JUDGE_METRIC, INDEPENDENT_JUDGE_PROMPT_HASH, INDEPENDENT_JUDGE_PARSER_HASH } from '../judgeInput'
import { configureEvaluationDefinition, previewConfiguredEvaluationWork } from '../evaluationDefinitions'
import { registerEvaluationJob } from '../evaluationRunner'
import { installKnowledgeLifecycle } from '../lifecycle'
import {
  createJudgeStudy,
  prepareJudgeHumanReview,
  submitJudgeHumanReview,
  listJudgeHumanReviews,
  readJudgeStudy,
  captureJudgeStudyAdmission,
  enforceJudgeCalibrationLifetime
} from '../judgeCalibration'

const vaultId = 'formal-chat-engineering',
  actor = 'engineering-owner',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  original = Buffer.from('Frozen physical pressure report. Pressure is 12 kPa.\n'),
  originalHash = payloadHash(original),
  budget = { maxTokens: 1000000, maxModelCalls: 4, maxDurationMs: 100000, maxCost: 10, currency: 'USD' },
  promptHash = payloadHash('isolated engineering scoring prompt'),
  parserHash = payloadHash('engineering parser'),
  question = 'What is its pressure?',
  previousQuestion = 'Read the original pressure report.'
let db: Database.Database,
  selected: ReturnType<typeof publishSelectedFixture>,
  stopDefinition = () => {}
const opened = () => ({ connection: db, vaultId })
const registerEngineeringDefinition = (maxModelCalls: number, maxCost = 1, evaluate: () => unknown = () => null) =>
  registerEvaluationDefinition({
    evaluationMode: 'answer',
    resultKind: 'engineering_fixture',
    metricVersion: 'formal-chat-protocol-v1',
    judgePromptHash: promptHash,
    judgeParserHash: parserHash,
    dimension: 'evidence',
    unit: 'ratio',
    judgeType: 'deterministic',
    perCellBudget: { ...budget, maxCost, maxModelCalls },
    evaluate
  })
beforeEach(() => {
  fixture.requests = []
  fixture.embeddingRequests = []
  fixture.embeddingOversize = false
  fixture.onGeneration = null
  fixture.logs = []
  fixture.events = []
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  // Exercise queue and ledger writes with the desktop vault's SQLite journal settings.
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(fixture.orm, { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(actor)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, name: 'Fixture', path: fixture.dir }] })
  )
  const file = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Pressure report','file',?,'library',0,1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','original',0,'paragraph','{}',?,?,1,1)"
  ).run(original.toString(), originalHash)
  selected = publishSelectedFixture(db, vaultId, root, 'segment', original.toString())
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('engineering','deepseek','Engineering transport fixture','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from('generated-nonsecret-engineering-placeholder'))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ chat: { providerId: 'engineering', model: 'deepseek-flash' } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?)").run(
    JSON.stringify({ perRun: 10, daily: null, monthly: null, currency: 'USD' })
  )
  stopDefinition = registerEngineeringDefinition(budget.maxModelCalls)
})
afterEach(async () => {
  stopAll()
  await stopJobsAndWait()
  stopDefinition()
  for (const close of fixture.close) close(db)
  closeProfileDb()
  if (db?.open) db.close()
  fixture.connection = null
  fixture.orm = null
  vi.restoreAllMocks()
  for (const entry of readdirSync(fixture.dir)) if (entry !== 'out') rmSync(join(fixture.dir, entry), { recursive: true, force: true })
})
afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }))

it.each([
  'clock',
  'signal',
  'settlement',
  'call budget',
  'call budget with revocation',
  'last permitted call',
  'last affordable answer',
  'last answer within token budget',
  'last permitted retry',
  'last permitted tool text',
  'incomplete output',
  'incomplete output with revocation',
  'final answer after local search',
  'stream',
  'stream rollback',
  'stream external input',
  'stream revocation',
  'stream pin release',
  'stream deadline',
  'stream original change',
  'revoked source'
] as const)(
  'settles a bounded evaluation cell at %s under the active source policy',
  async (expiration) => {
    fixture.toolRound = false
    fixture.judgeCondition = 'none'
    const incomplete = expiration === 'incomplete output' || expiration === 'incomplete output with revocation'
    const questions = ['First pressure question', 'Bounded pressure question', 'Final pressure question']
    const revocationAtBudget = expiration === 'call budget with revocation'
    const callBudget = expiration === 'call budget' || revocationAtBudget
    const retryOnLastCall = expiration === 'last permitted retry'
    const toolText = expiration === 'last permitted tool text'
    const localAnswerSlot = expiration === 'final answer after local search'
    const budgetBound =
      expiration === 'last affordable answer'
        ? { maxCost: 0.05 }
        : expiration === 'last answer within token budget'
          ? { maxTokens: 75000 }
          : null
    const answerOnLastCall = expiration === 'last permitted call' || retryOnLastCall || toolText || localAnswerSlot || !!budgetBound
    let embedded = 0
    if (localAnswerSlot) {
      const vector = [1, ...Array(767).fill(0)]
      const runtime = {
        artifactHash: 'a'.repeat(64),
        runtimeHash: 'b'.repeat(64),
        configurationIdentity: 'evaluation-chat-local-test',
        maxInputTokens: { state: 'known' as const, value: 8192 },
        assertCurrent() {},
        count: async () => ({ state: 'known' as const, value: 10 }),
        embed: async (texts: string[]) => {
          embedded += texts.length
          return texts.map(() => vector)
        }
      }
      vi.spyOn(await import('../../ai/localEmbedding'), 'withInstalledEmbeddingSession').mockImplementation((operation, owner) => {
        owner.assertCurrent()
        return operation({ ...runtime, assertCurrent: owner.assertCurrent })
      })
      db.prepare("UPDATE settings SET value=json_set(value,'$.embedding',json(?)) WHERE key='ai'").run(JSON.stringify({ mode: 'local' }))
      const space = freezeEmbeddingSpace(db, localEmbeddingProfile(runtime))
      selected = publishSelectedFixture(db, vaultId, root, 'segment', original.toString(), { space, values: vector, generation: 1 })
    }
    const draft = await saveDatasetDraft(opened(), actor, {
      vaultId,
      name: 'Three cells with bounded generation',
      expectedVersion: 0,
      cases: questions.map((question) => ({
        id: uuidv7(),
        question,
        scenario: 'single_hop',
        format: 'text',
        scope: [root],
        expectedAnswer: 'Pressure is 12 kPa.',
        expectedEvidence: [
          {
            id: uuidv7(),
            datasetSourceKey: 'original',
            rootRef: root,
            originalHash,
            fact: 'Pressure is 12 kPa',
            nativeSpans: [{ rootRef: root, originalHash, location: { kind: 'text', start: 0, end: original.length, precision: 'exact' } }],
            fieldAssertions: [],
            requiredContext: [],
            equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
            humanOrigin: null
          }
        ],
        mustPass: false,
        authorRef: null,
        annotationStatus: 'machine_suggested',
        requiresEvidence: true,
        pendingEvidence: [],
        rubric: { version: 'fixture-v1', criteria: [{ id: uuidv7(), description: 'Reports the pressure.', required: true, weight: 1 }] }
      }))
    })
    const confirmed = await confirmDatasetDraft(opened(), actor, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Controlled generation bounds regression'
    })
    const dataset = await freezeDatasetVersion(opened(), {
      vaultId,
      draftVersionId: confirmed.versionId,
      contentHash: confirmed.contentHash
    })
    const target = { providerId: 'engineering', model: 'deepseek-flash', effort: 'off' as const }
    const generationBudget = {
      ...budget,
      maxCost: 1,
      maxModelCalls: callBudget ? 1 : answerOnLastCall && !localAnswerSlot && !budgetBound ? 2 : budget.maxModelCalls,
      ...budgetBound
    }
    const definition = configureEvaluationDefinition(opened(), actor, {
      vaultId,
      judgeTarget: target,
      generationBudget,
      judgeBudget: { ...budget, maxCost: 0.25, maxModelCalls: 1 }
    })
    const gate = uuidv7()
    const frozen = await readFrozenDataset(opened(), { versionId: dataset.versionId })
    db.prepare(
      'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?,?,?,?,1)'
    ).run(
      gate,
      'fixture-v1',
      '["integrity","coverage"]',
      JSON.stringify([{ caseId: frozen.caseIds[0], metric: 'answer_quality', direction: 'at_least', threshold: 1, minimumSamples: 1 }]),
      '[]',
      '{}'
    )
    const preview = await previewConfiguredEvaluationWork(opened(), actor, {
      vaultId,
      datasetVersionId: dataset.versionId,
      candidateManifestId: selected.manifest.ref.id,
      configurationId: definition.configurationId,
      generationTarget: target,
      repetitions: 1,
      gatePolicyVersion: gate,
      budget: localAnswerSlot
        ? { ...budget, maxTokens: 12000000, maxModelCalls: 30, maxDurationMs: 1200000 }
        : { ...budget, maxTokens: 6000000, maxModelCalls: 15, maxDurationMs: 600000 }
    })
    const receipt = await confirmEvaluationWork(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7() })
    const now = Date.now.bind(Date)
    let clockJump = 0
    vi.spyOn(Date, 'now').mockImplementation(() => now() + clockJump)
    const streaming = expiration.startsWith('stream')
    const fragmentCount = 64
    const datasetReads: { reads: number; stamp: string | null; pins: number }[] = []
    let frozenCaseReads = 0
    let mutationApplied = false
    let externalMutationError: unknown
    const prepare = db.prepare.bind(db)
    if (streaming)
      vi.spyOn(db, 'prepare').mockImplementation((sql) => {
        if (sql === 'SELECT * FROM eval_cases WHERE version_id=? ORDER BY id') frozenCaseReads++
        return prepare(sql)
      })
    const stopStream = streaming
      ? onMainEvent('chat:delta', (event) => {
          if (!event?.text?.startsWith('fragment-')) return
          datasetReads.push({ reads: frozenCaseReads, stamp: readRetrievalDataStamp(db), pins: representationReaderPinVersion(db) })
          if (datasetReads.length !== 8) return
          const editCase = (owner: Database.Database) =>
            owner.prepare("UPDATE eval_cases SET availability='unavailable' WHERE id=?").run(frozen.caseIds[1]).changes === 1
          if (expiration === 'stream rollback') {
            const rollback = new Error('ROLL_BACK_STREAM_EDIT')
            try {
              db.transaction(() => {
                mutationApplied = editCase(db)
                throw rollback
              }).immediate()
            } catch (error) {
              if (error !== rollback) throw error
            }
          } else if (expiration === 'stream external input') {
            const other = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
            try {
              registerPayloadFunctions(other)
              const epoch = db.prepare('SELECT epoch FROM access_policy_revision').pluck()
              const priorEpoch = epoch.get()
              const priorDataVersion = db.pragma('data_version', { simple: true })
              mutationApplied =
                other.prepare('UPDATE eval_datasets SET updated_at=updated_at+1 WHERE id=?').run(dataset.datasetId).changes === 1
              expect(epoch.get()).toBe(priorEpoch)
              expect(db.pragma('data_version', { simple: true })).not.toBe(priorDataVersion)
            } catch (error) {
              externalMutationError = error
            } finally {
              other.close()
            }
          } else if (expiration === 'stream revocation') {
            mutationApplied = db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId).changes === 1
          } else if (expiration === 'stream pin release') {
            const pins = db.prepare("SELECT manifest_id,owner_id FROM index_pins WHERE owner_type='reader'").all() as {
              manifest_id: string
              owner_id: string
            }[]
            if (pins.length === 1) {
              const [{ manifest_id, owner_id }] = pins
              const before = datasetReads.at(-1)!
              writeRepresentationReaderPin(db, { type: 'release', manifestId: manifest_id, ownerId: owner_id })
              mutationApplied = readRetrievalDataStamp(db) === before.stamp && representationReaderPinVersion(db) === before.pins + 1
            }
          } else if (expiration === 'stream deadline') {
            clockJump = budget.maxDurationMs + 1000
            mutationApplied = true
          } else if (expiration === 'stream original change') {
            writeFileSync(storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt'), 'File identity changed during streaming.')
            mutationApplied = true
          }
        })
      : () => {}
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    let generationTimer: AbortController | undefined
    if (expiration === 'signal') {
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((duration) => {
        if (duration !== budget.maxDurationMs) return timeout(duration)
        generationTimer = new AbortController()
        return generationTimer.signal
      })
    }
    let transientErrorPending = retryOnLastCall
    const toolTextDeltas: string[] = []
    const stopToolText = toolText
      ? onMainEvent('chat:delta', (event) => {
          if (event?.text || event?.reasoning) toolTextDeltas.push(event.text ?? event.reasoning!)
        })
      : () => {}
    fixture.onGeneration = (body) => {
      if (!JSON.stringify(body.messages).includes(questions[1])) return
      if (streaming) {
        const response = Array.from({ length: fragmentCount }, (_, index) => ({
          id: 'engineering-multi-fragment',
          model: target.model,
          choices: [{ index: 0, delta: { content: `fragment-${index} ` }, finish_reason: null }]
        }))
        return new Response(
          response.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') +
            'data: {"id":"engineering-multi-fragment","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1200,"completion_tokens":320,"total_tokens":1520}}\n\n' +
            'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
      if (incomplete) {
        return new Response(
          'data: {"id":"partial","choices":[{"index":0,"delta":{"content":"Partial wording"},"finish_reason":null}]}\n\n' +
            'data: {"id":"partial","choices":[{"index":0,"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":1200,"completion_tokens":5,"total_tokens":1205}}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
      if (transientErrorPending || callBudget) {
        transientErrorPending = false
        return Response.json({ error: { message: 'Controlled provider rate limit' } }, { status: 429, headers: { 'retry-after': '0.01' } })
      }
      if (expiration === 'clock' || expiration === 'revoked source') clockJump = budget.maxDurationMs + 1000
      if (expiration === 'revoked source') db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
      if (expiration === 'signal') generationTimer!.abort(new DOMException('The generation timed out', 'TimeoutError'))
      const canUseTools = Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== 'none'
      if (toolText && !canUseTools) {
        const parts = ['Preparing to read. <', '｜｜DS', 'ML｜｜ calls>', 'source_read', '</｜｜DSML｜｜ calls>']
        return new Response(
          parts
            .map(
              (content) =>
                'data: ' +
                JSON.stringify({
                  id: 'engineering-tool-text',
                  model: target.model,
                  choices: [{ index: 0, delta: { content }, finish_reason: null }]
                }) +
                '\n\n'
            )
            .join('') +
            'data: {"id":"engineering-tool-text","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1200,"completion_tokens":20,"total_tokens":1220}}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
      if (localAnswerSlot) {
        const hasToolResult = Array.isArray(body.messages) && body.messages.some((message) => message.role === 'tool')
        return canUseTools && !hasToolResult ? 'knowledge_search' : false
      }
      return answerOnLastCall && canUseTools
    }
    const stopSettlement =
      expiration === 'settlement'
        ? onMainEvent('chat:done', (event) => {
            if (!event) return
            const question = db
              .prepare("SELECT content FROM messages WHERE conversation_id=? AND role='user'")
              .get(event.message.conversationId) as { content: string } | undefined
            if (question?.content === questions[1]) clockJump = budget.maxDurationMs + 1000
          })
        : () => {}
    const stopBudgetRevocation = onMainEvent('chat:done', (event) => {
      if (
        (revocationAtBudget && event?.message.error === 'EVALUATION_GENERATION_BUDGET_EXCEEDED') ||
        (expiration === 'incomplete output with revocation' && event?.message.error?.startsWith('CHAT_OUTPUT_LIMIT:'))
      )
        db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
    })
    const stopLifecycle = installKnowledgeLifecycle(db, vaultId)
    try {
      registerEvaluationJob()
      startJobs()
      const summary = () =>
        db.prepare('SELECT status,error FROM jobs WHERE id=?').get(receipt.jobId) as { status: string; error: string | null }
      await vi.waitFor(() => expect(summary().status).toMatch(/^(done|failed)$/), { timeout: localAnswerSlot ? 70000 : 25000 })
      if (externalMutationError) throw externalMutationError
      if (streaming && expiration !== 'stream') expect(mutationApplied).toBe(true)
      if (
        expiration === 'stream external input' ||
        expiration === 'stream revocation' ||
        expiration === 'stream original change' ||
        expiration === 'stream pin release'
      ) {
        expect(datasetReads).toHaveLength(8)
        expect(summary().status).toBe('failed')
        expect(fixture.requests).toHaveLength(3)
        return
      }
      if (expiration === 'revoked source' || revocationAtBudget || expiration === 'incomplete output with revocation') {
        expect(summary().status).toBe('failed')
        expect(db.prepare('SELECT status FROM eval_runs WHERE job_id=?').get(receipt.jobId)).toEqual({ status: 'invalidated' })
        expect(fixture.requests).toHaveLength(3)
        return
      }
      if (callBudget) {
        const messages = db.prepare("SELECT status,error FROM messages WHERE role='assistant' ORDER BY created_at").all()
        expect(messages).toContainEqual({ status: 'error', error: 'EVALUATION_GENERATION_BUDGET_EXCEEDED' })
      }
      expect(summary()).toEqual({ status: 'done', error: null })
      const outcome = await readEvaluation(opened(), { planId: preview.evaluation!.plan.id })
      if (expiration === 'stream' || expiration === 'stream rollback') {
        expect(outcome.outcomes?.map((value) => value.status)).toEqual(['complete', 'complete', 'complete'])
        expect(datasetReads).toHaveLength(fragmentCount)
        let unchangedReads = 0
        let unchangedPairs = 0
        for (let index = 1; index < datasetReads.length; index++) {
          const before = datasetReads[index - 1],
            after = datasetReads[index]
          if (before.stamp !== null && before.stamp === after.stamp && before.pins === after.pins) {
            unchangedReads += after.reads - before.reads
            unchangedPairs++
          }
        }
        expect(unchangedPairs).toBeGreaterThan(fragmentCount - 8)
        expect(unchangedReads).toBe(0)
        if (expiration === 'stream rollback') expect(datasetReads[8].reads).toBeGreaterThan(datasetReads[7].reads)
        return
      }
      if (expiration === 'stream deadline') expect(datasetReads).toHaveLength(8)
      if (localAnswerSlot) {
        const candidate = preview.evaluation!.plan.configurations.find((configuration) => configuration.role === 'candidate')!
        const attempts = db
          .prepare(
            `SELECT a.status,a.generation_reserved_calls,a.authorization_observation FROM eval_execution_attempts a
                    JOIN eval_expected_matrix m ON m.id=a.matrix_cell_id
                    JOIN eval_runs r ON r.id=a.run_id
                    WHERE r.job_id=? AND m.configuration_id=? ORDER BY a.created_at`
          )
          .all(receipt.jobId, candidate.id) as { status: string; generation_reserved_calls: number; authorization_observation: string }[]
        expect(attempts.map((row) => row.status)).toEqual(['complete', 'complete', 'complete'])
        expect(attempts.map((row) => row.generation_reserved_calls)).toEqual([3, 4, 3])
        expect(JSON.parse(attempts[1].authorization_observation)).toMatchObject({
          state: 'complete',
          violationCount: 0,
          physicalAttemptCount: 4,
          llmHttpAttemptCount: 2,
          queryEmbeddingInvocationCount: 2
        })
        expect(embedded).toBe(6)
        const targetCalls = fixture.requests
          .map(({ body }) => body)
          .filter((body) => !body.response_format && JSON.stringify(body.messages).includes(questions[1]))
        expect(targetCalls).toHaveLength(4)
        expect(targetCalls.filter((body) => !body.tools)).toHaveLength(1)
        expect(outcome.metrics?.overall).toMatchObject({ frozenN: 6, attemptedN: 6, validN: 6, failedN: 0 })
        return
      }
      if (budgetBound) {
        const generation = fixture.requests
          .map(({ body }) => body)
          .filter((body) => !body.response_format && JSON.stringify(body.messages).includes(questions[1]))
        expect(outcome.outcomes?.map(({ status }) => status)).toEqual(['complete', 'complete', 'complete'])
        expect(generation.length).toBeGreaterThan(1)
        expect(generation.length).toBeLessThan(generationBudget.maxModelCalls)
        expect(generation[0].tools).toBeInstanceOf(Array)
        expect(generation.at(-1)?.tools).toBeUndefined()
        expect(JSON.stringify(generation.at(-1)?.messages)).toContain('12 kPa')
        const finalMessages = generation.at(-1)!.messages as Array<{ role: string; content: unknown }>
        const finalSystem = finalMessages.find((message) => message.role === 'system')
        expect(String(finalSystem?.content)).toMatch(/A delivery mode alone cannot establish|仅凭取材模式无法确定/u)
        const attempt = db
          .prepare(
            `SELECT status,generation_reserved_tokens,generation_reserved_usd,authorization_observation
             FROM eval_execution_attempts ORDER BY created_at,rowid LIMIT 1 OFFSET 1`
          )
          .get() as {
          status: string
          generation_reserved_tokens: number
          generation_reserved_usd: number
          authorization_observation: string
        }
        expect(attempt.status).toBe('complete')
        expect(attempt.generation_reserved_tokens).toBeLessThanOrEqual(generationBudget.maxTokens)
        expect(attempt.generation_reserved_usd).toBeGreaterThan(0)
        expect(attempt.generation_reserved_usd).toBeLessThanOrEqual(generationBudget.maxCost)
        expect(JSON.parse(attempt.authorization_observation)).toMatchObject({
          state: 'complete',
          violationCount: 0,
          llmHttpAttemptCount: generation.length
        })
        return
      }
      if (answerOnLastCall) {
        const generation = fixture.requests
          .map(({ body }) => body)
          .filter((body) => !body.response_format && JSON.stringify(body.messages).includes(questions[1]))
        expect(generation).toHaveLength(2)
        expect(generation[0].tools).toBeInstanceOf(Array)
        if (toolText) {
          expect(toolTextDeltas.join('')).not.toMatch(/｜｜DSML|source_read/)
          expect(db.prepare("SELECT status,error FROM messages WHERE role='assistant' ORDER BY created_at").all()).toContainEqual({
            status: 'error',
            error: expect.stringContaining('CHAT_ANSWER_PROTOCOL_ERROR')
          })
          expect(outcome.outcomes?.map((value) => value.status)).toEqual(['complete', 'failed', 'complete'])
          expect(fixture.requests).toHaveLength(6)
          return
        }
        expect(generation[1].tools).toBeUndefined()
        expect(generation[1].tool_choice).toBeUndefined()
        const finalMessages = generation[1].messages as Array<{ role: string; content: unknown; tool_calls?: unknown }>
        expect(finalMessages.some((message) => message.role === 'tool' || message.tool_calls)).toBe(false)
        expect(String(finalMessages[0].content)).not.toMatch(/\b(?:source_read|knowledge_search|skills_load)\b/)
        expect(String(finalMessages[0].content)).toMatch(/declaredUnit[^.。\n]*(?:verified column header|已核验的列标题)/u)
        if (!retryOnLastCall) {
          const finalUser = JSON.stringify(finalMessages.filter((message) => message.role === 'user'))
          expect(finalUser).toContain('requestedRange')
          expect(finalUser).toContain('12 kPa')
        }
        expect(outcome.outcomes?.map((value) => value.status)).toEqual(['complete', 'complete', 'complete'])
        expect(outcome.metrics?.overall).toMatchObject({ frozenN: 3, attemptedN: 3, validN: 3, failedN: 0 })
        expect(
          db.prepare('SELECT status,generation_reserved_calls,judge_reserved_calls FROM eval_runs WHERE job_id=?').get(receipt.jobId)
        ).toEqual({ status: 'complete', generation_reserved_calls: 4, judge_reserved_calls: 3 })
        expect(fixture.requests).toHaveLength(7)
        return
      }
      expect(outcome.outcomes?.map((value) => value.status)).toEqual(['complete', 'failed', 'complete'])
      expect(outcome.metrics?.overall).toMatchObject({ frozenN: 3, attemptedN: 3, validN: 2, failedN: 1, officialValue: null })
      expect(
        db.prepare('SELECT status,generation_reserved_calls,judge_reserved_calls FROM eval_runs WHERE job_id=?').get(receipt.jobId)
      ).toEqual({ status: 'partial', generation_reserved_calls: 3, judge_reserved_calls: 2 })
      expect(db.prepare("SELECT status,error FROM messages WHERE role='assistant' ORDER BY created_at").all()).toEqual([
        { status: 'done', error: null },
        expiration === 'settlement'
          ? { status: 'done', error: null }
          : {
              status: 'error',
              error: incomplete
                ? expect.stringMatching(/^CHAT_OUTPUT_LIMIT:/)
                : callBudget
                  ? 'EVALUATION_GENERATION_BUDGET_EXCEEDED'
                  : 'EVALUATION_DURATION_EXCEEDED'
            },
        { status: 'done', error: null }
      ])
      const failed = db
        .prepare("SELECT authorization_observation,answer_hash FROM eval_execution_attempts WHERE status='failed'")
        .get() as { authorization_observation: string; answer_hash: string | null }
      expect(failed.answer_hash).toBeNull()
      expect(JSON.parse(failed.authorization_observation).reasonCodes).toEqual(['CHAT_TERMINAL_UNAVAILABLE'])
      expect(fixture.requests).toHaveLength(5)
    } finally {
      stopLifecycle()
      stopSettlement()
      stopBudgetRevocation()
      stopStream()
      stopToolText()
    }
  },
  80000
)

it('cloud embedding reservations share daily and monthly budget limits without becoming actual usage', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    db.prepare("UPDATE settings SET value=? WHERE key='budget'").run(
      JSON.stringify({ perRun: null, daily: 2, monthly: 3, currency: 'USD' })
    )
    const reserve = db.transaction((usd: number) => reserveEvaluationCloudBudget(db, usd))
    const actualUsage = db.prepare(
      "INSERT INTO ai_usage(id,at,date,purpose,caller,model,cost) VALUES(?,?,'2026-02-10','other','app','test',0.5)"
    )
    vi.setSystemTime(new Date(2026, 1, 10, 12))
    actualUsage.run(uuidv7(), Date.now())
    reserve.immediate(1.5)
    expect(() => checkBudget()).toThrow('[budget:daily]')
    expect(usageSummary()).toMatchObject({ today: 0.5, month: 0.5, blocked: 'daily' })

    vi.setSystemTime(new Date(2026, 1, 11, 12))
    expect(() => reserve.immediate(1.5)).toThrow('[budget:monthly]')
    expect(() =>
      db
        .transaction(() => {
          reserveEvaluationCloudBudget(db, 1)
          throw new Error('ROLLBACK')
        })
        .immediate()
    ).toThrow('ROLLBACK')
    reserve.immediate(1)
    expect(() => checkBudget()).toThrow('[budget:monthly]')
    expect(usageSummary()).toMatchObject({ today: 0, month: 0.5, blocked: 'monthly' })

    vi.setSystemTime(new Date(2026, 2, 1, 12))
    expect(() => checkBudget()).not.toThrow()
    db.prepare("UPDATE settings SET value=json_set(value,'$.daily',0.3) WHERE key='budget'").run()
    reserve.immediate(0.2)
    expect(() => reserve.immediate(0.100001)).toThrow('[budget:daily]')
    reserve.immediate(0.1)
    expect(() => checkBudget()).toThrow('[budget:daily]')
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  [false, false, 'none'],
  [true, false, 'none'],
  [false, false, 'cloud_embedding'],
  [false, false, 'cloud_call_limit'],
  [false, false, 'cloud_model_limit'],
  [false, false, 'cloud_daily_limit'],
  [false, false, 'cloud_scoring_at_limit'],
  [false, false, 'cloud_probe_only'],
  [false, true, 'none'],
  [false, true, 'reference_missing'],
  [false, true, 'malformed'],
  [false, true, 'transport_failed'],
  [false, true, 'human_review'],
  [false, true, 'json_mode'],
  [false, true, 'json_mode_blank'],
  [false, true, 'large_input_budget'],
  [false, true, 'generation_cost_limit'],
  [false, true, 'judge_cost_limit']
] as const)(
  'actual queue uses frozen ordinary chat, real SDK serialization and message ledger (read tool=%s, model judge=%s, condition=%s)',
  async (toolRound, withJudge, condition) => {
    const jsonMode = condition === 'json_mode' || condition === 'json_mode_blank',
      probeOnly = condition === 'cloud_probe_only',
      cloudEmbedding = condition.startsWith('cloud_'),
      cloudModelLimit = condition === 'cloud_model_limit',
      cloudDailyLimit = condition === 'cloud_daily_limit',
      cloudScoringAtLimit = condition === 'cloud_scoring_at_limit',
      cloudSendLimit = condition === 'cloud_call_limit' || cloudModelLimit,
      generationCalls = probeOnly ? 12 : condition === 'cloud_call_limit' ? budget.maxModelCalls : 6,
      tokenizerPrice = probeOnly ? 0.02 : 1.05
    fixture.toolRound = toolRound
    fixture.judgeCondition =
      condition === 'json_mode_blank'
        ? 'blank'
        : jsonMode || ['generation_cost_limit', 'judge_cost_limit', 'large_input_budget'].includes(condition) || cloudEmbedding
          ? 'none'
          : (condition as typeof fixture.judgeCondition)
    if (cloudEmbedding) {
      db.prepare('INSERT INTO providers(id,kind,name,base_url,models,model_caps,created_at,updated_at) VALUES(?,?,?,?,?,?,1,1)').run(
        'engineering-embedding',
        'custom',
        'Engineering embedding transport',
        'http://127.0.0.1:14718/v1',
        '["engineering-embedding"]',
        JSON.stringify({
          'engineering-embedding': { price: { currency: 'USD', input: 0.5, output: 0, embeddingTokenizer: tokenizerPrice } }
        })
      )
      db.prepare("UPDATE settings SET value=json_set(value,'$.embedding',json(?)) WHERE key='ai'").run(
        JSON.stringify({ mode: 'cloud', providerId: 'engineering-embedding', model: 'engineering-embedding' })
      )
      const space = await observeConfiguredCloudSpace(db, { assertCurrent() {} })
      if (!space) throw new Error('FIXTURE_CLOUD_EMBEDDING_SPACE_REQUIRED')
      selected = publishSelectedFixture(db, vaultId, root, 'segment', original.toString(), { space, values: [1, 0, 0], generation: 1 })
      fixture.embeddingRequests = []
      if (probeOnly) {
        const now = Date.now.bind(Date)
        vi.spyOn(Date, 'now').mockImplementation(() => now() + REMOTE_PROBE_INTERVAL_MS + 1_000)
        fixture.embeddingOversize = true
      }
      stopDefinition()
      stopDefinition = registerEngineeringDefinition(
        generationCalls,
        cloudModelLimit ? 0.000001 : 1,
        cloudScoringAtLimit
          ? () => ({
              verdict: { status: 'complete', rawScore: 0, effectiveScore: 0, caseVerdict: 'fail', reasonCode: null },
              rawJudgment: { observed: 'The response omits the pressure.' }
            })
          : undefined
      )
      if (cloudDailyLimit || cloudScoringAtLimit)
        db.prepare("UPDATE settings SET value=json_set(value,'$.daily',?) WHERE key='budget'").run(cloudDailyLimit ? 1 : 4)
    }
    const testQuestion = condition === 'large_input_budget' ? question + '\n' + '界'.repeat(7800) : question,
      testPreviousQuestion = condition === 'large_input_budget' ? previousQuestion + '\n' + '前'.repeat(7800) : previousQuestion,
      isMeasured = condition === 'none' || condition === 'human_review' || condition === 'large_input_budget' || condition === 'json_mode',
      judgeCalls = ['reference_missing', 'generation_cost_limit', 'judge_cost_limit'].includes(condition) ? 0 : 1
    let configuredMetric = INDEPENDENT_JUDGE_METRIC,
      judgePromptHash = INDEPENDENT_JUDGE_PROMPT_HASH,
      judgeParserHash = INDEPENDENT_JUDGE_PARSER_HASH,
      studyId: string | null = null,
      studyInput: Record<string, unknown> | null = null,
      admissionCheck: (() => void) | null = null
    const expectedVerdict = isMeasured
      ? { status: 'complete', caseVerdict: 'fail', effectiveScore: 0.375 }
      : {
          status: 'unscored',
          caseVerdict: 'unscored',
          effectiveScore: null,
          reasonCode:
            condition === 'reference_missing'
              ? 'EVALUATION_JUDGE_INDEPENDENT_REFERENCE_UNAVAILABLE'
              : condition === 'malformed' || condition === 'json_mode_blank'
                ? 'EVALUATION_JUDGE_SCHEMA'
                : 'EVALUATION_JUDGE_REQUEST_INCOMPLETE'
        }
    if (withJudge) {
      stopDefinition()
      const options = {
        judgeTarget: { providerId: 'engineering', model: 'deepseek-flash', effort: jsonMode ? ('off' as const) : ('high' as const) },
        generationBudget: { ...budget, maxCost: condition === 'generation_cost_limit' ? 0 : condition === 'large_input_budget' ? 0.06 : 1 },
        perCellBudget: {
          ...budget,
          maxModelCalls: 1,
          maxCost: condition === 'judge_cost_limit' ? 0 : condition === 'large_input_budget' ? 0.08 : 0.25
        }
      }
      if (condition === 'human_review' || jsonMode) {
        const configured = configureEvaluationDefinition(opened(), actor, {
          vaultId,
          judgeTarget: options.judgeTarget,
          generationBudget: options.generationBudget,
          judgeBudget: options.perCellBudget
        })
        configuredMetric = configured.metricVersion
        judgePromptHash = configured.judgePromptHash
        judgeParserHash = configured.judgeParserHash
      }
      const definition = modelAnswerEvaluationDefinition(options, { judgePromptHash, judgeParserHash })
      stopDefinition = registerEvaluationDefinition({
        ...definition,
        metricVersion: configuredMetric,
        resultKind: 'engineering_fixture',
        async evaluate(input) {
          const lease = input as EvaluationScoringLease,
            token = await evaluateModelAnswer(lease)
          expect(() => JSON.stringify(token)).toThrow('EVALUATION_JUDGE_TERMINAL_NOT_SERIALIZABLE')
          expect(() => readEvaluationJudgeScoringTerminal({ ...token }, lease)).toThrow('EVALUATION_JUDGE_TERMINAL_UNOWNED')
          expect(readEvaluationJudgeScoringTerminal(token, lease).verdict).toMatchObject(expectedVerdict)
          return token
        }
      })
    }
    const span = {
        rootRef: root,
        originalHash,
        location:
          condition === 'reference_missing'
            ? { kind: 'page' as const, page: 999, precision: 'unit' as const }
            : { kind: 'text' as const, start: 0, end: original.length, precision: 'exact' as const }
      },
      draft = await saveDatasetDraft(opened(), actor, {
        vaultId,
        name: 'Engineering ordinary-chat protocol',
        expectedVersion: 0,
        cases: Array.from({ length: condition === 'human_review' ? 2 : 1 }, () => ({
          id: uuidv7(),
          question: testQuestion,
          previousQuestion: testPreviousQuestion,
          scenario: 'followup',
          format: 'text',
          scope: [root],
          expectedAnswer: 'GOLD_ANSWER_MUST_NOT_ENTER_CHAT',
          expectedEvidence: [
            {
              id: uuidv7(),
              datasetSourceKey: 'original',
              rootRef: root,
              originalHash,
              fact: 'Pressure is 12 kPa',
              nativeSpans: [span],
              fieldAssertions: [],
              requiredContext: [],
              equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
              humanOrigin: null
            }
          ],
          mustPass: false,
          authorRef: null,
          annotationStatus: 'machine_suggested',
          requiresEvidence: true,
          pendingEvidence: [],
          rubric: {
            version: 'fixture-v1',
            criteria: [{ id: uuidv7(), description: 'RUBRIC_MUST_NOT_ENTER_CHAT', required: true, weight: 1 }]
          }
        }))
      }),
      confirmed = await confirmDatasetDraft(opened(), actor, {
        vaultId,
        draftVersionId: draft.versionId,
        contentHash: draft.contentHash,
        confirmed: true,
        basis: 'Engineering protocol, not human semantic acceptance.'
      }),
      dataset = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
      frozen = await readFrozenDataset(opened(), { versionId: dataset.versionId }),
      gateId = uuidv7()
    if (condition === 'human_review') {
      studyInput = {
        datasetVersionId: dataset.versionId,
        metricVersion: configuredMetric,
        calibrationCaseIds: [frozen.caseIds[0]],
        holdoutCaseIds: [frozen.caseIds[1]],
        minimumCalibrationCases: 1,
        minimumHoldoutCases: 1,
        scoreTolerance: 0,
        confirmedUntunedHoldout: true,
        basis: 'Engineering review workflow only; no actual human/model quality acceptance.'
      }
      studyId = (await createJudgeStudy(opened(), actor, studyInput)).id
    }
    db.prepare(
      'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?,?,?,?,1)'
    ).run(
      gateId,
      'fixture-v1',
      '["integrity","coverage"]',
      JSON.stringify([
        {
          caseId: frozen.caseIds[0],
          metric: withJudge ? 'answer_quality' : 'evidence',
          direction: 'at_least',
          threshold: 1,
          minimumSamples: 1
        }
      ]),
      '[]',
      '{}'
    )
    const parserId = (
        db.prepare('SELECT parser_profile_id FROM representation_revisions WHERE id=?').get(selected.bundle.revision.id) as {
          parser_profile_id: string
        }
      ).parser_profile_id,
      preview = await previewEvaluation(
        opened(),
        actor,
        {
          type: 'preview',
          datasetVersionId: dataset.versionId,
          baseManifestId: selected.manifest.ref.id,
          candidateManifestId: selected.manifest.ref.id,
          configurations: [
            {
              id: uuidv7(),
              manifestId: selected.manifest.ref.id,
              role: 'baseline',
              strategyHash: payloadHash('selected-fixture'),
              parserProfileId: parserId,
              parserBindings: [],
              modelProfileId: null,
              controlHash: 'a'.repeat(64),
              changedVariables: []
            }
          ],
          repetitions: 1,
          modelProfileId: null,
          modelTarget: { providerId: 'engineering', model: 'deepseek-flash', effort: 'off' },
          evaluationMode: 'answer',
          resultKind: 'engineering_fixture',
          metricVersion: withJudge ? configuredMetric : 'formal-chat-protocol-v1',
          judgePromptHash: withJudge ? judgePromptHash : promptHash,
          judgeParserHash: withJudge ? judgeParserHash : parserHash,
          gatePolicyVersion: gateId,
          budget: withJudge
            ? {
                ...budget,
                maxTokens: condition === 'human_review' ? 4000000 : 2000000,
                maxModelCalls: condition === 'human_review' ? 10 : 5,
                maxDurationMs: condition === 'human_review' ? 400000 : 200000
              }
            : cloudEmbedding
              ? { ...budget, maxModelCalls: generationCalls }
              : budget
        },
        { executionPolicy: captureEvaluationChatControl({ referenceTime: 10 }).descriptor }
      )
    expect(fixture.embeddingRequests).toHaveLength(0)
    if (cloudEmbedding) {
      expect(preview.sendsQueriesToCloudEmbedding).toBe(true)
      expect(preview.cloudEmbeddingCostUpperBoundUsd).toBeGreaterThan(generationCalls * tokenizerPrice)
    }
    const sourceEvidence = vi.spyOn(await import('../../ai/context'), 'fullSourceEvidence')
    let failure: unknown,
      release!: () => void,
      completed!: () => void,
      terminal: EvaluationChatTerminal | undefined,
      identity: ReturnType<typeof prepareEvaluationChat>['identity'] | undefined
    const hold = new Promise<void>((resolve) => (release = resolve)),
      done = new Promise<void>((resolve) => (completed = resolve))
    registerJobKind('knowledge.evaluate', {
      executionOwner: true,
      pausable: true,
      durableOwner: evaluationDurableJobOwner,
      maxAttempts: 1,
      title: () => 'Engineering formal chat',
      async run(payload: { evalRunId: string }, context) {
        try {
          const cell = db.prepare('SELECT id FROM eval_expected_matrix WHERE plan_id=?').get(preview.plan.id) as { id: string },
            lease = await claimEvaluationCell(opened(), context.executionLease!, {
              evalRunId: payload.evalRunId,
              matrixCellId: cell.id,
              signal: context.signal!
            }),
            request: ChatSendRequest = {
              conversationId: null,
              text: testQuestion,
              providerId: 'engineering',
              model: 'deepseek-flash',
              effort: 'off'
            }
          const before = db
            .prepare('SELECT (SELECT count(*) FROM conversations) conversations,(SELECT count(*) FROM messages) messages')
            .get()
          for (const patch of [{ incognito: true }, { conversationId: 'foreign' }, { context: {} }, { web: 'auto' }])
            expect(() => prepareEvaluationChat({ ...request, ...patch } as ChatSendRequest, lease)).toThrow('EVALUATION_CHAT_INPUT_INVALID')
          expect(
            db.prepare('SELECT (SELECT count(*) FROM conversations) conversations,(SELECT count(*) FROM messages) messages').get()
          ).toEqual(before)
          const replacement = publishSelectedCorpus(db, vaultId, [
            { root, units: [{ nativeId: 'segment', text: 'ACTIVE_B_MUST_NOT_REPLACE_FROZEN_A' }] }
          ])
          expect(replacement.manifest.ref.id).not.toBe(selected.manifest.ref.id)
          const prepared = prepareEvaluationChat(request, lease)
          identity = prepared.identity
          expect(fixture.requests).toHaveLength(0)
          const users = db
            .prepare("SELECT id,content,context FROM messages WHERE conversation_id=? AND role='user' ORDER BY created_at")
            .all(identity.conversationId) as { id: string; content: string; context: string }[]
          expect(users.map((row) => row.content)).toEqual([testPreviousQuestion, testQuestion])
          for (const row of users)
            expect(JSON.parse(row.context).evidenceDependencies).toMatchObject({
              artifactRef: row.id,
              completeness: 'complete',
              dependencies: expect.arrayContaining([
                expect.objectContaining({ parent: expect.objectContaining({ type: 'root_metadata', rootRef: root }) })
              ])
            })
          expect(db.prepare('SELECT incognito,kind,web FROM conversations WHERE id=?').get(identity.conversationId)).toEqual({
            incognito: 0,
            kind: 'chat',
            web: 'off'
          })
          terminal = await prepared.run()
          if (cloudSendLimit) {
            expect(fixture.embeddingRequests).toHaveLength(4)
            expect(fixture.requests).toHaveLength(0)
            expect(chatStorage(db).message(identity.assistantMessageId)?.error).toBe('EVALUATION_GENERATION_BUDGET_EXCEEDED')
            const blocked = failEvaluationCell(lease, 'blocked')
            expect(db.prepare('SELECT status FROM eval_execution_attempts WHERE id=?').get(blocked)).toEqual({ status: 'blocked' })
            expect(
              db.prepare('SELECT generation_reserved_calls,answer_embedding_reserved_usd FROM eval_runs WHERE id=?').get(payload.evalRunId)
            ).toMatchObject({ generation_reserved_calls: 4, answer_embedding_reserved_usd: expect.closeTo(2.1, 4) })
            return
          }
          if (condition === 'generation_cost_limit') {
            expect(fixture.requests).toHaveLength(0)
            expect(chatStorage(db).message(identity.assistantMessageId)?.error).toBeTruthy()
            const finished = await finishEvaluationChatCell(lease, terminal)
            expect(finished).toMatchObject({
              status: 'failed',
              authorizationObservation: { state: 'unknown', reasonCodes: ['CHAT_TERMINAL_UNAVAILABLE'] }
            })
            expect(
              db.prepare('SELECT status,answer_hash FROM eval_execution_attempts WHERE id=?').get(finished.executionAttemptId)
            ).toEqual({
              status: 'failed',
              answer_hash: null
            })
            expect(
              db
                .prepare('SELECT generation_reserved_calls,generation_reserved_tokens,generation_reserved_usd FROM eval_runs WHERE id=?')
                .get(payload.evalRunId)
            ).toEqual({ generation_reserved_calls: 0, generation_reserved_tokens: 0, generation_reserved_usd: 0 })
            return
          }
          const reservation = cloudEmbedding
            ? db
                .prepare(
                  'SELECT generation_reserved_calls,generation_reserved_tokens,generation_reserved_usd,answer_embedding_reserved_usd FROM eval_runs WHERE id=?'
                )
                .get(payload.evalRunId)
            : null
          expect(
            chatStorage(db).message(identity.assistantMessageId)?.error,
            JSON.stringify({ reservation, embeddingRequests: fixture.embeddingRequests.length })
          ).toBeNull()
          expect(JSON.parse(chatStorage(db).message(identity.assistantMessageId)!.context!).knowledgeTrace?.reasonCode ?? null).toBeNull()
          expect(JSON.parse(chatStorage(db).message(identity.assistantMessageId)!.context!).knowledgeTrace).toMatchObject({
            retentionState: 'available'
          })
          await expect(prepared.run()).rejects.toThrow('EVALUATION_CHAT_ALREADY_STARTED')
          expect(() => JSON.stringify(terminal)).toThrow('EVALUATION_CHAT_TERMINAL_NOT_SERIALIZABLE')
          expect(() => readEvaluationChatTerminal({ ...terminal } as EvaluationChatTerminal)).toThrow('EVALUATION_CHAT_TERMINAL_UNOWNED')
          expect(readEvaluationChatTerminal(terminal)).toMatchObject({
            ...identity,
            status: 'done',
            traceRunId: expect.any(String),
            reasonCode: null
          })
          expect(assertEvaluationCellLease(lease).manifestId).toBe(selected.manifest.ref.id)
          const finished = await finishEvaluationChatCell(lease, terminal)
          if (probeOnly || cloudDailyLimit) {
            if (probeOnly) {
              const embedded = fixture.embeddingRequests.filter(({ tokenizing }) => !tokenizing)
              expect(embedded).toHaveLength(3)
              expect(embedded.every(({ text }) => !text.toLowerCase().includes('pressure'))).toBe(true)
              expect(fixture.embeddingRequests.some(({ text }) => text.toLowerCase().includes('pressure'))).toBe(true)
            } else expect(fixture.embeddingRequests).toHaveLength(0)
            expect(finished).toMatchObject({
              status: 'failed',
              authorizationObservation: { state: 'unknown', reasonCodes: expect.arrayContaining(['CLOUD_EMBEDDING_UNOBSERVED']) }
            })
            return
          }
          expect(finished).toMatchObject({
            messageId: identity.assistantMessageId,
            status: 'complete',
            authorizationObservation: {
              state: 'complete',
              violationCount: 0,
              physicalAttemptCount: cloudEmbedding ? 5 : toolRound ? 2 : 1,
              reasonCodes: []
            }
          })
          expect(
            db.prepare('SELECT status,message_id,answer_hash FROM eval_execution_attempts WHERE id=?').get(finished.executionAttemptId)
          ).toEqual({
            status: 'complete',
            message_id: identity.assistantMessageId,
            answer_hash: payloadHash(chatStorage(db).message(identity.assistantMessageId)!.content)
          })
          expect(() => assertEvaluationCellLease(lease)).toThrow('EVALUATION_CELL_UNOWNED')
          if (cloudScoringAtLimit) {
            // A separate reservation fills the daily limit after generation.
            const reserved = db.prepare('SELECT reserved_usd FROM eval_cloud_budget_days WHERE date=?').pluck().get(localDate()) as number
            db.transaction(() => reserveEvaluationCloudBudget(db, 4 - (usageSummary().today + reserved))).immediate()
            expect(() => checkBudget()).toThrow('[budget:daily]')
            const scoring = await claimEvaluationScoring(opened(), context.executionLease!, {
              evalRunId: payload.evalRunId,
              executionAttemptId: finished.executionAttemptId,
              signal: context.signal!
            })
            const result = await executeEvaluationScoring(scoring)
            expect(result.verdict).toMatchObject({ status: 'complete', caseVerdict: 'fail', effectiveScore: 0 })
            expect(db.prepare('SELECT judge_reserved_calls FROM eval_runs WHERE id=?').get(payload.evalRunId)).toEqual({
              judge_reserved_calls: 0
            })
          }
          if (withJudge) {
            const scoring = await claimEvaluationScoring(opened(), context.executionLease!, {
              evalRunId: payload.evalRunId,
              executionAttemptId: finished.executionAttemptId,
              signal: context.signal!
            })
            const result = await executeEvaluationScoring(scoring)
            if (condition === 'judge_cost_limit') expect(fixture.requests).toHaveLength(1)
            expect(result.verdict).toMatchObject(expectedVerdict)
            expect(db.prepare('SELECT judge_reserved_calls FROM eval_runs WHERE id=?').get(payload.evalRunId)).toEqual({
              judge_reserved_calls: judgeCalls
            })
            if (condition === 'large_input_budget') {
              const reserved = db
                .prepare(
                  'SELECT generation_reserved_tokens,generation_reserved_usd,judge_reserved_tokens,judge_reserved_usd FROM eval_runs WHERE id=?'
                )
                .get(payload.evalRunId) as Record<string, number>
              // These exceed the former max-rate quote's token cutoffs for
              // $0.06 generation and $0.08 scoring, but split USD bounds fit.
              expect(reserved.generation_reserved_tokens).toBeGreaterThan(50000)
              expect(reserved.judge_reserved_tokens).toBeGreaterThan(66667)
              expect(reserved.generation_reserved_usd).toBeGreaterThan(0)
              expect(reserved.generation_reserved_usd).toBeLessThanOrEqual(0.06)
              expect(reserved.judge_reserved_usd).toBeGreaterThan(0)
              expect(reserved.judge_reserved_usd).toBeLessThanOrEqual(0.08)
            }
            expect(
              db.prepare('SELECT status,judge_reserved_calls FROM eval_scoring_attempts WHERE id=?').get(result.scoringAttemptId)
            ).toEqual({ status: isMeasured ? 'complete' : 'unscored', judge_reserved_calls: judgeCalls })
            expect(db.prepare('SELECT result_kind,status,case_verdict FROM eval_case_results WHERE id=?').get(result.resultId)).toEqual({
              result_kind: 'engineering_fixture',
              status: isMeasured ? 'complete' : 'unscored',
              case_verdict: isMeasured ? 'fail' : 'unscored'
            })
            if (studyId) {
              const sends = fixture.requests.length,
                target = await prepareJudgeHumanReview(opened(), actor, { studyId, executionAttemptId: finished.executionAttemptId })
              expect(target.answerHash).toBe(payloadHash(chatStorage(db).message(identity.assistantMessageId)!.content))
              expect(target).not.toHaveProperty('modelScore')
              expect(target).not.toHaveProperty('modelJudgment')
              expect(target.references[0].text).toBe(original.toString())
              const review = {
                reviewToken: target.reviewToken,
                idempotencyKey: uuidv7(),
                expectedVersion: 0,
                humanScore: 0,
                humanVerdict: 'fail',
                basis: 'Engineering test author records an independent failure; no actual human acceptance.',
                confirmedIndependentReview: true
              }
              expect(() => submitJudgeHumanReview(opened(), actor, { ...review, reviewToken: uuidv7() })).toThrow(
                'JUDGE_REVIEW_TOKEN_EXPIRED'
              )
              const saved = submitJudgeHumanReview(opened(), actor, review)
              const manualForms = await import('../manualFormAuthority'),
                manualSelector = {
                  kind: 'judgeHumanReview',
                  vaultId,
                  studyId,
                  executionAttemptId: finished.executionAttemptId,
                  expectedVersion: 0
                },
                manualData = {
                  humanScore: '',
                  humanVerdict: '',
                  basis: 'Unfinished independent basis',
                  confirmed: false,
                  retained: true,
                  pendingSubmission: review
                },
                beforeManual = (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
                manual = await manualForms.captureManualFormAuthority(opened(), actor, manualSelector, manualData)
              manualForms.assertManualFormLifetime(opened(), actor, manualSelector, manual.lifetime)
              manual.assertCurrent()
              expect(manual.parentIds.length).toBeGreaterThan(0)
              expect(manualData.pendingSubmission).toEqual(review)
              expect((db.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(beforeManual)
              assertReviewPayloadOwnership(db, 'eval_judge_human_reviews', saved.id, 'basis_payload_id')
              expect(submitJudgeHumanReview(opened(), actor, review)).toEqual(saved)
              expect(saved).toMatchObject({
                executionAttemptId: finished.executionAttemptId,
                version: 1,
                humanScore: 0,
                humanVerdict: 'fail',
                authorRef: actor
              })
              expect((await createJudgeStudy(opened(), actor, studyInput)).id).toBe(studyId)
              await expect(
                createJudgeStudy(opened(), actor, {
                  ...studyInput!,
                  basis: 'A new retrospective attestation must not replace the earlier split.'
                })
              ).rejects.toThrow('JUDGE_STUDY_HOLDOUT_ALREADY_OBSERVED')
              const stored = db.prepare('SELECT * FROM eval_judge_human_reviews WHERE id=?').get(saved.id) as Record<
                  string,
                  string | number | null
                >,
                changed = { ...stored, version: 2, human_score: 1, human_verdict: 'pass' }
              expect(() =>
                db
                  .prepare(
                    `INSERT OR REPLACE INTO eval_judge_human_reviews(${Object.keys(changed).join(',')}) VALUES(${Object.keys(changed)
                      .map(() => '?')
                      .join(',')})`
                  )
                  .run(...Object.values(changed))
              ).toThrow('JUDGE_HUMAN_REVIEW_IMMUTABLE')
              expect(() => db.prepare('DELETE FROM eval_judge_human_reviews WHERE id=?').run(saved.id)).toThrow(
                'JUDGE_HUMAN_REVIEW_IMMUTABLE'
              )
              const changedTarget = await prepareJudgeHumanReview(opened(), actor, {
                  studyId,
                  executionAttemptId: finished.executionAttemptId
                }),
                revised = submitJudgeHumanReview(opened(), actor, {
                  ...review,
                  reviewToken: changedTarget.reviewToken,
                  idempotencyKey: uuidv7(),
                  expectedVersion: 1,
                  humanScore: 1,
                  humanVerdict: 'pass',
                  basis: 'A second independent engineering conclusion with its own basis; no genuine human acceptance.'
                }),
                historyInput = { studyId, executionAttemptId: finished.executionAttemptId, pageSize: 1 },
                latest = await listJudgeHumanReviews(opened(), actor, historyInput)
              expect(latest.items).toMatchObject([
                {
                  id: revised.id,
                  version: 2,
                  availability: 'available',
                  value: {
                    humanScore: 1,
                    humanVerdict: 'pass',
                    basis: 'A second independent engineering conclusion with its own basis; no genuine human acceptance.'
                  }
                }
              ])
              expect(latest.total).toEqual({ state: 'known', value: 2, unit: 'reviews' })
              expect(latest.nextCursor).not.toBeNull()
              const earlier = await listJudgeHumanReviews(opened(), actor, { ...historyInput, cursor: latest.nextCursor! })
              expect(earlier.items).toMatchObject([
                { id: saved.id, version: 1, value: { humanScore: 0, humanVerdict: 'fail', basis: review.basis } }
              ])
              expect(earlier.nextCursor).toBeNull()
              expect(JSON.stringify([latest, earlier])).not.toContain('modelScore')
              await expect(listJudgeHumanReviews(opened(), 'different-actor', historyInput)).rejects.toThrow('JUDGE_STUDY_RESTRICTED')
              await expect(
                listJudgeHumanReviews(opened(), actor, { ...historyInput, pageSize: 2, cursor: latest.nextCursor! })
              ).rejects.toThrow('JUDGE_REVIEW_CURSOR_STALE')
              expect(db.prepare('SELECT effective_score FROM eval_case_results WHERE id=?').get(result.resultId)).toEqual({
                effective_score: 0.375
              })
              const report = await readJudgeStudy(opened(), actor, studyId)
              expect(report.assessment).toMatchObject({
                state: 'unconfigured',
                calibration: { assigned: 1, reviewed: 1, scored: 1, disagreements: 1 },
                holdout: { assigned: 1, unknown: 1 }
              })
              expect(report.assessment.reasons).toContain('JUDGE_STUDY_NONFORMAL_RESULT')
              const admission = await captureJudgeStudyAdmission(opened(), actor, {
                datasetVersionId: dataset.versionId,
                metricVersion: configuredMetric
              })
              expect(admission?.assessment.state).toBe('unconfigured')
              expect(() => admission!.assertCurrent()).not.toThrow()
              admissionCheck = () => admission!.assertCurrent()
              expect(fixture.requests).toHaveLength(sends)
            }
          }
        } catch (error) {
          failure = error
        } finally {
          completed()
          await hold
        }
      }
    })
    startJobs()
    const receipt = await confirmEvaluationWork(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7() })
    try {
      await done
      if (failure) throw failure
      expect(identity).toBeDefined()
      expect(terminal).toBeDefined()
      if (probeOnly || cloudDailyLimit) {
        expect(fixture.requests).toHaveLength(1)
        expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
        return
      }
      if (condition === 'generation_cost_limit' || cloudSendLimit) {
        expect(fixture.requests).toHaveLength(0)
        expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
        return
      }
      expect(fixture.requests).toHaveLength(withJudge ? 1 + judgeCalls : toolRound ? 2 : 1)
      expect(sourceEvidence).toHaveBeenCalled()
      expect(sourceEvidence.mock.calls[0][6]).toBe(cloudEmbedding ? undefined : testQuestion)
      const wire = JSON.stringify(withJudge ? fixture.requests.slice(0, 1) : fixture.requests)
      expect(wire).toMatch(/正式名称|exact names of organizations/u)
      expect(wire).toContain(original.toString().trim())
      expect(wire).toContain(previousQuestion)
      expect(wire).not.toMatch(/GOLD_ANSWER_MUST_NOT_ENTER_CHAT|RUBRIC_MUST_NOT_ENTER_CHAT|ACTIVE_B_MUST_NOT_REPLACE_FROZEN_A/)
      const tools = fixture.requests[0].body.tools as { function: { name: string } }[]
      expect(fixture.requests[0].body).not.toHaveProperty('response_format')
      expect(tools.every((tool) => ['knowledge_search', 'note_read', 'source_read', 'source_outline'].includes(tool.function.name))).toBe(
        true
      )
      const outcome = readEvaluationChatTerminal(terminal!),
        message = chatStorage(db).message(identity!.assistantMessageId)!
      expect(message.content).toBe('ENGINEERING_PROTOCOL_REPLY [1]')
      expect(JSON.parse(message.context!).evidenceDependencies.artifactRef).toBe(message.id)
      const evidence = readAnswerEvidence(db, vaultId, message.id)
      expect(evidence.ledger?.entries).toHaveLength(1)
      expect(evidence.attempts).toHaveLength(toolRound ? 2 : 1)
      expect(evidence.citations[0]).toMatchObject({ state: 'available' })
      expect(evidence.readingInspection?.inputs[0].versionId).toBe(selected.bundle.revision.id)
      expect(db.prepare('SELECT manifest_id,message_id,status FROM rag_runs WHERE id=?').get(outcome.traceRunId)).toEqual({
        manifest_id: selected.manifest.ref.id,
        message_id: message.id,
        status: 'partial'
      })
      expect(db.prepare('SELECT generation_reserved_calls FROM eval_runs WHERE job_id=?').get(receipt.jobId)).toEqual({
        generation_reserved_calls: cloudEmbedding ? 5 : toolRound ? 2 : 1
      })
      if (cloudEmbedding) {
        expect(fixture.embeddingRequests).toHaveLength(4)
        expect(fixture.embeddingRequests.map(({ text }) => text).join(' ')).not.toMatch(
          /GOLD_ANSWER_MUST_NOT_ENTER_CHAT|RUBRIC_MUST_NOT_ENTER_CHAT/
        )
        const paid = db.prepare('SELECT generation_reserved_usd FROM eval_runs WHERE job_id=?').pluck().get(receipt.jobId) as number
        expect(paid).toBeGreaterThan(2.1)
        expect(paid).toBeLessThan(3.1)
      }
      expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: withJudge || cloudScoringAtLimit ? 1 : 0 })
      if (withJudge) {
        if (judgeCalls) {
          const request = fixture.requests[1].body
          expect(request).not.toHaveProperty('tools')
          expect(request).not.toHaveProperty('tool_choice')
          expect(request.messages).toHaveLength(2)
          if (jsonMode) {
            expect(request.response_format).toEqual({ type: 'json_object' })
            expect(request.messages).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ role: 'system', content: expect.stringContaining('knowledge-answer-judge-v4') })
              ])
            )
            expect(request.thinking).toEqual({ type: 'disabled' })
            expect(request.messages).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ role: 'user', content: expect.stringContaining('"answerReading":{"basis":"accepted_transport"') })
              ])
            )
            const messages = request.messages as { role: string; content: string }[]
            const data = JSON.parse(messages[1].content.slice('<evaluation-data>'.length, -'</evaluation-data>'.length))
            expect(data.response.lines).toEqual([{ id: 1, text: message.content }])
            expect(data.response).not.toHaveProperty('content')
          } else expect(request).not.toHaveProperty('response_format')
          const judgeWire = JSON.stringify(request)
          expect(judgeWire).toContain('GOLD_ANSWER_MUST_NOT_ENTER_CHAT')
          expect(judgeWire).toContain('RUBRIC_MUST_NOT_ENTER_CHAT')
          expect(judgeWire).not.toContain('ACTIVE_B_MUST_NOT_REPLACE_FROZEN_A')
        }
        const stored = db.prepare('SELECT raw_judgment_payload_id FROM eval_scoring_attempts').get() as {
          raw_judgment_payload_id: string | null
        }
        expect(stored.raw_judgment_payload_id).not.toBeNull()
        expect(JSON.stringify(fixture.logs)).not.toContain('NEVER_LOG_THIS_PROVIDER_BODY')
      }
      expect(fixture.events).toContain('chat:done')
      chatStorage(db).updateMessage(message.id, { content: 'Edited actual answer' })
      expect(() => readEvaluationChatTerminal(terminal!)).toThrow('EVALUATION_CHAT_TERMINAL_CHANGED')
      const recordedHash = (
        db.prepare('SELECT answer_hash FROM eval_execution_attempts WHERE message_id=?').get(message.id) as {
          answer_hash: string
        }
      ).answer_hash
      expect(recordedHash).toBe(payloadHash(message.content))
      expect(recordedHash).not.toBe(payloadHash(chatStorage(db).message(message.id)!.content))
      if (studyId) {
        enforceJudgeCalibrationLifetime(db, vaultId)
        expect(db.prepare('SELECT availability,basis_payload_id FROM eval_judge_human_reviews WHERE study_id=?').all(studyId)).toEqual([
          { availability: 'restricted', basis_payload_id: null },
          { availability: 'restricted', basis_payload_id: null }
        ])
        const erased = await listJudgeHumanReviews(opened(), actor, {
          studyId,
          executionAttemptId: (db.prepare('SELECT id FROM eval_execution_attempts WHERE message_id=?').get(message.id) as { id: string })
            .id,
          pageSize: 20
        })
        expect(erased.items).toHaveLength(2)
        expect(erased.items.every((row) => row.availability === 'restricted' && row.value === null)).toBe(true)
        expect(JSON.stringify(erased)).not.toContain('independent engineering conclusion')
        expect(admissionCheck).not.toBeNull()
        expect(() => admissionCheck!()).toThrow('JUDGE_STUDY_CHANGED')
      }
    } finally {
      release()
    }
  },
  30000
)
