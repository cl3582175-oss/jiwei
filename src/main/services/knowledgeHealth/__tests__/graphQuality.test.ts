import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { GraphQualityViewSchema, ReadGraphQualityInputSchema } from '@shared/knowledgeGraphQuality'
const env = vi.hoisted(() => ({ dir: '', db: null as Database.Database | null }))
vi.mock('electron', () => ({
  app: { getPath: () => env.dir, getAppPath: () => process.cwd(), getLocale: () => 'en', on() {}, once() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({ ...(await original<object>()), getSqlite: () => env.db, getDb: () => drizzle(env.db!) }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { userId } from '../../device'
import * as bootConfig from '../../../lib/config'
import { publishSelectedFixture } from '../../ai/__tests__/selectedRetrievalFixture'
const vaultId = 'actual-quality-graph',
  ref = (id: string) => ({ vaultId, entityType: 'note' as const, entityId: id })
let db: Database.Database
beforeEach(() => {
  env.dir = mkdtempSync(join(tmpdir(), 'jiwei-quality-graph-'))
  db = env.db = openKnowledgeConnection(join(env.dir, 'jiwei.db'))
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(join(env.dir, 'jiwei-config.json'), JSON.stringify({ dataDir: env.dir, vaults: [{ id: vaultId, path: env.dir }] }))
  const insert = db.prepare(
    'INSERT INTO notes(id,title,plain_text,word_count,ai_excluded,user_ai_excluded,learned_at,edited_at,created_at,updated_at) VALUES(?,?,?,9,?,?,1,1,1,1)'
  )
  insert.run('a', 'Public A', 'NEVER EXPORT THE BODY A', 0, 0)
  insert.run('b', 'Public B', 'NEVER EXPORT THE BODY B', 0, 0)
  insert.run('hidden', 'PRIVATE TITLE', 'PRIVATE BODY', 1, 1)
  db.prepare(
    "INSERT INTO links(id,from_type,from_id,to_type,to_id,relation,origin,status,reason,quote,created_at,updated_at) VALUES('ab','note','a','note','b','contradicts','ai','suggested','DO NOT EXPORT EDGE REASON','DO NOT EXPORT QUOTE',1,1)"
  ).run()
  db.prepare(
    "INSERT INTO links(id,from_type,from_id,to_type,to_id,relation,origin,status,created_at,updated_at) VALUES('hidden-edge','note','a','note','hidden','related','manual','confirmed',1,1)"
  ).run()
  userId()
})
afterEach(() => {
  db.close()
  env.db = null
  rmSync(env.dir, { recursive: true, force: true })
})
async function owner() {
  const module = await import('../graphQuality').catch(() => null)
  expect(module?.readGraphQualityIn).toBeTypeOf('function')
  return module!
}
it('projects only authorized local nodes and recorded relations, without original bodies, quotes or reasons', async () => {
  const api = await owner(),
    before = db.prepare('SELECT total_changes() n').get()
  const view = GraphQualityViewSchema.parse(
    await api.readGraphQualityIn({ connection: db, vaultId }, userId(), { vaultId, focus: ref('a') })
  )
  expect(view.graph.nodes.map((n) => n.id).sort()).toEqual(['a', 'b'])
  expect(view.graph.edges).toMatchObject([{ from: 'note:a', to: 'note:b', relation: 'contradicts', status: 'suggested', reason: null }])
  expect(view.nodes.find((n) => n.key === 'note:a')).toMatchObject({
    pendingRelation: true,
    conflictRelation: true,
    versionState: 'not_collected'
  })
  expect(view.nodes.find((n) => n.key === 'note:a')!.learning).toEqual({ state: 'known', value: 'blank' })
  expect(JSON.stringify(view)).not.toMatch(/PRIVATE|hidden|NEVER EXPORT|DO NOT EXPORT/)
  expect(view.graph.nodes.every((n) => n.excerpt === '')).toBe(true)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})
it('rechecks the focus and actor, and cannot return old metadata after a real revocation', async () => {
  const api = await owner(),
    opened = { connection: db, vaultId }
  await expect(api.readGraphQualityIn(opened, 'another-actor', { vaultId, focus: ref('a') })).rejects.toThrow('RESTRICTED')
  await expect(api.readGraphQualityIn(opened, userId(), { vaultId: 'other', focus: { ...ref('a'), vaultId: 'other' } })).rejects.toThrow(
    'WRONG_VAULT'
  )
  db.prepare("UPDATE notes SET user_ai_excluded=1,ai_excluded=1 WHERE id='a'").run()
  await expect(api.readGraphQualityIn(opened, userId(), { vaultId, focus: ref('a') })).rejects.toThrow('RESTRICTED')
})
it('retires the public response after an actual authority change at its asynchronous return boundary', async () => {
  const api = await owner(),
    pending = api.readGraphQuality({ vaultId, focus: ref('a') })
  db.prepare("UPDATE notes SET ai_excluded=1,user_ai_excluded=1 WHERE id='b'").run()
  expect(await pending).toMatchObject({ ok: false, error: { code: 'PERMISSION_CHANGED' } })
})
it('keeps the default local projection at 100 nodes and rejects a request above 300', async () => {
  const api = await owner(),
    add = db.prepare('INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,?,1,1,1,1)'),
    link = db.prepare(
      "INSERT INTO links(id,from_type,from_id,to_type,to_id,origin,created_at,updated_at) VALUES(?,'note','a','note',?,'manual',1,1)"
    )
  for (let n = 0; n < 310; n++) {
    add.run('n' + n, 'Node ' + n)
    link.run('l' + n, 'n' + n)
  }
  const view = await api.readGraphQualityIn({ connection: db, vaultId }, userId(), { vaultId, focus: ref('a') })
  expect(view.graph.nodes).toHaveLength(100)
  expect(view.reasonCodes).toContain('GRAPH_NODE_LIMIT')
  const actor = userId()
  const registryReads = vi.spyOn(bootConfig, 'readBootConfig')
  try {
    const larger = await api.readGraphQualityIn({ connection: db, vaultId }, actor, { vaultId, focus: ref('a'), nodeLimit: 300 })
    expect(larger.graph.nodes).toHaveLength(300)
    // The one read snapshot attests its registered database at the boundaries.
    expect(registryReads.mock.calls.length).toBeLessThanOrEqual(4)
  } finally {
    registryReads.mockRestore()
  }
  expect(ReadGraphQualityInputSchema.safeParse({ vaultId, nodeLimit: 301 }).success).toBe(false)
  expect(ReadGraphQualityInputSchema.safeParse({ vaultId, actor: 'forged' }).success).toBe(false)
})
it('reads the actual active revision and existing mastery algorithm, and marks a changed source epoch as outdated', async () => {
  const api = await owner(),
    source = { vaultId, entityType: 'source' as const, entityId: 's' }
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('s','Actual source','file','library',1,1,1)"
  ).run()
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','s',0,'paragraph','{}','NOT AN EXCERPT','hash',1,1)"
  ).run()
  const selected = publishSelectedFixture(db, vaultId, source, 'segment', 'NOT AN EXCERPT')
  db.prepare(
    "INSERT INTO cards(id,note_id,block_id,due,state,reps,last_review,stability,difficulty,created_at,updated_at) VALUES('card','a','block',?,2,2,?,100,2,1,1)"
  ).run(Date.now() + 86400000, Date.now())
  const learning = await api.readGraphQualityIn({ connection: db, vaultId }, userId(), { vaultId, focus: ref('a'), layers: ['learning'] })
  expect(learning.nodes.find((n) => n.ref.entityId === 'a')!.learning).toEqual({ state: 'known', value: 'solid' })
  const current = await api.readGraphQualityIn({ connection: db, vaultId }, userId(), { vaultId, focus: source })
  expect(current.nodes[0]).toMatchObject({ activeRevisionId: selected.bundle.revision.id, versionState: 'epoch_current' })
  expect(JSON.stringify(current)).not.toContain('NOT AN EXCERPT')
  db.prepare("UPDATE sources SET title='Renamed source' WHERE id='s'").run()
  const changed = await api.readGraphQualityIn({ connection: db, vaultId }, userId(), { vaultId, focus: source })
  expect(changed.nodes[0].versionState).toBe('outdated')
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='s'").run()
  await expect(api.readGraphQualityIn({ connection: db, vaultId }, userId(), { vaultId, focus: source })).rejects.toThrow('RESTRICTED')
})

it.each([
  { kind: 'free', reviewExcluded: 0, words: 9 },
  { kind: 'reading', reviewExcluded: 0, words: 9 },
  { kind: 'review', reviewExcluded: 0, words: 9 },
  { kind: 'cornell', reviewExcluded: 1, words: 9 },
  { kind: 'cornell', reviewExcluded: 0, words: 0 }
])(
  'does not invent a known blank learning result when mastery did not measure $kind / $reviewExcluded / $words',
  async ({ kind, reviewExcluded, words }) => {
    const api = await owner()
    db.prepare("UPDATE notes SET kind=?,review_excluded=?,word_count=? WHERE id='a'").run(kind, reviewExcluded, words)
    const view = await api.readGraphQualityIn({ connection: db, vaultId }, userId(), { vaultId, focus: ref('a'), layers: ['learning'] })
    expect(view.nodes.find((node) => node.key === 'note:a')!.learning).toEqual({ state: 'unknown', value: null })
    expect(view.graph.nodes.find((node) => node.key === 'note:a')!.mastery).toBeNull()
  }
)
it('does not hydrate a card outside the permitted learning input and still computes the actual admitted card', async () => {
  const api = await owner(),
    now = Date.now(),
    insert = db.prepare(
      'INSERT INTO cards(id,note_id,block_id,kind,mistake_id,due,state,reps,last_review,stability,difficulty,created_at,updated_at) VALUES(?,?,?,?,?,?,2,2,?,100,2,1,1)'
    )
  insert.run('safe-card', 'b', 'safe-block', 'cornell', null, now + 86400000, now)
  insert.run('denied-card', 'a', 'denied-block', 'mistake', 'missing-mistake', now + 86400000, now)
  // Metadata discovery may observe an ID, not hydrate the denied card's FSRS
  // fields. The real SQLite view throws only if that protected field is read.
  db.function('permitted_learning_state', (id: unknown, state: unknown) => {
    if (id === 'denied-card') throw new Error('UNAUTHORIZED_CARD_HYDRATED')
    return state
  })
  const columns = db.pragma('table_info(cards)') as { name: string }[]
  db.exec('ALTER TABLE cards RENAME TO learning_card_rows')
  db.exec(
    'CREATE VIEW cards AS SELECT ' +
      columns
        .map((column) => (column.name === 'state' ? 'permitted_learning_state(id,state) AS state' : '"' + column.name + '"'))
        .join(',') +
      ' FROM learning_card_rows'
  )
  const view = await api.readGraphQualityIn({ connection: db, vaultId }, userId(), { vaultId, focus: ref('a'), layers: ['learning'] })
  expect(view.nodes.find((node) => node.key === 'note:a')!.learning).toEqual({ state: 'unknown', value: null })
  expect(view.nodes.find((node) => node.key === 'note:b')!.learning).toEqual({ state: 'known', value: 'solid' })
})
