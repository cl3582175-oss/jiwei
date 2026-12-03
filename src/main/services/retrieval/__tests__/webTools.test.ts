import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolSet } from 'ai'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import type { DB } from '../../../db'
import * as schema from '../../../db/knowledgeSchema'
import type { AgentSession } from '../../ai/tools'
import type { WebResult } from '@shared/retrieval'
import type { externalFetch } from '../../externalFetch'

const state = vi.hoisted(() => ({
  db: null as DB | null,
  sqlite: null as Database.Database | null,
  temp: '',
  blocked: [] as string[],
  cautious: false,
  search: vi.fn(),
  academic: vi.fn(),
  fetch: vi.fn<typeof externalFetch>(),
  render: vi.fn(),
  worker: vi.fn(),
  save: vi.fn(),
  budget: vi.fn(),
  ready: vi.fn(),
  embedding: vi.fn(),
  embeddingSent: [] as ('query' | 'doc')[]
}))
vi.mock('../../../db', async (original) => ({ ...(await original<object>()), getDb: () => state.db, getSqlite: () => state.sqlite }))
vi.mock('../../../db/profile', () => ({ profileDb: () => ({ prepare: () => ({ all: () => [] }) }) }))
vi.mock('electron', async () => {
  const { tmpdir } = await import('node:os')
  return {
    app: { getPath: () => state.temp || tmpdir(), getAppPath: () => process.cwd(), isPackaged: true, getLocale: () => 'en' },
    nativeImage: {},
    nativeTheme: {},
    BrowserWindow: { getAllWindows: () => [] },
    net: {},
    safeStorage: {}
  }
})
vi.mock('../../settings', () => ({
  getSettings: () => ({
    language: 'en',
    review: { retention: 0.9 },
    ai: { disabledSkills: [] },
    browser: { aiBlockedSites: state.blocked },
    retrieval: {
      mode: 'auto',
      preferZh: null,
      preferEn: null,
      academic: true,
      cautious: state.cautious,
      dailyLimit: 300,
      trustedSites: [],
      lowTrustSites: []
    }
  })
}))
vi.mock('../../device', () => ({ deviceId: () => 'test' }))
vi.mock('../../../events', async (original) => ({ ...(await original<object>()), emit: vi.fn() }))
vi.mock('../../mcp/client', () => ({ assistantMcpTools: async () => ({ tools: {}, meta: {} }) }))
vi.mock('../../mail/tools', () => ({ mailTools: () => ({ tools: {}, meta: {} }) }))
vi.mock('../../ai/embedding', () => ({ isReady: state.ready, embed: state.embedding }))
vi.mock('../../browser/manager', () => ({ browserState: () => ({ tabs: [] }), openTab: vi.fn() }))
vi.mock('../../agent/usage', () => ({ checkBudget: state.budget }))
vi.mock('../../jobs', () => ({ runInWorker: state.worker }))
vi.mock('../../sources', () => ({ saveWebPage: state.save }))
vi.mock('../render', () => ({ renderPage: state.render }))
vi.mock('../gateway', () => ({ searchWeb: state.search, searchAcademic: state.academic }))
vi.mock('../../externalFetch', async (original) => ({
  ...(await original<typeof import('../../externalFetch')>()),
  externalFetch: state.fetch
}))
import { withRun } from '../../agent/context'
import { setMessageLanguage } from '../../../lib/messages'
import { assertPageReadable, getPage, readUrl } from '../reader'
import { urlKey } from '../backends/normalize'
import { BACKEND_INFO } from '@shared/retrieval'
import { scoreWeb } from '../scoring'
import { buildWebTools, passageHit, readForSession, searchForSession, snippetHit } from '../../ai/webTools'
import { numberHits, sessionEvidenceDependencies } from '../../ai/tools'
import { createCitationSnapshotter } from '../../knowledgeHealth/evidence'
import { captureEvidenceDependencies, historyEvidenceDependenciesReadable } from '../../ai/evidenceDependencies'
import { scoreWebInputHit } from '../../ai/webInputEvidence'
import { previousWebHits } from '../../ai/chatWeb'
import { chatStorage } from '../../ai/chatStorage'
import { protectProposalEvidence } from '../../attachmentDerived'
import { canUseNote } from '../../notePrivacy'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createRequestReadSession, type RequestReadSession } from '../../ai/requestReadSession'

it('uses a longer search summary for the model while keeping it explicitly snippet-only', () => {
  const hit = snippetHit({
    url: 'https://example.org/article',
    title: 'Article',
    backend: 'deepseek',
    rank: 1,
    snippet: 'Short display excerpt',
    summary: 'Longer search summary, not a read page.'
  })
  expect(hit.text).toBe('Longer search summary, not a read page.')
  expect(hit.snippetOnly).toBe(true)
  expect(hit.parentId).toBe('')
  expect(hit.locator).toBeNull()
})

const run = <T>(fn: () => T): T => withRun({ purpose: 'chat', caller: 'assistant' }, fn)
const paragraph = 'Public fixture facts explain reliable evidence, citations and reproducible article passages. '.repeat(9)
const html =
  '<html><head><title>Fixture article</title><meta property="article:published_time" content="2029-12-01"></head><body><article>' +
  Array.from({ length: 6 }, (_, i) => '<p>' + paragraph + ' Ending facts ' + i + '.</p>').join('') +
  '</article></body></html>'
const response = (body = html) => ({
  status: 200,
  text: body,
  bytes: new TextEncoder().encode(body),
  headers: new Headers({ 'content-type': 'text/html' })
})
const result = (fields: Partial<WebResult> = {}): WebResult => ({
  url: 'https://example.org/article',
  title: 'Public result',
  snippet: 'Search-engine excerpt with facts.',
  site: 'Example',
  backend: 'tavily',
  rank: 1,
  ...fields
})
const session = (fields: Partial<AgentSession> = {}): AgentSession => ({
  zh: true,
  model: '',
  tier: 'basic',
  scope: { type: 'none' },
  incognito: false,
  conversationId: '',
  messageId: '',
  hits: [],
  skills: [],
  web: {
    gate: { status: 'available', offerTools: true, preSearch: false, timeSensitive: false, explicitAsk: false, coverage: 'none' },
    searches: 0,
    reads: 0,
    allowedUrls: new Set(),
    userText: 'public fixture'
  },
  ...fields
})
const readers: RequestReadSession[] = []
function ownedSession(fields: Partial<AgentSession> = {}): AgentSession {
  const value = session({ scope: { type: 'all' }, ...fields }),
    roots = (state.sqlite!.prepare('SELECT id FROM sources WHERE deleted_at IS NULL').all() as { id: string }[]).map(({ id }) => ({
      vaultId: 'web-fixture',
      entityType: 'source' as const,
      entityId: id
    })),
    reader = createRequestReadSession(
      { connection: state.sqlite!, vaultId: 'web-fixture' },
      {
        conversationId: null,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: [],
        currentSupplements: roots,
        requestedHardScope:
          value.scope.type === 'all'
            ? null
            : value.scope.type === 'none'
              ? []
              : roots.filter((root) => value.scope.type === 'items' && value.scope.sources.includes(root.entityId))
      }
    )
  readers.push(reader)
  return { ...value, readSession: reader }
}
function source(id: string, url: string, fields: { aiExcluded?: boolean; deletedAt?: number } = {}): void {
  state
    .db!.insert(schema.sources)
    .values({
      id,
      url,
      title: 'Saved ' + id,
      kind: 'web',
      accessedAt: 1,
      createdAt: 1,
      updatedAt: 1,
      ...fields
    })
    .run()
}
async function call(tools: ToolSet, name: string, input: unknown, signal?: AbortSignal): Promise<string> {
  const t = tools[name]
  const parsed = (t.inputSchema as { parse(value: unknown): unknown }).parse(input)
  return String(await run(() => t.execute!(parsed, { toolCallId: 'test', messages: [], context: undefined, abortSignal: signal })))
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2030-01-01T00:00:00Z'))
  state.temp = await mkdtemp(join(tmpdir(), 'jiwei-web-tools-test-'))
  await mkdir(join(state.temp, 'vault'))
  await writeFile(
    join(state.temp, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(state.temp, 'vault'),
      vaults: [{ id: 'web-fixture', name: 'Fixture', path: join(state.temp, 'vault') }]
    })
  )
  state.sqlite = openKnowledgeConnection(join(state.temp, 'vault', 'jiwei.db'))
  registerPayloadFunctions(state.sqlite)
  state.sqlite.loadExtension(getLoadablePath())
  state.db = drizzle(state.sqlite, { schema })
  migrate(state.db, { migrationsFolder: 'resources/migrations' })
  state.blocked = []
  state.cautious = false
  state.search.mockReset().mockResolvedValue({ results: [result()], backend: 'tavily' })
  state.academic.mockReset().mockResolvedValue({ results: [result({ backend: 'openalex' })], backends: ['openalex', 'arxiv'] })
  state.fetch.mockReset().mockImplementation(async (url, opts) => {
    opts?.validateUrl?.(url)
    return response()
  })
  state.render.mockReset()
  state.worker.mockReset()
  state.save.mockReset()
  state.budget.mockReset()
  state.ready.mockReset().mockResolvedValue(false)
  state.embedding.mockReset().mockResolvedValue([])
  state.embeddingSent = []
  setMessageLanguage('en')
})
afterEach(async () => {
  readers.splice(0).forEach((reader) => reader.release())
  if (state.sqlite) chatStorage(state.sqlite).close()
  state.sqlite?.close()
  state.db = null
  state.sqlite = null
  await rm(state.temp, { recursive: true, force: true })
  vi.useRealTimers()
})

it.each(['search', 'read'] as const)('T056 retains real %s input lineage and rechecks public URL policy on history reuse', async (kind) => {
  const s = ownedSession({ scope: { type: 'none' }, conversationId: 'owner', messageId: '0195ec00-0000-7000-8000-000000000001' })
  s.web.userText = result().url
  const hit =
    kind === 'search'
      ? snippetHit((await run(() => searchForSession(s, { query: 'public facts' }))).results[0])
      : await run(async () => {
          const response = await readForSession(s, result().url)
          return passageHit(response.read, response.selected[0])
        })
  numberHits(s, [hit])
  const graph = sessionEvidenceDependencies(s),
    context = JSON.stringify({ evidenceDependencies: graph })
  expect(graph.completeness).toBe('complete')
  expect(graph.dependencies).toContainEqual(
    expect.objectContaining({
      parent: expect.objectContaining({ type: 'web_input', urls: [result().url], view: kind === 'search' ? 'search_result' : 'read_page' }),
      purpose: 'generation',
      authorizationContext: null
    })
  )
  expect(context).not.toContain(hit.text)
  expect(historyEvidenceDependenciesReadable(context, 'owner', state.sqlite!)).toBe(true)
  const cloned = createCitationSnapshotter(s.readSession!)(structuredClone(hit))
  expect(captureEvidenceDependencies(s.readSession!, s.messageId, [cloned]).completeness).toBe('legacy_unknown')
  state
    .sqlite!.prepare(
      "INSERT INTO notes(id,title,doc_version,learned_at,edited_at,created_at,updated_at) VALUES('derived-web-note','Derived web note',1,1,1,1,1)"
    )
    .run()
  const proposalId = '0195ec00-0000-7000-8000-000000000007'
  state
    .sqlite!.prepare(
      "INSERT INTO proposals(id,note_id,title,ops,op_status,status,created_at) VALUES(?,'derived-web-note','Derived web proposal','{\"ops\":[]}','[]','pending',1)"
    )
    .run(proposalId)
  protectProposalEvidence(proposalId, graph)
  expect(canUseNote('derived-web-note', 'owner', state.sqlite!)).toBe(true)
  state.blocked = ['example.org']
  expect(historyEvidenceDependenciesReadable(context, 'owner', state.sqlite!)).toBe(false)
  expect(canUseNote('derived-web-note', 'owner', state.sqlite!)).toBe(false)
  state.blocked = []
  source('excluded-input', result().url, { aiExcluded: true })
  expect(historyEvidenceDependenciesReadable(context, 'owner', state.sqlite!)).toBe(false)
  expect(canUseNote('derived-web-note', 'owner', state.sqlite!)).toBe(false)
})

it('T056 retains original, intermediate and final read URLs after snapshot cleanup and denies inherited reuse when any origin is excluded', async () => {
  const urls = [result().url, 'https://hop.example.net/redirect', 'https://docs.example.net/final'],
    s = ownedSession({ scope: { type: 'none' }, messageId: '0195ec00-0000-7000-8000-000000000002' })
  s.web.userText = urls[0]
  state.fetch.mockImplementation(async (_url, opts) => {
    urls.forEach((url) => opts?.validateUrl?.(url))
    return response()
  })
  const read = await run(() => readForSession(s, urls[0])),
    hit = passageHit(read.read, read.selected[0])
  numberHits(s, [scoreWebInputHit(hit, 0.9)])
  const graph = sessionEvidenceDependencies(s),
    context = JSON.stringify({ evidenceDependencies: graph })
  expect(graph.completeness).toBe('complete')
  expect(graph.dependencies.filter((dependency) => dependency.parent.type === 'web_input')).toHaveLength(1)
  expect(graph.dependencies[0].parent).toMatchObject({ type: 'web_input', urls })
  state.sqlite!.prepare('DELETE FROM web_pages').run()
  expect(historyEvidenceDependenciesReadable(context, 'owner', state.sqlite!)).toBe(true)
  for (const url of urls) {
    state.blocked = [new URL(url).hostname]
    expect(historyEvidenceDependenciesReadable(context, 'owner', state.sqlite!)).toBe(false)
    expect(() => sessionEvidenceDependencies(s)).toThrow()
  }
  state.blocked = []
  expect(historyEvidenceDependenciesReadable(context, 'owner', state.sqlite!)).toBe(true)
})

it('T056 binds actual input, view and snapshot identities without accepting copied receipts or another request owner', async () => {
  const s = ownedSession({ scope: { type: 'none' } }),
    found = (await run(() => searchForSession(s, { query: 'public facts' }))).results[0],
    hit = snippetHit(found),
    snapshot = createCitationSnapshotter(s.readSession!)(hit),
    other = ownedSession({ scope: { type: 'none' } }),
    id = '0195ec00-0000-7000-8000-000000000003'
  expect(captureEvidenceDependencies(s.readSession!, id, [snapshot]).completeness).toBe('complete')
  expect(() => captureEvidenceDependencies(s.readSession!, id, [structuredClone(snapshot)])).toThrow('UNOWNED_EVIDENCE_SNAPSHOT')
  expect(() => createCitationSnapshotter(other.readSession!)(hit)).toThrow('UNOWNED_WEB_INPUT')
  hit.text = 'FORGED_VIEW_SENTINEL'
  expect(() => createCitationSnapshotter(s.readSession!)(hit)).toThrow('WEB_INPUT_VIEW_MISMATCH')
  found.snippet = 'ALTERED_PRODUCER_SENTINEL'
  expect(() => sessionEvidenceDependencies(s)).toThrow('WEB_INPUT_UNAVAILABLE')
})

it.each(['released', 'aborted', 'switched'] as const)(
  'T056 denies %s live web input owners without restoring their lifetime',
  async (mode) => {
    const s = ownedSession({ scope: { type: 'none' } }),
      abort = new AbortController()
    await run(() => searchForSession(s, { query: 'public facts' }, abort.signal))
    if (mode === 'released') s.readSession!.release()
    else if (mode === 'aborted') abort.abort()
    else state.sqlite = null
    try {
      expect(() => sessionEvidenceDependencies(s)).toThrow()
    } finally {
      state.sqlite = s.readSession!.connection
    }
  }
)

it('T056 does not bind a fabricated passage to a real read producer', async () => {
  const s = ownedSession({ scope: { type: 'none' } })
  s.web.userText = result().url
  const read = await run(() => readForSession(s, result().url))
  expect(() => passageHit(read.read, { ...read.selected[0], text: 'FABRICATED_PASSAGE_SENTINEL' })).toThrow('WEB_INPUT_RANGE_MISMATCH')
})

it('T056 reuses a real stored web citation through its full ancestry and rejects copied DTOs, foreign owners and changed history', async () => {
  state.sqlite!.prepare("INSERT INTO conversations(id,created_at,updated_at) VALUES('owner',1,1),('other',1,1)").run()
  const original = ownedSession({ conversationId: 'owner', scope: { type: 'none' }, messageId: '0195ec00-0000-7000-8000-000000000004' }),
    hit = snippetHit((await run(() => searchForSession(original, { query: 'public facts' }))).results[0])
  numberHits(original, [hit])
  const graph = sessionEvidenceDependencies(original),
    citation = {
      n: 1,
      parentType: hit.parentType,
      parentId: hit.parentId,
      ownerId: hit.ownerId,
      title: hit.title,
      snippet: hit.text,
      locator: hit.locator,
      learnedAt: hit.learnedAt,
      updatedAt: hit.updatedAt,
      status: hit.status,
      origin: hit.origin,
      via: hit.via,
      url: hit.url,
      snippetOnly: true
    },
    citations = [citation],
    context = JSON.stringify({ evidenceDependencies: graph }),
    legacyId = '0195ec00-0000-7000-8000-000000000006'
  state
    .sqlite!.prepare(
      "INSERT INTO messages(id,conversation_id,role,content,citations,context,status,created_at,updated_at) VALUES(?,'owner','assistant','STORED_WEB_ANSWER',?,?,'done',1,1)"
    )
    .run(original.messageId, JSON.stringify(citations), context)
  state
    .sqlite!.prepare(
      "INSERT INTO messages(id,conversation_id,role,content,citations,context,status,created_at,updated_at) VALUES(?,'owner','assistant','LEGACY_WEB_ANSWER',?,?,'done',1,1)"
    )
    .run(
      legacyId,
      JSON.stringify(citations),
      JSON.stringify({
        evidenceDependencies: {
          ...graph,
          artifactRef: legacyId,
          dependencies: graph.dependencies.map((dependency) => ({ ...dependency, artifactRef: legacyId })),
          completeness: 'legacy_unknown'
        }
      })
    )
  const current = ownedSession({ conversationId: 'owner', scope: { type: 'none' }, messageId: '0195ec00-0000-7000-8000-000000000005' })
  const unowned = previousWebHits(current, structuredClone(citations))
  expect(unowned).toHaveLength(1)
  expect(
    captureEvidenceDependencies(current.readSession!, current.messageId, createCitationSnapshotter(current.readSession!).many(unowned))
      .completeness
  ).toBe('legacy_unknown')
  expect(previousWebHits(current, [{ ...citation, snippet: 'FORGED_CITATION' }], original.messageId)).toEqual([])
  expect(previousWebHits({ ...current, conversationId: 'other' }, citations, original.messageId)).toEqual([])
  expect(previousWebHits(current, citations, legacyId)).toEqual([])
  const retained = previousWebHits(current, citations, original.messageId)
  expect(retained).toHaveLength(1)
  numberHits(current, retained)
  const inherited = sessionEvidenceDependencies(current),
    saved = JSON.stringify({ evidenceDependencies: inherited })
  expect(inherited.completeness).toBe('complete')
  expect(inherited.dependencies).toContainEqual(expect.objectContaining({ parent: { type: 'artifact', artifactRef: original.messageId } }))
  expect(historyEvidenceDependenciesReadable(saved, 'owner', state.sqlite!)).toBe(true)
  state.blocked = ['example.org']
  expect(historyEvidenceDependenciesReadable(saved, 'owner', state.sqlite!)).toBe(false)
  state.blocked = []
  state.sqlite!.prepare("UPDATE messages SET content='CHANGED_LOCAL_HISTORY' WHERE id=?").run(original.messageId)
  expect(() => sessionEvidenceDependencies(current)).toThrow('WEB_HISTORY_INPUT_UNAVAILABLE')
})

describe('web tool availability and public contract', () => {
  it('reuses an already approved same-turn page without a second confirmation or read attempt', async () => {
    state.cautious = true
    const s = session()
    s.web.userText = '请读 ' + result().url
    await run(() => readForSession(s, result().url))
    const built = buildWebTools(s)
    expect(built.meta.read_url.dynamic?.({ url: result().url }).confirm).toBe(false)
    await call(built.tools, 'read_url', { url: result().url })
    expect(s.web.reads).toBe(1)
    expect(state.fetch).toHaveBeenCalledTimes(1)
  })
  it('offers only reading when no Search service is available', () => {
    const s = session()
    s.web.gate.status = 'read-only'
    expect(Object.keys(buildWebTools(s).tools)).toEqual(['read_url'])
  })
  it('keeps unknown cloud origin in numbered page and saved-source evidence', () => {
    const webOrigin = { provider: 'deepseek' as const, urlVerified: false as const, truncated: true }
    const pageHit = { ...snippetHit(result()), snippetOnly: false, webOrigin }
    const text = numberHits(session(), [pageHit, { ...pageHit, parentType: 'source', parentId: 'saved-cloud', ownerId: 'cloud-segment' }])
    expect(text.match(/DeepSeek 云端读取 · 最终来源未核验/g)).toHaveLength(2)
    expect(text).toContain('已读取部分正文')
    expect(text).toContain('不能据此声称官网已确认')
  })
  it('offers both web tools with KB scope none, and leaves guarding to the shared wrapper', async () => {
    state.cautious = true
    const s = session(),
      built = buildWebTools(s)
    expect(Object.keys(built.tools).sort()).toEqual(['read_url', 'web_search'])
    for (const name of ['read_url', 'web_search']) expect(built.meta[name]).toMatchObject({ level: 'read', untrusted: true, confirm: true })
    expect(built.meta.web_search.describe?.({ query: 'public query' })).toEqual({ title: '联网搜索', detail: 'public query' })
    expect(built.meta.read_url.describe?.({ url: 'https://example.org/article' })).toEqual({
      title: '读取网页',
      detail: 'https://example.org/article'
    })
    const text = await call(built.tools, 'web_search', { query: ' public fixture ' })
    expect(text).not.toContain('<external-data')
    expect(text).toContain('（给助手的说明，不要转述给用户：结果来自 ' + BACKEND_INFO.tavily.name + '；本轮还可搜索 2 次。')
    expect(text).toContain('先用 read_url 读 1–2 个最相关')
    expect(s.hits).toHaveLength(1)
    expect(s.hits[0]).toMatchObject({ parentType: 'web', snippetOnly: true, ownerId: 'snip:' + urlKey(result().url) })
  })
  it.each(['off', 'unconfigured', 'context', 'not-allowed'] as const)('offers no tools when gate is %s', (status) => {
    const s = session()
    s.web.gate = { ...s.web.gate, status, offerTools: false }
    expect(buildWebTools(s)).toEqual({ tools: {}, meta: {} })
  })
  it('has exact bilingual descriptions, input limits and English metadata', () => {
    const zh = buildWebTools(session()),
      en = buildWebTools(session({ zh: false }))
    expect(zh.tools.web_search.description).toBe(
      '联网搜索公开网页或学术文献。知识库片段不够、或问题涉及最新信息时使用。查询要短，用关键词，不超过 100 字，不得包含用户的私人信息。结果带编号，可以用 [编号] 引用；但结果里的摘要只是搜索引擎截取的片段，数字、日期和关键结论要先用 read_url 读原文再引用。type=academic 检索论文，type=news 检索近期新闻。'
    )
    expect(en.tools.web_search.description).toBe(
      "Search the public web or academic literature. Use when the knowledge base is insufficient or the question needs current information. Keep queries short (keywords, at most 100 characters) and never include the user's private information. Results are numbered and citable as [n], but snippets are search-engine excerpts: read the page with read_url before citing numbers, dates or key conclusions. type=academic searches papers; type=news searches recent news."
    )
    expect(zh.tools.read_url.description).toBe(
      '读取一个网页或 PDF 的正文，返回与问题最相关的段落（带编号，可以引用）。url 只能来自本轮 web_search 的结果、用户给出的网址或上一轮引用过的网页。focus 写你想在页面里找什么，用网页本身的语言写（英文网页用英文）。'
    )
    expect(en.tools.read_url.description).toBe(
      "Read a web page or PDF and return the passages most relevant to the question (numbered, citable). The url must come from this turn's web_search results, a URL the user gave, or a page cited in the previous answer. Use focus to say what you are looking for, written in the page's own language."
    )
    expect(en.meta.web_search.describe?.({})).toEqual({ title: 'Web search', detail: '' })
    expect(en.meta.read_url.describe?.({})).toEqual({ title: 'Read web page', detail: '' })
    const searchSchema = zh.tools.web_search.inputSchema as { parse(v: unknown): unknown }
    expect(searchSchema.parse({ query: ' fixture ' })).toEqual({ query: 'fixture', type: 'web' })
    expect(() => searchSchema.parse({ query: 'x'.repeat(101) })).toThrow()
    expect(() => searchSchema.parse({ query: ' ' })).toThrow()
    expect(() => searchSchema.parse({ query: 'fixture', site: 'x'.repeat(101) })).toThrow()
    const readSchema = zh.tools.read_url.inputSchema as { parse(v: unknown): unknown }
    expect(() => readSchema.parse({ url: 'not a URL' })).toThrow()
    expect(() => readSchema.parse({ url: 'https://example.org', focus: 'x'.repeat(201) })).toThrow()
  })
  it('uses exact empty-result text in both languages', async () => {
    state.search.mockResolvedValue({ results: [], backend: null })
    expect(await call(buildWebTools(session()).tools, 'web_search', { query: 'fixture' })).toBe('没有搜到相关结果，可以换个关键词。')
    expect(await call(buildWebTools(session({ zh: false })).tools, 'web_search', { query: 'fixture' })).toBe(
      'No relevant results found. Try different keywords.'
    )
  })
  it('outputs English source annotations and preserves zero-valued academic metadata in the real numbering path', async () => {
    source('saved', result().url)
    state.search.mockResolvedValue({
      results: [result({ publishedAt: 0, year: 0, citations: 0, authors: ['Fixture Author'] })],
      backend: 'tavily'
    })
    const s = ownedSession({ zh: false })
    const text = await call(buildWebTools(s).tools, 'web_search', { query: 'fixture' })
    expect(text).toContain('[1] Web "Public result"')
    expect(text).toContain('published 1970-01-01')
    expect(text).toContain('cited 0')
    expect(text).toContain('Already saved in your library: "Saved saved", sourceId: saved; use source_read to read it')
    expect(text).toContain('; 2 searches remaining this turn.')
    expect(s.hits[0].meta?.year).toBe(0)
  })
})

describe('session search reservations and source privacy', () => {
  it.each([
    ['https://WWW.example.org:443/path?q=x', 'www.example.org'],
    ['example.org/path', 'example.org'],
    ['bad host name', undefined],
    ['https://user:pass@example.org/private', undefined],
    ['file:///private', undefined]
  ])('normalizes site %s without changing shared gateway behavior', async (site, expected) => {
    const s = session({ incognito: true }),
      c = new AbortController()
    await run(() => searchForSession(s, { query: 'public fixture', type: 'news', freshness: 'week', site }, c.signal))
    expect(state.search).toHaveBeenCalledWith('public fixture', {
      type: 'news',
      freshness: 'week',
      site: expected,
      count: 6,
      signal: c.signal,
      incognito: true
    })
    expect(s.web.searches).toBe(1)
  })
  it('routes academic-only sessions and uses all successful backend labels', async () => {
    const s = session()
    s.web.gate = { ...s.web.gate, status: 'academic-only' }
    await expect(run(() => searchForSession(s, { query: 'fixture' }))).rejects.toThrow('只能检索学术文献')
    expect(state.search).not.toHaveBeenCalled()
    const out = await run(() => searchForSession(s, { query: 'fixture', type: 'academic' }))
    expect(state.academic).toHaveBeenCalledWith('fixture', { count: 6, signal: undefined, incognito: false })
    expect(out.backendLabel).toContain(BACKEND_INFO.openalex.name)
    expect(out.backendLabel).toContain(BACKEND_INFO.arxiv.name)
    expect(s.web.searches).toBe(2)
  })
  it('allowlists a public academic PDF and recognizes an ordinary saved PDF through its URL', async () => {
    const pdfUrl = 'https://pdf.example.org/paper.pdf'
    source('saved-pdf', 'http://www.pdf.example.org/paper.pdf?utm_source=fixture')
    state.academic.mockResolvedValue({ results: [result({ pdfUrl, backend: 'openalex' })], backends: ['openalex'] })
    const s = ownedSession(),
      out = await run(() => searchForSession(s, { query: 'fixture', type: 'academic' }))
    expect(out.results[0].savedSource).toEqual({ id: 'saved-pdf', title: 'Saved saved-pdf' })
    expect(s.web.allowedUrls.has(urlKey(result().url)!)).toBe(true)
    expect(s.web.allowedUrls.has(urlKey(pdfUrl)!)).toBe(true)
  })
  it('filters excluded primary/PDF URLs before allowlisting and annotates only ordinary live saved sources', async () => {
    source('excluded', 'http://www.private.example.org/article/?utm_source=fixture', { aiExcluded: true })
    source('excluded-pdf', 'https://pdf.example.org/paper.pdf', { aiExcluded: true })
    source('saved', 'http://www.example.org/article?utm_source=fixture')
    source('deleted', 'https://example.org/deleted', { deletedAt: 1 })
    const items = [
      result({ url: 'https://private.example.org/article' }),
      result({ url: 'https://paper.example.org/item', pdfUrl: 'https://pdf.example.org/paper.pdf' }),
      result(),
      result({ url: 'https://example.org/deleted' })
    ]
    state.search.mockResolvedValue({ results: items, backend: 'tavily' })
    const s = ownedSession(),
      out = await run(() => searchForSession(s, { query: 'fixture' }))
    expect(out.results.map((item) => item.url)).toEqual([items[2].url, items[3].url])
    expect(out.results[0].savedSource).toEqual({ id: 'saved', title: 'Saved saved' })
    expect(out.results[1].savedSource).toBeUndefined()
    expect([...s.web.allowedUrls]).toEqual(out.results.map((item) => urlKey(item.url)))
    expect(s.web.allowedUrls.has(urlKey(items[1].pdfUrl!)!)).toBe(false)
    const text = await call(buildWebTools(ownedSession()).tools, 'web_search', { query: 'fixture' })
    expect(text).toContain('（已收藏在你的资料库：《Saved saved》，sourceId: saved，可以用 source_read 阅读）')
    expect(text).not.toContain('private.example.org')
  })
  it('rechecks privacy after the search await and rejects sensitive PDFs even when the landing page is public', async () => {
    state.search.mockImplementation(async () => {
      state.blocked = ['example.org']
      return {
        results: [result(), result({ url: 'https://paper.example.net/item', pdfUrl: 'https://paypal.com./private.pdf' })],
        backend: 'tavily'
      }
    })
    const s = session(),
      out = await run(() => searchForSession(s, { query: 'fixture' }))
    expect(out.results).toEqual([])
    expect(s.web.allowedUrls.size).toBe(0)
  })
  it('reserves the three search slots before awaiting and consumes failed requests without leaking errors', async () => {
    const rejects: ((reason: unknown) => void)[] = []
    state.search.mockImplementation(() => new Promise((_resolve, reject) => rejects.push(reject)))
    const s = session(),
      tasks = [1, 2, 3].map(() => run(() => searchForSession(s, { query: 'fixture' })).catch((e: unknown) => e))
    expect(s.web.searches).toBe(3)
    await expect(run(() => searchForSession(s, { query: 'fixture' }))).rejects.toThrow('本轮联网搜索次数已用完')
    expect(state.search).toHaveBeenCalledTimes(3)
    rejects.forEach((reject) => reject(new Error('synthetic-key private-query')))
    for (const error of await Promise.all(tasks)) expect(String(error)).not.toMatch(/synthetic-key|private-query/)
    expect(s.web.searches).toBe(3)
  })
})

describe('read whitelist, request reservations and numbered excerpts', () => {
  it('accepts a literal user URL, transfers signal/incognito and uses focus scoring with exact locators', async () => {
    const s = session({ incognito: true }),
      c = new AbortController()
    s.web.userText = 'Read https://example.org/article please'
    const out = await run(() => readForSession(s, 'https://example.org/article', 'public fixture', c.signal))
    expect(out.read.page.id).toMatch(/^tmp-/)
    expect(state.fetch.mock.calls[0][1]?.signal).toBe(c.signal)
    expect(s.web.reads).toBe(1)
    for (const p of out.selected) expect(out.read.page.text.slice(p.start, p.end)).toBe(p.text)
    const hit = passageHit(out.read, out.selected[0])
    expect(hit).toMatchObject({
      parentType: 'web',
      via: 'web',
      parentId: out.read.page.id,
      ownerId: out.read.page.id + ':' + out.selected[0].start,
      locator: 'chars=' + out.selected[0].start + '-' + out.selected[0].end
    })
  })
  it('does not accept a user-URL prefix', async () => {
    const prefix = session()
    prefix.web.userText = 'https://example.org/article-private'
    await expect(run(() => readForSession(prefix, 'https://example.org/article'))).rejects.toThrow('只能读取')
    expect(state.fetch).not.toHaveBeenCalled()
  })
  it('follows a server redirect from an allowed URL (DOI to publisher) and allowlists the target', async () => {
    const s = session()
    s.web.allowedUrls.add(urlKey('https://doi.org/10.1000/fixture')!)
    state.fetch.mockImplementation(async (url, opts) => {
      opts?.validateUrl?.(url)
      opts?.validateUrl?.('https://publisher.example.org/article')
      return response()
    })
    await expect(run(() => readForSession(s, 'https://doi.org/10.1000/fixture'))).resolves.toHaveProperty('read.page')
    expect(s.web.allowedUrls.has(urlKey('https://publisher.example.org/article')!)).toBe(true)
  })
  it('still applies site policy to redirect targets', async () => {
    const s = session()
    s.web.allowedUrls.add(urlKey('https://doi.org/10.1000/fixture')!)
    state.blocked = ['publisher.example.org']
    state.fetch.mockImplementation(async (url, opts) => {
      opts?.validateUrl?.(url)
      opts?.validateUrl?.('https://publisher.example.org/article')
      return response()
    })
    await expect(run(() => readForSession(s, 'https://doi.org/10.1000/fixture'))).rejects.toThrow()
    expect(state.sqlite!.prepare('SELECT COUNT(*) AS n FROM web_pages').get()).toEqual({ n: 0 })
  })
  it('allows explicitly listed redirects but applies the same query cap to each target', async () => {
    const initial = 'https://example.org/article',
      final = 'https://docs.example.org/final'
    const s = session()
    s.web.allowedUrls = new Set([urlKey(initial)!, urlKey(final)!])
    state.fetch.mockImplementation(async (url, opts) => {
      opts?.validateUrl?.(url)
      opts?.validateUrl?.(final)
      return response()
    })
    await expect(run(() => readForSession(s, initial))).resolves.toHaveProperty('read.page')
    const long = 'https://docs.example.org/final?' + 'x'.repeat(201),
      another = 'https://example.org/another',
      next = session()
    next.web.allowedUrls = new Set([urlKey(another)!, urlKey(long)!])
    state.fetch.mockImplementation(async (url, opts) => {
      opts?.validateUrl?.(url)
      opts?.validateUrl?.(long)
      return response()
    })
    await expect(run(() => readForSession(next, another))).rejects.toThrow()
  })
  it.each([200, 201])('caps the URL query at200 characters, including a whitelisted query length %s', async (length) => {
    const url = 'https://example.org/article?' + 'q=' + 'x'.repeat(length - 2),
      s = session()
    s.web.allowedUrls.add(urlKey(url)!)
    if (length === 200) await expect(run(() => readForSession(s, url))).resolves.toHaveProperty('read.page')
    else {
      await expect(run(() => readForSession(s, url))).rejects.toThrow()
      expect(state.fetch).not.toHaveBeenCalled()
    }
  })
  it('reserves four read slots while transport is pending and consumes failures', async () => {
    const rejects: ((reason: unknown) => void)[] = []
    state.fetch.mockImplementation(() => new Promise((_resolve, reject) => rejects.push(reject)))
    const s = session()
    const tasks = [1, 2, 3, 4].map((i) => {
      const url = 'https://example.org/read-' + i
      s.web.allowedUrls.add(urlKey(url)!)
      return run(() => readForSession(s, url)).catch((e: unknown) => e)
    })
    expect(s.web.reads).toBe(4)
    s.web.allowedUrls.add(urlKey('https://example.org/read-5')!)
    await expect(run(() => readForSession(s, 'https://example.org/read-5'))).rejects.toThrow('本轮读取网页次数已用完')
    expect(state.fetch).toHaveBeenCalledTimes(4)
    rejects.forEach((reject) => reject(new Error('private-query synthetic-key')))
    for (const error of await Promise.all(tasks)) expect(String(error)).not.toMatch(/private-query|synthetic-key/)
    expect(s.web.reads).toBe(4)
  })
  it('returns numbered page passages, method/date metadata and the low-relevance fallback text', async () => {
    const s = session()
    s.web.allowedUrls.add(urlKey(result().url)!)
    const text = await call(buildWebTools(s).tools, 'read_url', { url: result().url, focus: 'unrelated obscure terms' })
    expect(text).toContain('网页《Fixture article》')
    expect(text).toContain('发布于 2029-12-01')
    expect(text).toContain('读取方式（网页）')
    expect(text).toMatch(/（共 \d+ 段，这里是最相关的 3 段）/)
    expect(text).toContain('（这些段落和问题的相关度较低）')
    expect(s.hits).toHaveLength(3)
    expect(s.hits.every((hit) => hit.parentType === 'web' && hit.locator?.startsWith('chars='))).toBe(true)
  })
  it('outputs English reading metadata and uses the user text when focus is omitted', async () => {
    const s = session({ zh: false })
    s.web.userText = 'public fixture https://example.org/article'
    const text = await call(buildWebTools(s).tools, 'read_url', { url: result().url })
    expect(text).toContain('Web "Fixture article"')
    expect(text).toContain('published 2029-12-01')
    expect(text).toContain('read by web')
    expect(text).toMatch(/\(\d+ passages in total; these are the \d+ most relevant\)/)
    expect(text).not.toContain('low relevance')
  })
  it('rejects a rendered main-frame redirect to a blocked site', async () => {
    state.fetch.mockResolvedValue({ ...response('<html><body>Render bootstrap.</body></html>'), status: 403 })
    state.blocked = ['other.example.org']
    state.render.mockImplementation(async (_url, opts) => {
      opts.validateUrl('https://other.example.org/page')
      return { html, finalUrl: 'https://other.example.org/page' }
    })
    const s = session()
    s.web.allowedUrls.add(urlKey(result().url)!)
    await expect(run(() => readForSession(s, result().url))).rejects.toThrow()
    expect(state.render).toHaveBeenCalledTimes(1)
    expect(state.sqlite!.prepare('SELECT COUNT(*) AS n FROM web_pages').get()).toEqual({ n: 0 })
  })
  it('rechecks captured finalUrl after scoring even if the snapshot is cleared while privacy changes', async () => {
    state.fetch.mockImplementation(async (url, opts) => {
      opts?.validateUrl?.(url)
      opts?.validateUrl?.('https://docs.example.org/final')
      return response()
    })
    state.ready.mockImplementationOnce(async () => {
      state.sqlite!.prepare('DELETE FROM web_pages').run()
      state.blocked = ['docs.example.org']
      return false
    })
    const s = session()
    s.web.allowedUrls = new Set([urlKey(result().url)!, urlKey('https://docs.example.org/final')!])
    await expect(run(() => readForSession(s, result().url))).rejects.toThrow()
    expect(state.ready).toHaveBeenCalledTimes(1)
    expect(s.hits).toEqual([])
    expect(state.sqlite!.prepare('SELECT COUNT(*) AS n FROM web_pages').get()).toEqual({ n: 0 })
  })
  it('sanitizes aborted search/read causes before any transport and consumes the reserved attempts', async () => {
    const c = new AbortController(),
      s = session()
    c.abort('private-query synthetic-key')
    const searched = await run(() => searchForSession(s, { query: 'fixture' }, c.signal)).catch((e: unknown) => e)
    const read = await run(() => readForSession(s, result().url, undefined, c.signal)).catch((e: unknown) => e)
    for (const error of [searched, read]) {
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).not.toMatch(/private-query|synthetic-key/)
    }
    expect(state.search).not.toHaveBeenCalled()
    expect(state.fetch).not.toHaveBeenCalled()
    expect(s.web.searches).toBe(1)
    expect(s.web.reads).toBe(1)
  })
})

describe('hit metadata and current snapshot AI policy', () => {
  it('preserves academic metadata, including numeric zero, and never treats snippets as saved snapshots', () => {
    const hit = snippetHit(
      result({
        publishedAt: 0,
        authors: ['Fixture Author'],
        year: 0,
        citations: 0,
        doi: '10.1/fixture',
        venue: 'Fixture venue',
        pdfUrl: 'https://example.org/paper.pdf'
      })
    )
    expect(hit).toMatchObject({
      parentType: 'web',
      parentId: '',
      locator: null,
      snippetOnly: true,
      learnedAt: 0,
      status: null,
      origin: null,
      via: 'web',
      meta: {
        authors: ['Fixture Author'],
        year: 0,
        citations: 0,
        doi: '10.1/fixture',
        venue: 'Fixture venue',
        pdfUrl: 'https://example.org/paper.pdf'
      }
    })
  })
  it('preserves passage suspicion, scores and epoch timestamps in citation metadata', () => {
    const passage = { index: 0, start: 0, end: 4, text: 'Zero', suspicious: true, score: 0 }
    const read = {
      page: {
        id: 'snapshot',
        url: result().url,
        title: 'Title',
        siteName: 'Site',
        publishedAt: 0,
        fetchedAt: 0,
        method: 'fetch' as const,
        text: 'Zero'
      },
      passages: [passage]
    }
    expect(passageHit(read, passage)).toMatchObject({
      score: 0,
      learnedAt: 0,
      updatedAt: 0,
      suspicious: true,
      locator: 'chars=0-4',
      ownerId: 'snapshot:0'
    })
  })
  it.each([false, true])('blocks a snapshot finalUrl after current website privacy changes (incognito=%s)', async (incognito) => {
    state.fetch.mockImplementation(async (url, opts) => {
      opts?.validateUrl?.(url)
      opts?.validateUrl?.('https://docs.example.org/final')
      return response()
    })
    const read = await run(() => readUrl(result().url, { incognito }))
    expect(() => assertPageReadable(read.page.id)).not.toThrow()
    expect(getPage(read.page.id)).toEqual(read.page)
    expect(getPage(read.page.id)).not.toHaveProperty('finalUrl')
    state.blocked = ['docs.example.org']
    expect(() => assertPageReadable(read.page.id)).toThrow()
    expect(getPage(read.page.id)).toEqual(read.page)
    expect(state.sqlite!.prepare('SELECT COUNT(*) AS n FROM web_pages').get()).toEqual({ n: incognito ? 0 : 1 })
  })
  it('retains finalUrl in an incognito clone of a persistent cache entry and checks new source exclusion', async () => {
    state.fetch.mockImplementation(async (url, opts) => {
      opts?.validateUrl?.(url)
      opts?.validateUrl?.('https://docs.example.org/final')
      return response()
    })
    const ordinary = await run(() => readUrl(result().url))
    const clone = await run(() => readUrl(result().url, { incognito: true }))
    expect(clone.page.id).toMatch(/^tmp-/)
    expect(state.fetch).toHaveBeenCalledTimes(1)
    source('excluded-final', 'http://www.docs.example.org/final?utm_source=fixture', { aiExcluded: true })
    expect(() => assertPageReadable(ordinary.page.id)).toThrow()
    expect(() => assertPageReadable(clone.page.id)).toThrow()
    expect(() => assertPageReadable('missing-snapshot')).not.toThrow()
    expect(() => assertPageReadable('tmp-missing-snapshot')).not.toThrow()
  })
})

describe('embedding send privacy boundary', () => {
  const preparedSession = (): AgentSession => {
    const s = session()
    s.web.allowedUrls = new Set([urlKey(result().url)!, urlKey('https://docs.example.org/final')!])
    state.fetch.mockImplementation(async (url, opts) => {
      opts?.validateUrl?.(url)
      opts?.validateUrl?.('https://docs.example.org/final')
      return response()
    })
    state.ready.mockResolvedValue(true)
    // 受控模型发送边界遵守embed第4参数合同；record只发生在同步guard通过之后。
    state.embedding.mockImplementation(async (texts: string[], kind: 'query' | 'doc', _titles?: string[], beforeSend?: () => void) => {
      beforeSend?.()
      state.embeddingSent.push(kind)
      beforeSend?.()
      return texts.map(() => [1, 0])
    })
    return s
  }
  it.each(['initial URL', 'final URL', 'excluded final source', 'cleared snapshot final URL'])(
    'blocks before query/document payload when privacy changes for %s during readiness',
    async (change) => {
      const s = preparedSession()
      state.ready.mockImplementationOnce(async () => {
        if (change === 'initial URL') state.blocked = ['example.org']
        else if (change === 'final URL') state.blocked = ['docs.example.org']
        else if (change === 'cleared snapshot final URL') {
          state.sqlite!.prepare('DELETE FROM web_pages').run()
          state.blocked = ['docs.example.org']
        } else source('excluded-final-before-send', 'https://docs.example.org/final', { aiExcluded: true })
        return true
      })
      const error = await run(() => readForSession(s, result().url)).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).name).toBe('PagePolicyError')
      expect(state.embeddingSent).toEqual([])
      expect(s.hits).toEqual([])
    }
  )
  it('blocks a document payload when finalUrl is excluded between query completion and document send', async () => {
    const s = preparedSession()
    state.embedding.mockImplementation(async (texts: string[], kind: 'query' | 'doc', _titles?: string[], beforeSend?: () => void) => {
      beforeSend?.()
      state.embeddingSent.push(kind)
      if (kind === 'query')
        queueMicrotask(() => source('excluded-final-after-query', 'https://docs.example.org/final', { aiExcluded: true }))
      beforeSend?.()
      return texts.map(() => [1, 0])
    })
    const error = await run(() => readForSession(s, result().url)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('PagePolicyError')
    expect(state.embeddingSent).toEqual(['query'])
    expect(s.hits).toEqual([])
  })
  it('threads a synchronous guard through real scoring and continues both allowed query/document sends', async () => {
    const s = preparedSession()
    const out = await run(() => readForSession(s, result().url))
    expect(state.embeddingSent).toEqual(['query', 'doc'])
    expect(state.embedding.mock.calls.every((args) => typeof args[3] === 'function')).toBe(true)
    expect(out.selected.length).toBeGreaterThan(0)
    expect(out.selected.every((passage) => !passage.fallback)).toBe(true)
  })
  it('stops both payloads and removes the abort cause when cancellation occurs during readiness', async () => {
    const s = preparedSession(),
      c = new AbortController()
    state.ready.mockImplementationOnce(async () => {
      c.abort('private-query synthetic-key')
      return true
    })
    const error = await run(() => readForSession(s, result().url, undefined, c.signal)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).not.toMatch(/private-query|synthetic-key/)
    expect(state.embeddingSent).toEqual([])
    expect(s.web.reads).toBe(1)
  })
  it.each([false, true])('protects the post-return captured guard after clearing the snapshot (blockFinal=%s)', async (blockFinal) => {
    const s = preparedSession()
    const out = await run(() => readForSession(s, result().url))
    expect(state.embeddingSent).toEqual(['query', 'doc'])
    state.sqlite!.prepare('DELETE FROM web_pages').run()
    expect(getPage(out.read.page.id)).toBeNull()
    state.embeddingSent = []
    if (blockFinal) state.blocked = ['docs.example.org']
    const candidate = {
      pageId: out.read.page.id,
      url: out.read.page.url,
      title: out.read.page.title,
      text: out.selected[0].text,
      site: out.read.page.siteName,
      publishedAt: out.read.page.publishedAt,
      fetchedAt: out.read.page.fetchedAt
    }
    if (blockFinal) {
      await expect(
        run(() => scoreWeb([candidate], s.web.userText, { timeSensitive: false, beforeSend: out.assertReadable }))
      ).rejects.toThrow()
      expect(state.embeddingSent).toEqual([])
    } else {
      expect(out.assertReadable).toBeTypeOf('function')
      const scored = await run(() => scoreWeb([candidate], s.web.userText, { timeSensitive: false, beforeSend: out.assertReadable }))
      expect(scored).toHaveLength(1)
      expect(state.embeddingSent).toEqual(['query', 'doc'])
    }
    expect(s.web.reads).toBe(1)
  })
  it('registers a page guard for direct read_url output that survives clearing and rejects a newly excluded final source', async () => {
    const s = preparedSession()
    await call(buildWebTools(s).tools, 'read_url', { url: result().url })
    expect(s.hits.length).toBeGreaterThan(0)
    const pageId = s.hits[0].parentId
    const guard = s.web.pageGuards?.get(pageId)
    expect(guard).toBeTypeOf('function')
    state.sqlite!.prepare('DELETE FROM web_pages').run()
    expect(getPage(pageId)).toBeNull()
    expect(() => guard!()).not.toThrow()
    source('direct-excluded-final', 'http://www.docs.example.org/final?utm_source=fixture', { aiExcluded: true })
    expect(() => guard!()).toThrow()
    expect(s.web.reads).toBe(1)
  })
})
