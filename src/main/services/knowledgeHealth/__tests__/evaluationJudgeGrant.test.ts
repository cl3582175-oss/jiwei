import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
const env = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  transport: null as typeof fetch | null,
  dialog: vi.fn(async (_options?: unknown) => ({ response: 1 }))
}))
vi.mock('electron', () => ({
  app: { getPath: () => env.directory, getAppPath: () => process.cwd(), isPackaged: false, getLocale: () => 'en', on() {}, once() {} },
  dialog: { showMessageBox: env.dialog },
  safeStorage: { decryptString: () => 'synthetic-unit-key' },
  net: {
    fetch: (...args: Parameters<typeof fetch>) => {
      if (!env.transport) throw new Error('UNEXPECTED_NETWORK')
      return env.transport(...args)
    }
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => drizzle(env.connection!)
}))
vi.mock('../../../events', () => ({ emit() {}, onMainEvent: () => () => {} }))
vi.mock('../../device', () => ({ deviceId: () => 'unit-device' }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../../db/derivedPayloads'
import { createEvaluationJudgeAccess, createKnowledgeAccess, endpointIdentity } from '../access'
import { RepresentationStore } from '../../ai/representationStore'
import { representationBundle } from '../../ai/__tests__/representationFixture'
import { captureRootMetadataDependencies } from '../../ai/evidenceDependencies'
import { createModelRequest, ModelOutputTruncated } from '../../ai/request'
import { createModelEvidenceCapture, readModelPhysicalSend, type ModelPhysicalSend } from '../../ai/evidenceCapture'
import { protectSourceEvidence } from '../../sourceEvidence'
import { jsonToYState } from '../../../lib/yjson'
import {
  createEvaluationJudgeGrantIssuer,
  assertEvaluationJudgeRequest,
  consumeEvaluationJudgeSend,
  type EvaluationJudgeSlot,
  type EvaluationJudgeRunSnapshot,
  type EvaluationJudgeOutcome
} from '../evaluationJudgeGrant'

const vaultId = 'judge-grant-vault',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  sink = { type: 'cloud' as const, providerId: 'flash', endpointIdentity: endpointIdentity('https://api.deepseek.com/v1') }
const system = 'Grade only the frozen original and answer.',
  user = 'Actual bounded evaluation input'
let snapshot: EvaluationJudgeRunSnapshot,
  owner: object,
  issuer: ReturnType<typeof createEvaluationJudgeGrantIssuer>,
  controller: AbortController
const outcomes = new WeakMap<object, EvaluationJudgeOutcome>()
beforeEach(() => {
  env.transport = null
  env.dialog.mockReset().mockResolvedValue({ response: 1 })
  env.directory = mkdtempSync(join(tmpdir(), 'jiwei-evaluation-grant-'))
  const connection = (env.connection = openKnowledgeConnection(join(env.directory, 'jiwei.db')))
  connection.loadExtension(getLoadablePath())
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(env.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: env.directory, vaults: [{ id: vaultId, name: 'Grant fixture', path: env.directory }] })
  )
  connection
    .prepare(
      "INSERT INTO providers(id,kind,name,base_url,models,send_effort,enabled,created_at,updated_at) VALUES('flash','deepseek','Existing Flash','https://api.deepseek.com/v1','[\"deepseek-flash\"]',1,1,1,1)"
    )
    .run()
  connection.prepare("UPDATE providers SET api_key_enc=? WHERE id='flash'").run(Buffer.from('synthetic-unit-ciphertext'))
  connection
    .prepare(
      "INSERT INTO sources(id,title,kind,space,ai_excluded,asset_id,accessed_at,created_at,updated_at) VALUES('original','Actual library original','file','library',0,?,1,1,1)"
    )
    .run(payloadHash('fixture'))
  connection
    .prepare(
      "INSERT INTO conversations(id,title,scope,incognito,created_at,updated_at) VALUES('chat','Evaluation','{\"type\":\"all\"}',0,1,1)"
    )
    .run()
  const bundle = representationBundle(connection, vaultId, { root, nativeId: 'native-original' })
  bundle.scope = { rootType: 'source', rootId: root.entityId, lifecycle: JSON.stringify(['source', root.entityId, null]) }
  bundle.nativeMappings = []
  for (const item of bundle.units) item.stableOwner = { type: 'semantic_unit', id: item.unit.unitId }
  new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
  const messageId = uuidv7(),
    graph = captureRootMetadataDependencies({ connection, vaultId }, messageId, root, { title: 'Actual library original' }, 'chat')
  connection
    .prepare(
      "INSERT INTO messages(id,conversation_id,role,content,citations,context,status,created_at,updated_at) VALUES(?,'chat','assistant','Actual stored answer','[]',?,'done',1,1)"
    )
    .run(messageId, JSON.stringify({ evidenceDependencies: graph }))
  const path = (name: string, text: string) => {
      const value = join(env.directory, name)
      writeFileSync(value, text)
      return { path: value, sha256: payloadHash(text) }
    },
    plan = createModelRequest({ providerId: 'flash', model: 'deepseek-flash', effort: 'high', system, prompt: user }).preview()
  controller = new AbortController()
  snapshot = {
    connection,
    vaultId,
    planRef: path('plan.json', '{"cases":["case-1"]}'),
    dataset: { ...path('dataset.json', '{"cases":["case-1"]}'), datasetHash: payloadHash('dataset'), caseIds: ['case-1'] },
    ownerHash: payloadHash('real-main-unit-owner'),
    rubricHash: payloadHash('fixed-rubric'),
    providerId: 'flash',
    endpointIdentity: sink.endpointIdentity,
    model: 'deepseek-flash',
    effort: 'high',
    cases: [
      {
        caseId: 'case-1',
        conversationId: 'chat',
        messageId,
        inputHash: payloadHash('package'),
        systemHash: payloadHash(system),
        userHash: payloadHash(user),
        plan
      }
    ],
    sources: [{ rootRef: root, revisionId: bundle.revision.id, original: path('original.txt', 'fixture') }],
    signal: controller.signal,
    expiresAt: Date.now() + 600_000
  }
  owner = Object.freeze({})
  const owned = new WeakMap([[owner, snapshot]])
  issuer = createEvaluationJudgeGrantIssuer({
    verifyRun: (input) => {
      const value = owned.get(input)
      if (!value) throw new Error('UNOWNED_RUN')
      return value
    },
    verifyOutcome: (input, outcome) => {
      if (input !== owner || !outcomes.has(outcome)) throw new Error('UNOWNED_OUTCOME')
      return outcomes.get(outcome)!
    }
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  if (env.connection?.open) env.connection.close()
  rmSync(env.directory, { recursive: true, force: true })
})

it('keeps cloud evaluation denied by default with an existing configured Flash provider', () => {
  const access = createKnowledgeAccess(env.connection!, vaultId)
  expect(access.authorize({ rootRef: root, purpose: 'evaluation_judge', sink }).reasonCode).toBe('PURPOSE_NOT_AUTHORIZED')
})
it('issues an opaque bounded grant only after native consent over actual SQLite owners', async () => {
  const grant = await issuer.confirm(owner)
  expect(grant).not.toBeNull()
  expect(env.dialog).toHaveBeenCalledTimes(1)
  expect(env.dialog.mock.calls[0][0]).toMatchObject({ defaultId: 0, cancelId: 0 })
  expect(() => JSON.stringify(grant)).toThrow()
  const slot = issuer.claim(grant!, 'case-1', snapshot.cases[0].inputHash)
  expect(slot).toBeDefined()
  expect(() => issuer.claim(grant!, 'case-1', snapshot.cases[0].inputHash)).toThrow()
  const access = createEvaluationJudgeAccess(env.connection!, vaultId, slot)
  expect(access.authorize({ rootRef: root, purpose: 'evaluation_judge', sink }).decision).toBe('allowed')
  expect(access.authorize({ rootRef: root, purpose: 'semantic_judgment', sink }).decision).toBe('denied')
  expect(
    createEvaluationJudgeAccess(env.connection!, vaultId, {} as EvaluationJudgeSlot).authorize({
      rootRef: root,
      purpose: 'evaluation_judge',
      sink
    }).decision
  ).toBe('denied')
})

async function claim() {
  const grant = (await issuer.confirm(owner))!
  return { grant, slot: issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash) }
}
function wire(
  slot: EvaluationJudgeSlot,
  transport: typeof fetch,
  prompt = user,
  plan = snapshot.cases[0].plan,
  mutate?: (body: Record<string, unknown>) => void,
  afterGuard?: () => void
) {
  let last: ModelPhysicalSend | undefined
  const capture = createModelEvidenceCapture({
    prepared: () => ({ record: plan, evidence: [] }),
    guard: () => {
      assertEvaluationJudgeRequest(slot, { providerId: 'flash', model: 'deepseek-flash', effort: 'high', system, prompt })
      afterGuard?.()
    },
    beforePhysicalSend: (send, body) => {
      last = send
      consumeEvaluationJudgeSend(slot, send, body)
    }
  })
  const data = {
    model: 'deepseek-flash',
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt }
    ],
    max_tokens: plan.budget.maxOutputTokens,
    thinking: { type: 'enabled' },
    reasoning_effort: 'high',
    stream: true,
    stream_options: { include_usage: true }
  }
  mutate?.(data)
  const body = JSON.stringify(data)
  return {
    run: async () => {
      const response = await capture.wrap(transport, 'openai')('https://api.deepseek.com/v1/chat/completions', { method: 'POST', body })
      await response.text()
      return response
    },
    last: () => last!
  }
}
it.each(['excluded', 'budget', 'message', 'original', 'endpoint', 'cancel'] as const)(
  'rechecks actual %s drift in the same synchronous stack before a physical send',
  async (kind) => {
    const { slot } = await claim(),
      transport = vi.fn(async () => new Response('must not be sent')),
      connection = env.connection!,
      call = wire(slot, transport, user, snapshot.cases[0].plan, undefined, () => {
        if (kind === 'excluded') connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
        if (kind === 'budget') connection.prepare("INSERT INTO settings(key,value) VALUES('budget','{\"daily\":2}')").run()
        if (kind === 'message')
          connection.prepare('UPDATE messages SET content=? WHERE id=?').run('Changed after guard', snapshot.cases[0].messageId)
        if (kind === 'original') writeFileSync(snapshot.sources[0].original.path, 'Changed after guard')
        if (kind === 'endpoint') connection.prepare("UPDATE providers SET base_url='https://changed.invalid/v1'").run()
        if (kind === 'cancel') controller.abort()
      })
    await expect(call.run()).rejects.toThrow()
    expect(transport).not.toHaveBeenCalled()
    expect(readModelPhysicalSend(call.last())).toMatchObject({ state: 'failed', httpStatus: null, bodyComplete: false })
  }
)
it('rejects copied receipts, JSON approvals and foreign case/input identities before any send', async () => {
  await expect(issuer.confirm({ approved: true })).rejects.toThrow('UNOWNED_RUN')
  expect(env.dialog).not.toHaveBeenCalled()
  const { grant, slot } = await claim()
  expect(() => issuer.claim(structuredClone(grant), 'case-1', snapshot.cases[0].inputHash)).toThrow()
  expect(() => issuer.claim(grant, 'foreign', snapshot.cases[0].inputHash)).toThrow('EVALUATION_JUDGE_INPUT_CHANGED')
  expect(() => issuer.claim(grant, 'case-1', payloadHash('different'))).toThrow('EVALUATION_JUDGE_INPUT_CHANGED')
  expect(() =>
    assertEvaluationJudgeRequest(structuredClone(slot), {
      providerId: 'flash',
      model: 'deepseek-flash',
      effort: 'high',
      system,
      prompt: user
    })
  ).toThrow()
})
it('does not issue consent after cancellation or a policy mutation during the native-dialog boundary', async () => {
  env.dialog.mockResolvedValueOnce({ response: 0 })
  expect(await issuer.confirm(owner)).toBeNull()
  env.dialog.mockImplementationOnce(async () => {
    env.connection!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
    return { response: 1 }
  })
  await expect(issuer.confirm(owner)).rejects.toThrow('EVALUATION_JUDGE_RESTRICTED')
})
it.each([
  'message',
  'citations',
  'original',
  'plan',
  'dataset',
  'endpoint',
  'model',
  'effort',
  'budget',
  'rubric',
  'owner',
  'signal',
  'closed',
  'registry'
] as const)('rejects actual %s drift after consent', async (kind) => {
  const grant = (await issuer.confirm(owner))!,
    connection = env.connection!
  if (kind === 'message') connection.prepare('UPDATE messages SET content=? WHERE id=?').run('Changed answer', snapshot.cases[0].messageId)
  if (kind === 'citations') connection.prepare('UPDATE messages SET citations=? WHERE id=?').run('[{"n":1}]', snapshot.cases[0].messageId)
  if (kind === 'original') writeFileSync(snapshot.sources[0].original.path, 'Changed original')
  if (kind === 'plan') writeFileSync(snapshot.planRef.path, 'Changed plan')
  if (kind === 'dataset') writeFileSync(snapshot.dataset.path, 'Changed dataset')
  if (kind === 'endpoint') connection.prepare("UPDATE providers SET base_url='https://changed.invalid/v1'").run()
  if (kind === 'model') connection.prepare('UPDATE providers SET models=\'["deepseek-v4-pro"]\'').run()
  if (kind === 'effort') connection.prepare('UPDATE providers SET send_effort=0').run()
  if (kind === 'budget') connection.prepare("INSERT INTO settings(key,value) VALUES('budget','{\"daily\":2}')").run()
  if (kind === 'rubric') snapshot.rubricHash = payloadHash('changed rubric')
  if (kind === 'owner') snapshot.ownerHash = payloadHash('changed owner')
  if (kind === 'signal') snapshot.signal = new AbortController().signal
  if (kind === 'closed') connection.close()
  if (kind === 'registry') writeFileSync(join(env.directory, 'jiwei-config.json'), '{"vaults":[]}')
  expect(() => issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash)).toThrow()
})
it.each(['source', 'note'] as const)(
  'keeps the complete %s ancestor closure and prioritizes revocation over a changed input',
  async (kind) => {
    const connection = env.connection!,
      ancestor = { vaultId, entityType: kind, entityId: 'ancestor' }
    if (kind === 'source')
      connection
        .prepare(
          "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('ancestor','Ancestor','file','library',0,1,1,1)"
        )
        .run()
    else {
      connection
        .prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('ancestor','Ancestor',1,1,1,1)")
        .run()
      connection
        .prepare("INSERT INTO note_docs(note_id,state,updated_at) VALUES('ancestor',?,1)")
        .run(Buffer.from(jsonToYState({ type: 'doc', content: [] })))
    }
    const graph = captureRootMetadataDependencies({ connection, vaultId }, uuidv7(), ancestor, { title: 'Ancestor' }, 'chat')
    connection.transaction(() => protectSourceEvidence(root.entityId, graph))()
    const grant = (await issuer.confirm(owner))!
    connection.prepare(`UPDATE ${kind === 'source' ? 'sources' : 'notes'} SET ai_excluded=1 WHERE id='ancestor'`).run()
    expect(() => issuer.claim(grant, 'case-1', payloadHash('changed input'))).toThrow('EVALUATION_JUDGE_RESTRICTED')
  }
)
it('cancels the owned scope without allowing a replacement signal', async () => {
  const { grant } = await claim()
  controller.abort()
  expect(() => issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash)).toThrow()
})
it('refuses expired grants', async () => {
  const grant = (await issuer.confirm(owner))!
  vi.spyOn(Date, 'now').mockReturnValue(snapshot.expiresAt + 1)
  expect(() => issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash)).toThrow('EVALUATION_JUDGE_EXPIRED')
})
it('consumes an actual body-bound physical slot once and rejects extra or altered bytes before transport', async () => {
  const { slot } = await claim(),
    transport = vi.fn(async () => new Response('', { status: 200 })),
    call = wire(slot, transport)
  await call.run()
  expect(readModelPhysicalSend(call.last())).toEqual({ state: 'responded', httpStatus: 200, bodyComplete: true })
  await expect(call.run()).rejects.toThrow('EVALUATION_JUDGE_SLOT_CONSUMED')
  expect(transport).toHaveBeenCalledTimes(1)
  const tampered = wire(slot, transport, 'Unapproved bytes')
  await expect(tampered.run()).rejects.toThrow('EVALUATION_JUDGE_INPUT_CHANGED')
  expect(transport).toHaveBeenCalledTimes(1)
  expect(() => readModelPhysicalSend({ ...call.last() })).toThrow('UNOWNED_PHYSICAL_SEND')
})
it('confirms a Main run owner only once rather than minting duplicate native grants', async () => {
  expect(await issuer.confirm(owner)).not.toBeNull()
  await expect(issuer.confirm(owner)).rejects.toThrow('EVALUATION_JUDGE_OWNER_CONSUMED')
  expect(env.dialog).toHaveBeenCalledTimes(1)
})
it.each(['prompt', 'extra-message', 'nested-data', 'budget', 'model', 'extra-data'] as const)(
  'rejects unplanned serialized %s bytes even with the original owned plan and unchanged request guard',
  async (kind) => {
    const { slot } = await claim(),
      transport = vi.fn(async () => new Response('', { status: 200 })),
      call = wire(slot, transport, user, snapshot.cases[0].plan, (body) => {
        const messages = body.messages as { role: string; content: string }[]
        if (kind === 'prompt') messages[1].content = 'Unapproved bytes'
        if (kind === 'extra-message') messages.push({ role: 'user', content: 'Unapproved extra message' })
        if (kind === 'nested-data') body.stream_options = { include_usage: true, unplanned: 'Unapproved nested bytes' }
        if (kind === 'budget') body.max_tokens = Number(body.max_tokens) + 1
        if (kind === 'model') body.model = 'deepseek-v4-pro'
        if (kind === 'extra-data') body.private_data = 'Unapproved top-level bytes'
      })
    await expect(call.run()).rejects.toThrow('EVALUATION_JUDGE_SEND_UNVERIFIED')
    expect(transport).not.toHaveBeenCalled()
  }
)
it.each([200, 500, 'unknown'] as const)(
  'allows one format repair only after a private parser outcome and known successful HTTP (%s)',
  async (status) => {
    const { grant, slot } = await claim(),
      transport = vi.fn(async () => {
        if (status === 'unknown') throw new TypeError('unknown transport')
        return new Response('', { status })
      }),
      call = wire(slot, transport)
    if (status === 'unknown') await expect(call.run()).rejects.toThrow('unknown transport')
    else await call.run()
    const prompt = user + '\nRepair the same malformed output.',
      outcome = Object.freeze({}),
      plan = createModelRequest({ providerId: 'flash', model: 'deepseek-flash', effort: 'high', system, prompt }).preview()
    outcomes.set(outcome, {
      caseId: 'case-1',
      inputHash: snapshot.cases[0].inputHash,
      physicalSendId: call.last().id,
      finishReason: 'stop',
      kind: 'malformed',
      errorCode: 'Q0_JUDGE_SCHEMA',
      repair: { systemHash: payloadHash(system), userHash: payloadHash(prompt), plan }
    })
    if (status !== 200)
      expect(() => issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash, outcome)).toThrow('EVALUATION_JUDGE_REPAIR_NOT_AUTHORIZED')
    else {
      expect(() => issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash, { ...outcome })).toThrow('UNOWNED_OUTCOME')
      const repair = issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash, outcome)
      await wire(repair, transport, prompt, plan).run()
      expect(() => issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash, outcome)).toThrow('EVALUATION_JUDGE_SLOT_CONSUMED')
      expect(transport).toHaveBeenCalledTimes(2)
    }
  }
)
it.each(['valid', 'unknown'] as const)(
  'keeps the first %s result terminal even when a malformed error string is supplied',
  async (kind) => {
    const { grant, slot } = await claim(),
      call = wire(slot, async () => new Response('', { status: 200 }))
    await call.run()
    const outcome = Object.freeze({})
    outcomes.set(outcome, {
      caseId: 'case-1',
      inputHash: snapshot.cases[0].inputHash,
      physicalSendId: call.last().id,
      finishReason: 'stop',
      kind,
      errorCode: 'Q0_JUDGE_SCHEMA'
    })
    expect(() => issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash, outcome)).toThrow('EVALUATION_JUDGE_REPAIR_NOT_AUTHORIZED')
  }
)
it('revalidates the private malformed-result proof after a repair slot is claimed', async () => {
  const { grant, slot } = await claim(),
    transport = vi.fn(async () => new Response('', { status: 200 })),
    call = wire(slot, transport)
  await call.run()
  const outcome = Object.freeze({}),
    prompt = user + '\nRepair the same malformed output.',
    plan = createModelRequest({ providerId: 'flash', model: 'deepseek-flash', effort: 'high', system, prompt }).preview(),
    proof: EvaluationJudgeOutcome = {
      caseId: 'case-1',
      inputHash: snapshot.cases[0].inputHash,
      physicalSendId: call.last().id,
      finishReason: 'stop',
      kind: 'malformed',
      errorCode: 'Q0_JUDGE_SCHEMA',
      repair: { systemHash: payloadHash(system), userHash: payloadHash(prompt), plan }
    }
  outcomes.set(outcome, proof)
  const repair = issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash, outcome)
  proof.kind = 'valid'
  await expect(wire(repair, transport, prompt, plan).run()).rejects.toThrow('EVALUATION_JUDGE_REPAIR_NOT_AUTHORIZED')
  expect(transport).toHaveBeenCalledTimes(1)
})
it('refuses format repair for HTTP 200 whose actual response stream fails before completion', async () => {
  const { grant, slot } = await claim(),
    transport = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('Partial response'))
              controller.error(new Error('Truncated response stream'))
            }
          }),
          { status: 200 }
        )
    ),
    call = wire(slot, transport)
  await expect(call.run()).rejects.toThrow('Truncated response stream')
  const outcome = Object.freeze({}),
    prompt = user + '\nRepair the malformed output.',
    plan = createModelRequest({ providerId: 'flash', model: 'deepseek-flash', effort: 'high', system, prompt }).preview()
  outcomes.set(outcome, {
    caseId: 'case-1',
    inputHash: snapshot.cases[0].inputHash,
    physicalSendId: call.last().id,
    finishReason: 'stop',
    kind: 'malformed',
    errorCode: 'Q0_JUDGE_SCHEMA',
    repair: { systemHash: payloadHash(system), userHash: payloadHash(prompt), plan }
  })
  expect(() => issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash, outcome)).toThrow('EVALUATION_JUDGE_REPAIR_NOT_AUTHORIZED')
  expect(transport).toHaveBeenCalledTimes(1)
})
it('uses the real SDK with no evaluation HTTP retry after an unknown transport failure', async () => {
  const { slot } = await claim(),
    transport = vi.fn(async (..._args: Parameters<typeof fetch>) => {
      throw new TypeError('Synthetic unknown network result')
    })
  env.transport = transport
  const request = createModelRequest({
    providerId: 'flash',
    model: 'deepseek-flash',
    effort: 'high',
    system,
    prompt: user,
    evaluationJudgeSlot: slot
  })
  await expect(request.generate('text')).rejects.toThrow('Synthetic unknown network result')
  expect(transport).toHaveBeenCalledTimes(1)
  await expect(request.generate('text')).rejects.toThrow('EVALUATION_JUDGE_SLOT_CONSUMED')
  expect(transport).toHaveBeenCalledTimes(1)
  const bytes = String(transport.mock.calls[0]?.[1]?.body)
  expect(bytes).toContain(user)
  expect(bytes).toContain('deepseek-flash')
})
it('binds the actual transport cancellation signal to the private Main run lifetime', async () => {
  const { slot } = await claim()
  let aborted = false
  env.transport = async (_input, init) => {
    controller.abort(new Error('Main owner canceled'))
    aborted = init?.signal?.aborted ?? false
    throw new Error('Synthetic canceled transport')
  }
  const request = createModelRequest({
    providerId: 'flash',
    model: 'deepseek-flash',
    effort: 'high',
    system,
    prompt: user,
    evaluationJudgeSlot: slot
  })
  await expect(request.generate('text')).rejects.toThrow()
  expect(aborted).toBe(true)
})
function streamResponse(text: string, finish: 'stop' | 'length' = 'stop') {
  return new Response(
    [
      {
        id: 'controlled',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'deepseek-flash',
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]
      },
      {
        id: 'controlled',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'deepseek-flash',
        choices: [{ index: 0, delta: {}, finish_reason: finish }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
      }
    ]
      .map((part) => `data: ${JSON.stringify(part)}\n\n`)
      .join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }
  )
}
it('executes one real SDK format repair with an actual completed primary response and a private malformed verdict', async () => {
  const { grant, slot } = await claim(),
    transport = vi.fn(async (..._args: Parameters<typeof fetch>) => streamResponse('Not JSON'))
  env.transport = transport
  const primary = createModelRequest({
      providerId: 'flash',
      model: 'deepseek-flash',
      effort: 'high',
      system,
      prompt: user,
      evaluationJudgeSlot: slot
    }),
    result = await primary.generate('text')
  expect(() => JSON.parse(result.text)).toThrow()
  const outcome = Object.freeze({}),
    prompt = user + '\nRepair only the malformed format.',
    plan = createModelRequest({ providerId: 'flash', model: 'deepseek-flash', effort: 'high', system, prompt }).preview()
  outcomes.set(outcome, {
    caseId: 'case-1',
    inputHash: snapshot.cases[0].inputHash,
    physicalSendId: primary.state.transportAttempts.find((attempt) => attempt.sendStatus === 'accepted')!.id,
    finishReason: result.finishReason,
    kind: 'malformed',
    errorCode: 'Q0_JUDGE_SCHEMA',
    repair: { systemHash: payloadHash(system), userHash: payloadHash(prompt), plan }
  })
  const repair = issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash, outcome),
    request = createModelRequest({
      providerId: 'flash',
      model: 'deepseek-flash',
      effort: 'high',
      system,
      prompt,
      evaluationJudgeSlot: repair
    })
  expect((await request.generate('text')).finishReason).toBe('stop')
  expect(transport).toHaveBeenCalledTimes(2)
  expect(() => issuer.claim(grant, 'case-1', snapshot.cases[0].inputHash, outcome)).toThrow('EVALUATION_JUDGE_SLOT_CONSUMED')
  expect(String(transport.mock.calls[0][1]?.body)).toContain(user)
  expect(String(transport.mock.calls[1][1]?.body)).toContain(prompt.replace(/\n/g, '\\n'))
})
it.each(['stop', 'length'] as const)(
  'binds a real SDK response and keeps evaluation %s terminal without a length retry',
  async (finish) => {
    const { slot } = await claim(),
      transport = vi.fn(async (..._args: Parameters<typeof fetch>) => streamResponse('Synthetic scored response', finish))
    env.transport = transport
    const request = createModelRequest({
      providerId: 'flash',
      model: 'deepseek-flash',
      effort: 'high',
      system,
      prompt: user,
      evaluationJudgeSlot: slot
    })
    if (finish === 'stop') expect((await request.generate('text')).text).toBe('Synthetic scored response')
    else await expect(request.generate('text')).rejects.toBeInstanceOf(ModelOutputTruncated)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(transport.mock.calls[0][1]?.redirect).toBe('error')
    await expect(request.generate('text')).rejects.toThrow('EVALUATION_JUDGE_SLOT_CONSUMED')
    expect(transport).toHaveBeenCalledTimes(1)
  }
)
