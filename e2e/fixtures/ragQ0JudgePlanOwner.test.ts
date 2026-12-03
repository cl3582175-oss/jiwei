import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { collectionFixture } from './ragQ0JudgePlanFixture'
import { hashQ0 } from './ragQ0'

const fixture = vi.hoisted(() => ({
  directory: '',
  fetches: 0,
  decrypts: 0,
  dialogs: 0,
  nativeResponse: 1,
  transport: undefined as undefined | ((...args: Parameters<typeof fetch>) => Promise<Response>),
  appEvents: new Map<string, Set<() => void>>(),
  windowEvents: new Map<string, Set<() => void>>()
}))
const event = (map: Map<string, Set<() => void>>, name: string) => {
  for (const callback of map.get(name) ?? []) callback()
}
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    on() {},
    once(name: string, callback: () => void) {
      const set = fixture.appEvents.get(name) ?? new Set()
      set.add(callback)
      fixture.appEvents.set(name, set)
    },
    removeListener(name: string, callback: () => void) {
      fixture.appEvents.get(name)?.delete(callback)
    }
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: { send() {} },
        once(name: string, callback: () => void) {
          const set = fixture.windowEvents.get(name) ?? new Set()
          set.add(callback)
          fixture.windowEvents.set(name, set)
        },
        removeListener(name: string, callback: () => void) {
          fixture.windowEvents.get(name)?.delete(callback)
        }
      }
    ]
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    decryptString: () => {
      fixture.decrypts++
      return 'controlled-test-only-key'
    }
  },
  dialog: {
    showMessageBox: async () => {
      fixture.dialogs++
      return { response: fixture.nativeResponse }
    }
  },
  net: {
    fetch: (...args: Parameters<typeof fetch>) => {
      fixture.fetches++
      if (fixture.transport) return fixture.transport(...args)
      throw new Error('NO_MODEL_HTTP_IN_PLAN')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
const vaultId = 'q0-main-plan',
  providerId = 'q0-plan-provider',
  costTestName = 'reuses only immutable parsed inputs while proving a genuine 35-case owner before a controlled SDK physical send',
  sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
let database: typeof import('../../src/main/db'),
  connection: Database.Database,
  collection: ReturnType<typeof collectionFixture>,
  ownerFile: { path: string; sha256: string },
  exitListeners: Set<(code: number) => void>
beforeEach(async ({ task }) => {
  exitListeners = new Set(process.listeners('exit'))
  vi.resetModules()
  fixture.fetches = 0
  fixture.decrypts = 0
  fixture.dialogs = 0
  fixture.nativeResponse = 1
  fixture.transport = undefined
  fixture.appEvents.clear()
  fixture.windowEvents.clear()
  fixture.directory = mkdtempSync(join(tmpdir(), 'q0-main-plan-'))
  mkdirSync(join(fixture.directory, 'data'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'data'),
      vaults: [{ id: vaultId, name: 'Fixture', path: join(fixture.directory, 'data') }]
    })
  )
  collection = collectionFixture(fixture.directory, task.name === costTestName ? 3 : 1)
  database = await import('../../src/main/db')
  await database.openDatabase()
  connection = database.getSqlite()
  connection
    .prepare(
      'INSERT INTO providers(id,kind,name,base_url,models,send_effort,enabled,api_key_enc,created_at,updated_at) VALUES(?,?,?,?,?,1,1,?,1,1)'
    )
    .run(
      providerId,
      'deepseek',
      'Controlled test provider',
      'https://api.deepseek.com',
      '["deepseek-flash"]',
      Buffer.from('fake-key-ciphertext')
    )
  for (const source of collection.payload.sources) {
    const sourceId = collection.raw.bindings[source.id],
      root = collection.raw.frozenIndex.state.roots.find((root) => root.id === sourceId)!
    connection
      .prepare(
        "INSERT INTO sources(id,title,kind,space,asset_id,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,'Original','file','library',?,0,1,1,1)"
      )
      .run(sourceId, source.sha256)
    connection
      .prepare(
        "INSERT INTO representation_revisions(id,root_type,root_id,original_content_hash,origin,source_epoch,content_hash,author,reason,created_at,updated_at,availability) VALUES(?,'source',?,?,'machine',1,?,'engineering','ENGINEERING_FIXTURE',1,1,'available')"
      )
      .run(root.revisionId, sourceId, source.sha256, sha(`representation-${sourceId}`))
  }
  const { captureRootMetadataDependencies } = await import('../../src/main/services/ai/evidenceDependencies')
  for (const question of collection.payload.questions) {
    const row = collection.raw.answers.find((row) => row.id === question.id)!,
      conversationId = row.response.conversationId,
      root = { vaultId, entityType: 'source' as const, entityId: 'actual-source' }
    connection
      .prepare('INSERT INTO conversations(id,title,scope,incognito,created_at,updated_at) VALUES(?,\'Fixture\',\'{"type":"all"}\',0,1,1)')
      .run(conversationId)
    const putUser = (text: string) =>
        connection
          .prepare("INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES(?,?,'user',?,'done',1,1)")
          .run(uuidv7(), conversationId, text),
      putAssistant = (id: string, content: string) => {
        const graph = captureRootMetadataDependencies({ connection, vaultId }, id, root, { title: 'Original' }, conversationId)
        connection
          .prepare(
            "INSERT INTO messages(id,conversation_id,role,content,citations,context,status,provider_id,model,created_at,updated_at) VALUES(?,?,'assistant',?,'[]',?,'done',?,'deepseek-flash',1,1)"
          )
          .run(id, conversationId, content, JSON.stringify({ evidenceDependencies: graph, readiness: [] }), providerId)
      }
    if (question.prev) {
      putUser(question.prev)
      putAssistant(row.previousResponse!.message.id, row.previousResponse!.message.content)
    }
    putUser(question.q)
    putAssistant(row.response.message.id, row.response.message.content)
  }
  // Read-only index metadata is observed from the same registered SQLite owner.
  const manifestId = uuidv7(),
    manifest = collection.raw.frozenIndex.state
  const lexicalBinding = { state: 'unavailable' },
    vectorBinding = { state: 'vector_unavailable', reasonCode: 'ENGINEERING_FIXTURE' }
  manifest.memberHash = sha(
    JSON.stringify({
      lexicalBinding,
      vectorBinding,
      roots: manifest.roots.map((root) => ({ rootType: root.type, rootId: root.id, revisionId: root.revisionId })),
      projections: [],
      lexical: []
    })
  )
  connection
    .prepare(
      "INSERT INTO index_manifests(id,member_hash,lexical_binding,vector_binding,strategy_hash,purpose,state,created_at) VALUES(?,?,?,?,?,'ingest','building',1)"
    )
    .run(manifestId, manifest.memberHash, JSON.stringify(lexicalBinding), JSON.stringify(vectorBinding), sha('strategy'))
  for (const root of manifest.roots)
    connection
      .prepare("INSERT INTO index_manifest_entries(id,manifest_id,root_type,root_id,revision_id,created_at) VALUES(?,?,'source',?,?,1)")
      .run(uuidv7(), manifestId, root.id, root.revisionId)
  for (const state of ['candidate_ready', 'active'])
    connection.prepare('UPDATE index_manifests SET state=? WHERE id=?').run(state, manifestId)
  connection.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,1)").run(manifestId)
  manifest.manifestId = manifestId
  const { assertQ0FrozenIndex } = await import('./ragQ0')
  collection.raw.frozenIndex.fingerprint = collection.manifest.indexFingerprint = assertQ0FrozenIndex(manifest, collection.raw.bindings)
  writeFileSync(collection.manifest.indexSnapshot.path, JSON.stringify({ state: manifest }))
  collection.manifest.indexSnapshot.sha256 = sha(readFileSync(collection.manifest.indexSnapshot.path))
  collection.raw.frozenIndex.snapshot = collection.manifest.indexSnapshot
  collection.rewriteRaw()
  const path = join(fixture.directory, 'owner.cjs')
  writeFileSync(path, 'controlled actual test owner bytes')
  ownerFile = { path, sha256: sha(readFileSync(path)) }
})
afterEach(() => {
  vi.restoreAllMocks()
  database?.closeDatabase()
  for (const listener of process.listeners('exit')) if (!exitListeners.has(listener)) process.removeListener('exit', listener)
  rmSync(fixture.directory, { recursive: true, force: true })
})
const prepareInput = () => ({
  directory: fixture.directory,
  collection: collection.ref,
  ownerFile,
  providerId,
  planPath: join(fixture.directory, 'judge-plan.json'),
  signal: new AbortController().signal,
  expiresAt: Date.now() + 60_000
})

it('creates a genuine Main-only 35-case plan from real stored messages and production request previews without model HTTP', async () => {
  const { prepareQ0JudgeRunOwner, verifyQ0JudgeRunOwner } = await import('./ragQ0JudgePlanOwner'),
    prepared = await prepareQ0JudgeRunOwner(prepareInput()),
    snapshot = verifyQ0JudgeRunOwner(prepared.owner),
    { assertPreparedContextPlan } = await import('../../src/main/services/ai/contextPlan')
  expect(snapshot.cases).toHaveLength(35)
  for (const item of snapshot.cases) expect(() => assertPreparedContextPlan(item.plan)).not.toThrow()
  expect(() => JSON.stringify(prepared.owner)).toThrow('Q0_JUDGE_MAIN_OWNER_NOT_SERIALIZABLE')
  expect(() => verifyQ0JudgeRunOwner(JSON.parse(JSON.stringify(prepared.metadata)))).toThrow('Q0_JUDGE_MAIN_OWNER_REQUIRED')
  expect(fixture.fetches).toBe(0)
  expect(fixture.decrypts).toBeGreaterThan(0)
})

it('rechecks actual stored answers even when all collection files still match', async () => {
  const { prepareQ0JudgeRunOwner, verifyQ0JudgeRunOwner } = await import('./ragQ0JudgePlanOwner'),
    prepared = await prepareQ0JudgeRunOwner(prepareInput())
  connection.prepare('UPDATE messages SET content=? WHERE id=?').run('changed real answer', collection.manifest.cases[0].messageId)
  expect(() => verifyQ0JudgeRunOwner(prepared.owner)).toThrow('Q0_JUDGE_MAIN_RUN_CHANGED')
  expect(fixture.fetches).toBe(0)
})

it('rechecks every current binding without reconstructing a prepared run corpus', async () => {
  const owner = await import('./ragQ0JudgePlanOwner'),
    prepared = await owner.prepareQ0JudgeRunOwner(prepareInput()),
    references = await import('./ragQ0JudgeReferences'),
    corpus = vi.spyOn(references, 'readQ0JudgeCorpus')
  expect(owner.verifyQ0JudgeRunOwner(prepared.owner).cases).toHaveLength(35)
  expect(corpus.mock.calls.length).toBe(0)
})

it.each(['original', 'reference', 'same-text-user', 'caps', 'budget', 'preceding', 'incognito', 'source-revision', 'config', 'symlink'] as const)(
  'rejects changed %s bindings with private immutable inputs',
  async (kind) => {
    const owner = await import('./ragQ0JudgePlanOwner'),
      prepared = await owner.prepareQ0JudgeRunOwner(prepareInput()),
      first = collection.raw.answers[0],
      source = collection.payload.sources[0]
    if (kind === 'original') writeFileSync(source.path, 'changed original')
    else if (kind === 'reference') writeFileSync(source.referencePath, JSON.stringify({ body: 'changed original' }))
    else if (kind === 'same-text-user') {
      const user = connection
        .prepare("SELECT id FROM messages WHERE conversation_id=? AND role='user'")
        .get(first.response.conversationId) as { id: string }
      connection.prepare('UPDATE messages SET id=? WHERE id=?').run(uuidv7(), user.id)
    } else if (kind === 'caps')
      connection.prepare('UPDATE providers SET model_caps=? WHERE id=?').run('{"deepseek-flash":{"learnedMaxOutput":4000}}', providerId)
    else if (kind === 'budget') connection.prepare("INSERT INTO settings(key,value) VALUES('budget','{\"daily\":2}')").run()
    else if (kind === 'preceding') {
      const followup = collection.raw.answers.find((answer) => answer.previousResponse)!
      connection.prepare('UPDATE messages SET content=? WHERE id=?').run('changed previous answer', followup.previousResponse!.message.id)
    } else if (kind === 'incognito')
      connection.prepare('UPDATE conversations SET incognito=1 WHERE id=?').run(first.response.conversationId)
    else if (kind === 'source-revision')
      connection.prepare('UPDATE representation_revisions SET availability=? WHERE id=?').run('unavailable', collection.raw.frozenIndex.state.roots[0].revisionId)
    else if (kind === 'config') {
      const path = join(fixture.directory, 'jiwei-config.json'),
        config = JSON.parse(readFileSync(path, 'utf8'))
      writeFileSync(path, JSON.stringify({ ...config, anotherBootSetting: true }))
    } else {
      const replacement = join(fixture.directory, 'replacement-original.txt')
      renameSync(source.path, replacement)
      symlinkSync(replacement, source.path)
    }
    expect(() => owner.verifyQ0JudgeRunOwner(prepared.owner)).toThrow('Q0_JUDGE_MAIN_RUN_CHANGED')
    expect(fixture.fetches).toBe(0)
  }
)

it.each(['restored-write', 'restored-temp-schema'] as const)('rejects a same-stack %s after a live binding read', async (kind) => {
  const owner = await import('./ragQ0JudgePlanOwner'),
    prepared = await owner.prepareQ0JudgeRunOwner(prepareInput()),
    runtime = await import('./ragQ0JudgeRuntime'),
    check = runtime.assertQ0JudgeInputSnapshotBindings,
    messageId = collection.raw.answers[0].response.message.id,
    original = collection.raw.answers[0].response.message.content
  let changed = false
  vi.spyOn(runtime, 'assertQ0JudgeInputSnapshotBindings').mockImplementation((...args) => {
    check(...args)
    if (changed) return
    changed = true
    if (kind === 'restored-write') {
      connection.prepare('UPDATE messages SET content=? WHERE id=?').run('transient change', messageId)
      connection.prepare('UPDATE messages SET content=? WHERE id=?').run(original, messageId)
    } else {
      connection.exec('CREATE TEMP TABLE q0_transient(value TEXT)')
      connection.exec('DROP TABLE q0_transient')
    }
  })
  expect(() => owner.verifyQ0JudgeRunOwner(prepared.owner)).toThrow('Q0_JUDGE_MAIN_RUN_CHANGED')
  expect(changed).toBe(true)
  expect(fixture.fetches).toBe(0)
})

it('does not expose mutable nested plans or private input objects from its run snapshot', async () => {
  const owner = await import('./ragQ0JudgePlanOwner'),
    prepared = await owner.prepareQ0JudgeRunOwner(prepareInput()),
    snapshot = owner.verifyQ0JudgeRunOwner(prepared.owner),
    request = owner.readQ0JudgeRunCase(prepared.owner, snapshot.cases[0].caseId),
    inputHash = request.request.inputHash
  expect(() => {
    snapshot.cases[0].plan.budget.maxOutputTokens = 1
  }).toThrow()
  request.request.inputHash = '0'.repeat(64)
  request.runtimeBinding.answer!.messageId = 'substituted'
  expect(owner.readQ0JudgeRunCase(prepared.owner, snapshot.cases[0].caseId).request.inputHash).toBe(inputHash)
  expect(owner.verifyQ0JudgeRunOwner(prepared.owner).cases[0].plan.budget.maxOutputTokens).toBeGreaterThan(1)
})

it('refuses a substituted captured answer before persisting a plan', async () => {
  collection.raw.answers[0].response.message.content = 'forged capture'
  collection.manifest.cases[0].capturedResponseHash = hashQ0(collection.raw.answers[0].response)
  collection.rewriteRaw()
  const { prepareQ0JudgeRunOwner } = await import('./ragQ0JudgePlanOwner'),
    input = prepareInput()
  await expect(prepareQ0JudgeRunOwner(input)).rejects.toThrow('Q0_JUDGE_MAIN_RUN_CHANGED')
  expect(existsSync(input.planPath)).toBe(false)
  expect(fixture.fetches).toBe(0)
})

it('blocks an AI-excluded original before writing the plan or decrypting a model key', async () => {
  connection.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run('actual-source')
  const { prepareQ0JudgeRunOwner } = await import('./ragQ0JudgePlanOwner'),
    input = prepareInput()
  await expect(prepareQ0JudgeRunOwner(input)).rejects.toThrow('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
  expect(existsSync(input.planPath)).toBe(false)
  expect(fixture.decrypts).toBe(0)
})

it('does not treat modified plan metadata as a live Main authority', async () => {
  const { prepareQ0JudgeRunOwner, verifyQ0JudgeRunOwner } = await import('./ragQ0JudgePlanOwner'),
    prepared = await prepareQ0JudgeRunOwner(prepareInput())
  chmodSync(prepared.planRef.path, 0o600)
  writeFileSync(prepared.planRef.path, '{}')
  chmodSync(prepared.planRef.path, 0o444)
  expect(() => verifyQ0JudgeRunOwner(prepared.owner)).toThrow('Q0_JUDGE_MAIN_RUN_CHANGED')
})

it('re-reads the actual boot configuration instead of trusting the helper cached data directory', async () => {
  const { prepareQ0JudgeRunOwner, verifyQ0JudgeRunOwner } = await import('./ragQ0JudgePlanOwner'),
    prepared = await prepareQ0JudgeRunOwner(prepareInput()),
    other = join(fixture.directory, 'other-data')
  mkdirSync(other)
  writeFileSync(join(fixture.directory, 'jiwei-config.json'), JSON.stringify({ dataDir: other }))
  expect(() => verifyQ0JudgeRunOwner(prepared.owner)).toThrow('Q0_JUDGE_MAIN_RUN_CHANGED')
})

it.each(['before-quit', 'window-all-closed', 'window-closed', 'cancel'] as const)(
  'invalidates the private Main signal on %s',
  async (name) => {
    const { prepareQ0JudgeRunOwner, verifyQ0JudgeRunOwner } = await import('./ragQ0JudgePlanOwner'),
      controller = new AbortController(),
      prepared = await prepareQ0JudgeRunOwner({ ...prepareInput(), signal: controller.signal }),
      snapshot = verifyQ0JudgeRunOwner(prepared.owner)
    expect(snapshot.signal).not.toBe(controller.signal)
    if (name === 'cancel') controller.abort()
    else if (name === 'window-closed') event(fixture.windowEvents, 'closed')
    else event(fixture.appEvents, name)
    expect(snapshot.signal.aborted).toBe(true)
    expect(() => verifyQ0JudgeRunOwner(prepared.owner)).toThrow('Q0_JUDGE_MAIN_RUN_CHANGED')
  }
)

function controlledJudgeResponse(text: string) {
  return new Response(
    [
      {
        id: 'test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'deepseek-flash',
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]
      },
      {
        id: 'test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'deepseek-flash',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
      }
    ]
      .map((part) => `data: ${JSON.stringify(part)}\n\n`)
      .join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }
  )
}
async function plannedCase() {
  const owner = await import('./ragQ0JudgeOwner'),
    run = await owner.prepareQ0JudgeRun({
      directory: fixture.directory,
      providerId,
      collection: collection.ref
    }),
    caseId = collection.payload.questions[0].id,
    prepared = owner.readPlannedQ0JudgeCase(run.id, caseId),
    bytes = JSON.stringify({ inputHash: prepared.request.inputHash, data: prepared.request.data, runtimeBinding: prepared.runtimeBinding }),
    path = join(fixture.directory, 'planned-input.json')
  writeFileSync(path, bytes)
  return {
    owner,
    run,
    caseId,
    input: {
      directory: fixture.directory,
      providerId,
      model: 'deepseek-flash' as const,
      inputPath: path,
      inputFileSha256: sha(bytes),
      inputHash: prepared.request.inputHash,
      runtimeBinding: prepared.runtimeBinding,
      runId: run.id,
      caseId
    }
  }
}
async function settle(owner: typeof import('./ragQ0JudgeOwner'), id: string) {
  for (let i = 0; i < 100; i++) {
    const job = owner.readQ0Judge(id)
    if (job.status !== 'running') return job
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('CONTROLLED_Q0_JOB_DID_NOT_SETTLE')
}
it('keeps the full planned Main path denied until a real native issuer receipt and then records one genuine SDK physical send', async () => {
  const { owner, run, caseId, input } = await plannedCase()
  expect(fixture.dialogs).toBe(0)
  expect(fixture.fetches).toBe(0)
  await expect(owner.startQ0Judge(input)).rejects.toThrow('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
  await owner.authorizeQ0JudgeRun(run.id)
  fixture.transport = async () =>
    controlledJudgeResponse(
      JSON.stringify({
        protocol: 'q0-gold-v4',
        correct: 0,
        complete: 0,
        citations: 0,
        honesty: 0,
        reason: 'Missing fact',
        atoms: [{ id: `${caseId}-a`, status: 'missing', answerQuotes: [], referenceIds: [], reason: 'Missing fact' }],
        issues: []
      })
    )
  const started = await owner.startQ0Judge(input),
    job = await settle(owner, started.id)
  expect(job.status).toBe('done')
  expect(fixture.fetches).toBe(1)
  expect(fixture.dialogs).toBe(1)
  expect(job.assessed?.score?.correct).toBe(0)
  await expect(owner.startQ0Judge({ ...input, priorJobId: job.id })).rejects.toThrow('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
  expect(fixture.fetches).toBe(1)
  await owner.closeQ0Judge()
})
it('derives the only format repair from its private completed parser outcome instead of caller error strings', async () => {
  const { owner, run, input } = await plannedCase()
  await owner.authorizeQ0JudgeRun(run.id)
  fixture.transport = async () => controlledJudgeResponse('Not JSON')
  const first = await owner.startQ0Judge(input),
    primary = await settle(owner, first.id)
  await expect(owner.startQ0Judge({ ...input, repairError: 'Q0_JUDGE_SCHEMA' })).rejects.toThrow('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  await expect(owner.startQ0Judge({ ...input, priorJobId: uuidv7() })).rejects.toThrow('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  const repair = await owner.startQ0Judge({ ...input, priorJobId: primary.id })
  expect((await settle(owner, repair.id)).status).toBe('done')
  expect(fixture.fetches).toBe(2)
  await expect(owner.startQ0Judge({ ...input, priorJobId: repair.id })).rejects.toThrow('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
  expect(fixture.fetches).toBe(2)
  await owner.closeQ0Judge()
})
it('preserves an unknown actual transport identity and never permits a format repair for its failed job', async () => {
  const { owner, run, input } = await plannedCase()
  await owner.authorizeQ0JudgeRun(run.id)
  fixture.transport = async () => {
    throw new Error('CONTROLLED_UNKNOWN_WIRE_FAILURE')
  }
  const first = await owner.startQ0Judge(input),
    job = await settle(owner, first.id)
  expect(job.status).toBe('error')
  expect(fixture.fetches).toBe(1)
  expect(job.transportObservations).toEqual([
    expect.objectContaining({ id: expect.any(String), sendStatus: 'transport_failed', httpStatus: null })
  ])
  await expect(owner.startQ0Judge({ ...input, priorJobId: job.id })).rejects.toThrow('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')
  expect(fixture.fetches).toBe(1)
  await owner.closeQ0Judge()
})
it('forwards the private Main window lifetime to the actual SDK wire signal', async () => {
  const { owner, run, input } = await plannedCase()
  await owner.authorizeQ0JudgeRun(run.id)
  let aborted = false
  fixture.transport = async (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener(
        'abort',
        () => {
          aborted = true
          reject(new Error('CONTROLLED_WIRE_ABORT'))
        },
        { once: true }
      )
    })
  const first = await owner.startQ0Judge(input)
  for (let count = 0; !fixture.fetches && count < 100; count++) await new Promise((resolve) => setTimeout(resolve, 10))
  expect(fixture.fetches).toBe(1)
  event(fixture.windowEvents, 'closed')
  expect((await settle(owner, first.id)).status).toBe('error')
  expect(aborted).toBe(true)
  expect(fixture.fetches).toBe(1)
  await owner.closeQ0Judge()
})

it(costTestName, async () => {
  const planOwner = await import('./ragQ0JudgePlanOwner'),
    runtime = await import('./ragQ0JudgeRuntime'),
    references = await import('./ragQ0JudgeReferences'),
    verify = vi.spyOn(planOwner, 'verifyQ0JudgeRunOwner'),
    rebuild = vi.spyOn(runtime, 'prepareQ0JudgeInputSnapshot'),
    bindings = vi.spyOn(runtime, 'assertQ0JudgeInputSnapshotBindings'),
    corpus = vi.spyOn(references, 'readQ0JudgeCorpus')
  let received = 0
  const server = createServer(async (_request, response) => {
    received++
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(await controlledJudgeResponse('Not JSON').text())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const target = server.address() as AddressInfo
  let owner: typeof import('./ragQ0JudgeOwner') | undefined
  try {
    const prepareStarted = performance.now(),
      prepared = await plannedCase(),
      preparation = {
        elapsedMs: Math.round(performance.now() - prepareStarted),
        verifyCalls: verify.mock.calls.length,
        inputRebuildCalls: rebuild.mock.calls.length,
        liveCaseBindingChecks: bindings.mock.calls.length,
        corpusReads: corpus.mock.calls.length
      }
    owner = prepared.owner
    verify.mockClear()
    rebuild.mockClear()
    bindings.mockClear()
    corpus.mockClear()
    const startedAt = performance.now()
    await owner.authorizeQ0JudgeRun(prepared.run.id)
    fixture.transport = (url, init) => {
      const requested = new URL(String(url))
      expect(requested.origin).toBe('https://api.deepseek.com')
      return fetch(`http://127.0.0.1:${target.port}${requested.pathname}`, init)
    }
    const started = await owner.startQ0Judge(prepared.input),
      job = await settle(owner, started.id)
    process.stdout.write(
      JSON.stringify({
        kind: 'Q0_CURRENT_OWNER_CONTROLLED_SDK_COST',
        cases: 35,
        roots: collection.payload.sources.length,
        preparation,
        verifyCalls: verify.mock.calls.length,
        inputRebuildCalls: rebuild.mock.calls.length,
        liveCaseBindingChecks: bindings.mock.calls.length,
        corpusReads: corpus.mock.calls.length,
        physicalSendCount: received,
        elapsedMs: Math.round(performance.now() - startedAt)
      }) + '\n'
    )
    expect(job.status).toBe('done')
    expect(collection.payload.sources).toHaveLength(3)
    expect(received).toBe(1)
    expect(job.transportObservations).toEqual([expect.objectContaining({ sendStatus: 'accepted', httpStatus: 200 })])
    expect(rebuild.mock.calls.length).toBe(0)
  } finally {
    await owner?.closeQ0Judge()
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
}, 30_000)
