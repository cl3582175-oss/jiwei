import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type Database from 'better-sqlite3'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { MockLanguageModelV4 } from 'ai/test'
import type { LanguageModelV4GenerateResult } from '@ai-sdk/provider'
import type { DB } from '../../../db'
import type { AiTask } from '@shared/tasks'
import * as schema from '../../../db/schema'
import { controlledContextProfile } from '../../ai/__tests__/contextBudgetFixture'

type Entry = 'daily' | 'path' | 'remedy' | 'task'
type Observation = { entry: Entry; purpose: string | undefined; caller: string | undefined }
const probe = vi.hoisted(() => ({
  dir: '',
  db: null as DB | null,
  sqlite: null as Database.Database | null,
  model: null as MockLanguageModelV4 | null,
  entry: 'daily' as Entry,
  atSearch: [] as Observation[],
  atNetwork: [] as Observation[],
  modelPurposes: [] as (string | undefined)[],
  requests: [] as RequestInit[],
  received: [] as { path: string; query: string }[],
  meta: new Map<string, string>(),
  notes: [] as unknown[],
  proposals: [] as unknown[],
  task: null as AiTask | null
}))

// 只替代桌面与外部服务边界；gateway/externalFetch 仍发出真实的 loopback 请求。
vi.mock('electron', async () => {
  const { requestFromFetch } = await import('../../../lib/__tests__/electronRequestFixture')
  const transport = async (url: string, options: RequestInit) => {
    const { currentRun } = await import('../../agent/context')
    const run = currentRun()
    probe.atNetwork.push({ entry: probe.entry, purpose: run?.purpose, caller: run?.caller })
    probe.requests.push(options)
    if (new URL(url).hostname !== '127.0.0.1') throw new Error('Probe refuses non-loopback requests')
    return fetch(url, options)
  }
  return {
    app: { isPackaged: false, getLocale: () => 'en', getPath: () => probe.dir, getAppPath: () => process.cwd(), on() {}, once() {} },
    ipcMain: { on() {}, handle() {} },
    BrowserWindow: { getAllWindows: () => [] },
    nativeTheme: {},
    Notification: { isSupported: () => false },
    net: { fetch: transport, request: requestFromFetch(transport) }
  }
})
vi.mock('electron-log/main', () => ({ default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('../../../db', () => ({ getDb: () => probe.db, getSqlite: () => probe.sqlite, onDatabaseClosing: () => () => {} }))
vi.mock('../../../events', () => ({ emit: vi.fn(), onMainEvent: () => () => {} }))
vi.mock('../../../mainWindow', () => ({ getMainWindow: () => null }))
vi.mock('../../device', () => ({ deviceId: () => 'purpose-probe' }))
vi.mock('../../jobs', () => ({ enqueue: vi.fn(), registerJobKind: vi.fn(), runJobNow: vi.fn(), cancelJob: vi.fn() }))
vi.mock('../../agent/audit', () => ({ audit: vi.fn() }))
vi.mock('../../mcp/secrets', () => ({
  // 密文仅是内存库里的测试标记；此替身从不读取或解密用户密钥。
  openJson: () => 'synthetic-purpose-probe-token',
  sealJson: () => Buffer.from('synthetic-purpose-probe-marker')
}))
vi.mock('../../ai/model', () => ({
  buildModel: () => ({ model: probe.model, providerOptions: {}, contextProfile: controlledContextProfile('purpose-probe') })
}))
vi.mock('../../ai/providers', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getProviderRow: () => ({ modelCaps: '{}', models: '[]' })
}))
vi.mock('../../ai/embedding', () => ({ isReady: async () => false }))
vi.mock('../../memory', () => ({
  getMeta: (key: string) => probe.meta.get(key) ?? null,
  setMeta: (key: string, value: string) => probe.meta.set(key, value)
}))
vi.mock('../../progress', () => ({
  listGoals: () => [
    { id: 'probe-goal', title: 'Controlled learning', description: 'Purpose probe', status: 'active', kind: 'topic', categoryId: null }
  ],
  masteryMap: () => ({ notes: [] })
}))
vi.mock('../../learner', () => ({ listConcepts: () => [] }))
vi.mock('../../plan/phases', () => ({ phases: () => [] }))
vi.mock('../../plan/schedule', () => ({ previewPathPhases: vi.fn() }))
vi.mock('../../mistakesPrivacy', () => ({
  requireMistakeCloud: vi.fn(),
  // This suite isolates the real gateway's purpose propagation. Actual
  // immutable mistake/receipt ownership is covered by remedy dependency tests.
  captureMistakeEvidence: () => ({
    row: {
      id: 'probe-mistake',
      concepts: '["Controlled concept"]',
      cause: 'understanding',
      question: 'Controlled question',
      causeReason: 'Purpose probe',
      updatedAt: 1
    },
    graph: { artifactRef: '00000000-0000-7000-8000-000000000001', completeness: 'complete', dependencies: [] },
    assertCurrent() {}
  }),
  requireMistake: () => ({
    id: 'probe-mistake',
    concepts: '["Controlled concept"]',
    cause: 'understanding',
    question: 'Controlled question',
    causeReason: 'Purpose probe',
    updatedAt: 1
  })
}))
vi.mock('../../notes', async (original) => {
  const actual = await original<typeof import('../../notes')>()
  return {
    ...actual,
    createNote: (...args: Parameters<typeof actual.createNote>) => {
      probe.notes.push(args[0])
      return actual.createNote(...args)
    }
  }
})
vi.mock('../../proposals', async (original) => {
  const actual = await original<typeof import('../../proposals')>()
  return {
    ...actual,
    createProposal: (...args: Parameters<typeof actual.createProposal>) => {
      probe.proposals.push(args[0])
      return actual.createProposal(...args)
    }
  }
})
vi.mock('../../reflection', () => ({ createAction: vi.fn() }))
vi.mock('../../inbox', () => ({ create: vi.fn() }))
vi.mock('../../sources', () => ({ addUrl: vi.fn(), importContent: vi.fn() }))
vi.mock('../../webText', () => ({ fetchWebText: vi.fn() }))
vi.mock('../../discover/items', () => ({
  publishPick: vi.fn(),
  restoreLater: vi.fn(),
  dailyDeliveries: () => [],
  scoreAllowed: () => true
}))
vi.mock('../../ai/tools', async (original) => ({ ...(await original<object>()), buildTools: () => ({}) }))
vi.mock('../../ai/doTools', () => ({ BUILTIN_META: {}, buildDoTools: () => ({ tools: {}, meta: {} }), isProposalTool: () => false }))
vi.mock('../../mcp/client', () => ({ assistantMcpTools: async () => ({ tools: {}, meta: {} }) }))
vi.mock('../../mail/tools', () => ({ mailTools: () => ({ tools: {}, meta: {} }) }))
vi.mock('../../tasks/service', () => ({
  getTask: () => probe.task,
  changed: vi.fn(),
  taskRuns: () => [],
  recordTaskCost: vi.fn()
}))

import { currentRun, withRun } from '../../agent/context'
import { runDaily } from '../../discover/daily'
import { path, remedy, remedyWithStatus } from '../../discover/path'
import { runTask } from '../../tasks/runner'
import { sealTaskConfigurationEvidence } from '../../tasks/evidence'
import { sealGoalEvidence } from '../../goalEvidence'
import * as gateway from '../gateway'
import { migrateSearchConnections } from '../backends/store'
import { getSettings } from '../../settings'

const articleUrl = 'https://purpose.example/article'
const originalSearch = gateway.searchWeb
let sqlite: Database.Database
let server: Server
let taskStep: number
const modelResult = (
  content: LanguageModelV4GenerateResult['content'],
  reason: LanguageModelV4GenerateResult['finishReason']['unified']
): LanguageModelV4GenerateResult => ({
  content,
  finishReason: { unified: reason, raw: reason },
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 }
  },
  warnings: []
})

beforeEach(async () => {
  probe.dir = mkdtempSync(join(tmpdir(), 'jiwei-purpose-'))
  writeFileSync(
    join(probe.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: probe.dir, vaults: [{ id: 'purpose-fixture', name: 'Fixture', path: probe.dir }] })
  )
  sqlite = openKnowledgeConnection(join(probe.dir, 'jiwei.db'))
  probe.sqlite = sqlite
  sqlite.loadExtension(getLoadablePath())
  registerPayloadFunctions(sqlite)
  probe.db = drizzle(sqlite, { schema })
  migrate(probe.db, { migrationsFolder: 'resources/migrations' })
  probe.db.transaction(() => {
    probe
      .db!.insert(schema.goals)
      .values({ id: 'probe-goal', title: 'Controlled learning', description: 'Purpose probe', createdAt: 1, updatedAt: 1 })
      .run()
    sealGoalEvidence('probe-goal', probe.db!.select().from(schema.goals).get()!)
  })
  probe.atSearch = []
  probe.atNetwork = []
  probe.modelPurposes = []
  probe.requests = []
  probe.received = []
  probe.meta.clear()
  probe.notes = []
  probe.proposals = []
  taskStep = 0
  probe.db
    .insert(schema.searchConnections)
    .values({
      service: 'bocha',
      keyEnc: Buffer.from('synthetic-purpose-probe-marker'),
      enabled: true,
      updatedAt: 1
    })
    .run()
  migrateSearchConnections()
  for (const [key, value] of Object.entries({
    language: 'en',
    ai: {
      chat: { providerId: 'probe-provider', model: 'purpose-probe' },
      effort: 'off',
      embedding: { mode: 'local', providerId: null, model: null }
    },
    discover: { dailyLimit: 5, dailyBudget: 10, budgetCurrency: 'USD', useSearch: true }
  }))
    probe.db
      .insert(schema.settings)
      .values({ key, value: JSON.stringify(value) })
      .run()
  const task: AiTask = {
    id: 'probe-task',
    name: 'Controlled search task',
    instruction: 'Search the controlled topic',
    trigger: { type: 'manual' },
    tools: ['web_search'],
    outputs: {},
    budgetPerRun: null,
    enabled: true,
    recipe: null,
    pluginId: null,
    lastRunAt: null,
    nextRunAt: null,
    lastResult: null,
    monthCost: 0
  }
  probe.task = task
  probe.db
    .insert(schema.aiTasks)
    .values({
      id: task.id,
      name: task.name,
      instruction: task.instruction,
      budgetPerRun: task.budgetPerRun,
      enabled: task.enabled,
      trigger: JSON.stringify(task.trigger),
      tools: JSON.stringify(task.tools),
      outputs: JSON.stringify(task.outputs),
      createdAt: 1,
      updatedAt: 1,
      updatedBy: 'purpose-probe'
    })
    .run()
  probe.db.transaction(() => sealTaskConfigurationEvidence(task.id))
  // 保留 AI SDK 的工具执行与 structured 的 withPurpose；模型替身仅提供受控返回。
  probe.model = new MockLanguageModelV4({
    doStream: async (opts) => {
      const result = await probe.model!.doGenerate(opts)
      return {
        stream: new ReadableStream({
          start(c) {
            for (const part of result.content) {
              if (part.type === 'tool-call') c.enqueue(part)
              if (part.type === 'text') {
                c.enqueue({ type: 'text-start', id: 'text' })
                c.enqueue({ type: 'text-delta', id: 'text', delta: part.text })
                c.enqueue({ type: 'text-end', id: 'text' })
              }
            }
            c.enqueue({ type: 'finish', finishReason: result.finishReason, usage: result.usage })
            c.close()
          }
        })
      }
    },
    doGenerate: async () => {
      await Promise.resolve()
      const purpose = currentRun()?.purpose
      probe.modelPurposes.push(purpose)
      if (purpose === 'task') {
        if (taskStep++ === 0)
          return modelResult(
            [
              {
                type: 'tool-call',
                toolCallId: 'probe-web-search',
                toolName: 'web_search',
                input: JSON.stringify({ query: 'Controlled task query', count: 8 })
              }
            ],
            'tool-calls'
          )
        return modelResult([{ type: 'text', text: 'Controlled web search finished.' }], 'stop')
      }
      const input =
        purpose === 'discover.queries'
          ? { queries: ['Controlled query one', 'Controlled query two', 'Controlled query three'] }
          : purpose === 'discover.score'
            ? { items: [] }
            : purpose === 'discover.path'
              ? {
                  steps: Array.from({ length: 4 }, (_, i) => ({
                    title: `Step ${i + 1}`,
                    question: `Question ${i + 1}`,
                    objective: 'Learn the controlled topic',
                    resourceIds: [articleUrl]
                  }))
                }
              : purpose === 'discover.remedy'
                ? { resources: [] }
                : null
      if (!input) throw new Error(`Unexpected controlled model purpose: ${purpose}`)
      return modelResult(
        [{ type: 'tool-call', toolCallId: `probe-${purpose}`, toolName: 'submit', input: JSON.stringify(input) }],
        'tool-calls'
      )
    }
  })
  vi.spyOn(gateway, 'searchWeb').mockImplementation((...args) => {
    const run = currentRun()
    probe.atSearch.push({ entry: probe.entry, purpose: run?.purpose, caller: run?.caller })
    return originalSearch(...args)
  })
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += String(chunk)
    const request = JSON.parse(body) as { query: string }
    probe.received.push({ path: req.url ?? '', query: request.query })
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        data: { webPages: { value: [{ url: articleUrl, title: 'Controlled article', summary: 'Controlled learning material.' }] } }
      })
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  vi.stubEnv('JIWEI_SEARCH_BASE', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  vi.stubEnv('JIWEI_TEST_NETWORK', '1')
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  sqlite.close()
  rmSync(probe.dir, { recursive: true, force: true })
  probe.db = null
  probe.sqlite = null
})

function expectPurpose(purpose: string, count: number, caller: string): void {
  expect(probe.atSearch).toEqual(Array.from({ length: count }, () => ({ entry: probe.entry, purpose, caller })))
  expect(probe.atNetwork).toEqual(probe.atSearch)
  expect(probe.received).toHaveLength(count)
  expect(sqlite.prepare('SELECT count(*) AS n FROM retrieval_calls WHERE kind = ?').get('search')).toEqual({ n: count })
  expect(probe.received.every((request) => request.path === '/bocha')).toBe(true)
  expect(probe.requests.every((request) => request.credentials === 'omit' && request.redirect === 'manual')).toBe(true)
  expect(probe.requests.every((request) => !new Headers(request.headers).has('user-agent'))).toBe(true)
  expect(currentRun()).toBeUndefined()
  console.info('P0_PURPOSE', JSON.stringify({ atSearch: probe.atSearch, atNetwork: probe.atNetwork, received: probe.received.length }))
}

describe('P0 production search caller purposes', () => {
  it('daily search restores discover.daily after the real discover.queries structured call', async () => {
    probe.entry = 'daily'
    expect(getSettings().discover.useSearch).toBe(true)
    const result = await withRun({ purpose: 'probe.outer', caller: 'job' }, () => runDaily())
    expect(result.status).toBe('ok')
    expect(probe.modelPurposes).toEqual(['discover.queries', 'discover.score'])
    expect(sqlite.prepare('select count(*) as n from feed_items').get()).toEqual({ n: 1 })
    expectPurpose('discover.daily', 3, 'job')
  }, 20000)

  it('learning path resources search observes discover.path', async () => {
    probe.entry = 'path'
    const result = await path('probe-goal')
    expect(result.steps).toHaveLength(4)
    expect(result.steps[0].resources[0].url).toBe(articleUrl)
    expect(probe.notes).toHaveLength(1)
    expect(probe.proposals).toHaveLength(1)
    expect(probe.modelPurposes).toEqual(['discover.path'])
    expectPurpose('discover.path', 1, 'app')
  }, 20000)

  it.each([
    ['remedy', remedy, []],
    ['remedyWithStatus', remedyWithStatus, { ids: [], searchNotice: null }]
  ] as const)(
    'mistake remedy reaches the same resources search under discover.remedy through %s',
    async (_, run, expected) => {
      probe.entry = 'remedy'
      expect(await run('probe-mistake')).toEqual(expected)
      expect(probe.modelPurposes).toEqual(['discover.remedy'])
      expectPurpose('discover.remedy', 1, 'app')
    },
    20000
  )

  it('task runner, task policy and guarded web_search execute under task', async () => {
    probe.entry = 'task'
    const result = await runTask('probe-task', { type: 'manual' }, false, {
      step: <T>(_key: string, _sourceId: string | null, fn: () => Promise<T>) => fn(),
      isCanceled: () => false,
      progress: () => undefined,
      yieldPoint: () => {},
      worker: async () => {
        throw new Error('Purpose probe does not run workers')
      }
    })
    const run = probe.db!.select().from(schema.aiTaskRuns).get()
    expect(run).toMatchObject({ id: result.runId, status: 'ok', error: null })
    expect(probe.modelPurposes).toEqual(['task', 'task'])
    const toolMessage = probe.model!.doGenerateCalls[1].prompt.find((message) => message.role === 'tool')
    expect(JSON.stringify(toolMessage)).toContain(articleUrl)
    expect(JSON.stringify(toolMessage)).not.toContain('backend')
    expectPurpose('task', 1, 'task:Controlled search task')
  }, 20000)
})
