import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { hashQ0, Q0_CATEGORIES, summarizeQ0, type Q0Payload } from './ragQ0'
import { q0JudgePrompt } from './ragQ0Judge'

const fixture = vi.hoisted(() => ({ directory: '', requests: 0 }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    on() {},
    once() {}
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
// The real SQLite/access/input owners remain in the test. This is the first
// side-effect boundary: constructing a model request must never be reached.
vi.mock('../../src/main/services/ai/request', () => ({
  createModelRequest: () => {
    fixture.requests++
    throw new Error('Q0_JUDGE_REQUEST_SENTINEL_MUST_NOT_SEND')
  }
}))
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex'),
  vaultId = 'q0-judge-runtime',
  sourceId = 'q0-original',
  providerId = 'q0-provider',
  endpoint = 'https://api.deepseek.com',
  root = { vaultId, entityType: 'source' as const, entityId: sourceId }
let database: typeof import('../../src/main/db'), connection: Database.Database
let input: Awaited<ReturnType<typeof requestInput>>
let exitListeners: Set<(code: number) => void>
beforeEach(async () => {
  exitListeners = new Set(process.listeners('exit'))
  vi.resetModules()
  fixture.requests = 0
  fixture.directory = mkdtempSync(join(tmpdir(), 'rag-q0-judge-runtime-'))
  mkdirSync(join(fixture.directory, 'data'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'data'),
      vaults: [{ id: vaultId, name: 'Fixture', path: join(fixture.directory, 'data') }]
    })
  )
  database = await import('../../src/main/db')
  await database.openDatabase()
  connection = database.getSqlite()
  connection
    .prepare('INSERT INTO providers(id,kind,name,base_url,models,send_effort,enabled,created_at,updated_at) VALUES(?,?,?,?,?,1,1,1,1)')
    .run(providerId, 'deepseek', 'Fixture', endpoint, '["deepseek-flash"]')
  connection
    .prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('ai', JSON.stringify({ embedding: { mode: 'local' }, chat: { providerId, model: 'deepseek-flash' } }))
  input = await requestInput()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  database?.closeDatabase()
  for (const listener of process.listeners('exit')) if (!exitListeners.has(listener)) process.removeListener('exit', listener)
  rmSync(fixture.directory, { recursive: true, force: true })
})

async function requestInput() {
  const original = 'PRIVATE_ORIGINAL_FACT',
    originalHash = hash(original),
    originalPath = join(fixture.directory, 'original.txt'),
    referencePath = join(fixture.directory, 'reference.json'),
    reference = JSON.stringify({ body: original }),
    revisionId = uuidv7(),
    messageId = uuidv7(),
    conversationId = uuidv7()
  writeFileSync(originalPath, original)
  writeFileSync(referencePath, reference)
  connection
    .prepare(
      "INSERT INTO sources(id,title,kind,space,asset_id,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,'Original','file','library',?,0,1,1,1)"
    )
    .run(sourceId, originalHash)
  connection
    .prepare(
      "INSERT INTO representation_revisions(id,root_type,root_id,original_content_hash,origin,source_epoch,content_hash,author,reason,created_at,updated_at,availability) VALUES(?,'source',?,?,'machine',1,?,'engineering','ENGINEERING_FIXTURE',1,1,'available')"
    )
    .run(revisionId, sourceId, originalHash, hash('representation'))
  connection
    .prepare('INSERT INTO conversations(id,title,scope,incognito,created_at,updated_at) VALUES(?,\'Fixture\',\'{"type":"all"}\',0,1,1)')
    .run(conversationId)
  const { captureRootMetadataDependencies } = await import('../../src/main/services/ai/evidenceDependencies'),
    graph = captureRootMetadataDependencies({ connection, vaultId }, messageId, root, { title: 'Original' }, conversationId)
  connection
    .prepare(
      "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES(?,?,'user','What is the fact?','done',1,1)"
    )
    .run(uuidv7(), conversationId)
  connection
    .prepare(
      "INSERT INTO messages(id,conversation_id,role,content,citations,context,status,created_at,updated_at) VALUES(?,?,'assistant','PRIVATE_ANSWER_FACT','[]',?,'done',1,1)"
    )
    .run(messageId, conversationId, JSON.stringify({ evidenceDependencies: graph, readiness: [] }))
  const payload: Q0Payload = {
      schemaVersion: 1,
      version: 'runtime-test',
      categories: [...Q0_CATEGORIES],
      sources: [
        {
          id: 'S1',
          filename: 'original.txt',
          path: originalPath,
          sha256: originalHash,
          origin: 'controlled test original',
          referencePath,
          referenceSha256: hash(reference)
        }
      ],
      questions: Q0_CATEGORIES.flatMap((category) =>
        Array.from({ length: 5 }, (_, index) => ({
          id: `${category}-${index + 1}`,
          category,
          q: 'What is the fact?',
          ...(category === 'followup' ? { prev: 'Earlier question' } : {}),
          scopeSourceIds: [],
          goldAtoms: [
            {
              id: `${category}-${index + 1}-a`,
              sourceIds: ['S1'],
              quote: original,
              requiredFragments: [original],
              locators: [
                { sourceId: 'S1', rawPath: referencePath, rawSha256: hash(reference), field: 'body', start: 0, end: original.length }
              ]
            }
          ]
        }))
      )
    },
    dataset = JSON.stringify({ datasetHash: hashQ0(payload), payload }),
    datasetPath = join(fixture.directory, 'dataset.json')
  writeFileSync(datasetPath, dataset)
  const request = q0JudgePrompt(
      payload.questions[0],
      { content: 'PRIVATE_ANSWER_FACT', citations: [], readiness: [] },
      [
        {
          id: 'ref-1',
          sourceId: 'S1',
          text: original,
          coverage: 'full_body',
          start: 0,
          end: original.length,
          referenceSha256: hash(reference)
        }
      ],
      { S1: sourceId }
    ),
    runtimeBinding = {
      protocol: 'q0-live-source-judge-v1' as const,
      dataset: { path: datasetPath, sha256: hash(dataset), datasetHash: hashQ0(payload) },
      sources: { S1: { sourceId, revisionId } },
      answer: { conversationId, messageId }
    },
    serialized = JSON.stringify({ inputHash: request.inputHash, data: request.data, runtimeBinding }),
    inputPath = join(fixture.directory, 'judge-input.json')
  writeFileSync(inputPath, serialized)
  return {
    directory: fixture.directory,
    providerId,
    model: 'deepseek-flash' as const,
    inputPath,
    inputFileSha256: hash(serialized),
    inputHash: request.inputHash,
    runtimeBinding,
    questionId: payload.questions[0].id
  }
}

it('rejects an old unbound judge input before allocating a job or constructing any provider request', async () => {
  const { startQ0Judge, q0JudgeOwnerState } = await import('./ragQ0JudgeOwner'),
    legacy = { ...input, runtimeBinding: undefined },
    fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const before = connection.prepare('SELECT total_changes() n').get()
  await expect(startQ0Judge(legacy)).rejects.toThrow('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  expect(q0JudgeOwnerState()).toMatchObject({ activeJobId: null, completedJobs: 0 })
  expect(fixture.requests).toBe(0)
  expect(fetch).not.toHaveBeenCalled()
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('does not turn a valid source mapping or generation permission into cloud judge permission', async () => {
  const { createKnowledgeAccess, endpointIdentity } = await import('../../src/main/services/knowledgeHealth/access'),
    { startQ0Judge, q0JudgeOwnerState } = await import('./ragQ0JudgeOwner'),
    access = createKnowledgeAccess(connection, vaultId),
    sink = { type: 'cloud' as const, providerId, endpointIdentity: endpointIdentity(endpoint) },
    fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(access.authorize({ rootRef: root, purpose: 'generation', sink }).decision).toBe('allowed')
  expect(access.authorize({ rootRef: root, purpose: 'evaluation_judge', sink }).decision).toBe('denied')
  const before = connection.prepare('SELECT total_changes() n').get()
  await expect(startQ0Judge(input)).rejects.toThrow('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
  expect(q0JudgeOwnerState()).toMatchObject({ activeJobId: null, completedJobs: 0 })
  expect(fixture.requests).toBe(0)
  expect(fetch).not.toHaveBeenCalled()
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it.each(['missing source', 'foreign source', 'wrong revision', 'wrong original hash', 'unknown answer lineage'] as const)(
  'rejects %s without constructing a provider request',
  async (mutation) => {
    const { startQ0Judge, q0JudgeOwnerState } = await import('./ragQ0JudgeOwner'),
      candidate = structuredClone(input)
    if (mutation === 'missing source') candidate.runtimeBinding.sources = {} as typeof candidate.runtimeBinding.sources
    else if (mutation === 'foreign source') candidate.runtimeBinding.sources.S1.sourceId = 'other-source'
    else if (mutation === 'wrong revision') candidate.runtimeBinding.sources.S1.revisionId = uuidv7()
    else if (mutation === 'wrong original hash') {
      const dataset = JSON.parse(readFileSync(candidate.runtimeBinding.dataset.path, 'utf8'))
      dataset.payload.sources[0].sha256 = hash('different original')
      dataset.datasetHash = hashQ0(dataset.payload)
      const bytes = JSON.stringify(dataset)
      writeFileSync(candidate.runtimeBinding.dataset.path, bytes)
      candidate.runtimeBinding.dataset.sha256 = hash(bytes)
      candidate.runtimeBinding.dataset.datasetHash = dataset.datasetHash
    } else connection.prepare("UPDATE messages SET context='{}' WHERE id=?").run(candidate.runtimeBinding.answer.messageId)
    const frozen = JSON.parse(readFileSync(candidate.inputPath, 'utf8'))
    frozen.runtimeBinding = candidate.runtimeBinding
    const serialized = JSON.stringify(frozen)
    writeFileSync(candidate.inputPath, serialized)
    candidate.inputFileSha256 = hash(serialized)
    await expect(startQ0Judge(candidate)).rejects.toThrow('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
    expect(q0JudgeOwnerState()).toMatchObject({ activeJobId: null, completedJobs: 0 })
    expect(fixture.requests).toBe(0)
  }
)

it('keeps an unknown source ancestor blocked instead of treating an imported copy as an original', async () => {
  const { protectSourceEvidence } = await import('../../src/main/services/sourceEvidence'),
    { startQ0Judge, q0JudgeOwnerState } = await import('./ragQ0JudgeOwner')
  connection.transaction(() =>
    protectSourceEvidence(sourceId, {
      artifactRef: uuidv7(),
      dependencies: [],
      completeness: 'legacy_unknown',
      inputProtocol: 'input-lineage-v4'
    })
  )()
  const before = connection.prepare('SELECT total_changes() n').get()
  await expect(startQ0Judge(input)).rejects.toThrow('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  expect(q0JudgeOwnerState()).toMatchObject({ activeJobId: null, completedJobs: 0 })
  expect(fixture.requests).toBe(0)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it.each(['excluded', 'deleted'] as const)('does not reuse a former source grant after the source is %s', async (state) => {
  const { startQ0Judge, q0JudgeOwnerState } = await import('./ragQ0JudgeOwner')
  connection
    .prepare(state === 'excluded' ? 'UPDATE sources SET ai_excluded=1 WHERE id=?' : 'UPDATE sources SET deleted_at=2 WHERE id=?')
    .run(sourceId)
  await expect(startQ0Judge(input)).rejects.toThrow(
    state === 'excluded' ? 'Q0_JUDGE_RUNTIME_NOT_AUTHORIZED' : 'Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED'
  )
  expect(q0JudgeOwnerState()).toMatchObject({ activeJobId: null, completedJobs: 0 })
  expect(fixture.requests).toBe(0)
})

it('rejects a legacy bundle even when its file hash is correct and the caller names the new protocol', async () => {
  const { prepareQ0JudgeOwner } = await import('./ragQ0JudgeTransport'),
    bytes = 'module.exports = { startQ0Judge() { throw new Error("LEGACY_OWNER_MUST_NOT_RUN") } }',
    path = join(fixture.directory, 'legacy.cjs')
  writeFileSync(path, bytes)
  const app = { evaluate: async (fn: (_electron: unknown, data: unknown) => unknown, args: unknown) => fn({}, args) }
  await expect(
    prepareQ0JudgeOwner(app as unknown as import('@playwright/test').ElectronApplication, fixture.directory, {
      path,
      sha256: hash(bytes),
      runtimeProtocol: 'q0-live-source-judge-v1'
    })
  ).rejects.toThrow('Q0_JUDGE_RUNTIME_OWNER_REQUIRED')
  expect(fixture.requests).toBe(0)
})

it('keeps all 35 cloud-restricted judges blocked with null scores and no fabricated attempts', async () => {
  const owner = await import('./ragQ0JudgeOwner'),
    { judgeQ0Request } = await import('./ragQ0JudgeTransport'),
    dataset = JSON.parse(readFileSync(input.runtimeBinding.dataset.path, 'utf8')) as { payload: Q0Payload },
    frozen = JSON.parse(readFileSync(input.inputPath, 'utf8')),
    helper = join(fixture.directory, 'actual-owner-proxy.cjs'),
    handle = {
      directory: fixture.directory,
      helper,
      packageFile: join(process.cwd(), 'package.json'),
      runtimeProtocol: 'q0-live-source-judge-v1',
      app: { evaluate: async (fn: (_electron: unknown, input: unknown) => unknown, args: unknown) => fn({}, args) }
    } as unknown as import('./ragQ0JudgeTransport').Q0JudgeOwnerHandle,
    rows = []
  vi.stubGlobal('__q0RuntimeOwner', owner)
  writeFileSync(helper, 'module.exports = globalThis.__q0RuntimeOwner')
  for (const question of dataset.payload.questions) {
    const request = q0JudgePrompt(question, frozen.data.response, frozen.data.references, { S1: sourceId }),
      result = await judgeQ0Request(handle, { providerId, model: 'deepseek-flash' }, request, undefined, [], input.runtimeBinding)
    expect(result).toMatchObject({
      score: null,
      error: 'Q0_JUDGE_RUNTIME_NOT_AUTHORIZED',
      attempts: [],
      pendingOwner: null,
      blocked: { state: 'blocked', reasonCode: 'Q0_JUDGE_RUNTIME_NOT_AUTHORIZED' }
    })
    rows.push({ id: question.id, score: result.score, error: result.error })
  }
  expect(rows).toHaveLength(35)
  for (const category of Object.values(summarizeQ0(dataset.payload.questions, [], rows)))
    expect(category).toMatchObject({ expected: 5, answerMeasured: 0, answerAccuracy: null })
  expect(owner.q0JudgeOwnerState()).toMatchObject({ activeJobId: null, completedJobs: 0 })
  expect(fixture.requests).toBe(0)
})

it('prepares an exact local-only judge input from real original and stored answer owners without issuing permission or a request', async () => {
  const runtime = await import('./ragQ0JudgeRuntime'),
    prepare = (
      runtime as unknown as {
        prepareQ0JudgeInputSnapshot(
          connection: Database.Database,
          binding: unknown,
          questionId: string
        ): { request: { inputHash: string }; roots: unknown[] }
      }
    ).prepareQ0JudgeInputSnapshot,
    prepared = prepare(connection, input.runtimeBinding, input.questionId)
  expect(prepared.request.inputHash).toBe(input.inputHash)
  expect(prepared.roots).toEqual([root])
  expect(fixture.requests).toBe(0)
  const { startQ0Judge } = await import('./ragQ0JudgeOwner')
  await expect(startQ0Judge(input)).rejects.toThrow('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
})

it('refuses an incognito answer before preparing a persistent judge plan input', async () => {
  connection.prepare('UPDATE conversations SET incognito=1 WHERE id=?').run(input.runtimeBinding.answer.conversationId)
  const { prepareQ0JudgeInputSnapshot } = await import('./ragQ0JudgeRuntime')
  expect(() => prepareQ0JudgeInputSnapshot(connection, input.runtimeBinding, input.questionId)).toThrow('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
  expect(fixture.requests).toBe(0)
})

it('keeps prepared parsing private and frozen while rechecking the actual local message owner', async () => {
  const { prepareQ0JudgeInputSnapshot, assertQ0JudgeInputSnapshotBindings } = await import('./ragQ0JudgeRuntime'),
    prepared = prepareQ0JudgeInputSnapshot(connection, input.runtimeBinding, input.questionId)
  expect(() => assertQ0JudgeInputSnapshotBindings(connection, prepared)).not.toThrow()
  expect(() => assertQ0JudgeInputSnapshotBindings(connection, structuredClone(prepared))).toThrow('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  expect(() => {
    prepared.request.data.question.id = 'substituted'
  }).toThrow()
  connection.prepare('UPDATE messages SET content=? WHERE id=?').run('changed local answer', input.runtimeBinding.answer.messageId)
  expect(() => assertQ0JudgeInputSnapshotBindings(connection, prepared)).toThrow('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  expect(fixture.requests).toBe(0)
})
