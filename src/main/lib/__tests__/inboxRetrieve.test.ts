import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
const state = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as Database.Database | null,
  dir: '',
  ready: true,
  failure: '' as string,
  inputs: [] as string[],
  generation: 0,
  beforeCount: null as (() => void) | null,
  beforeSimilarityReply: null as (() => void) | null,
  page: null as { id: string; scope: string; incognito: boolean; view: { webContents: { getURL(): string } } } | null,
  pageText: '',
  sensitive: false,
  prompts: [] as { purpose?: string; prompt: string }[]
}))
vi.mock('../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => state.db,
  getSqlite: () => state.sqlite,
  dataDir: () => state.dir,
  assetsDir: () => join(state.dir, 'assets')
}))
vi.mock('electron', () => ({
  app: { getPath: () => state.dir, getAppPath: () => process.cwd(), isPackaged: false, getLocale: () => 'en', once() {}, on() {} },
  BrowserWindow: { getAllWindows: () => [] },
  utilityProcess: {
    fork: () => {
      const thread = new Worker(similarityWorker),
        events = new EventEmitter()
      workers.add(thread)
      thread.on('message', (data) => {
        if (data.ok) state.beforeSimilarityReply?.()
        events.emit('message', data)
      })
      thread.on('exit', (code) => {
        workers.delete(thread)
        events.emit('exit', code)
      })
      return Object.assign(events, {
        postMessage: (payload: unknown) => thread.postMessage(payload),
        kill: () => void thread.terminate()
      })
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../services/ai/localEmbedding', async (original) => ({
  ...(await original<object>()),
  withEmbeddingSession: async (operation: (session: LocalEmbeddingSession) => Promise<unknown>) => {
    if (!state.ready) throw new Error('CONTROLLED_MODEL_UNAVAILABLE')
    return operation(transport)
  },
  withInstalledEmbeddingSession: async (
    operation: (session: LocalEmbeddingSession) => Promise<unknown>,
    owner: { assertCurrent(): void }
  ) => {
    owner.assertCurrent()
    if (!state.ready) throw new Error('CONTROLLED_MODEL_UNAVAILABLE')
    return operation(transport)
  }
}))
vi.mock('../../services/ai/structured', async (original) => ({
  ...(await original<object>()),
  structured: async (options: { purpose?: string; prompt: string; guard?: () => void }) => {
    options.guard?.()
    state.prompts.push(options)
    if (options.purpose === 'inbox')
      return {
        suggestions: JSON.parse(options.prompt).items.map((item: { id: string }) => ({
          id: item.id,
          suggestion: { type: 'idea', action: 'keep', reason: 'controlled fixture' }
        }))
      }
    if (options.purpose === 'discover.score') return { items: [] }
    if (options.purpose === 'lens')
      return { course: '', lecture: '', outline: [], concepts: [], examples: [], emphasis: [], qa: [], assignments: [], rows: [] }
    throw new Error('UNEXPECTED_CONTROLLED_GENERATION')
  }
}))
vi.mock('../../services/browser/manager', () => ({
  getTab: () => state.page,
  isSensitive: () => state.sensitive,
  inPage: async () => ({ url: state.page!.view.webContents.getURL(), title: 'Fixture page', text: state.pageText, selection: '' })
}))
import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../db/derivedPayloads'
import { similarTo } from '../../services/ai/retrieve'
import {
  captureInboxSimilarity,
  captureFeedSimilarity,
  captureLensSimilarity,
  capturePageSimilarity,
  type SimilarityInput
} from '../../services/ai/similarityInput'
import { closeProfileDb } from '../../db/profile'
import { registerLensJobs } from '../../services/lenses'
import { enqueue, startJobs, stopJobsAndWait } from '../../services/jobs'
import { triage } from '../../services/inbox'
import { sealInboxInputEvidence } from '../../services/inboxEvidence'
import { runDaily } from '../../services/discover/daily'
import { sealCandidateEvidence } from '../../services/discover/candidateEvidence'
import { saveGoal } from '../../services/progress'
import { scheduleRelated } from '../../services/browser/pages'
import * as events from '../../events'
import { transcriptRevision } from '../../services/recordingContext'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../../services/ai/embeddingProfile'
import type { LocalEmbeddingSession } from '../../services/ai/localEmbedding'
import { publishSelectedCorpus, type SelectedFixtureRoot } from '../../services/ai/__tests__/selectedRetrievalFixture'
const vaultId = 'similarity-fixture'
const transport: LocalEmbeddingSession = {
  artifactHash: 'a'.repeat(64),
  runtimeHash: 'b'.repeat(64),
  configurationIdentity: 'similarity-fixture',
  maxInputTokens: { state: 'known', value: 128 },
  assertCurrent() {},
  count: async (text) => {
    state.beforeCount?.()
    return { state: 'known', value: text.length }
  },
  embed: async (texts) => {
    state.inputs.push(...texts)
    if (state.failure) throw new Error('CONTROLLED_TRANSPORT_FAILURE')
    return texts.map((text) => (text.includes('TAIL-ONLY-MARKER') ? [0, 1, ...Array(766).fill(0)] : [1, ...Array(767).fill(0)]))
  }
}
const roots: SelectedFixtureRoot[] = []
const leases: SimilarityInput[] = []
const workers = new Set<Worker>()
let workerDirectory: string
let similarityWorker: string
beforeAll(async () => {
  workerDirectory = mkdtempSync(join(tmpdir(), 'jiwei-similarity-worker-'))
  similarityWorker = join(workerDirectory, 'worker.cjs')
  // Use the real utility worker dispatcher and SQLite inside a standalone Node
  // worker. Only Electron's message port is adapted for the Vitest runtime.
  await build({
    entryPoints: ['src/worker/index.ts'],
    outfile: similarityWorker,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(resolve('src/worker/index.ts')).href) },
    logLevel: 'silent',
    banner: {
      js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});
      const { parentPort } = require('node:worker_threads');
      process.parentPort = {
        on: (event, listener) => parentPort.on(event, data => listener({ data })),
        postMessage: data => parentPort.postMessage(data)
      };`
    }
  })
})
afterAll(async () => {
  await Promise.all([...workers].map((worker) => worker.terminate()))
  rmSync(workerDirectory, { recursive: true, force: true })
})
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'jiwei-similarity-selected-'))
  state.sqlite = openKnowledgeConnection(join(state.dir, 'jiwei.db'))
  state.sqlite.loadExtension(getLoadablePath())
  registerPayloadFunctions(state.sqlite)
  state.db = drizzle(state.sqlite)
  migrate(state.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(state.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: state.dir, vaults: [{ id: vaultId, name: 'Fixture', path: state.dir }] })
  )
  state.sqlite.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(JSON.stringify({ embedding: { mode: 'local' } }))
  state.ready = true
  state.failure = ''
  state.inputs = []
  state.generation = 0
  state.beforeCount = null
  state.beforeSimilarityReply = null
  state.page = null
  state.pageText = ''
  state.sensitive = false
  state.prompts = []
  leases.length = 0
  roots.length = 0
})
afterEach(async () => {
  await stopJobsAndWait()
  closeProfileDb()
  for (const lease of leases) lease.release()
  state.sqlite?.close()
  rmSync(state.dir, { recursive: true, force: true })
})
function note(id: string, text: string, options: { excluded?: boolean; status?: 'active' | 'outdated'; vectors?: number[][] } = {}) {
  state
    .sqlite!.prepare('INSERT INTO notes(id,title,ai_excluded,status,learned_at,edited_at,created_at,updated_at) VALUES(?,?,?,?,1,1,1,1)')
    .run(id, `Title ${id}`, options.excluded ? 1 : 0, options.status ?? 'active')
  state
    .sqlite!.prepare(
      "INSERT INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES(?,?,'paragraph','body',0,?,?,1,1)"
    )
    .run(`block-${id}`, id, text, payloadHash(text))
  if (!options.excluded)
    roots.push({
      root: { vaultId, entityType: 'note', entityId: id },
      units: [
        { nativeId: `block-${id}`, text, vectors: options.vectors?.map((values) => [...values, ...Array(768 - values.length).fill(0)]) }
      ]
    })
}
function publish(vectors = true) {
  const space = vectors ? freezeEmbeddingSpace(state.sqlite!, localEmbeddingProfile(transport)) : undefined
  publishSelectedCorpus(state.sqlite!, vaultId, roots, { space, generation: ++state.generation })
}
function inbox(text = 'input', recognized = '') {
  state
    .sqlite!.prepare(
      "INSERT INTO inbox_items(id,kind,text,recognized,created_at,updated_at,updated_by) VALUES('capture','text',?,?,1,1,'fixture')"
    )
    .run(text, recognized)
  state.sqlite!.transaction(() => sealInboxInputEvidence('capture', { inputOrigin: 'user' }))()
  const input = captureInboxSimilarity('capture', { guard() {} })
  leases.push(input)
  return input
}
function feed(text: string) {
  state
    .sqlite!.prepare(
      "INSERT INTO feed_items(id,url,title,summary,fetched_at,origin,created_at,updated_at,updated_by) VALUES('feed','https://fixture.invalid','',?,1,'feed',1,1,'fixture')"
    )
    .run(text)
  state.sqlite!.transaction(() =>
    sealCandidateEvidence(
      'feed',
      { url: 'https://fixture.invalid', title: '', summary: text, author: null, publishedAt: null, audioUrl: null, pdfUrl: null },
      'feed'
    )
  )()
  const input = captureFeedSimilarity('feed', { guard() {} })
  leases.push(input)
  return input
}
function repeatedNote(id: string, count: number, vector: number[]) {
  note(id, 'unit-0', { vectors: [vector] })
  for (let n = 1; n < count; n++) {
    const nativeId = `${id}-${n}`,
      text = `unit-${n}`
    state
      .sqlite!.prepare(
        "INSERT INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES(?,?,'paragraph','body',?,?,?,1,1)"
      )
      .run(nativeId, id, n, text, payloadHash(text))
    roots.at(-1)!.units.push({ nativeId, text, vectors: [[...vector, ...Array(768 - vector.length).fill(0)]] })
  }
}
function lensFixture() {
  const db = state.sqlite!,
    text = 'source paragraph.\n'.repeat(400) + 'TAIL-ONLY-MARKER'
  db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('recording','recording','recording',1,1,1)").run()
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','recording',0,'transcript','{\"value\":\"t=0,10\"}',?,?,1,1)"
  ).run(text, payloadHash(text))
  roots.push({
    root: { vaultId, entityType: 'source', entityId: 'recording' },
    units: [{ nativeId: 'segment', text, vectors: [[1, ...Array(767).fill(0)]] }]
  })
  note('tail', 'matching tail', { vectors: [[0, 1]] })
  publish()
  db.prepare(
    "INSERT INTO derivations(id,source_id,lens,lens_title,lens_hash,params,landing,model,transcript_revision,status,input,run_after,created_at,updated_at,updated_by) VALUES('lens','recording','lecture','lecture','fixture','{}','note','fixture','fixture','running','{\"providerId\":\"fixture\",\"instruction\":\"\",\"output\":\"lecture\"}',1,1,1,'fixture')"
  ).run()
  const currentText = 'current B ' + text
  db.prepare("UPDATE source_segments SET text=?,hash=? WHERE id='segment'").run(currentText, payloadHash(currentText))
  db.prepare("UPDATE derivations SET transcript_revision=? WHERE id='lens'").run(transcriptRevision('recording'))
  return { db, text, currentText }
}
describe('owned selected similarity entrypoints', () => {
  it('aggregates distinct eligible Cornell notes before limit despite closer roots and repeated fragments', async () => {
    repeatedNote('free', 60, [1, 0])
    state.sqlite!.prepare("UPDATE notes SET kind='freeform' WHERE id='free'").run()
    repeatedNote('valid-1', 60, [0.9, Math.sqrt(0.19)])
    note('valid-2', 'second', { vectors: [[0.7, Math.sqrt(0.51)]] })
    note('valid-3', 'third', { vectors: [[0.6, 0.8]] })
    note('excluded', 'private', { vectors: [[1, 0]] })
    note('deleted', 'deleted', { vectors: [[1, 0]] })
    publish()
    state.sqlite!.prepare("UPDATE notes SET ai_excluded=1,user_ai_excluded=1 WHERE id='excluded'").run()
    state.sqlite!.prepare("UPDATE notes SET deleted_at=2 WHERE id='deleted'").run()
    const input = inbox()
    const result = await similarTo(input, 3, 0.2, { distinctCornellNotes: true })
    expect(result.availability).toBe('ready')
    expect(result.hits.map((hit) => hit.parentId)).toEqual(['valid-1', 'valid-2', 'valid-3'])
    expect(result.hits.map((hit) => Number(hit.sim.toFixed(1)))).toEqual([0.9, 0.7, 0.6])
    expect(result.hits.every((hit) => hit.evidence?.bindingKind === 'durable_manifest')).toBe(true)
    expect(state.sqlite!.prepare('SELECT count(*) n FROM embedding_cache_entries').get()).toEqual({ n: 0 })
  })
  it('finds distinct qualifying parents after the sqlite-vec KNN capacity limit', async () => {
    repeatedNote('crowded', 4096, [1, 0])
    note('next', 'eligible parent beyond the first 4096 rows', { vectors: [[0.8, 0.6]] })
    publish()
    const result = await similarTo(inbox(), 2, 0.2, { distinctCornellNotes: true })
    expect(result.availability).toBe('ready')
    expect(result.hits.map((hit) => [hit.parentId, hit.text])).toEqual([
      ['crowded', 'unit-0'],
      ['next', 'eligible parent beyond the first 4096 rows']
    ])
  }, 120000)
  it.each(['inbox', 'feed', 'page'] as const)(
    'keeps the full %s input tail and the real selected document role',
    async (kind) => {
      note('tail', 'matching tail', { vectors: [[0, 1]] })
      publish()
      const text = 'First unrelated paragraph.\n'.repeat(220) + 'TAIL-ONLY-MARKER'
      let input: SimilarityInput
      if (kind === 'inbox') input = inbox('prefix', text)
      else if (kind === 'feed') input = feed(text)
      else {
        state.page = {
          id: 'page',
          scope: 'navigation-1',
          incognito: false,
          view: { webContents: { getURL: () => 'https://fixture.invalid/' } }
        }
        state.pageText = text
        input = await capturePageSimilarity('page')
        leases.push(input)
      }
      const result = await similarTo(input, 3, 0.8)
      expect(result.availability).toBe('ready')
      expect(result.hits.map((hit) => hit.parentId)).toEqual(['tail'])
      expect(result.inputProjections).toBeGreaterThan(1)
      expect(state.inputs.every((input) => input.startsWith('title: none | text: '))).toBe(true)
      expect(state.inputs.map((input) => input.slice('title: none | text: '.length)).join('')).toBe(input.text)
      expect(state.inputs.some((input) => input.includes('TAIL-ONLY-MARKER'))).toBe(true)
      expect(state.inputs.every((input) => input.length <= 128)).toBe(true)
    },
    15000
  )
  it('uses the actual lens source snapshot with its full tail and rechecks embedding purpose', async () => {
    const { db, currentText } = lensFixture()
    const input = captureLensSimilarity('lens', { guard() {} })
    leases.push(input)
    expect(input.root).toEqual({ vaultId, entityType: 'source', entityId: 'recording' })
    const result = await similarTo(input, 3, 0.8, { distinctCornellNotes: true })
    expect(result.hits.map((hit) => hit.parentId)).toEqual(['tail'])
    expect(result.inputBasis).toBe('captured_transcript_sentences')
    expect(state.inputs.map((input) => input.slice('title: none | text: '.length)).join('')).toBe(currentText)
    state.inputs = []
    state.beforeCount = () => db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='recording'").run()
    await expect(similarTo(input, 3, 0.8, { distinctCornellNotes: true })).rejects.toThrow()
    expect(state.inputs).toEqual([])
  }, 15000)
  it('actual lens job B uses captured transcript B while recommendation targets stay on manifest A', async () => {
    const { db, currentText } = lensFixture()
    registerLensJobs()
    const job = enqueue('lens.derive', { id: 'lens' })
    startJobs()
    await vi.waitFor(
      () => {
        const row = db.prepare('SELECT status,error FROM jobs WHERE id=?').get(job) as { status: string; error: string | null }
        expect(row).toMatchObject({ status: 'done', error: null })
      },
      { timeout: 20000, interval: 50 }
    )
    expect(state.inputs.map((input) => input.slice('title: none | text: '.length)).join('')).toBe(currentText)
    expect(
      state.prompts.some((row) => row.purpose === 'lens' && row.prompt.includes('current B') && row.prompt.includes('TAIL-ONLY-MARKER'))
    ).toBe(true)
    const row = db.prepare("SELECT status,result FROM derivations WHERE id='lens'").get() as { status: string; result: string }
    expect(row.status).toBe('ready')
    expect(JSON.parse(row.result).noteCandidates.map((note: { id: string }) => note.id)).toEqual(['tail'])
  }, 25000)
  it('actual lens job stops before embedding and generation if transcript changes during counting', async () => {
    const { db } = lensFixture()
    registerLensJobs()
    state.beforeCount = () => db.prepare("UPDATE source_segments SET text='changed during count' WHERE id='segment'").run()
    const job = enqueue('lens.derive', { id: 'lens' })
    startJobs()
    await vi.waitFor(
      () => {
        const row = db.prepare('SELECT status,attempts,error FROM jobs WHERE id=?').get(job) as {
          status: string
          attempts: number
          error: string | null
        }
        expect(row.attempts).toBeGreaterThan(0)
        expect(row.status).toBe('queued') // existing queue retains its retry policy; the frozen owner stays stale.
        expect(row.error).toBeTruthy()
      },
      { timeout: 15000, interval: 50 }
    )
    expect(state.inputs).toEqual([])
    expect(state.prompts).toEqual([])
    expect(db.prepare("SELECT status,result FROM derivations WHERE id='lens'").get()).toEqual({ status: 'stale', result: null })
  }, 20000)
  it('actual inbox triage retrieves OCR tail before its existing generation preview and writes the real suggestion', async () => {
    note('tail', 'matching tail', { vectors: [[0, 1]] })
    publish()
    const input = inbox('prefix', 'OCR content.\n'.repeat(450) + 'TAIL-ONLY-MARKER')
    input.release()
    state
      .sqlite!.prepare("UPDATE settings SET value=? WHERE key='ai'")
      .run(JSON.stringify({ embedding: { mode: 'local' }, chat: { providerId: 'fixture', model: 'fixture' } }))
    expect(await triage(['capture'])).toBe(1)
    const prompt = JSON.parse(state.prompts.find((row) => row.purpose === 'inbox')!.prompt)
    expect(prompt.items[0].candidates.map((item: { id: string }) => item.id)).toEqual(['tail'])
    expect(prompt.items[0].recognized).toHaveLength(4000)
    expect(prompt.items[0].candidateRetrieval.inputBasis).toBe('inbox_text_and_recognition')
    expect(state.inputs.some((text) => text.includes('TAIL-ONLY-MARKER'))).toBe(true)
    expect(state.sqlite!.prepare("SELECT status FROM inbox_items WHERE id='capture'").get()).toEqual({ status: 'suggested' })
  }, 15000)
  it('actual browser scheduled related lookup emits the tail match from the same page owner', async () => {
    note('tail', 'matching tail', { vectors: [[0, 1]] })
    publish()
    state.page = {
      id: 'page',
      scope: 'navigation-1',
      incognito: false,
      view: { webContents: { getURL: () => 'https://fixture.invalid/' } }
    }
    state.pageText = 'Page body.\n'.repeat(600) + 'TAIL-ONLY-MARKER'
    const emit = vi.spyOn(events, 'emit')
    try {
      scheduleRelated('page')
      await vi.waitFor(() => expect(emit.mock.calls.some(([name]) => name === 'browser:related')).toBe(true), {
        timeout: 15000,
        interval: 50
      })
      const related = emit.mock.calls.find(([name]) => name === 'browser:related')![1] as { items: { id: string }[] }
      expect(related.items.map((item) => item.id)).toEqual(['tail'])
      expect(state.inputs.some((text) => text.includes('TAIL-ONLY-MARKER'))).toBe(true)
    } finally {
      emit.mockRestore()
    }
  }, 20000)
  it.each(['partial-input-match', 'unavailable'] as const)(
    'actual daily owner does not dismiss a feed on %s',
    async (mode) => {
      note('tail', 'matching tail', { vectors: [[0, 1]] })
      publish()
      const input = feed('unrelated summary.\n'.repeat(70) + 'TAIL-ONLY-MARKER')
      input.release()
      const db = state.sqlite!
      saveGoal({ title: 'learning' })
      db.prepare("UPDATE settings SET value=? WHERE key='ai'").run(
        JSON.stringify({ embedding: { mode: 'local' }, chat: { providerId: 'fixture', model: 'fixture' } })
      )
      db.prepare("INSERT INTO settings(key,value) VALUES('discover',?)").run(
        JSON.stringify({ useSearch: false, dailyBudget: 10, dailyLimit: 3 })
      )
      state.ready = mode !== 'unavailable'
      const result = await runDaily()
      expect(result.status).toBe('ok')
      expect(db.prepare("SELECT status FROM feed_items WHERE id='feed'").get()).toEqual({ status: 'new' })
      expect(state.prompts.some((row) => row.purpose === 'discover.score')).toBe(true)
      if (mode === 'unavailable') expect(state.inputs).toEqual([])
    },
    15000
  )
  it('does not equate one matching projection with full feed input coverage or model unavailability', async () => {
    note('tail', 'matching tail', { vectors: [[0, 1]] })
    publish()
    const input = feed('unrelated beginning.\n'.repeat(60) + 'TAIL-ONLY-MARKER')
    const partial = await similarTo(input, 4, 0.86, { requireAllProjections: true })
    expect(partial).toMatchObject({ availability: 'ready', aggregation: 'all_input_projections', hits: [] })
    expect(partial.inputProjections).toBeGreaterThan(1)
    state.ready = false
    expect(await similarTo(input, 4, 0.86, { requireAllProjections: true })).toMatchObject({ availability: 'not_ready', hits: [] })
  })
  it('retains a distinct result across projections and recovers matches below an individual KNN cutoff', async () => {
    note('winner', 'strongest match and support in both projections', {
      vectors: [
        [1, 0],
        [0.6, 0.8]
      ]
    })
    note('tail-nearest', 'better match for the tail only', { vectors: [[Math.sqrt(1 - 0.95 ** 2), 0.95]] })
    repeatedNote('tail-crowd', 36, [Math.sqrt(1 - 0.9 ** 2), 0.9])
    publish()
    const input = feed('unrelated beginning.\n'.repeat(60) + 'TAIL-ONLY-MARKER')
    const best = await similarTo(input, 1, 0.2)
    expect(best.hits.map((hit) => [hit.parentId, hit.matchedProjections])).toEqual([['winner', best.inputProjections]])
    expect(best.inputProjections).toBeGreaterThan(1)
    const all = await similarTo(input, 3, 0.7, { requireAllProjections: true })
    expect(all.hits.map((hit) => [hit.parentId, Number(hit.sim.toFixed(2)), hit.matchedProjections])).toEqual([
      ['winner', 0.8, all.inputProjections]
    ])
  }, 15000)
  it('rejects selected evidence revoked at the actual worker response boundary', async () => {
    note('a', 'selected worker result', { vectors: [[1, 0]] })
    publish()
    const input = inbox()
    let sawWorkerReply = false
    state.beforeSimilarityReply = () => {
      sawWorkerReply = true
      state.sqlite!.prepare("UPDATE notes SET user_ai_excluded=1,ai_excluded=1 WHERE id='a'").run()
    }
    await expect(similarTo(input, 3, 0.2)).rejects.toThrow('READ_SESSION_POLICY_CHANGED')
    expect(sawWorkerReply).toBe(true)
    expect(state.sqlite!.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  })
  it('rejects external reader-pin removal during counting even when the policy epoch is unchanged', async () => {
    note('a', 'selected input', { vectors: [[1, 0]] })
    publish()
    const input = inbox(),
      requestId = input.reader.durable!.context.requestId,
      epoch = state.sqlite!.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').pluck(),
      initialEpoch = epoch.get(),
      writer = openKnowledgeConnection(join(state.dir, 'jiwei.db'))
    try {
      let removed = 0
      state.beforeCount = () => {
        removed = writer.prepare("DELETE FROM index_pins WHERE owner_type='reader' AND owner_id=?").run(requestId).changes
      }
      await expect(similarTo(input, 3, 0.2)).rejects.toThrow('READ_SESSION_RELEASED')
      expect(removed).toBe(1)
      expect(epoch.get()).toBe(initialEpoch)
      expect(state.inputs).toEqual([])
    } finally {
      writer.close()
    }
  })
  it('retains selected A during active B changes, and rejects real item mutation before transport', async () => {
    note('a', 'frozen A', { vectors: [[1, 0]] })
    publish()
    const input = inbox()
    roots[0].units[0].text = 'replacement B'
    publish()
    expect((await similarTo(input, 3, 0.2)).hits[0].text).toBe('frozen A')
    state.inputs = []
    state.beforeCount = () => state.sqlite!.prepare("UPDATE inbox_items SET text='changed' WHERE id='capture'").run()
    await expect(similarTo(input, 3, 0.2)).rejects.toThrow('SIMILARITY_INPUT_CHANGED')
    expect(state.inputs).toEqual([])
  })
  it.each(['feed', 'page'] as const)('stops actual %s lifetime changes during counting before any send', async (kind) => {
    note('a', 'matching', { vectors: [[1, 0]] })
    publish()
    let input: SimilarityInput
    if (kind === 'feed') {
      input = feed('feed input')
      state.beforeCount = () => state.sqlite!.prepare("UPDATE feed_items SET deleted_at=2 WHERE id='feed'").run()
    } else {
      state.page = {
        id: 'page',
        scope: 'navigation-1',
        incognito: false,
        view: { webContents: { getURL: () => 'https://fixture.invalid/' } }
      }
      state.pageText = 'page text'
      input = await capturePageSimilarity('page')
      leases.push(input)
      state.beforeCount = () => {
        state.page!.scope = 'navigation-2'
      }
    }
    await expect(similarTo(input, 3, 0.2)).rejects.toThrow()
    expect(state.inputs).toEqual([])
  })
  it.each(['inbox', 'feed', 'page'] as const)('never sends opaque %s input under global cloud configuration', async (kind) => {
    note('a', 'frozen A', { vectors: [[1, 0]] })
    publish()
    state
      .sqlite!.prepare("UPDATE settings SET value=? WHERE key='ai'")
      .run(JSON.stringify({ embedding: { mode: 'cloud', providerId: 'unknown', model: 'unknown' } }))
    let input: SimilarityInput
    if (kind === 'inbox') input = inbox('private capture')
    else if (kind === 'feed') input = feed('feed input')
    else {
      state.page = { id: 'page', scope: '1', incognito: false, view: { webContents: { getURL: () => 'https://fixture.invalid/' } } }
      state.pageText = 'page'
      input = await capturePageSimilarity('page')
      leases.push(input)
    }
    expect(await similarTo(input, 3, 0.2)).toMatchObject({
      availability: 'not_ready',
      reasonCodes: ['SIMILARITY_LOCAL_PROFILE_REQUIRED'],
      hits: []
    })
    expect(state.inputs).toEqual([])
  })
})
