import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import type { ReadingOutput } from '@shared/reading'
import { READING_STYLE_VERSION, READING_CACHE_BYTES } from '@shared/reading'
import { controlledContextProfile } from '../ai/__tests__/contextBudgetFixture'
const fixture = vi.hoisted(() => ({
  directory: '',
  db: null as ReturnType<typeof drizzle> | null,
  connection: null as Database.Database | null,
  model: null as MockLanguageModelV4 | null,
  calls: [] as string[],
  beforeReturn: null as null | (() => void),
  editResult: null as null | ((result: ReadingOutput) => void)
}))
vi.mock('../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => fixture.db,
  getSqlite: () => fixture.connection,
  dataDir: () => join(fixture.directory, 'data'),
  assetsDir: () => join(fixture.directory, 'data/assets'),
  onDatabaseClosing: () => () => {}
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false, on() {}, once() {} },
  nativeTheme: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../browser/manager', () => ({ browserState: () => ({ tabs: [] }), getTab: () => undefined }))
vi.mock('../ai/model', () => ({
  buildModel: () => ({ model: fixture.model!, contextProfile: controlledContextProfile('fixture'), maxOutputTokens: 4096 })
}))
vi.mock('../ai/embedding', async (original) => ({ ...(await original<object>()), isReady: async () => false }))
import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../db/derivedPayloads'
import { closeProfileDb } from '../../db/profile'
import { getSettings, setSettings } from '../settings'
import { newId } from '../../lib/ids'
import { readingAccess } from '../readingPrivacy'
import * as reading from '../reading'
import { captureRootMetadataDependencies } from '../ai/evidenceDependencies'
import { currentRepresentationVault } from '../ai/requestReader'
import { protectSourceEvidence } from '../sourceEvidence'
import { stopJobsAndWait } from '../jobs'
import { captureReadingCache } from '../readingCacheEvidence'
import { readingCacheKey } from '../../lib/reading'
let db: Database.Database
const commonText = 'The approved retention period lasts thirteen days.'
function source(id: string, text = commonText) {
  db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES(?,?,'document',1,1,1)").run(id, id)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES(?,?,0,'paragraph','{}',?,?,1,1)"
  ).run(id + '-paragraph', id, text, payloadHash(text))
  return {
    target: { kind: 'source' as const, id },
    paragraphs: [{ id: id + '-paragraph', text }],
    translation: true,
    annotations: false,
    targetLanguage: 'zh'
  }
}
function derivedSource() {
  source('parent')
  const input = source('derived'),
    graph = captureRootMetadataDependencies(
      currentRepresentationVault(),
      newId(),
      { vaultId: 'reading-fixture', entityType: 'source', entityId: 'parent' },
      { view: 'actual_derived_reading_input' }
    )
  db.transaction(() => protectSourceEvidence('derived', graph))()
  return input
}
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-reading-dependencies-'))
  mkdirSync(join(fixture.directory, 'data'))
  db = openKnowledgeConnection(join(fixture.directory, 'data/jiwei.db'))
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  fixture.connection = db
  fixture.db = drizzle(db)
  migrate(fixture.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'data'),
      vaults: [{ id: 'reading-fixture', name: 'Reading', path: join(fixture.directory, 'data') }]
    })
  )
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,models,model_caps,created_at,updated_at) VALUES('fixture','openai','Fixture','http://127.0.0.1:1','[\"fixture\"]','{\"fixture\":{\"reportedContext\":1000000}}',1,1)"
  ).run()
  setSettings({ ai: { ...getSettings().ai, chat: { providerId: 'fixture', model: 'fixture' } } })
  fixture.calls = []
  fixture.beforeReturn = null
  fixture.editResult = null
  fixture.model = new MockLanguageModelV4({
    doStream: async (input) => {
      const result = await fixture.model!.doGenerate(input)
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] })
            for (const part of result.content) if (part.type === 'tool-call') controller.enqueue(part)
            controller.enqueue({ type: 'finish', finishReason: result.finishReason, usage: result.usage })
            controller.close()
          }
        })
      }
    },
    doGenerate: async (input) => {
      const prompt = input.prompt
          .filter((message) => message.role === 'user')
          .flatMap((message) => message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
          .join('\n'),
        paragraphs = JSON.parse(/<reading_data>\n([\s\S]*?)\n<\/reading_data>/.exec(prompt)![1]) as {
          id: string
          translate: boolean
          candidates: string[]
        }[]
      fixture.calls.push(prompt)
      const result = {
        paragraphs: paragraphs.map((paragraph) => ({
          id: paragraph.id,
          translation: paragraph.translate ? 'READING_MODEL_OUTPUT_' + fixture.calls.length : '',
          annotations: paragraph.candidates.map((word) => ({ word, gloss: '语境释义' }))
        }))
      }
      fixture.editResult?.(result)
      fixture.beforeReturn?.()
      return {
        content: [{ type: 'tool-call', toolCallId: 'reading-' + fixture.calls.length, toolName: 'submit', input: JSON.stringify(result) }],
        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 }
        },
        warnings: []
      }
    }
  })
})
afterEach(async () => {
  await stopJobsAndWait()
  closeProfileDb()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})
it('T056 reading rechecks the actual derived source ancestors instead of only its direct AI switch', () => {
  const input = derivedSource(),
    access = readingAccess(input.target)
  access.guard()
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  expect(() => access.guard()).toThrow(/Reading is unavailable/)
  expect(() => readingAccess(input.target)).toThrow(/Reading is unavailable/)
})
it('T056 reading refuses cached derived text after ancestor revocation before another model call', async () => {
  const input = derivedSource(),
    before = await reading.translate(input)
  expect(before.paragraphs[0].translation).toBe('READING_MODEL_OUTPUT_1')
  expect(fixture.calls).toHaveLength(1)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  await expect(reading.translate(input)).rejects.toThrow(/Reading is unavailable/)
  expect(fixture.calls).toHaveLength(1)
})
it('T056 reading does not reuse a shared paragraph cache generated from a now-revoked batch on an independent source', async () => {
  const first = source('first'),
    second = source('second'),
    privateText = 'BATCH_PRIVATE_INPUT_SENTINEL. A condition in another paragraph.'
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('first-other','first',1,'paragraph','{}',?,?,1,1)"
  ).run(privateText, payloadHash(privateText))
  first.paragraphs.push({ id: 'first-other', text: privateText })
  expect((await reading.translate(first)).paragraphs[0].translation).toBe('READING_MODEL_OUTPUT_1')
  expect(fixture.calls[0]).toContain(privateText)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='first'").run()
  const result = await reading.translate(second)
  expect(fixture.calls).toHaveLength(2)
  expect(result.paragraphs[0]).toMatchObject({ translation: 'READING_MODEL_OUTPUT_2', cached: false })
  expect(fixture.calls[1]).not.toContain(privateText)
})
it('T056 reading keeps normalized cross-source cache reuse when all actual inputs remain allowed', async () => {
  const first = source('first'),
    second = source('second')
  await reading.translate(first)
  expect((await reading.translate(second)).paragraphs[0]).toMatchObject({ translation: 'READING_MODEL_OUTPUT_1', cached: true })
  expect(fixture.calls).toHaveLength(1)
})

it('T056 reading descendants retain the actual website restriction after a generated cache is copied into a note', async () => {
  const input = source('web-source'),
    { captureReadingCache } = await import('../readingCacheEvidence'),
    { readingCacheKey } = await import('../../lib/reading'),
    { READING_STYLE_VERSION } = await import('@shared/reading'),
    { createNote } = await import('../notes'),
    { createProposal } = await import('../proposals'),
    { protectProposalEvidence } = await import('../attachmentDerived'),
    { canUseNote } = await import('../notePrivacy')
  db.prepare('UPDATE sources SET url=? WHERE id=?').run('https://reading.example.test/article', input.target.id)
  const translated = await reading.translate(input),
    cache = captureReadingCache(readingCacheKey(commonText, 'zh', READING_STYLE_VERSION))!,
    note = createNote({ title: 'Actual reading descendant' }),
    proposal = createProposal({
      noteId: note.id,
      title: 'Reading result',
      ops: [
        {
          op: 'insert_row',
          afterRowId: null,
          cue: [],
          body: [{ type: 'paragraph', content: [{ type: 'text', text: translated.paragraphs[0].translation }] }]
        }
      ]
    })
  protectProposalEvidence(proposal.id, cache.graph)
  expect(canUseNote(note.id, null)).toBe(true)
  setSettings({ browser: { ...getSettings().browser, aiBlockedSites: ['reading.example.test'] } })
  expect(canUseNote(note.id, null)).toBe(false)
  expect((await import('../notes')).getNote(note.id)).not.toBeNull()
})

it('T056 vocabulary inherits the actual generating source of a shared contextual gloss instead of only its displayed target', async () => {
  const text = 'Epistemology clarifies the methodology of a heuristic paradigm.',
    first = { ...source('first', text), annotations: true },
    second = { ...source('second', text), annotations: true },
    vocabulary = await import('../vocabulary'),
    { canUseNote } = await import('../notePrivacy')
  await reading.translate(first)
  const result = await reading.translate(second),
    annotation = result.paragraphs[0].annotations[0] as { word: string; gloss: string; readingReceiptId?: string }
  expect(result.paragraphs[0].cached).toBe(true)
  expect(annotation).toBeDefined()
  const landing = await vocabulary.prepare({
    target: second.target,
    word: annotation.word,
    gloss: annotation.gloss,
    sentence: text,
    language: 'en',
    readingReceiptId: annotation.readingReceiptId
  } as Parameters<typeof vocabulary.prepare>[0])
  expect(canUseNote(landing.noteId, null)).toBe(true)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='first'").run()
  expect(canUseNote(landing.noteId, null)).toBe(false)
  expect((await import('../notes')).getNote(landing.noteId)).not.toBeNull()
})

const cacheRows = () => db.prepare('SELECT * FROM translation_cache ORDER BY id').all()
const evidenceRows = () => db.prepare("SELECT * FROM meta WHERE key LIKE 'reading-cache-evidence:%' ORDER BY key").all()
const evidenceKey = (text = commonText) => 'reading-cache-evidence:' + readingCacheKey(text, 'zh', READING_STYLE_VERSION)
function appendParagraph(input: ReturnType<typeof source>, text: string) {
  const id = input.target.id + '-other'
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES(?,?,1,'paragraph','{}',?,?,1,1)"
  ).run(id, input.target.id, text, payloadHash(text))
  input.paragraphs.push({ id, text })
}

it.each(['missing', 'vault', 'owner', 'payload', 'graph', 'urls', 'step', 'malformed'])(
  'T056 reading treats %s cache evidence as a miss and can regenerate without re-certifying the legacy row',
  async (kind) => {
    const input = source('first'),
      other = source('independent')
    await reading.translate(input)
    const record = JSON.parse((db.prepare('SELECT value FROM meta WHERE key=?').get(evidenceKey()) as { value: string }).value)
    if (kind === 'missing') db.prepare('DELETE FROM meta WHERE key=?').run(evidenceKey())
    else if (kind === 'payload') db.prepare("UPDATE translation_cache SET translation='OLD_UNBOUND_OUTPUT'").run()
    else {
      if (kind === 'vault') record.vaultId = 'another-vault'
      if (kind === 'owner') record.cacheId = '0'.repeat(64)
      if (kind === 'graph') record.graph.artifactRef = newId()
      if (kind === 'urls') record.inputUrls = ['https://reading.example.test/changed']
      if (kind === 'step') record.logicalStep.promptHash = 'invalid'
      db.prepare('UPDATE meta SET value=? WHERE key=?').run(kind === 'malformed' ? '{' : JSON.stringify(record), evidenceKey())
    }
    expect(captureReadingCache(readingCacheKey(commonText, 'zh', READING_STYLE_VERSION))).toBeNull()
    expect(cacheRows()).toHaveLength(1)
    const result = await reading.translate(other)
    expect(result.paragraphs[0]).toMatchObject({ cached: false, translation: 'READING_MODEL_OUTPUT_2' })
    expect(fixture.calls).toHaveLength(2)
    expect(captureReadingCache(readingCacheKey(commonText, 'zh', READING_STYLE_VERSION))).not.toBeNull()
  }
)

it.each(['insert', 'commit'])(
  'T056 reading rolls back the complete cache and provenance batch after %s failure while retaining measured usage and allowing retry',
  async (failure) => {
    const input = source('first')
    appendParagraph(input, 'A separate paragraph has a second required translation.')
    if (failure === 'insert')
      db.exec(
        "CREATE TEMP TRIGGER fail_reading BEFORE INSERT ON meta WHEN NEW.key LIKE 'reading-cache-evidence:%' AND (SELECT count(*) FROM translation_cache)=2 BEGIN SELECT RAISE(ABORT,'cache provenance failure'); END"
      )
    else
      db.exec(
        "CREATE TABLE failed_reading(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_reading AFTER INSERT ON meta WHEN NEW.key LIKE 'reading-cache-evidence:%' BEGIN INSERT INTO failed_reading VALUES('missing'); END"
      )
    await expect(reading.translate(input)).rejects.toThrow(failure === 'insert' ? /cache provenance failure/ : /FOREIGN KEY/)
    expect(db.inTransaction).toBe(false)
    expect(cacheRows()).toEqual([])
    expect(evidenceRows()).toEqual([])
    expect(reading.usage(input.target)).toMatchObject({ calls: 1, inputTokens: 10, outputTokens: 10 })
    db.exec('DROP TRIGGER fail_reading')
    const retry = await reading.translate(input)
    expect(retry.paragraphs).toHaveLength(2)
    expect(retry.paragraphs.every((paragraph) => paragraph.translation === 'READING_MODEL_OUTPUT_2')).toBe(true)
    expect(cacheRows()).toHaveLength(2)
    expect(evidenceRows()).toHaveLength(2)
    expect(reading.usage(input.target).calls).toBe(2)
  }
)

it('T056 reading does not retain the first successful paragraph when a later required translation is absent', async () => {
  const input = source('first')
  appendParagraph(input, 'A second required paragraph has no generated translation.')
  fixture.editResult = (result) => {
    result.paragraphs[1].translation = ''
  }
  await expect(reading.translate(input)).rejects.toThrow(/Missing paragraph translation/)
  expect(cacheRows()).toEqual([])
  expect(evidenceRows()).toEqual([])
  expect(reading.usage(input.target).calls).toBe(1)
  fixture.editResult = null
  await expect(reading.translate(input)).resolves.toMatchObject({ paragraphs: [{ cached: false }, { cached: false }] })
})

it.each(['text', 'revocation', 'borrowed-cache'])(
  'T056 reading rejects a late %s change without publishing the generated result',
  async (change) => {
    const first = source('first'),
      input = source('displayed')
    if (change === 'borrowed-cache') {
      await reading.translate(first)
      appendParagraph(input, 'This new paragraph forces another actual model request.')
    }
    const before = cacheRows(),
      records = evidenceRows()
    fixture.beforeReturn = () => {
      if (change === 'text')
        db.prepare("UPDATE source_segments SET text='Changed visible paragraph',hash=? WHERE source_id='displayed'").run(
          payloadHash('Changed visible paragraph')
        )
      else db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(change === 'revocation' ? 'displayed' : 'first')
    }
    await expect(reading.translate(input)).rejects.toThrow(/Reading is unavailable|changed/)
    // LRU touches may change used_at; no generated row or provenance is published.
    expect(cacheRows().map((row) => (row as { id: string }).id)).toEqual(before.map((row) => (row as { id: string }).id))
    expect(evidenceRows()).toEqual(records)
    expect(fixture.calls).toHaveLength(change === 'borrowed-cache' ? 2 : 1)
  }
)

it.each(['forged', 'gloss', 'sentence', 'cleared', 'replaced'])(
  'T056 vocabulary refuses a %s generated reading reference before creating a note or proposal',
  async (change) => {
    const sentence = 'Epistemology clarifies the methodology of a heuristic paradigm.',
      batch = { ...source('first', sentence), annotations: true },
      vocabulary = await import('../vocabulary'),
      result = await reading.translate(batch),
      word = result.paragraphs[0].annotations[0],
      input = { ...word, sentence, language: 'en', target: batch.target, concept: false }
    expect(word.readingReceiptId).toBeDefined()
    if (change === 'forged') input.readingReceiptId = newId()
    if (change === 'gloss') input.gloss = '伪造释义'
    if (change === 'sentence') input.sentence += ' Unrelated added sentence.'
    if (change === 'cleared' || change === 'replaced') reading.clearCache()
    if (change === 'replaced') await reading.translate(batch)
    await expect(vocabulary.prepare(input)).rejects.toThrow(/changed/)
    expect(db.prepare('SELECT id FROM notes').all()).toEqual([])
    expect(db.prepare('SELECT id FROM proposals').all()).toEqual([])
    // A fresh UI result reference can still take the actual proposal path.
    const next = (await reading.translate(batch)).paragraphs[0].annotations[0]
    const landing = await vocabulary.prepare({ ...next, sentence, language: 'en', target: batch.target, concept: false })
    expect(landing.proposalId).not.toBeNull()
  }
)

it('T056 reading charges provenance to the shared byte budget and evicts its evidence with the row', async () => {
  const first = source('first')
  await reading.translate(first)
  const row = cacheRows()[0] as { id: string; bytes: number; translation: string; annotations: string },
    record = evidenceRows()[0] as { value: string }
  expect(row.bytes).toBe(Buffer.byteLength(row.translation + row.annotations, 'utf8') + 160 + Buffer.byteLength(record.value, 'utf8'))
  db.prepare('UPDATE translation_cache SET bytes=?,used_at=0 WHERE id=?').run(READING_CACHE_BYTES, row.id)
  db.prepare("INSERT INTO meta(key,value) VALUES('unrelated-setting','keep')").run()
  await reading.translate(source('other', 'A completely independent paragraph for the cache budget.'))
  expect(cacheRows()).toHaveLength(1)
  expect(evidenceRows()).toHaveLength(1)
  expect(db.prepare('SELECT value FROM meta WHERE key=?').get(evidenceKey())).toBeUndefined()
  expect(reading.cacheStats().bytes).toBeLessThan(READING_CACHE_BYTES)
  reading.clearCache()
  expect(cacheRows()).toEqual([])
  expect(evidenceRows()).toEqual([])
  expect(db.prepare("SELECT value FROM meta WHERE key='unrelated-setting'").get()).toEqual({ value: 'keep' })
})

it('T056 explicit cache clearing removes orphaned cache provenance without changing unrelated metadata', () => {
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(evidenceKey(), '{}')
  db.prepare("INSERT INTO meta(key,value) VALUES('unrelated-setting','keep')").run()
  expect(reading.clearCache()).toEqual({ removed: 0 })
  expect(evidenceRows()).toEqual([])
  expect(db.prepare("SELECT value FROM meta WHERE key='unrelated-setting'").get()).toEqual({ value: 'keep' })
})

it('T056 equal paragraphs in one actual batch expose current gloss references for both visible occurrences', async () => {
  const sentence = 'Epistemology clarifies the methodology of a heuristic paradigm.',
    batch = { ...source('first', sentence), annotations: true },
    vocabulary = await import('../vocabulary')
  appendParagraph(batch, sentence)
  const result = await reading.translate(batch)
  expect(fixture.calls).toHaveLength(1)
  for (const paragraph of result.paragraphs) {
    const word = paragraph.annotations[0]
    await expect(vocabulary.prepare({ ...word, sentence, target: batch.target, language: 'en', concept: false })).resolves.toMatchObject({
      word: word.word.toLowerCase()
    })
  }
})
