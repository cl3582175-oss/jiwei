import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { controlledContextProfile } from '../ai/__tests__/contextBudgetFixture'

type Wire = {
  model: string
  messages: { role: string; content: string }[]
  tools: { function: { name: string; parameters: { properties: Record<string, unknown> } } }[]
}
const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  calls: [] as { kind: 'queries' | 'score'; body: Wire; output: unknown }[],
  searches: [] as unknown[],
  beforeResult: null as null | ((kind: 'queries' | 'score') => void),
  scoreAll: false,
  transport: vi.fn()
}))
vi.mock('../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => fixture.db,
  getSqlite: () => fixture.connection,
  dataDir: () => join(fixture.directory, 'data'),
  assetsDir: () => join(fixture.directory, 'data/assets'),
  onDatabaseClosing: () => () => {}
}))
vi.mock('electron', async () => {
  const { requestFromFetch } = await import('../../lib/__tests__/electronRequestFixture')
  return {
    app: {
      getPath: () => fixture.directory,
      getAppPath: () => process.cwd(),
      getLocale: () => 'en',
      isPackaged: false,
      on() {},
      once() {}
    },
    net: { fetch: fixture.transport, request: requestFromFetch((url, options) => fixture.transport(url, options)) },
    nativeTheme: {},
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { on() {}, handle() {} }
  }
})
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../mcp/secrets', () => ({ openJson: () => 'controlled-search-key', sealJson: () => Buffer.from('controlled-search-marker') }))
vi.mock('../ai/embedding', async (original) => ({ ...(await original<object>()), isReady: async () => false }))
vi.mock('../ai/model', async (original) => {
  const actual = await original<typeof import('../ai/model')>()
  return {
    buildModel: (options: Parameters<typeof actual.buildModel>[0]) => ({
      ...actual.buildModel(options),
      contextProfile: controlledContextProfile('fixture')
    })
  }
})

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../db/derivedPayloads'
import { closeProfileDb } from '../../db/profile'
import { currentRepresentationVault } from '../ai/requestReader'
import { captureRootMetadataDependencies } from '../ai/evidenceDependencies'
import { newId } from '../../lib/ids'
import { getSettings, setSettings } from '../settings'
import { saveGoal } from '../progress'
import { runDaily, dailyStatus } from '../discover/daily'
import { upsertCandidate } from '../discover/feeds'
import { publishPick, act, dailyDeliveries } from '../discover/items'
import { capturePickEvidence } from '../discover/itemEvidence'
import { captureInboxEvidence } from '../inboxEvidence'
import { privacyFingerprint } from '../ai/privacy'
import { discoveryContext } from '../discover/context'
import { saveBackend } from '../retrieval/backends/store'
import { stopJobsAndWait } from '../jobs'
import { onMainEvent } from '../../events'
import type { ParsedItem } from '../../lib/feedParser'
import type { DiscoveryScore } from '@shared/discover'
import { PickScore } from '@shared/discover'
import { canReadSource } from '../attachmentsAccess'
import { importContent } from '../sources'
import * as sourceAssets from '../assets'
import { captureSourceEvidenceUpdate, protectSourceEvidence } from '../sourceEvidence'

const vaultId = 'daily-discovery-fixture',
  goalTitle = 'Arithmetic practice',
  stops: (() => void)[] = [],
  firstUrl = 'https://resource.example.org/one',
  secondUrl = 'https://unselected.example.org/two'
let db: Database.Database, goalId: string
const parsed = (url: string, title: string, summary = 'A public original about retrieval practice.'): ParsedItem => ({
  url,
  title,
  summary,
  author: null,
  publishedAt: null,
  audioUrl: null,
  pdfUrl: null
})
const candidate = (url = firstUrl, title = 'CANDIDATE_ONE_SENTINEL') => upsertCandidate(parsed(url, title), 'feed', 'feed')
const score = (id: string, title = goalTitle) => ({
  id,
  relevance: 5,
  novelty: 5,
  credibility: 4,
  depth: 4,
  minutes: 10,
  reason: `${title} benefits from retrieval practice.`,
  gap: 'Checking calculation',
  related: [],
  goalIds: [goalId],
  diverse: false,
  news: false
})
function parentGraph() {
  return captureRootMetadataDependencies(
    currentRepresentationVault(),
    newId(),
    { vaultId, entityType: 'source', entityId: 'parent' },
    { view: 'daily-parent' }
  )
}
async function transport(_url: unknown, options?: RequestInit): Promise<Response> {
  const body = JSON.parse(String(options?.body))
  if ('query' in body && !('messages' in body)) {
    fixture.searches.push(body)
    return Response.json({
      data: {
        webPages: {
          value: [
            { url: firstUrl, name: 'CANDIDATE_ONE_SENTINEL', title: 'CANDIDATE_ONE_SENTINEL', summary: 'SEARCH_RESULT_SENTINEL' },
            {
              url: secondUrl,
              name: 'UNSELECTED_CANDIDATE_SENTINEL',
              title: 'UNSELECTED_CANDIDATE_SENTINEL',
              summary: 'UNSELECTED_SEARCH_SENTINEL'
            }
          ]
        }
      }
    })
  }
  const wire = body as Wire,
    properties = wire.tools[0].function.parameters.properties,
    kind = 'queries' in properties ? 'queries' : 'score',
    text = wire.messages.find((message) => message.role === 'user')!.content,
    data = JSON.parse(/<external-data[^>]*>\s*([\s\S]*?)\s*<\/external-data>/.exec(text)![1]),
    chosen =
      kind === 'score'
        ? (data.candidates.find((c: { title: string }) => c.title === 'CANDIDATE_ONE_SENTINEL') ?? data.candidates[0])
        : null,
    output =
      kind === 'queries'
        ? { queries: ['addition retrieval practice', 'calculation practice', 'checking addition'] }
        : {
            items: (fixture.scoreAll ? data.candidates : [chosen]).map((candidate: { id: string }) =>
              score(candidate.id, data.context.directions[0].title)
            )
          }
  fixture.calls.push({ kind, body: wire, output })
  fixture.beforeResult?.(kind)
  const chunk = {
      id: 'daily-controlled',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              { index: 0, id: 'daily-submit', type: 'function', function: { name: 'submit', arguments: JSON.stringify(output) } }
            ]
          },
          finish_reason: null
        }
      ]
    },
    end = {
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
    }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' }
  })
}
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-daily-deps-'))
  mkdirSync(join(fixture.directory, 'data'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'data'),
      vaults: [{ id: vaultId, name: 'Daily', path: join(fixture.directory, 'data') }]
    })
  )
  db = openKnowledgeConnection(join(fixture.directory, 'data/jiwei.db'))
  fixture.connection = db
  fixture.db = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(fixture.db, { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('parent','Original','file',1,1,1)").run()
  db.prepare(
    `INSERT INTO providers(id,kind,name,base_url,models,model_caps,created_at,updated_at) VALUES('fixture','ollama','Fixture','http://127.0.0.1:1','["fixture"]','{"fixture":{"reportedContext":1000000}}',1,1)`
  ).run()
  db.prepare(
    "INSERT INTO feeds(id,url,title,kind,enabled,last_fetched_at,created_at,updated_at) VALUES('feed','https://feed.example.org/rss','Fixture feed','rss',1,?,?,?)"
  ).run(Date.now(), Date.now(), Date.now())
  const settings = getSettings()
  setSettings({
    discover: { ...settings.discover, useSearch: false, dailyBudget: 1000, dailyLimit: 5 },
    ai: { ...settings.ai, chat: { providerId: 'fixture', model: 'fixture' } }
  })
  goalId = saveGoal({ title: goalTitle }, parentGraph()).id
  fixture.calls = []
  fixture.searches = []
  fixture.beforeResult = null
  fixture.scoreAll = false
  fixture.transport.mockImplementation(transport)
})
afterEach(async () => {
  stops.splice(0).forEach((stop) => stop())
  vi.useRealTimers()
  await stopJobsAndWait()
  closeProfileDb()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('T056 daily scoring binds its actual context and every submitted candidate, including an unselected URL', async () => {
  const first = candidate()
  candidate(secondUrl, 'UNSELECTED_CANDIDATE_SENTINEL')
  expect(await runDaily()).toMatchObject({ status: 'ok', picked: 1 })
  const captured = capturePickEvidence(first)
  expect(captured).not.toBeNull()
  expect(JSON.stringify(captured!.graph)).toContain('parent')
  expect(JSON.stringify(captured!.graph)).toContain(secondUrl)
  const item = db.prepare('SELECT inbox_id FROM feed_items WHERE id=?').get(first) as { inbox_id: string }
  expect(captureInboxEvidence(item.inbox_id)).not.toBeNull()
  const settings = getSettings()
  setSettings({ browser: { ...settings.browser, aiBlockedSites: ['unselected.example.org'] } })
  expect(capturePickEvidence(first)).toBeNull()
  expect(captureInboxEvidence(item.inbox_id)).toBeNull()
  expect(db.prepare('SELECT text FROM inbox_items WHERE id=?').get(item.inbox_id)).toEqual({ text: expect.stringContaining(goalTitle) })
})

it('T056 generated query ancestry survives search results, scoring and delivery', async () => {
  saveBackend({ id: 'bocha', enabled: true, key: 'controlled-search-key' })
  const settings = getSettings()
  setSettings({ discover: { ...settings.discover, useSearch: true } })
  expect(await runDaily()).toMatchObject({ status: 'ok', picked: 1 })
  expect(fixture.searches).toHaveLength(3)
  const item = db.prepare('SELECT id FROM feed_items WHERE url=?').get(firstUrl) as { id: string },
    raw = db.prepare('SELECT value FROM meta WHERE key=?').get('discover-item-evidence:' + item.id) as { value: string }
  expect(raw).toBeTruthy()
  expect(JSON.parse(raw.value).steps.map((s: { purpose: string }) => s.purpose)).toEqual(['discover.queries', 'discover.score'])
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  expect(capturePickEvidence(item.id)).toBeNull()
})

it('T056 unavailable candidate similarity retains only availability codes in its audit', async () => {
  candidate()
  expect(await runDaily()).toMatchObject({ status: 'ok', picked: 1 })
  const row = db.prepare("SELECT summary,detail FROM agent_audit WHERE tool='discover.similarity'").get() as {
    summary: string
    detail: string
  }
  expect(row).toBeTruthy()
  expect(JSON.parse(row.detail)).toEqual({ unavailable: [{ availability: 'not_ready', reasonCodes: ['RETRIEVAL_NOT_READY'] }] })
  expect(JSON.stringify(row)).not.toContain('CANDIDATE_ONE_SENTINEL')
  expect(JSON.stringify(row)).not.toContain(goalTitle)
})

it('T056 late raw candidate changes retire scoring before any pick or inbox is published', async () => {
  const id = candidate()
  fixture.beforeResult = (kind) => {
    if (kind === 'score') upsertCandidate(parsed(firstUrl, 'CHANGED_RAW_SENTINEL'), 'feed', 'feed', true)
  }
  expect(await runDaily()).toMatchObject({ status: 'error', picked: 0 })
  expect(db.prepare('SELECT title,score FROM feed_items WHERE id=?').get(id)).toEqual({ title: 'CHANGED_RAW_SENTINEL', score: null })
  expect(db.prepare('SELECT count(*) n FROM inbox_items').get()).toEqual({ n: 0 })
})

it('T056 missing direction provenance is unavailable rather than a known empty learner context', async () => {
  db.prepare('DELETE FROM meta WHERE key=?').run('goal-evidence:' + goalId)
  expect(await runDaily()).toMatchObject({ status: 'error', picked: 0 })
  expect(fixture.calls).toEqual([])
  expect(dailyStatus().message).toMatch(/unavailable|permission|source/i)
})

it('T056 legacy feedback cannot inherit a newly authenticated card instead of its own historical input', async () => {
  const id = candidate(),
    oldScore: DiscoveryScore = { ...score(id), privacySignature: privacyFingerprint() }
  publishPick(id, oldScore, undefined, true, { graph: parentGraph() })
  db.prepare(
    "INSERT INTO discover_feedback(id,item_id,action,at,topic,reason) VALUES('legacy-feedback',?,'dismiss',?,'LEGACY_FEEDBACK_SENTINEL',NULL)"
  ).run(id, Date.now())
  expect(JSON.stringify(discoveryContext().facts)).not.toContain('LEGACY_FEEDBACK_SENTINEL')
})

it.each(['graph', 'commit'] as const)('T056 daily %s failure rolls back publication and can be retried', async (failure) => {
  candidate()
  const events: unknown[] = []
  stops.push(
    onMainEvent('inbox:changed', () => {
      events.push(true)
    })
  )
  if (failure === 'graph')
    db.exec(
      "CREATE TEMP TRIGGER fail_daily BEFORE INSERT ON meta WHEN NEW.key LIKE 'discover-item-evidence:%' BEGIN SELECT RAISE(ABORT,'daily graph failure'); END"
    )
  else
    db.exec(
      "CREATE TABLE failed_daily(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_daily AFTER INSERT ON inbox_items BEGIN INSERT INTO failed_daily VALUES('missing'); END"
    )
  expect(await runDaily()).toMatchObject({ status: 'error', picked: 0 })
  expect(db.prepare('SELECT count(*) n FROM inbox_items').get()).toEqual({ n: 0 })
  expect(dailyDeliveries()).toEqual([])
  expect(events).toEqual([])
  db.exec('DROP TRIGGER fail_daily')
  expect(await runDaily()).toMatchObject({ status: 'ok', picked: 1 })
  expect(fixture.calls).toHaveLength(failure === 'commit' ? 1 : 2)
})

it('T056 budget exhaustion delivers only completed authorized scores and retains exactly the submitted batch', async () => {
  for (let i = 0; i < 11; i++) candidate(`https://budget.example.org/entry-${i}/end`, 'Budget practice ' + i)
  let changed = false
  stops.push(
    onMainEvent('discover:changed', () => {
      if (changed || (db.prepare("SELECT count(*) n FROM feed_items WHERE status='scored'").get() as { n: number }).n === 0) return
      changed = true
      const settings = getSettings()
      setSettings({ discover: { ...settings.discover, dailyBudget: 0 } })
    })
  )
  expect(await runDaily()).toMatchObject({ status: 'budget', picked: 1 })
  expect(fixture.calls).toHaveLength(1)
  const call = fixture.calls[0],
    data = JSON.parse(
      /<external-data[^>]*>\s*([\s\S]*?)\s*<\/external-data>/.exec(call.body.messages.find((m) => m.role === 'user')!.content)![1]
    ) as { candidates: { id: string; url: string }[] },
    output = call.output as { items: { id: string }[] },
    captured = capturePickEvidence(output.items[0].id)!,
    urls = new Set(captured.graph.dependencies.flatMap((edge) => (edge.parent.type === 'web_metadata' ? [edge.parent.url] : [])))
  expect(data.candidates).toHaveLength(10)
  for (const input of data.candidates) expect(urls.has(input.url)).toBe(true)
  const unsubmitted = db.prepare('SELECT id,url FROM feed_items').all() as { id: string; url: string }[]
  for (const input of unsubmitted.filter((input) => !data.candidates.some((sent) => sent.id === input.id)))
    expect(urls.has(input.url)).toBe(false)
  const record = db.prepare('SELECT value FROM meta WHERE key=?').get('discover-item-evidence:' + output.items[0].id) as { value: string },
    step = JSON.parse(record.value).steps.at(-1)
  // Logical receipts cover the validated value consumed by the producer.
  // Zod orders the public score fields before the extended candidate ID.
  const consumed = {
    items: (call.output as { items: ({ id: string } & DiscoveryScore)[] }).items.map(({ id, ...value }) => ({
      ...PickScore.parse(value),
      id
    }))
  }
  expect(step).toMatchObject({
    systemHash: payloadHash(call.body.messages.find((m) => m.role === 'system')!.content),
    promptHash: payloadHash(call.body.messages.find((m) => m.role === 'user')!.content),
    resultHash: payloadHash(JSON.stringify(consumed))
  })
})

it('T056 an unbound cached search candidate cannot enter similarity or scoring from its public-looking URL', async () => {
  db.prepare(
    "INSERT INTO feed_items(id,url,title,summary,origin,fetched_at,created_at,updated_at) VALUES('legacy','https://legacy.example.org/item','LEGACY_CANDIDATE_SENTINEL','LEGACY_RAW_SENTINEL','search',?,?,?)"
  ).run(Date.now(), Date.now(), Date.now())
  expect(await runDaily()).toMatchObject({ status: 'error', picked: 0 })
  expect(fixture.calls).toEqual([])
  expect(dailyStatus().message).toMatch(/unavailable|permission|source/i)
  expect(db.prepare("SELECT summary FROM feed_items WHERE id='legacy'").get()).toEqual({ summary: 'LEGACY_RAW_SENTINEL' })
})

it('T056 saving a web pick preserves all prior input restrictions in the new source', async () => {
  const id = candidate()
  candidate(secondUrl, 'UNSELECTED_CANDIDATE_SENTINEL')
  expect(await runDaily()).toMatchObject({ status: 'ok', picked: 1 })
  const saved = await act({ itemId: id, action: 'save' })
  expect(saved.sourceId).toBeTruthy()
  expect(canReadSource(saved.sourceId!, null, db)).toBe(true)
  const settings = getSettings()
  setSettings({ browser: { ...settings.browser, aiBlockedSites: ['unselected.example.org'] } })
  expect(canReadSource(saved.sourceId!, null, db)).toBe(false)
})

it('T056 a downloaded PDF retains every actual redirect site in its saved source', async () => {
  const pdfUrl = 'https://pdf-origin.example.org/document.pdf',
    finalUrl = 'https://pdf-cdn.example.org/final.pdf',
    id = upsertCandidate({ ...parsed(firstUrl, 'CANDIDATE_ONE_SENTINEL'), pdfUrl }, 'feed', 'feed')
  expect(await runDaily()).toMatchObject({ status: 'ok', picked: 1 })
  const urls: string[] = []
  fixture.transport.mockImplementation(async (url: string) => {
    urls.push(url)
    return url === pdfUrl
      ? new Response(null, { status: 302, headers: { location: finalUrl } })
      : new Response('%PDF-1.7\ncontrolled original PDF bytes', { headers: { 'content-type': 'application/pdf' } })
  })
  const saved = await act({ itemId: id, action: 'save' })
  expect(urls).toEqual([pdfUrl, finalUrl])
  expect(canReadSource(saved.sourceId!, null, db)).toBe(true)
  const settings = getSettings()
  setSettings({ browser: { ...settings.browser, aiBlockedSites: ['pdf-cdn.example.org'] } })
  expect(canReadSource(saved.sourceId!, null, db)).toBe(false)
  expect(db.prepare('SELECT url FROM sources WHERE id=?').get(saved.sourceId)).toEqual({ url: pdfUrl })
})

it('T056 downloaded source provenance and its row roll back together before notifications or jobs', async () => {
  const before = db.prepare('SELECT count(*) n FROM sources').get(),
    jobs = db.prepare('SELECT count(*) n FROM jobs').get(),
    events: unknown[] = []
  stops.push(
    onMainEvent('sources:changed', () => {
      events.push(true)
    })
  )
  let sourceId = ''
  await expect(
    importContent('original.txt', 'text/plain', Buffer.from('SOURCE_IMPORT_ROLLBACK_SENTINEL'), {
      title: 'Downloaded original',
      onCreated(id) {
        sourceId = id
        expect(db.inTransaction).toBe(true)
        protectSourceEvidence(id, parentGraph())
        throw new Error('controlled receipt failure')
      }
    })
  ).rejects.toThrow('controlled receipt failure')
  expect(db.prepare('SELECT count(*) n FROM sources').get()).toEqual(before)
  expect(db.prepare('SELECT value FROM meta WHERE key=?').get('source-evidence-owner:' + sourceId)).toBeUndefined()
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(jobs)
  expect(events).toEqual([])
})

it('T056 a real downloaded asset cannot attach its source to a replaced database owner after await', async () => {
  const actual = sourceAssets.importBytes,
    owner = fixture.db,
    imported = vi.spyOn(sourceAssets, 'importBytes').mockImplementation(async (...args) => {
      const result = await actual(...args)
      fixture.db = drizzle(db)
      return result
    }),
    onCreated = vi.fn()
  try {
    await expect(
      importContent('owner.txt', 'text/plain', Buffer.from('SOURCE_IMPORT_OWNER_SENTINEL'), {
        title: 'Owner-bound original',
        onCreated
      })
    ).rejects.toThrow('SOURCE_IMPORT_OWNER_CHANGED')
    expect(db.prepare("SELECT id FROM sources WHERE title='Owner-bound original'").get()).toBeUndefined()
    expect(onCreated).not.toHaveBeenCalled()
  } finally {
    imported.mockRestore()
    fixture.db = owner
  }
})

it('T056 asset deduplication preserves the existing source ancestry without resealing it', async () => {
  const bytes = Buffer.from('SOURCE_IMPORT_DUPLICATE_SENTINEL'),
    saved = await importContent('duplicate.txt', 'text/plain', bytes, {
      title: 'First original',
      onCreated: (id) => protectSourceEvidence(id, parentGraph())
    }),
    onCreated = vi.fn()
  expect(canReadSource(saved.id, null, db)).toBe(true)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  const duplicate = await importContent('duplicate.txt', 'text/plain', bytes, { title: 'New title', onCreated })
  expect(duplicate.id).toBe(saved.id)
  expect(duplicate.title).toBe('First original')
  expect(onCreated).not.toHaveBeenCalled()
  expect(canReadSource(saved.id, null, db)).toBe(false)
})

it('T056 a fetched source retains the newly observed redirect through later local edits', async () => {
  const saved = await importContent('fetched.txt', 'text/plain', Buffer.from('FETCHED_SOURCE_REDIRECT_SENTINEL'), {
      title: 'Fetched original',
      url: firstUrl,
      onCreated: (id) => protectSourceEvidence(id, parentGraph())
    }),
    lineage = captureSourceEvidenceUpdate(saved.id),
    redirectUrl = 'https://fetched-cdn.example.org/original'
  db.transaction(() => {
    lineage.assertCurrent()
    db.prepare('UPDATE sources SET title=? WHERE id=?').run('Fetched parsed title', saved.id)
    lineage.sealAfterChange([redirectUrl])
  })()
  const edited = captureSourceEvidenceUpdate(saved.id)
  db.transaction(() => {
    edited.assertCurrent()
    db.prepare('UPDATE sources SET title=? WHERE id=?').run('User title', saved.id)
    edited.sealAfterChange()
  })()
  expect(canReadSource(saved.id, null, db)).toBe(true)
  const settings = getSettings()
  setSettings({ browser: { ...settings.browser, aiBlockedSites: ['fetched-cdn.example.org'] } })
  expect(canReadSource(saved.id, null, db)).toBe(false)
})

it('T056 refreshing a remedy as a daily candidate never creates a phantom daily delivery', async () => {
  const id = candidate()
  publishPick(id, { ...score(id), privacySignature: privacyFingerprint() }, 'controlled-remedy', false, { graph: parentGraph() })
  expect(dailyDeliveries()).toEqual([])
  upsertCandidate(parsed(firstUrl, 'CANDIDATE_ONE_SENTINEL'), 'feed', 'feed', true)
  expect(dailyDeliveries()).toEqual([])
  db.exec(
    "CREATE TABLE failed_quota(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_quota AFTER INSERT ON inbox_items BEGIN INSERT INTO failed_quota VALUES('missing'); END"
  )
  expect(await runDaily()).toMatchObject({ status: 'error', picked: 0 })
  expect(dailyDeliveries()).toEqual([])
  expect(db.prepare('SELECT status,picked_at,remedy_id FROM feed_items WHERE id=?').get(id)).toEqual({
    status: 'scored',
    picked_at: null,
    remedy_id: null
  })
  db.exec('DROP TRIGGER fail_quota')
  expect(await runDaily()).toMatchObject({ status: 'ok', picked: 1 })
  expect(dailyDeliveries()).toHaveLength(1)
  expect(fixture.calls).toHaveLength(1)
})

it('T056 completed score cache is retired when actual learner facts change before retry', async () => {
  candidate()
  db.exec(
    "CREATE TABLE failed_retry(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_retry AFTER INSERT ON inbox_items BEGIN INSERT INTO failed_retry VALUES('missing'); END"
  )
  expect(await runDaily()).toMatchObject({ status: 'error', picked: 0 })
  db.exec('DROP TRIGGER fail_retry')
  saveGoal({ id: goalId, title: 'Changed arithmetic direction' })
  expect(await runDaily()).toMatchObject({ status: 'ok', picked: 1 })
  expect(fixture.calls).toHaveLength(2)
  expect(JSON.stringify(fixture.calls[1].body)).toContain('Changed arithmetic direction')
  expect(JSON.stringify(fixture.calls[1].body)).not.toContain(goalTitle)
})

it('T056 changing a candidate feed association without its timestamp retires a pending score', async () => {
  candidate()
  const other = saveGoal({ title: 'Other authored direction' })
  fixture.beforeResult = (kind) => {
    if (kind === 'score') db.prepare("UPDATE feeds SET goal_id=? WHERE id='feed'").run(other.id)
  }
  expect(await runDaily()).toMatchObject({ status: 'error', picked: 0 })
  expect(fixture.calls).toHaveLength(1)
  expect(db.prepare('SELECT count(*) n FROM inbox_items').get()).toEqual({ n: 0 })
})

it('T056 fresh public input can be scored anew while an earlier feedback topic retains its revoked ancestry', async () => {
  const id = candidate(firstUrl, 'OLD_FEEDBACK_TOPIC_SENTINEL'),
    oldScore: DiscoveryScore = { ...score(id), privacySignature: privacyFingerprint() }
  publishPick(id, oldScore, undefined, true, { graph: parentGraph() })
  await act({ itemId: id, action: 'read' })
  const oldInbox = (db.prepare('SELECT inbox_id FROM feed_items WHERE id=?').get(id) as { inbox_id: string }).inbox_id
  expect(discoveryContext().facts.feedback).toHaveLength(1)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  goalId = saveGoal({ title: 'Independent arithmetic practice' }).id
  const next = Date.now() + 86400000
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(next)
  db.prepare("UPDATE feeds SET last_fetched_at=? WHERE id='feed'").run(Date.now())
  upsertCandidate(parsed(firstUrl, 'CANDIDATE_ONE_SENTINEL', 'NEW_PUBLIC_ORIGINAL_SENTINEL'), 'feed', 'feed', true)
  expect(await runDaily()).toMatchObject({ status: 'ok', picked: 1 })
  expect(capturePickEvidence(id)).not.toBeNull()
  expect(JSON.stringify(discoveryContext().facts.feedback)).not.toContain('OLD_FEEDBACK_TOPIC_SENTINEL')
  expect(JSON.stringify(fixture.calls)).not.toContain('OLD_FEEDBACK_TOPIC_SENTINEL')
  expect(captureInboxEvidence(oldInbox)).toBeNull()
  expect(db.prepare('SELECT topic FROM discover_feedback ORDER BY at').all()).toEqual([
    { topic: expect.stringContaining('OLD_FEEDBACK_TOPIC_SENTINEL') }
  ])
})

it('T056 a later delivery failure rolls back every pick in the same publication transaction', async () => {
  candidate()
  candidate(secondUrl, 'UNSELECTED_CANDIDATE_SENTINEL')
  fixture.scoreAll = true
  const events: unknown[] = []
  stops.push(
    onMainEvent('inbox:changed', () => {
      events.push(true)
    })
  )
  db.exec(
    "CREATE TABLE failed_batch(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_batch AFTER INSERT ON inbox_items WHEN NEW.text LIKE '%UNSELECTED_CANDIDATE_SENTINEL%' BEGIN INSERT INTO failed_batch VALUES('missing'); END"
  )
  expect(await runDaily()).toMatchObject({ status: 'error', picked: 0 })
  expect(db.prepare('SELECT count(*) n FROM inbox_items').get()).toEqual({ n: 0 })
  expect(dailyDeliveries()).toEqual([])
  expect(events).toEqual([])
  db.exec('DROP TRIGGER fail_batch')
  expect(await runDaily()).toMatchObject({ status: 'ok', picked: 2 })
  expect(fixture.calls).toHaveLength(1)
})
