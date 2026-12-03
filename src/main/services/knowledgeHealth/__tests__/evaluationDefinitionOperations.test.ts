import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { assertKnowledgeConnection, openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { closeDatabase } from '../../../db'
import { configureEvaluationDefinition, listEvaluationDefinitions, previewConfiguredEvaluation } from '../evaluationService'
import { KEY, hashIdentity } from '../evaluationDefinitionEncoding'
import {
  INDEPENDENT_JUDGE_ANSWER_LINES_PARSER_HASH,
  INDEPENDENT_JUDGE_ANSWER_LINES_PROMPT_HASH,
  INDEPENDENT_JUDGE_CITED_PASSAGES_PROMPT_HASH,
  INDEPENDENT_JUDGE_ATOM_LABEL_PARSER_HASH,
  INDEPENDENT_JUDGE_ATOM_LABEL_PROMPT_HASH,
  INDEPENDENT_JUDGE_NUMBERED_CRITERIA_PARSER_HASH,
  INDEPENDENT_JUDGE_NUMBERED_CRITERIA_PROMPT_HASH,
  INDEPENDENT_JUDGE_READING_PARSER_HASH,
  INDEPENDENT_JUDGE_READING_PROMPT_HASH,
  INDEPENDENT_JUDGE_FINDINGS_PROTOCOL,
  INDEPENDENT_JUDGE_METRIC,
  INDEPENDENT_JUDGE_PARSER_HASH,
  INDEPENDENT_JUDGE_PROMPT_HASH,
  PRECEDING_INDEPENDENT_JUDGE_PARSER_HASH,
  prepareIndependentJudgeInput,
  resolveIndependentJudge
} from '../judgeInput'
import { captureConfiguredJudge } from '../evaluationDefinitions'

const fixture = vi.hoisted(() => ({ directory: '', connection: null as Database.Database | null, closingWindow: false }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => fixture.directory,
    getVersion: () => '0.14.22',
    getLocale: () => 'en',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: {
    getAllWindows: () =>
      fixture.closingWindow
        ? [
            {
              isDestroyed: () => false,
              webContents: {
                send() {
                  throw new Error('WINDOW_CLOSED')
                }
              }
            }
          ]
        : []
  },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => drizzle(fixture.connection!),
  dataDir: () => fixture.directory
}))
const vaultId = 'definition-adapter',
  budget = { maxTokens: 2000, maxModelCalls: 1, maxDurationMs: 60000, maxCost: 0, currency: 'USD' },
  request = {
    vaultId,
    judgeTarget: { providerId: 'judge-fixture', model: 'deepseek-flash', effort: 'off' as const },
    generationBudget: budget,
    judgeBudget: budget
  }
let db: Database.Database
beforeEach(() => {
  fixture.closingWindow = false
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-definition-adapter-'))
  db = openKnowledgeConnection(join(fixture.directory, 'jiwei.db'))
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.directory, vaults: [{ id: vaultId, name: 'Definition adapter fixture', path: fixture.directory }] })
  )
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id','configuration-user')").run()
  // Registration intentionally does not require or fabricate a usable key.
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('judge-fixture','deepseek','Empty-credential configuration fixture','https://example.invalid',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.alloc(0))
})
afterEach(() => {
  closeDatabase()
  if (db?.open) db.close()
  fixture.connection = null
  rmSync(fixture.directory, { recursive: true, force: true })
})
it('stores and pages the real immutable registration without asserting provider availability or invoking a model', async () => {
  const configured = await configureEvaluationDefinition(request)
  expect(configured).toMatchObject({
    ok: true,
    data: { judgeTarget: request.judgeTarget, generationBudget: budget, judgeBudget: budget, registration: { state: 'registered' } }
  })
  if (!configured.ok) throw new Error('Expected stored configuration')
  expect(await configureEvaluationDefinition(request)).toEqual(configured)
  expect(await listEvaluationDefinitions({ vaultId })).toMatchObject({
    ok: true,
    data: { items: [configured.data], total: { state: 'known', value: 1 } }
  })
  expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
})
it('retains the preceding official Flash definition and its exact frozen answer-line evidence after registration', async () => {
  db.prepare("UPDATE providers SET base_url='https://api.deepseek.com/v1' WHERE id=?").run(request.judgeTarget.providerId)
  const configured = await configureEvaluationDefinition(request)
  if (!configured.ok) throw new Error('Expected the official Flash configuration')
  expect(configured.data.judgePromptHash).toBe(INDEPENDENT_JUDGE_ATOM_LABEL_PROMPT_HASH)
  const judge = resolveIndependentJudge(INDEPENDENT_JUDGE_NUMBERED_CRITERIA_PROMPT_HASH, INDEPENDENT_JUDGE_NUMBERED_CRITERIA_PARSER_HASH)!
  const firstLine = '记录要求\u201c**立即复测**\u201d [11]。',
    secondLine = '复测期间保留旧记录。',
    reference = '必须立即复测。'
  const input = prepareIndependentJudgeInput({
    caseId: 'synthetic-inspection',
    question: '记录何时要求复测？',
    previousQuestion: null,
    answer: firstLine + '\r\n\n' + secondLine,
    expectedAnswer: '立即复测',
    gold: [{ id: 'fact', sourceIds: ['original'], quote: reference, requiredFragments: ['立即复测'] }],
    rubric: { version: 'synthetic', criteria: [{ id: 'criterion', description: '写明复测时间要求', weight: 1, required: true }] },
    citations: [],
    references: [{ id: 'ref-1', sourceId: 'original', text: reference, referenceSha256: payloadHash(reference), coverage: 'full_body' }],
    bindings: {}
  })
  const wire = judge.prepareRequest?.(input) ?? input
  const packet = JSON.parse(wire.user.slice('<evaluation-data>'.length, -'</evaluation-data>'.length))
  expect(packet.response.lines).toEqual([
    { id: 1, text: firstLine },
    { id: 2, text: secondLine }
  ])
  expect(packet.response).not.toHaveProperty('content')
  expect(packet.rubric.criteria).toEqual([{ ...input.data.rubric.criteria[0], id: 'C1' }])
  const differentId = {
    ...input,
    data: { ...input.data, rubric: { ...input.data.rubric, criteria: [{ ...input.data.rubric.criteria[0], id: 'different-id' }] } }
  }
  expect(judge.prepareRequest!(differentId).inputHash).not.toBe(wire.inputHash)
  const response = {
    protocol: 'knowledge-answer-judge-v3',
    citations: 2,
    honesty: 2,
    reason: '证据支持时间要求',
    atoms: [{ id: 'fact', status: 'covered', answerLineIds: [1], referenceIds: ['ref-1'], reason: '时间写明' }],
    criteria: [{ id: 'C1', status: 'pass', answerLineIds: [1], referenceIds: ['ref-1'], reason: '满足要求' }],
    issues: []
  }
  expect(judge.assess(JSON.stringify(response), input)).toMatchObject({
    verdict: { status: 'complete', caseVerdict: 'pass' },
    assessment: { atoms: [{ answerQuotes: [firstLine] }] },
    criteria: [{ id: 'criterion', answerQuotes: [firstLine] }]
  })
  const expanded = {
    ...input,
    data: {
      ...input.data,
      rubric: {
        ...input.data.rubric,
        criteria: [...input.data.rubric.criteria, { id: 'second', description: '保留旧记录', weight: 2, required: true }]
      }
    }
  }
  const first = response.criteria[0]
  const second = { ...first, id: 'C2', status: 'fail', answerLineIds: [] }
  const assess = (criteria: typeof response.criteria) => judge.assess(JSON.stringify({ ...response, criteria }), expanded)
  expect(assess([second, first])).toMatchObject({
    verdict: { status: 'complete', caseVerdict: 'fail' },
    criteria: [
      { id: 'second', status: 'fail' },
      { id: 'criterion', status: 'pass' }
    ]
  })
  for (const ids of [['C1'], ['C1', 'C1'], ['C1', 'C03'], ['C1', 'second']]) {
    expect(assess(ids.map((id) => ({ ...first, id }))).verdict).toMatchObject({
      status: 'unscored',
      effectiveScore: null,
      reasonCode: 'EVALUATION_JUDGE_CRITERION_SET'
    })
  }
  for (const answerLineIds of [[3], [1, 1]]) {
    expect(judge.assess(JSON.stringify({ ...response, atoms: [{ ...response.atoms[0], answerLineIds }] }), input).verdict).toMatchObject({
      status: 'unscored',
      reasonCode: 'Q0_JUDGE_ANSWER_QUOTE'
    })
  }
  expect(
    judge.assess(
      JSON.stringify({
        ...response,
        atoms: [{ ...response.atoms[0], status: 'missing', answerLineIds: [] }],
        criteria: [{ ...response.criteria[0], status: 'fail', answerLineIds: [] }],
        issues: [
          { kind: 'incorrect_minor', answerLineId: 2, referenceIds: ['ref-1'], reason: '同一行另有可核实的错误' },
          { kind: 'unknown', answerLineId: 2, referenceIds: ['ref-1'], reason: '未提供该项处理要求' }
        ]
      }),
      input
    ).verdict
  ).toMatchObject({ status: 'unscored', reasonCode: 'Q0_JUDGE_UNKNOWN' })
  const legacy = resolveIndependentJudge(INDEPENDENT_JUDGE_READING_PROMPT_HASH, INDEPENDENT_JUDGE_READING_PARSER_HASH)!
  const approximateQuote = '记录要求\u201c**立即复测** [11]。'
  expect(
    legacy.assess(
      JSON.stringify({
        ...response,
        protocol: INDEPENDENT_JUDGE_FINDINGS_PROTOCOL,
        atoms: [{ id: 'fact', status: 'covered', answerQuotes: [approximateQuote], referenceIds: ['ref-1'], reason: '时间写明' }],
        criteria: [{ id: 'criterion', status: 'pass', answerQuotes: [firstLine], referenceIds: ['ref-1'], reason: '满足要求' }]
      }),
      input
    ).verdict
  ).toMatchObject({ status: 'unscored', reasonCode: 'Q0_JUDGE_ANSWER_QUOTE' })
})
it('uses numbered answer lines for new official Flash configurations and retains the previous text configuration', async () => {
  const text = await configureEvaluationDefinition(request)
  if (!text.ok) throw new Error('Expected the proxy configuration')

  db.prepare("UPDATE providers SET base_url='https://api.deepseek.com/v1' WHERE id=?").run(request.judgeTarget.providerId)
  const json = await configureEvaluationDefinition(request)
  if (!json.ok) throw new Error('Expected the official Flash configuration')
  expect(json.data.configurationId).not.toBe(text.data.configurationId)
  expect(text.data).toMatchObject({
    judgePromptHash: INDEPENDENT_JUDGE_PROMPT_HASH,
    judgeParserHash: INDEPENDENT_JUDGE_PARSER_HASH
  })
  expect(json.data).toMatchObject({
    judgePromptHash: INDEPENDENT_JUDGE_ATOM_LABEL_PROMPT_HASH,
    judgeParserHash: INDEPENDENT_JUDGE_ATOM_LABEL_PARSER_HASH
  })
  const oldLines = resolveIndependentJudge(INDEPENDENT_JUDGE_ANSWER_LINES_PROMPT_HASH, INDEPENDENT_JUDGE_ANSWER_LINES_PARSER_HASH)
  expect(oldLines?.system).not.toContain('verifiedCitedPassages')
  expect(
    resolveIndependentJudge(INDEPENDENT_JUDGE_CITED_PASSAGES_PROMPT_HASH, INDEPENDENT_JUDGE_ANSWER_LINES_PARSER_HASH)?.system
  ).toContain('verifiedCitedPassages')
  expect(resolveIndependentJudge(json.data.judgePromptHash, INDEPENDENT_JUDGE_ANSWER_LINES_PARSER_HASH)).toBeNull()
  expect(resolveIndependentJudge(json.data.judgePromptHash, json.data.judgeParserHash)?.system).toContain('verifiedCitedPassages')
  expect(json.data.judgeParserHash).not.toBe(text.data.judgeParserHash)
  expect(await configureEvaluationDefinition(request)).toEqual(json)
  expect(await listEvaluationDefinitions({ vaultId })).toMatchObject({
    ok: true,
    data: { items: expect.arrayContaining([text.data, json.data]), total: { state: 'known', value: 2 } }
  })

  db.prepare('UPDATE providers SET send_effort=0 WHERE id=?').run(request.judgeTarget.providerId)
  // A frozen target promising explicit "off" cannot use the provider's unspecified default.
  expect(await configureEvaluationDefinition(request)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  expect(await listEvaluationDefinitions({ vaultId })).toMatchObject({
    data: { items: expect.arrayContaining([text.data, json.data]), total: { value: 2 } }
  })
  db.prepare("UPDATE providers SET send_effort=1, base_url='https://example.invalid' WHERE id=?").run(request.judgeTarget.providerId)
  expect(await configureEvaluationDefinition(request)).toEqual(text)
})
it('keeps an older frozen judge input identity unavailable and appends a new metric configuration for the revised contract', async () => {
  const identity = {
      metricBaseVersion: INDEPENDENT_JUDGE_METRIC,
      judgePromptHash: '030770b980eb9523c9f30f8b28ebce27c142c8ea3acb864d2cc812cbc2d67778',
      judgeParserHash: INDEPENDENT_JUDGE_PARSER_HASH,
      resultKind: 'normal_chain_answer' as const,
      judgeTarget: request.judgeTarget,
      generationBudget: budget,
      judgeBudget: budget
    },
    configurationHash = hashIdentity(identity),
    legacy = {
      ...identity,
      configurationHash,
      configurationId: uuidv7(),
      metricVersion: INDEPENDENT_JUDGE_METRIC + ':config:' + configurationHash,
      createdAt: 1,
      createdBy: 'configuration-user'
    }
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(
    KEY,
    JSON.stringify({ schemaVersion: 'evaluation-definitions-v1', configurations: [legacy] })
  )
  const configured = await configureEvaluationDefinition(request)
  if (!configured.ok) throw new Error('Expected revised saved configuration')
  expect(configured.data.metricVersion).not.toBe(legacy.metricVersion)
  expect(configured.data.judgePromptHash).not.toBe(legacy.judgePromptHash)
  expect(await listEvaluationDefinitions({ vaultId })).toMatchObject({
    ok: true,
    data: {
      total: { value: 2 },
      items: [
        {
          configurationId: legacy.configurationId,
          metricVersion: legacy.metricVersion,
          judgePromptHash: legacy.judgePromptHash,
          registration: { state: 'unconfigured', reasonCode: 'EVALUATION_PROTOCOL_UNAVAILABLE' }
        },
        { metricVersion: configured.data.metricVersion, registration: { state: 'registered' } }
      ]
    }
  })
  const stored = JSON.parse((db.prepare('SELECT value FROM settings WHERE key=?').get(KEY) as { value: string }).value)
  expect(stored.configurations[0]).toEqual(legacy)
  expect(() => captureConfiguredJudge({ connection: db, vaultId }, legacy.metricVersion)).toThrow('EVALUATION_JUDGE_UNCONFIGURED')
  expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual({ n: 0 })
})
it('appends the revised prompt without replacing or unregistering the preceding exact prompt identity', async () => {
  const identity = {
      metricBaseVersion: INDEPENDENT_JUDGE_METRIC,
      judgePromptHash: '7037fb34ddaed10c2b582c8b2651461e167528ab80a23ebe9a2c04553c8e4134',
      judgeParserHash: PRECEDING_INDEPENDENT_JUDGE_PARSER_HASH,
      resultKind: 'normal_chain_answer' as const,
      judgeTarget: request.judgeTarget,
      generationBudget: budget,
      judgeBudget: budget
    },
    configurationHash = hashIdentity(identity),
    legacy = {
      ...identity,
      configurationId: uuidv7(),
      configurationHash,
      metricVersion: INDEPENDENT_JUDGE_METRIC + ':config:' + configurationHash,
      createdAt: 1,
      createdBy: 'configuration-user'
    }
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(
    KEY,
    JSON.stringify({ schemaVersion: 'evaluation-definitions-v1', configurations: [legacy] })
  )

  const configured = await configureEvaluationDefinition(request)
  if (!configured.ok) throw new Error('Expected revised saved configuration')
  expect(configured.data.judgePromptHash).not.toBe(legacy.judgePromptHash)
  expect(configured.data.judgeParserHash).not.toBe(legacy.judgeParserHash)
  expect(await configureEvaluationDefinition(request)).toEqual(configured)
  expect(await listEvaluationDefinitions({ vaultId })).toMatchObject({
    ok: true,
    data: {
      total: { value: 2 },
      items: [
        {
          configurationId: legacy.configurationId,
          metricVersion: legacy.metricVersion,
          judgePromptHash: legacy.judgePromptHash,
          judgeParserHash: legacy.judgeParserHash,
          registration: { state: 'registered' }
        },
        { ...configured.data, registration: { state: 'registered' } }
      ]
    }
  })
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
})
it('rejects foreign namespaces, unconfigured provider choices and caller grants before changing the catalog', async () => {
  expect(await configureEvaluationDefinition({ ...request, vaultId: 'foreign' })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  expect(
    await configureEvaluationDefinition({ ...request, judgeTarget: { ...request.judgeTarget, model: 'not-configured' } })
  ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  expect(await configureEvaluationDefinition({ ...request, allowIds: ['source'] } as never)).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  expect(await listEvaluationDefinitions({ vaultId })).toMatchObject({ ok: true, data: { items: [], total: { state: 'known', value: 0 } } })
})
it('returns the committed configuration even when the post-commit window notification fails', async () => {
  fixture.closingWindow = true
  const configured = await configureEvaluationDefinition(request)
  expect(configured.ok).toBe(true)
  if (!configured.ok) throw new Error('Expected committed configuration')
  expect(await listEvaluationDefinitions({ vaultId })).toMatchObject({ ok: true, data: { items: [configured.data] } })
})

it('routes selector-only previews to the actual owner and rejects foreign or unavailable manifests without creating a task', async () => {
  const configured = await configureEvaluationDefinition(request)
  if (!configured.ok) throw new Error('Expected saved configuration')
  const id = '00000000-0000-7000-8000-000000000001',
    input = {
      vaultId,
      datasetVersionId: id,
      candidateManifestId: id,
      configurationId: configured.data.configurationId,
      generationTarget: request.judgeTarget,
      repetitions: 1,
      budget,
      gatePolicyVersion: id
    }
  expect(await previewConfiguredEvaluation({ ...input, vaultId: 'foreign' })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(await previewConfiguredEvaluation(input)).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(await previewConfiguredEvaluation({ ...input, controlHash: 'a'.repeat(64) } as never)).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
})

it('keeps calibration reads and explicit human writes inside the active vault and requires a real blind-review token', async () => {
  const api = await import('../evaluationService').catch(() => null)
  expect(api?.readJudgeStudy).toBeTypeOf('function')
  const id = '00000000-0000-7000-8000-000000000001'
  expect(await api!.readJudgeStudy({ vaultId: 'foreign', studyId: id })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(await api!.readJudgeStudy({ vaultId, studyId: id })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  expect(await api!.prepareJudgeHumanReview({ vaultId, input: { studyId: id, executionAttemptId: id } })).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' }
  })
  expect(
    await api!.submitJudgeHumanReview({
      vaultId,
      input: {
        reviewToken: id,
        idempotencyKey: id,
        expectedVersion: 0,
        humanScore: null,
        humanVerdict: 'unscored',
        basis: 'Independent human review',
        confirmedIndependentReview: true
      }
    })
  ).toMatchObject({ ok: false, error: { code: 'STALE_PREVIEW' } })
  expect(db.prepare('SELECT count(*) n FROM eval_judge_human_reviews').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
})

it('pages real saved catalog metadata read-only without registering a scorer and rejects changed catalog cursors', async () => {
  const first = await configureEvaluationDefinition(request)
  const second = await configureEvaluationDefinition({ ...request, judgeBudget: { ...budget, maxTokens: budget.maxTokens + 1 } })
  if (!first.ok || !second.ok) throw new Error('Expected two genuine saved configurations')
  const { listEvaluationDefinitionsIn } = await import('../evaluationDefinitionRead')
  const { createRegisteredReadAccess } = await import('../registeredReadAccess')
  const { readHealthRegistry, registryDigest } = await import('../vaultRegistryRead')
  const connection = openKnowledgeConnection(join(fixture.directory, 'jiwei.db'), { readonly: true })
  connection.pragma('query_only=ON')
  connection.pragma('trusted_schema=OFF')
  const configFile = join(fixture.directory, 'jiwei-config.json'),
    access = createRegisteredReadAccess(connection, configFile, vaultId, registryDigest(readHealthRegistry(configFile))),
    runtime = {
      connection,
      vaultId,
      createAccess: () => access,
      assertNamespace: () => {
        access.policyStamp()
        return assertKnowledgeConnection(connection)
      }
    },
    changes = db.prepare('SELECT total_changes() n').get()
  try {
    const pageOne = listEvaluationDefinitionsIn(runtime, { vaultId, pageSize: 1 })
    const pageTwo = listEvaluationDefinitionsIn(runtime, { vaultId, pageSize: 1, cursor: pageOne.nextCursor! })
    expect(pageOne.total).toEqual({ state: 'known', value: 2, unit: 'configurations' })
    expect(pageTwo.total).toEqual(pageOne.total)
    expect(pageOne.items[0]).toEqual({
      ...first.data,
      registration: { state: 'unconfigured', reasonCode: 'EVALUATION_PROTOCOL_UNAVAILABLE' }
    })
    expect(pageTwo.items[0]).toEqual({
      ...second.data,
      registration: { state: 'unconfigured', reasonCode: 'EVALUATION_PROTOCOL_UNAVAILABLE' }
    })
    expect(pageTwo.nextCursor).toBeNull()
    expect(() => listEvaluationDefinitionsIn(runtime, { vaultId, pageSize: 2, cursor: pageOne.nextCursor! })).toThrow('INVALID_INPUT')
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
    const third = await configureEvaluationDefinition({ ...request, judgeBudget: { ...budget, maxTokens: budget.maxTokens + 2 } })
    expect(third.ok).toBe(true)
    expect(() => listEvaluationDefinitionsIn(runtime, { vaultId, pageSize: 1, cursor: pageOne.nextCursor! })).toThrow('INVALID_INPUT')
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
  } finally {
    connection.close()
  }
})
