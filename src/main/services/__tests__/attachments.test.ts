import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const f = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sql: null as Database.Database | null,
  dir: '',
  ready: false,
  generation: 0,
  events: [] as string[],
  listeners: new Map<string, Set<() => void>>(),
  closing: new Set<(connection: Database.Database) => void>()
}))
vi.mock('../../db', () => ({
  onDatabaseClosing: (listener: (connection: Database.Database) => void) => {
    f.closing.add(listener)
    return () => f.closing.delete(listener)
  },
  getDb: () => f.db,
  getSqlite: () => f.sql,
  dataDir: () => f.dir,
  assetsDir: () => join(f.dir, 'assets')
}))
vi.mock('../../events', () => ({
  emit: (event: string) => {
    f.events.push(event)
    f.listeners.get(event)?.forEach((fn) => fn())
  },
  onMainEvent: (event: string, fn: () => void) => {
    const listeners = f.listeners.get(event) ?? new Set<() => void>()
    listeners.add(fn)
    f.listeners.set(event, listeners)
    return () => listeners.delete(fn)
  }
}))
vi.mock('electron-log/main', () => ({ default: { info: () => {}, warn: () => {}, error: () => {} } }))
vi.mock('electron', () => ({
  app: { getLocale: () => 'zh-CN', getPath: () => f.dir, getAppPath: () => process.cwd(), isPackaged: false, once() {}, on() {} },
  nativeImage: {},
  nativeTheme: {},
  net: {},
  protocol: {},
  BrowserWindow: {},
  dialog: {},
  shell: {}
}))
vi.mock('../device', () => ({ deviceId: () => 'test-device' }))
vi.mock('../recording', () => ({
  recordingForSource: () => null,
  recordingAudio: () => null,
  purgeRecording: async () => {},
  restoreRecording: () => {}
}))
vi.mock('../recordingFiles', () => ({ recordingKey: () => null, recordingPlainSize: () => 0, recordingStream: () => null }))
vi.mock('../recognize', () => ({
  recognizingSources: () => [],
  IMAGE_EXTS: new Set(['png', 'jpg']),
  maybeAutoRecognize: () => {},
  applyRecognized: () => {},
  recordPages: () => {}
}))
vi.mock('../asr', () => ({
  isMedia: (ext: string) => ['mp3', 'mp4'].includes(ext),
  canAutoTranscribe: () => false,
  findSidecarSubtitles: () => null,
  enqueueTranscribe: () => {},
  applySubtitleFile: () => {}
}))
vi.mock('../moss', () => ({ mossStatus: () => ({ state: 'missing' }), enqueueMoss: () => {} }))
vi.mock('../ai/embedding', async (original) => ({
  ...(await original<object>()),
  isReady: async () => f.ready,
  getStatus: () => ({ state: f.ready ? 'ready' : 'missing' }),
  currentModelId: () => 'controlled',
  embed: async (texts: string[]) => texts.map(() => [1, 0]),
  setStatus: () => {}
}))
vi.mock('../recognizeRuntimes', () => ({}))
vi.mock('../notes', () => ({ deleteNoteRow: () => {} }))
vi.mock('../docs', () => ({ purgeDocData: () => {}, setTextLink: () => {} }))
vi.mock('../proposals', () => ({ deleteProposalsForNote: () => {} }))

import { listSources, importPaths, getSource, updateSource } from '../sources'
import { replaceSegments, searchSegments } from '../segments'
import { restore } from '../trash'
import { retrieve as ownedRetrieve, type RetrievalOptions } from '../ai/retrieve'
import type { ChatScope } from '@shared/schemas'
import type { RecordingFilters } from '@shared/lens'
import type { LocalEmbeddingSession } from '../ai/localEmbedding'
import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import { createRequestReadSession, type RequestReadSession } from '../ai/requestReadSession'
import { publishSelectedCorpus } from '../ai/__tests__/selectedRetrievalFixture'
import { createKnowledgeAccess, authorizedPayloadScope } from '../knowledgeHealth/access'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../ai/embeddingProfile'
import { listSegments } from '../segments'
import { desiredChunks, indexStats } from '../ai/indexer'
import { registerIngestJob } from '../ai/ingestIndex'
import { registerRecipe, selectRecipe } from '../knowledgeHealth/processingRecipe'
import { check } from '../retrieval/privacyGuard'
import { assetPath } from '../assets'
import { relatedByVectors } from '../connections'
import { knowledgeGraph } from '../graph'
vi.mock('../progress', () => ({ masteryMap: () => ({ notes: [] }) }))

const contextReaders: RequestReadSession[] = []
function contextReader(conversationId = 'c1', requestedHardScope: import('@shared/ragCore').SourceRef[] | null = null) {
  const roots = f.sql!.prepare("SELECT 'source' AS entityType,id AS entityId FROM sources UNION ALL SELECT 'note',id FROM notes").all() as {
    entityType: 'source' | 'note'
    entityId: string
  }[]
  const reader = createRequestReadSession(
    { connection: f.sql!, vaultId: 'attachment-fixture' },
    {
      conversationId,
      requestedHardScope,
      currentSupplements: roots.map((root) => ({ vaultId: 'attachment-fixture', ...root })),
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    }
  )
  contextReaders.push(reader)
  return reader
}

beforeEach(() => {
  f.dir = mkdtempSync(join(tmpdir(), 'jiwei-attachment-unit-'))
  f.sql = openKnowledgeConnection(join(f.dir, 'jiwei.db'))
  registerPayloadFunctions(f.sql)
  writeFileSync(
    join(f.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: f.dir, vaults: [{ id: 'attachment-fixture', name: 'Fixture', path: f.dir }] })
  )
  f.sql.loadExtension(getLoadablePath())
  const folder = join(process.cwd(), 'resources/migrations')
  for (const file of readdirSync(folder)
    .filter((p) => p.endsWith('.sql'))
    .sort())
    f.sql.exec(readFileSync(join(folder, file), 'utf8'))
  f.sql.exec('DROP TABLE vec_chunks; CREATE VIRTUAL TABLE vec_chunks USING vec0(embedding float[2] distance_metric=cosine)')
  f.db = drizzle(f.sql)
  f.events = []
  f.ready = false
  f.generation = 0
  for (const id of ['c1', 'c2', 'private'])
    f.sql
      .prepare('INSERT INTO conversations(id,title,incognito,created_at,updated_at) VALUES(?,?,?,1,1)')
      .run(id, id, id === 'private' ? 1 : 0)
  f.sql.exec("INSERT INTO decisions(id,question,created_at,updated_at) VALUES('decision','choice',1,1)")
})
afterEach(async () => {
  for (const reader of contextReaders.splice(0)) reader.release()
  await (await import('../jobs')).stopJobsAndWait()
  f.sql?.close()
  rmSync(f.dir, { recursive: true, force: true })
})

const transport: LocalEmbeddingSession = {
  artifactHash: 'a'.repeat(64),
  runtimeHash: 'b'.repeat(64),
  configurationIdentity: 'attachment-fixture',
  maxInputTokens: { state: 'known', value: 8192 },
  assertCurrent() {},
  count: async () => ({ state: 'known', value: 10 }),
  embed: async (texts) => texts.map(() => [1, ...Array(767).fill(0)])
}
vi.mock('../ai/localEmbedding', async (original) => ({
  ...(await original<object>()),
  withEmbeddingSession: async (operation: (session: LocalEmbeddingSession) => Promise<unknown>) => {
    if (!f.ready) throw new Error('CONTROLLED_MODEL_UNAVAILABLE')
    return operation(transport)
  },
  withInstalledEmbeddingSession: async (
    operation: (session: LocalEmbeddingSession) => Promise<unknown>,
    owner: { assertCurrent(): void }
  ) => {
    owner.assertCurrent()
    if (!f.ready) throw new Error('CONTROLLED_MODEL_UNAVAILABLE')
    return operation(transport)
  }
}))
/** Fixture producer explicitly publishes current setup before invoking the real
 * reader; production never builds/activates an index as a read fallback. */
async function retrieve(
  query: string,
  scope: ChatScope,
  limit = 8,
  filters: RecordingFilters = {},
  prefer?: string | null,
  conversationId: string | null = null,
  opts: RetrievalOptions = {},
  defaults = false
) {
  const connection = f.sql!,
    vaultId = 'attachment-fixture',
    access = createKnowledgeAccess(connection, vaultId)
  const roots = (connection.prepare('SELECT id FROM sources WHERE deleted_at IS NULL ORDER BY rowid').all() as { id: string }[]).flatMap(
    ({ id }) => {
      const root = { vaultId, entityType: 'source' as const, entityId: id }
      const scope = authorizedPayloadScope(
        access.authorize({ rootRef: root, conversationId: 'c1', purpose: 'persistence', sink: { type: 'local' } })
      )
      if (!scope) return []
      const units = listSegments(id).map((segment) => {
        const vector = f.ready
          ? (connection
              .prepare(
                "SELECT v.embedding FROM vec_chunks v JOIN chunks c ON c.rowid=v.rowid WHERE c.owner_type='segment' AND c.owner_id=? AND c.parent_id=?"
              )
              .get(segment.id, id) as { embedding: Buffer } | undefined)
          : undefined
        const values = vector ? Array.from(new Float32Array(new Uint8Array(vector.embedding).buffer)) : []
        return { nativeId: segment.id, text: segment.text, vectors: vector ? [[...values, ...Array(768 - values.length).fill(0)]] : [] }
      })
      return units.length ? [{ root, units }] : []
    }
  )
  if (roots.length)
    publishSelectedCorpus(connection, vaultId, roots, {
      conversationId: 'c1',
      generation: ++f.generation,
      ...(f.ready ? { space: freezeEmbeddingSpace(connection, localEmbeddingProfile(transport)) } : {})
    })
  const requestedHardScope =
    defaults || scope.type === 'all'
      ? null
      : scope.type === 'none'
        ? []
        : [
            ...scope.notes.map((entityId) => ({ vaultId, entityType: 'note' as const, entityId })),
            ...scope.sources.map((entityId) => ({ vaultId, entityType: 'source' as const, entityId }))
          ]
  const reader = createRequestReadSession(
    { connection, vaultId },
    {
      requestedHardScope,
      conversationId,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: []
    }
  )
  try {
    return await ownedRetrieve(query, scope, limit, filters, prefer, undefined, { ...opts, readSession: reader })
  } finally {
    reader.release()
  }
}

const svc = () => import('../attachments')
function file(name = 'secret.txt', text = 'ZZ-ATTACH-MARKER-7f3a'): string {
  const path = join(f.dir, name)
  writeFileSync(path, text)
  return path
}
async function attachment(owner?: string) {
  return (await (await svc()).addAttachments({ paths: [file()], conversationId: owner }))[0]
}
const rowCount = (table: string): number => (f.sql!.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n

it('records one measured import for a normal attachment, including reuse and archive', async () => {
  const attachments = await svc()
  const [ordinary] = await attachments.addAttachments({ paths: [file()] })
  const [reused] = await attachments.addAttachments({ paths: [file()], conversationId: 'c2' })
  const hidden = await attachment('private')
  expect(reused.sourceId).toBe(ordinary.sourceId)
  expect(hidden.sourceId).not.toBe(ordinary.sourceId)
  const history = f.sql!.prepare(
    "SELECT root_id,job_id,attempt,status,started_at,ended_at FROM processing_stage_events WHERE root_type='source' AND stage='import' ORDER BY rowid"
  )
  const imported = history.all()
  expect(imported).toEqual([
    { root_id: ordinary.sourceId, job_id: '', attempt: 0, status: 'ready', started_at: expect.any(Number), ended_at: expect.any(Number) }
  ])
  const timing = imported[0] as { started_at: number; ended_at: number }
  expect(timing.ended_at).toBeGreaterThanOrEqual(timing.started_at)
  attachments.archiveAttachments([ordinary.sourceId], null)
  expect(history.all()).toEqual(imported)
})

it('allows local parsing of an unbound upload and keeps removed attachment authority revoked', async () => {
  const attachments = await svc()
  const [draft] = await attachments.addAttachments({ paths: [file('ordinary-pending.txt')] })
  const { canProcessLocalSource } = await import('../attachmentsAccess')
  expect(draft.status).not.toBe('failed')
  expect(canProcessLocalSource(draft.sourceId, f.sql!)).toBe(true)
  expect(attachments.canReadSource(draft.sourceId, null)).toBe(false)
  expect(attachments.canReadSource(draft.sourceId, 'c1')).toBe(false)

  expect(attachments.bindAttachments('c1', [draft.sourceId], null)).toEqual([draft.sourceId])
  expect(canProcessLocalSource(draft.sourceId, f.sql!)).toBe(true)
  expect(attachments.canReadSource(draft.sourceId, 'c1')).toBe(true)
  expect(attachments.canReadSource(draft.sourceId, 'c2')).toBe(false)
  attachments.removeFromConversation('c1', draft.sourceId)
  expect(canProcessLocalSource(draft.sourceId, f.sql!)).toBe(false)
  expect(attachments.canReadSource(draft.sourceId, 'c1')).toBe(false)
})

it('does not commit an attachment identity if its import fact fails to persist', async () => {
  f.sql!.exec(`CREATE TRIGGER force_attachment_import_failure BEFORE INSERT ON processing_stage_events
    WHEN NEW.stage = 'import' BEGIN SELECT RAISE(ABORT, 'test import failure'); END;`)
  const [item] = await (await svc()).addAttachments({ paths: [file('rollback-import.txt')], conversationId: 'c1' })
  expect(item.status).toBe('failed')
  expect(f.sql!.prepare("SELECT id FROM sources WHERE original_name='rollback-import.txt'").all()).toEqual([])
  expect(rowCount('conversation_attachments')).toBe(0)
})

it('附件删除、彻底清除与无痕对话结束都会清理来源的步骤缓存', async () => {
  const s = await svc(),
    ordinary = await attachment('c1'),
    privateFile = await attachment('private')
  const add = (id: string) =>
    f.sql!.prepare('INSERT INTO job_steps VALUES(?,?,?,?,?)').run('controlled', id, id, '{"text":"CACHE-MARKER"}', Date.now())
  add(ordinary.sourceId)
  add(privateFile.sourceId)
  s.deleteAttachments([ordinary.sourceId])
  expect(f.sql!.prepare('SELECT source_id FROM job_steps').all()).toEqual([{ source_id: privateFile.sourceId }])
  s.detachConversationAttachments('private')
  expect(rowCount('job_steps')).toBe(0)
  restore('source', ordinary.sourceId)
  add(ordinary.sourceId)
  ;(await import('../sources')).purgeSourceData(ordinary.sourceId)
  expect(rowCount('job_steps')).toBe(0)
})

it('派生笔记归档后解锁；在附件管理里删除时重新隔离，归档后从资料库彻底清除不再上锁', async () => {
  const s = await svc(),
    a = await attachment('c1')
  f.sql!.exec(
    "INSERT INTO notes(id,doc_version,learned_at,created_at,edited_at,updated_at,updated_by) VALUES('derived',1,1,1,1,1,'controlled')"
  )
  const { protectNoteAttachments } = await import('../attachmentDerived')
  protectNoteAttachments('derived', [a.sourceId])
  const effective = () => (f.sql!.prepare("SELECT ai_excluded FROM notes WHERE id='derived'").get() as { ai_excluded: number }).ai_excluded
  s.archiveAttachments([a.sourceId], null)
  expect(effective()).toBe(0)
  s.deleteAttachments([a.sourceId])
  expect(effective()).toBe(1)
  restore('source', a.sourceId)
  expect(effective()).toBe(1)
  s.archiveAttachments([a.sourceId], null)
  expect(effective()).toBe(0)
  // 归档即公开：内容已经可被 AI 使用，彻底删除资料不再给派生笔记加一把用户解释不了的锁。
  const { purgeSourceData } = await import('../sources')
  purgeSourceData(a.sourceId)
  expect(effective()).toBe(0)
})

it('默认隐藏附件，只有主动添加的所属会话可读，普通资料隐私开关优先', async () => {
  const s = await svc(),
    a = await attachment('c1')
  expect(getSource(a.sourceId)?.aiExcluded).toBe(true)
  expect(listSources({})).toEqual([])
  expect(listSources({ space: 'attachment' })).toHaveLength(1)
  expect(s.canReadSource(a.sourceId, 'c1')).toBe(true)
  expect(s.canReadSource(a.sourceId, 'c2')).toBe(false)
  expect(s.canReadSource(a.sourceId, null)).toBe(false)
  s.removeFromConversation('c1', a.sourceId)
  expect(s.canReadSource(a.sourceId, 'c1')).toBe(false)
  s.bindAttachments('c1', [a.sourceId], 'u1')
  s.archiveAttachments([a.sourceId], null)
  expect(s.canReadSource(a.sourceId, null)).toBe(true)
  updateSource(a.sourceId, { aiExcluded: true })
  expect(s.canReadSource(a.sourceId, 'c1')).toBe(false)
})

it('决策附件只对有效决策可读，删除和移出立即撤销', async () => {
  const s = await svc(),
    a = await attachment()
  s.bindAttachments('decision', [a.sourceId], null)
  expect(s.canReadSource(a.sourceId, 'decision')).toBe(true)
  expect(s.canReadSource(a.sourceId, 'c1')).toBe(false)
  s.deleteAttachments([a.sourceId])
  expect(s.canReadSource(a.sourceId, 'decision')).toBe(false)
})

it('关键词与向量分段默认排除附件，真实会话权限也不能读已删除来源', async () => {
  const s = await svc(),
    a = await attachment('c1')
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: 'ZZ-ATTACH-MARKER-7f3a', locator: {} }])
  expect((await retrieve('ZZ-ATTACH-MARKER', { type: 'all' })).hits).toEqual([])
  expect(searchSegments('ZZ-ATTACH-MARKER')).toEqual([])
  expect((await retrieve('ZZ-ATTACH-MARKER', { type: 'all' }, 8, {}, null, 'c1')).hits).toHaveLength(1)
  s.deleteAttachments([a.sourceId])
  expect((await retrieve('ZZ-ATTACH-MARKER', { type: 'all' }, 8, {}, null, 'c1')).hits).toEqual([])
})

it('复用同内容附件和库内资料；资料库导入不把未归档附件隐式开放', async () => {
  const s = await svc(),
    a = await attachment('c1'),
    b = await attachment('c2')
  expect(a.sourceId).toBe(b.sourceId)
  expect(rowCount('sources')).toBe(1)
  expect(s.conversationAttachments('c2')[0].sourceId).toBe(a.sourceId)
  const imported = await importPaths([file()])
  expect(imported.imported).toHaveLength(1)
  expect(rowCount('sources')).toBe(2)
  const c = await attachment('c2')
  expect(c.space).toBe('library')
  expect(c.sourceId).toBe(imported.imported[0].id)
})

it('超限、旧格式、不支持格式给逐文件失败状态，不产生来源行', async () => {
  const s = await svc()
  const items = await s.addAttachments({
    files: [
      { name: 'legacy.doc', data: new Uint8Array([1]) },
      { name: 'unknown.exe', data: new Uint8Array([2]) },
      { name: 'huge.txt', data: new Uint8Array(25 * 1024 * 1024 + 1) }
    ]
  })
  expect(items.map((i) => i.status)).toEqual(['unsupported', 'unsupported', 'failed'])
  expect(items[0].error).toContain('docx')
  expect(rowCount('sources')).toBe(0)
})

it('删除进最近删除，恢复仍未归档；归档后可全局检索并广播变化', async () => {
  const s = await svc(),
    a = await attachment('c1')
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: 'ZZ-ATTACH-MARKER-7f3a', locator: {} }])
  s.archiveAttachments([a.sourceId], null)
  expect((await retrieve('ZZ-ATTACH-MARKER', { type: 'all' })).hits).toHaveLength(1)
  s.deleteAttachments([a.sourceId])
  restore('source', a.sourceId)
  expect(getSource(a.sourceId)?.space).toBe('attachment')
  expect(getSource(a.sourceId)?.aiExcluded).toBe(true)
  expect(s.unarchivedCount()).toBe(1)
  expect(f.events).toContain('attachments:changed')
})

it('启动清理严格超过24小时的草稿，连同分段、向量和独占资产；边界保留', async () => {
  const s = await svc(),
    a = await attachment(),
    asset = f.sql!.prepare('SELECT asset_id FROM sources WHERE id=?').get(a.sourceId) as { asset_id: string }
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: 'draft', locator: {} }])
  const now = Date.now()
  f.sql!.prepare('UPDATE sources SET created_at=? WHERE id=?').run(now - 86400000, a.sourceId)
  await s.cleanupDrafts(now)
  expect(getSource(a.sourceId)).not.toBeNull()
  await s.cleanupDrafts(now + 1)
  expect(getSource(a.sourceId)).toBeNull()
  expect(rowCount('source_segments')).toBe(0)
  expect(rowCount('assets')).toBe(0)
  expect(existsSync(assetPath(asset.asset_id, 'txt'))).toBe(false)
})

it('删除普通对话保留附件空间且不被草稿清理误删，无痕独立资料彻底清除', async () => {
  const s = await svc(),
    regular = await attachment('c1'),
    privateItem = await attachment('private')
  expect(privateItem.sourceId).not.toBe(regular.sourceId)
  expect(s.listAttachmentSpace({ state: 'all' }).map((a) => a.sourceId)).toEqual([regular.sourceId])
  s.detachConversationAttachments('private')
  expect(getSource(privateItem.sourceId)).toBeNull()
  expect(getSource(regular.sourceId)).not.toBeNull()
  s.detachConversationAttachments('c1')
  f.sql!.prepare('UPDATE sources SET created_at=1 WHERE id=?').run(regular.sourceId)
  await s.cleanupDrafts()
  expect(getSource(regular.sourceId)).not.toBeNull()
  expect(s.conversationAttachments('c1')).toEqual([])
  expect(s.listAttachmentSpace({ state: 'all' })).toHaveLength(1)
})

it('草稿无向量、无痕无向量；已绑定普通附件有向量候选但没有跨对话读取', async () => {
  const draft = await attachment(),
    normal = await attachment('c1'),
    priv = await attachment('private')
  const s = await svc()
  // normal 与 draft 内容相同，会复用；另造真正的未绑定草稿。
  const [unbound] = await s.addAttachments({ paths: [file('draft.txt', 'unique draft')] })
  for (const id of [draft.sourceId, normal.sourceId, priv.sourceId, unbound.sourceId])
    replaceSegments(id, [{ kind: 'paragraph', text: 'ZZ-ATTACH-MARKER-7f3a', locator: {} }])
  expect(
    desiredChunks()
      .filter((c) => c.parentType === 'source')
      .map((c) => c.parentId)
  ).toEqual([normal.sourceId])
  expect(check('secret document title')).toBe(true)
})

it('附件标题与正文不参与联网隐私黑名单，库内不给AI内容仍拦截', async () => {
  const a = await attachment('c1')
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: 'unique hidden private document body', locator: {} }])
  expect(check('secret')).toBe(true)
  expect(check('unique hidden private document body')).toBe(true)
  await (await svc()).archiveAttachments([a.sourceId], null)
  updateSource(a.sourceId, { aiExcluded: true })
  expect(check('secret')).toBe(false)
  expect(check('unique hidden private document body')).toBe(false)
})

it('真实向量候选回表、相关推荐与图谱都排除未归档附件，显式放行和归档可用', async () => {
  const s = await svc(),
    a = await attachment('c1')
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: 'ZZ-ATTACH-MARKER-7f3a', locator: {} }])
  const segment = f.sql!.prepare('SELECT id FROM source_segments WHERE source_id=?').get(a.sourceId) as { id: string }
  f.sql!.prepare(
    "INSERT INTO chunks(rowid,owner_type,owner_id,parent_type,parent_id,hash,model,created_at) VALUES(1,'segment',?,'source',?,'h','controlled',1)"
  ).run(segment.id, a.sourceId)
  const vector = Buffer.from(new Float32Array([1, 0]).buffer)
  f.sql!.prepare('INSERT INTO vec_chunks(rowid,embedding) VALUES(?,?)').run(1n, vector)
  f.sql!.exec("INSERT INTO notes(id,title,learned_at,created_at,updated_at,edited_at) VALUES('note','ordinary',1,1,1,1);")
  f.sql!.exec(
    "INSERT INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES('ordinary-block','note','paragraph','body',0,'Selected note evidence','engineering-fixture',1,1)"
  )
  f.sql!.exec(
    "INSERT INTO chunks(rowid,owner_type,owner_id,parent_type,parent_id,hash,model,created_at) VALUES(2,'block','ordinary-block','note','note','h','controlled',1);"
  )
  f.sql!.prepare('INSERT INTO vec_chunks(rowid,embedding) VALUES(?,?)').run(2n, vector)
  f.sql!.prepare(
    "INSERT INTO links(id,from_type,from_id,to_type,to_id,relation,origin,created_at,updated_at) VALUES('citation','note','note','source',?,'reference','doc',1,1)"
  ).run(a.sourceId)
  f.ready = true
  expect((await retrieve('unrelated keyword', { type: 'all' })).hits).toEqual([])
  expect((await retrieve('unrelated keyword', { type: 'all' }, 8, {}, null, 'c1')).hits).toHaveLength(1)
  const vaultId = 'attachment-fixture',
    values = [1, ...Array(767).fill(0)],
    space = freezeEmbeddingSpace(f.sql!, localEmbeddingProfile(transport)),
    publishForRecommendations = () =>
      publishSelectedCorpus(
        f.sql!,
        vaultId,
        [
          {
            root: { vaultId, entityType: 'note', entityId: 'note' },
            units: [{ nativeId: 'ordinary-block', text: 'Selected note evidence', vectors: [values] }]
          },
          {
            root: { vaultId, entityType: 'source', entityId: a.sourceId },
            units: [{ nativeId: segment.id, text: 'ZZ-ATTACH-MARKER-7f3a', vectors: [values] }]
          }
        ],
        { conversationId: 'c1', generation: ++f.generation, space }
      )
  publishForRecommendations()
  expect(await relatedByVectors('note', new Set())).toEqual([])
  expect(knowledgeGraph().nodes.some((n) => n.id === a.sourceId)).toBe(false)
  s.archiveAttachments([a.sourceId], null)
  expect((await retrieve('unrelated keyword', { type: 'all' })).hits).toHaveLength(1)
  publishForRecommendations()
  f.sql!.prepare('DELETE FROM vec_chunks WHERE rowid=2').run()
  expect(await relatedByVectors('note', new Set())).toMatchObject([
    { type: 'source', id: a.sourceId, mine: 'Selected note evidence', theirs: 'ZZ-ATTACH-MARKER-7f3a', selector: { ownerId: segment.id } }
  ])
  expect(await relatedByVectors('note', new Set(['source:' + a.sourceId]))).toEqual([])
  expect(knowledgeGraph().nodes.some((n) => n.id === a.sourceId)).toBe(true)
  expect(indexStats()).toEqual({ indexed: 2, total: 2 })
  updateSource(a.sourceId, { aiExcluded: true })
  expect(await relatedByVectors('note', new Set())).toEqual([])
  expect(indexStats()).toEqual({ indexed: 1, total: 1 })
})

it('无痕草稿在发送前已隐藏，普通附件的不给 AI 开关不可解除', async () => {
  const s = await svc()
  const [a] = await s.addAttachments({ paths: [file()], incognito: true })
  expect(s.unarchivedCount()).toBe(0)
  expect(s.listAttachmentSpace({ state: 'all' })).toEqual([])
  expect(() => updateSource(a.sourceId, { aiExcluded: false })).toThrow('Archive')
  const [bound] = s.bindAttachments('private', [a.sourceId], 'u-private')
  expect(bound).toBe(a.sourceId)
  expect(s.canReadSource(bound, 'private')).toBe(true)
  expect(s.unarchivedCount()).toBe(0)
})

it('短附件首次全文是外部数据，后续不重复，单附件点名才再发', async () => {
  const s = await svc(),
    a = await attachment('c1')
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: 'ZZ-ATTACH-MARKER-7f3a', locator: {} }])
  f.sql!.exec("UPDATE jobs SET status='done'")
  const { prepareAttachmentTurn, markAttachmentTurnSent } = await import('../ai/chatAttachments')
  const first = await prepareAttachmentTurn('c1', '总结', true, 'normal', false, contextReader('c1'))
  expect(first.full[0].text).toContain('ZZ-ATTACH-MARKER-7f3a')
  expect(first.section).toContain('【本对话的附件】')
  markAttachmentTurnSent('c1', first.sentIds)
  expect((await prepareAttachmentTurn('c1', '第二轮继续', true, 'normal', false, contextReader('c1'))).full).toEqual([])
  expect((await prepareAttachmentTurn('c1', '这份附件再解释', true, 'normal', false, contextReader('c1'))).full).toHaveLength(1)
  s.removeFromConversation('c1', a.sourceId)
  expect((await prepareAttachmentTurn('c1', '继续', true, 'normal', false, contextReader('c1'))).section).toBe('')
})

it('长附件不发全文、处理状态可见；短附件全文合计不超过30000字', async () => {
  const s = await svc()
  const items = await s.addAttachments({
    files: ['a', 'b', 'c', 'long'].map((name) => ({ name: name + '.txt', data: new TextEncoder().encode(name) })),
    conversationId: 'c1'
  })
  items.forEach((a, i) => replaceSegments(a.sourceId, [{ kind: 'paragraph', text: '文'.repeat(i === 3 ? 12001 : 11000), locator: {} }]))
  f.sql!.exec("UPDATE jobs SET status='done'")
  const { prepareAttachmentTurn } = await import('../ai/chatAttachments')
  const turn = await prepareAttachmentTurn('c1', '总结', true, 'normal', false, contextReader('c1'))
  expect(turn.full).toHaveLength(2)
  expect(turn.full.reduce((n, t) => n + t.text.length, 0)).toBe(22000)
  expect(turn.full.some((t) => t.sourceId === items[3].sourceId)).toBe(false)
  f.sql!.prepare("UPDATE jobs SET status='queued' WHERE json_extract(payload,'$.sourceId')=?").run(items[3].sourceId)
  expect((await prepareAttachmentTurn('c1', '继续', true, 'normal', false, contextReader('c1'))).section).toContain('解析中')
})

it('图片只在首次参与时发图，最多4张，仍允许后续读取识别文字', async () => {
  const s = await svc(),
    png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
  const [a] = await s.addAttachments({ files: [{ name: 'photo.png', data: png }], conversationId: 'c1' })
  f.sql!.exec("UPDATE jobs SET status='done'")
  const { prepareAttachmentTurn, markAttachmentTurnSent } = await import('../ai/chatAttachments')
  const turn = await prepareAttachmentTurn('c1', '解释图片', true, 'normal', true, contextReader('c1'))
  expect(turn.images).toHaveLength(1)
  expect(turn.images[0]).toMatch(/^data:image\/png;base64,/)
  markAttachmentTurnSent('c1', turn.sentIds)
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: '图中文字', locator: {} }])
  const next = await prepareAttachmentTurn('c1', '继续', true, 'normal', true, contextReader('c1'))
  expect(next.images).toEqual([])
  expect(next.full[0].text).toBe('图中文字')
})

it('表格上下文每表只含前200行，给出总行数；关闭组件时不推荐chart', async () => {
  const s = await svc(),
    [a] = await s.addAttachments({ files: [{ name: 'sheet.csv', data: new TextEncoder().encode('a,b') }], conversationId: 'c1' })
  const { tableSegments } = await import('../parsers/ooxml')
  replaceSegments(
    a.sourceId,
    tableSegments(
      'Data',
      Array.from({ length: 302 }, (_, i) => ({ row: i + 1, cells: [i === 0 ? 'name' : `row-${i}`, 'value'] }))
    )
  )
  f.sql!.exec("UPDATE jobs SET status='done'")
  const { prepareAttachmentTurn } = await import('../ai/chatAttachments')
  const turn = await prepareAttachmentTurn('c1', '总结', true, 'normal', false, contextReader('c1'))
  expect(turn.full[0].text).toContain('row-200')
  expect(turn.full[0].text).not.toContain('row-201')
  expect(turn.full[0].text).toContain('301')
  expect(turn.section).toContain('chart / table')
  expect((await prepareAttachmentTurn('c1', '总结', true, 'off', false, contextReader('c1'))).section).not.toContain('chart / table')
})

it('附件引用权限撤销后旧助手消息不可复用，记忆整理也不能拿到复述', async () => {
  const s = await svc(),
    a = await attachment('c1')
  const { attachmentHistoryReadable, hasPrivateAttachmentHistory } = await import('../attachmentsAccess')
  expect(hasPrivateAttachmentHistory('c1')).toBe(true)
  const context = JSON.stringify({ attachmentSourceIds: [a.sourceId] })
  // Legacy root hints do not certify a complete AI dependency record. An
  // explicit local save still checks the same actual attachment grant.
  expect(attachmentHistoryReadable(context, 'c1')).toBe(false)
  expect(attachmentHistoryReadable(context, 'c1', undefined, 'explicit_local_save')).toBe(true)
  s.removeFromConversation('c1', a.sourceId)
  expect(attachmentHistoryReadable(context, 'c1')).toBe(false)
  expect(attachmentHistoryReadable(context, 'c1', undefined, 'explicit_local_save')).toBe(false)
  expect(hasPrivateAttachmentHistory('c1')).toBe(true)
  s.archiveAttachments([a.sourceId], null)
  expect(hasPrivateAttachmentHistory('c1')).toBe(false)
})

it('附件派生笔记保留引用但不可进入其他 AI；归档前不得解除隔离', async () => {
  const a = await attachment('c1')
  f.sql!.exec("INSERT INTO notes(id,doc_version,learned_at,created_at,edited_at,updated_at,updated_by) VALUES('derived',1,1,1,1,1,'test')")
  f.sql!.prepare(
    "INSERT INTO proposals(id,note_id,title,ops,op_status,status,created_at) VALUES('p','derived','saved',?,'[]','pending',1)"
  ).run(JSON.stringify({ ops: [] }))
  const { protectProposalAttachments, noteHasPrivateAttachments } = await import('../attachmentDerived')
  protectProposalAttachments('p', [a.sourceId])
  expect(f.sql!.prepare("SELECT ai_excluded FROM notes WHERE id='derived'").get()).toEqual({ ai_excluded: 1 })
  expect(noteHasPrivateAttachments('derived')).toBe(true)
  ;(await svc()).archiveAttachments([a.sourceId], null)
  expect(noteHasPrivateAttachments('derived')).toBe(false)
})

it('无痕草稿同一输入框去重，不同输入框独立，归档后删除对话保留归档列表身份', async () => {
  const s = await svc(),
    path = file('private-draft.txt', 'private-draft-content')
  const [a] = await s.addAttachments({ paths: [path], incognito: true, draftId: 'draft1' })
  const [same] = await s.addAttachments({ paths: [path], incognito: true, draftId: 'draft1' })
  const [other] = await s.addAttachments({ paths: [path], incognito: true, draftId: 'draft2' })
  expect(same.sourceId).toBe(a.sourceId)
  expect(other.sourceId).not.toBe(a.sourceId)
  expect(s.listAttachmentSpace({ state: 'all' })).toHaveLength(0)
  const ordinary = await attachment('c1')
  s.archiveAttachments([ordinary.sourceId], null)
  s.detachConversationAttachments('c1')
  expect(s.listAttachmentSpace({ state: 'archived' }).map((a) => a.sourceId)).toContain(ordinary.sourceId)
})

it('直接写入的附件派生笔记来源持久隔离，失败整理的标题也不能打开AI', async () => {
  const a = await attachment('c1')
  f.sql!.exec(
    "INSERT INTO notes(id,title,doc_version,learned_at,created_at,edited_at,updated_at,updated_by) VALUES('direct','PRIVATE-TITLE-MARKER',1,1,1,1,1,'test')"
  )
  const { protectNoteAttachments, noteHasPrivateAttachments } = await import('../attachmentDerived')
  protectNoteAttachments('direct', [a.sourceId])
  expect(f.sql!.prepare("SELECT ai_excluded FROM notes WHERE id='direct'").get()).toEqual({ ai_excluded: 1 })
  expect(noteHasPrivateAttachments('direct')).toBe(true)
  await (await svc()).deleteAttachments([a.sourceId])
  expect(noteHasPrivateAttachments('direct')).toBe(true)
})

it('真实会话完整读取可检索表格尾行，独立预览仍限制前200行', async () => {
  const a = await attachment('c1')
  const { tableSegments } = await import('../parsers/ooxml')
  replaceSegments(
    a.sourceId,
    tableSegments('sparse', [
      { row: 1, cells: ['name', 'value'] },
      ...Array.from({ length: 300 }, (_, i) => ({
        row: (i + 1) * 10,
        cells: [i === 249 ? 'ROW250-NOT-FOR-MODEL' : `row${i}`, String(i)]
      }))
    ])
  )
  const hits = (await retrieve('ROW250-NOT-FOR-MODEL', { type: 'all' }, 12, {}, null, 'c1')).hits
  expect(JSON.stringify(hits)).toContain('ROW250-NOT-FOR-MODEL')
  const { tablePreview } = await import('../../lib/attachmentText')
  const { listSegments } = await import('../segments')
  const all = listSegments(a.sourceId)
  expect(
    tablePreview(all)
      .map((s) => s.text)
      .join('\n')
  ).toContain('| row199 | 199 |')
  expect(
    tablePreview([all[4]])
      .map((s) => s.text)
      .join('\n')
  ).not.toContain('ROW250-NOT-FOR-MODEL')
})

it('组件写入共享待办与日程不能绕过附件隔离，归档后才放行', async () => {
  const a = await attachment('c1')
  f.sql!.exec(
    "INSERT INTO messages(id,conversation_id,role,content,created_at,updated_at) VALUES('answer','c1','assistant','private reply',1,1)"
  )
  const { canShareDerived } = await import('../ui')
  expect(canShareDerived('answer')).toBe(false)
  ;(await svc()).archiveAttachments([a.sourceId], null)
  expect(canShareDerived('answer')).toBe(true)
  expect(canShareDerived('missing')).toBe(false)
})

it('附件失败原因中英本地化，不向界面回传系统路径', async () => {
  const { setMessageLanguage } = await import('../../lib/messages')
  const s = await svc(),
    path = join(f.dir, 'missing.txt')
  try {
    setMessageLanguage('zh-CN')
    expect((await s.addAttachments({ paths: [path] }))[0].error).toBe('文件不存在或已移动，请重新选择。')
    setMessageLanguage('en')
    expect((await s.addAttachments({ paths: [path] }))[0].error).toBe('The file is missing or has moved. Please select it again.')
  } finally {
    setMessageLanguage('zh-CN')
  }
})

it('资料库与真实附件会话的完整读取均可检索已归档表格尾行', async () => {
  const a = await attachment('c1')
  const { tableSegments } = await import('../parsers/ooxml')
  replaceSegments(
    a.sourceId,
    tableSegments('Sheet', [
      { row: 1, cells: ['name'] },
      ...Array.from({ length: 300 }, (_, i) => ({ row: i + 2, cells: [i === 249 ? 'LIBRARY-ROW250-BOUND' : `row${i}`] }))
    ])
  )
  ;(await svc()).archiveAttachments([a.sourceId], null)
  expect(JSON.stringify((await retrieve('LIBRARY-ROW250-BOUND', { type: 'all' })).hits)).toContain('LIBRARY-ROW250-BOUND')
  expect(JSON.stringify((await retrieve('LIBRARY-ROW250-BOUND', { type: 'all' }, 12, {}, null, 'c1')).hits)).toContain(
    'LIBRARY-ROW250-BOUND'
  )
})

it('new library imports invalidate cached title routes through the real source event', async () => {
  const { matchSourcesByTitle } = await import('../ai/sourceMentions')
  expect(matchSourcesByTitle('NEW-614', { type: 'all' })).toEqual([])
  const imported = await importPaths([file('NEW-614-synthetic.xls', 'Synthetic event-driven source')])
  expect(matchSourcesByTitle('NEW-614', { type: 'all' })[0]?.sourceId).toBe(imported.imported[0].id)
})

it('回复子对话继承禁止记忆标记，但不能读取父对话私有附件', async () => {
  const a = await attachment('c1')
  const access = await import('../attachmentsAccess')
  f.sql!.prepare("INSERT INTO conversations(id,title,kind,meta,created_at,updated_at) VALUES('reply-child','child','inline',?,1,1)").run(
    JSON.stringify({ suppressAttachmentMemory: true })
  )
  expect(access.hasAttachmentHistory('reply-child')).toBe(true)
  expect(access.hasPrivateAttachmentHistory('reply-child')).toBe(true)
  expect(access.canReadSource(a.sourceId, 'reply-child')).toBe(false)
  expect(access.canReadSource(a.sourceId, 'c1')).toBe(true)
  f.sql!.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,created_at,updated_at) VALUES('parent-reply','c1','assistant','reply',1,1)"
  ).run()
  f.sql!.prepare("UPDATE conversations SET anchor_parent_id='parent-reply',anchor=? WHERE id='reply-child'").run(
    JSON.stringify({ parentType: 'message', parentId: 'parent-reply', ownerId: 'c1', kind: 'text' })
  )
  expect((await import('../attachmentDerived')).conversationAttachmentIds('reply-child')).toEqual([a.sourceId])
})

function projectSource(id: string, origin = 'text'): void {
  f.sql!.exec(
    "INSERT OR IGNORE INTO chat_projects(id,name,memory,created_at,updated_at) VALUES('project-a','A','project',1,1),('project-b','B','project',1,1)"
  )
  f.sql!.prepare('INSERT INTO project_sources(project_id,item_type,item_id,origin,created_at) VALUES(?,?,?,?,1)').run(
    'project-a',
    'source',
    id,
    origin
  )
  f.sql!.exec(
    "UPDATE conversations SET project_id='project-a' WHERE id='c1'; UPDATE conversations SET project_id='project-b' WHERE id='c2'"
  )
}

it('项目私有来源仅同一有效项目内可读，移动后旧回答与来源权限均撤销', async () => {
  const a = await attachment()
  projectSource(a.sourceId)
  const access = await import('../attachmentsAccess')
  expect(access.canReadSource(a.sourceId, 'c1')).toBe(true)
  expect(access.canReadSource(a.sourceId, 'c2')).toBe(false)
  expect(access.canReadSource(a.sourceId, null)).toBe(false)
  expect(access.hasAttachmentHistory('c1')).toBe(true)
  expect(access.hasPrivateAttachmentHistory('c1')).toBe(true)
  const context = JSON.stringify({ attachmentSourceIds: [a.sourceId], projectPrivateSourceIds: [a.sourceId] })
  f.sql!.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,context,created_at,updated_at) VALUES('project-answer','c1','assistant','derived',?,1,1)"
  ).run(context)
  expect(access.attachmentHistoryReadable(context, 'c1')).toBe(false)
  expect(access.attachmentHistoryReadable(context, 'c1', undefined, 'explicit_local_save')).toBe(true)
  f.sql!.exec("UPDATE conversations SET project_id=NULL WHERE id='c1'")
  expect(access.canReadSource(a.sourceId, 'c1')).toBe(false)
  expect(access.attachmentHistoryReadable(context, 'c1')).toBe(false)
  expect(access.attachmentHistoryReadable(context, 'c1', undefined, 'explicit_local_save')).toBe(false)
  expect(access.hasAttachmentHistory('c1')).toBe(true)
  f.sql!.exec("UPDATE conversations SET project_id='project-a' WHERE id='c1'; UPDATE chat_projects SET deleted_at=2 WHERE id='project-a'")
  expect(access.canReadSource(a.sourceId, 'c1')).toBe(false)
})

it('仅限项目：本项目私有来源不停用记忆；默认模式、其他项目材料与对话附件仍停用', async () => {
  const a = await attachment()
  f.sql!.exec('DELETE FROM conversation_attachments')
  projectSource(a.sourceId)
  const access = await import('../attachmentsAccess')
  const context = JSON.stringify({ attachmentSourceIds: [a.sourceId], projectPrivateSourceIds: [a.sourceId] })
  f.sql!.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,context,created_at,updated_at) VALUES('own-answer','c1','assistant','derived',?,1,1)"
  ).run(context)
  expect(access.hasAttachmentHistory('c1')).toBe(true)
  expect(access.memoryBlocked('c1')).toBe(false)
  f.sql!.exec("UPDATE chat_projects SET memory='default' WHERE id='project-a'")
  expect(access.memoryBlocked('c1')).toBe(true)
  f.sql!.exec(
    "UPDATE chat_projects SET memory='project' WHERE id='project-a'; UPDATE conversations SET project_id='project-b' WHERE id='c1'"
  )
  expect(access.memoryBlocked('c1')).toBe(true)
  f.sql!.exec("UPDATE conversations SET project_id='project-a' WHERE id='c1'")
  f.sql!.prepare('INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES(?,?,1)').run('c1', a.sourceId)
  expect(access.memoryBlocked('c1')).toBe(true)
})

it('项目默认none保留真实补充来源而显式none不扩展，项目优先仍在截断前', async () => {
  const a = await attachment()
  projectSource(a.sourceId)
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: 'PROJECT-RETRIEVAL-KEY private detail', locator: {} }])
  const lib = (await importPaths([file('public.txt', 'PROJECT-RETRIEVAL-KEY public detail')])).imported[0]
  replaceSegments(lib.id, [{ kind: 'paragraph', text: 'PROJECT-RETRIEVAL-KEY public detail', locator: {} }])
  const options = { priorityIds: { notes: [], sources: [a.sourceId] } }
  const owner = 'c1'
  f.sql!.prepare('UPDATE conversations SET scope=? WHERE id=?').run(JSON.stringify({ type: 'none' }), owner)
  const hits = (await retrieve('PROJECT-RETRIEVAL-KEY', { type: 'none' }, 8, {}, null, owner, options, true)).hits
  expect((await retrieve('PROJECT-RETRIEVAL-KEY', { type: 'none' }, 8, {}, null, owner, options)).hits).toEqual([])
  expect(hits.map((h) => h.parentId)).toEqual([a.sourceId])
  expect(hits[0].projectSource).toBe(true)
  expect((await retrieve('PROJECT-RETRIEVAL-KEY', { type: 'none' }, 8, {}, null, undefined, options)).hits).toEqual([])
  f.sql!.prepare('UPDATE conversations SET scope=? WHERE id=?').run(JSON.stringify({ type: 'all' }), owner)
  const one = (await retrieve('PROJECT-RETRIEVAL-KEY', { type: 'all' }, 1, {}, null, owner, options)).hits
  expect(one[0].parentId).toBe(a.sourceId)
  ;(await svc()).archiveAttachments([a.sourceId], null)
  updateSource(a.sourceId, { aiExcluded: true })
  expect((await retrieve('PROJECT-RETRIEVAL-KEY', { type: 'none' }, 8, {}, null, owner, options)).hits).toEqual([])
})

// Repeated real session construction for 33 roots needs headroom under full-suite
// worker load; keep the full-context and 30-item roster workload unchanged.
it('项目来源预算内整篇进入上下文，超预算降为检索，清单最多30项', async () => {
  const a = await attachment()
  projectSource(a.sourceId)
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: 'PROJECT-FULL-MARKER whole document', locator: {} }])
  f.sql!.exec("UPDATE jobs SET status='done'")
  const { prepareProjectTurn } = await import('../ai/projectContext')
  const turn = prepareProjectTurn('c1', true, 32000, contextReader('c1'))
  expect(turn.full.map((h) => h.text).join('\n')).toBe('PROJECT-FULL-MARKER whole document')
  expect(turn.full[0].projectSource).toBe(true)
  expect(turn.section).toContain('项目来源')
  expect(prepareProjectTurn('c1', true, 4, contextReader('c1')).full).toEqual([])
  for (let i = 0; i < 32; i++) {
    f.sql!.prepare(
      "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,?,'text','attachment',1,1,1,1)"
    ).run('roster-' + i, 'Roster-' + i)
    f.sql!.prepare("INSERT INTO project_sources VALUES('project-a','source',?,'text',?)").run('roster-' + i, i + 2)
  }
  const roster = prepareProjectTurn('c1', false, 32000, contextReader('c1'))
  expect(roster.section.match(/sourceId=/g)).toHaveLength(30)
  expect(roster.full.map((hit) => hit.text)).toEqual(['PROJECT-FULL-MARKER whole document'])
  expect(roster.section).toContain('"mode":"unread"')
  expect(prepareProjectTurn('c2', false, 32000, contextReader('c2')).section).toBe('')
}, 15_000)

it('项目私有来源的派生笔记保持隔离，同项目可用，移出后撤销且历史来源不丢', async () => {
  const a = await attachment()
  projectSource(a.sourceId)
  f.sql!.exec("INSERT INTO notes(id,doc_version,learned_at,created_at,edited_at,updated_at) VALUES('project-derived',1,1,1,1,1)")
  const derived = await import('../attachmentDerived')
  const { canUseNote } = await import('../notePrivacy')
  expect(derived.conversationAttachmentIds('c1')).toContain(a.sourceId)
  derived.protectNoteAttachments('project-derived', derived.conversationAttachmentIds('c1'))
  expect(canUseNote('project-derived', 'c1')).toBe(true)
  expect(canUseNote('project-derived', 'c2')).toBe(false)
  f.sql!.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,context,created_at,updated_at) VALUES('project-derived-answer','c1','assistant','private',?,1,1)"
  ).run(JSON.stringify({ projectPrivateSourceIds: [a.sourceId] }))
  f.sql!.exec("UPDATE conversations SET project_id=NULL WHERE id='c1'; DELETE FROM project_sources")
  expect(canUseNote('project-derived', 'c1')).toBe(false)
  expect(derived.conversationAttachmentIds('c1')).toContain(a.sourceId)
})

it('项目来源本地向量可索引，云端模式和删除项目后均排除', async () => {
  const a = await attachment()
  projectSource(a.sourceId)
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: 'PROJECT-INDEX local-only material', locator: {} }])
  const { getSettings, setSettings } = await import('../settings')
  const original = getSettings().ai.embedding
  try {
    setSettings({ ai: { ...getSettings().ai, embedding: { ...original, mode: 'local' } } })
    expect(desiredChunks().some((c) => c.parentId === a.sourceId)).toBe(true)
    setSettings({ ai: { ...getSettings().ai, embedding: { ...original, mode: 'cloud' } } })
    expect(desiredChunks().some((c) => c.parentId === a.sourceId)).toBe(false)
    setSettings({ ai: { ...getSettings().ai, embedding: { ...original, mode: 'local' } } })
    f.sql!.exec("UPDATE chat_projects SET deleted_at=2 WHERE id='project-a'")
    expect(desiredChunks().some((c) => c.parentId === a.sourceId)).toBe(false)
  } finally {
    setSettings({ ai: { ...getSettings().ai, embedding: original } })
  }
})

it('selected attachment image keeps captured A bytes after pointer B and rejects byte tampering and revocation', async () => {
  const s = await svc()
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
  const [a, b] = await s.addAttachments({
    files: [
      { name: 'a.png', data: png },
      { name: 'b.png', data: Buffer.concat([png, Buffer.from('B')]) }
    ],
    conversationId: 'c1'
  })
  f.sql!.exec("UPDATE jobs SET status='done'")
  const selected = contextReader()
  const original = (f.sql!.prepare('SELECT asset_id FROM sources WHERE id=?').get(a.sourceId) as { asset_id: string }).asset_id
  const next = (f.sql!.prepare('SELECT asset_id FROM sources WHERE id=?').get(b.sourceId) as { asset_id: string }).asset_id
  f.sql!.prepare('UPDATE sources SET asset_id=? WHERE id=?').run(next, a.sourceId)
  const { selectedSourceImage } = await import('../ai/selectedImage')
  expect((await selectedSourceImage(selected, a.sourceId))!.data).toEqual(png)
  writeFileSync(assetPath(original, 'png'), Buffer.from('tampered'))
  await expect(selectedSourceImage(selected, a.sourceId)).rejects.toThrow('SOURCE_INTEGRITY')
  writeFileSync(assetPath(original, 'png'), png)
  s.removeFromConversation('c1', a.sourceId)
  await expect(selectedSourceImage(selected, a.sourceId)).rejects.toThrow()
})

it('owned private-derived project note remains readable but null, unrelated and raw unknown exclusion stay denied', async () => {
  const a = await attachment()
  projectSource(a.sourceId)
  f.sql!.exec(
    "INSERT INTO notes(id,doc_version,learned_at,created_at,edited_at,updated_at) VALUES('owned-derived',1,1,1,1,1),('unknown-excluded',1,1,1,1,1)"
  )
  const { protectNoteAttachments } = await import('../attachmentDerived')
  protectNoteAttachments('owned-derived', [a.sourceId])
  f.sql!.exec(
    "UPDATE notes SET ai_excluded=1,user_ai_excluded=0 WHERE id='unknown-excluded'; INSERT INTO project_sources VALUES('project-a','note','owned-derived','library',2)"
  )
  const { canUseNote } = await import('../notePrivacy')
  const { conversationProjectSources } = await import('../attachmentsAccess')
  expect(conversationProjectSources('c1').some((item) => item.itemId === 'owned-derived')).toBe(true)
  expect(canUseNote('owned-derived', 'c1')).toBe(true)
  expect(canUseNote('owned-derived', 'c2')).toBe(false)
  expect(canUseNote('owned-derived', null)).toBe(false)
  expect(canUseNote('unknown-excluded', null)).toBe(false)
  expect(canUseNote('unknown-excluded', 'c1')).toBe(false)
  const { filterCloudHits } = await import('../ai/recordingPrivacy')
  const hit = {
    parentType: 'note' as const,
    parentId: 'unknown-excluded',
    ownerId: '',
    title: '',
    text: 'must not send',
    score: 1,
    locator: null,
    learnedAt: null,
    updatedAt: null,
    status: null,
    origin: null
  }
  expect(filterCloudHits([hit], null)).toEqual([])
  f.sql!.exec("UPDATE notes SET user_ai_excluded=1 WHERE id='owned-derived'")
  expect(conversationProjectSources('c1').some((item) => item.itemId === 'owned-derived')).toBe(false)
})

it('project and attachment selected bodies/counts stay A while current segments B and explicit hard scope excludes roster peers', async () => {
  const a = await attachment('c1')
  projectSource(a.sourceId)
  replaceSegments(a.sourceId, [{ kind: 'paragraph', text: 'SELECTED_PROJECT_A', locator: {} }])
  f.sql!.exec("UPDATE jobs SET status='done'")
  const root = { vaultId: 'attachment-fixture', entityType: 'source' as const, entityId: a.sourceId }
  publishSelectedCorpus(
    f.sql!,
    'attachment-fixture',
    [{ root, units: [{ nativeId: listSegments(a.sourceId)[0].id, text: 'SELECTED_PROJECT_A' }] }],
    { conversationId: 'c1' }
  )
  const reader = contextReader()
  replaceSegments(
    a.sourceId,
    Array.from({ length: 7 }, (_, i) => ({ kind: 'paragraph', text: 'CURRENT_PROJECT_B_' + i, locator: {} }))
  )
  const { prepareAttachmentTurn } = await import('../ai/chatAttachments')
  const { prepareProjectTurn } = await import('../ai/projectContext')
  const attached = await prepareAttachmentTurn('c1', 'Summarize', false, 'off', false, reader)
  expect(attached.section).toContain('1 selected text units')
  expect(attached.full[0].text).toBe('SELECTED_PROJECT_A')
  const project = prepareProjectTurn('c1', false, 32000, reader)
  expect(project.full[0].text).toBe('SELECTED_PROJECT_A')
  expect(prepareProjectTurn('c1', false, 32000, contextReader('c1', [])).items).toEqual([])
})

it('selected durable table preview never invents row offsets and full selected reading still reaches row 250', async () => {
  const a = await attachment('c1')
  const text = ['| name | value |', '| --- | --- |', ...Array.from({ length: 301 }, (_, i) => `| ROW_${i + 1} | v |`)].join('\n')
  replaceSegments(a.sourceId, [{ kind: 'table', text, locator: {} }])
  f.sql!.exec("UPDATE jobs SET status='done'")
  const root = { vaultId: 'attachment-fixture', entityType: 'source' as const, entityId: a.sourceId }
  publishSelectedCorpus(
    f.sql!,
    'attachment-fixture',
    [{ root, units: [{ nativeId: listSegments(a.sourceId)[0].id, text, kind: 'table_region' }] }],
    { conversationId: 'c1' }
  )
  const reader = contextReader()
  const { attachmentPreview } = await import('../ai/attachmentPreview')
  const { contextView } = await import('../ai/selectedContext')
  const { fullSourceEvidence } = await import('../ai/context')
  const preview = attachmentPreview(reader, contextView(reader, 'source', a.sourceId)!)
  expect(preview.hits.map((hit) => hit.text).join('\n')).not.toContain('ROW_250')
  expect(preview.notice).toContain('行序数未知')
  const full = fullSourceEvidence(undefined, { type: 'items', notes: [], sources: [a.sourceId] }, [], reader, 128000)
  expect(full.full).toBe(true)
  expect(full.hits.map((hit) => hit.text).join('\n')).toContain('ROW_250')
})

it('batch import captures parser job intents only after every successfully imported source is visible', async () => {
  const counts: number[] = []
  const listener = () => {
    counts.push((f.sql!.prepare("SELECT count(*) AS n FROM sources WHERE original_name LIKE 'batch-intent-%'").get() as { n: number }).n)
  }
  f.listeners.set('jobs:changed', new Set([listener]))
  try {
    const result = await importPaths([
      file('batch-intent-one.txt', 'batch native one'),
      file('batch-intent-two.txt', 'batch native two'),
      file('batch-intent-three.txt', 'batch native three')
    ])
    expect(result.imported).toHaveLength(3)
    expect(counts.length).toBeGreaterThan(0)
    expect(counts.every((count) => count === 3)).toBe(true)
    expect(f.sql!.prepare("SELECT count(*) AS n FROM jobs WHERE kind='source.segment'").get()).toEqual({ n: 3 })
  } finally {
    f.listeners.delete('jobs:changed')
  }
})

it('an interrupted file import still records and queues parsing for already committed sources', async () => {
  const began = Date.now()
  await expect(importPaths([file('partial-import.txt', 'preserved imported source'), join(f.dir, 'absent-next.txt')])).rejects.toThrow()
  const source = f.sql!.prepare("SELECT id FROM sources WHERE original_name='partial-import.txt'").get() as { id: string }
  expect(source).toBeDefined()
  expect(
    f.sql!.prepare("SELECT count(*) AS n FROM jobs WHERE kind='source.segment' AND json_extract(payload,'$.sourceId')=?").get(source.id)
  ).toEqual({ n: 1 })
  const events = f
    .sql!.prepare(
      "SELECT status,started_at,ended_at FROM processing_stage_events WHERE root_type='source' AND root_id=? AND stage='import'"
    )
    .all(source.id) as { status: string; started_at: number; ended_at: number }[]
  expect(events).toEqual([{ status: 'ready', started_at: expect.any(Number), ended_at: expect.any(Number) }])
  expect(events[0].started_at).toBeGreaterThanOrEqual(began)
  expect(events[0].ended_at).toBeGreaterThanOrEqual(events[0].started_at)
  expect(events[0].ended_at).toBeLessThanOrEqual(Date.now())
})

it.each(['srt', 'vtt'])(
  'ordinary %s import queues a guarded native candidate without requiring legacy text segments',
  async (extension) => {
    await (await import('../jobs')).stopJobsAndWait()
    registerIngestJob()
    const recipe = registerRecipe(f.sql!, {
      algorithm: 'subtitle-structure',
      version: 2,
      parserProfileId: null,
      embeddingProfileId: null
    })
    selectRecipe(f.sql!, 'subtitles-projection-v1', recipe.id)
    f.ready = true
    const source = (await importPaths([file('ordinary-subtitle.' + extension, '1\n00:00:01,250 --> 00:00:04,750\nOriginal subtitle.')]))
      .imported[0]
    await vi.waitFor(() =>
      expect(
        f.sql!.prepare("SELECT status FROM jobs WHERE kind='ingest.project' AND json_extract(payload,'$.id')=?").all(source.id)
      ).toEqual([{ status: 'queued' }])
    )
    expect(f.sql!.prepare('SELECT count(*) n FROM source_segments WHERE source_id=?').get(source.id)).toEqual({ n: 0 })
    const row = f
      .sql!.prepare(
        "SELECT r.intent FROM job_input_requests r JOIN jobs j ON j.id=r.job_id WHERE j.kind='ingest.project' AND json_extract(j.payload,'$.id')=?"
      )
      .get(source.id) as { intent: string }
    expect(JSON.parse(row.intent)).toMatchObject({ recipe: { id: recipe.id }, observation: { rootEpoch: 0, assets: [] } })
  }
)

it('closing during a batch preserves committed parser intents in the original owner and rejects continuation', async () => {
  const assets = await import('../assets')
  const original = assets.importFile
  const ownerDb = f.db,
    ownerSql = f.sql!
  let calls = 0
  const spy = vi.spyOn(assets, 'importFile').mockImplementation(async (...args) => {
    const result = await original(...args)
    if (++calls === 2) {
      for (const listener of [...f.closing]) listener(ownerSql)
      // A replacement owner is deliberately unusable: any enqueue there is a defect.
      f.db = new Proxy({} as ReturnType<typeof drizzle>, {
        get: () => {
          throw new Error('WRONG_VAULT_ACCESS')
        }
      })
    }
    return result
  })
  try {
    await expect(
      importPaths([file('closing-one.txt', 'first durable source'), file('closing-two.txt', 'second pending source')])
    ).rejects.toThrow('SOURCE_IMPORT_OWNER_CHANGED')
    expect(ownerSql.prepare("SELECT count(*) AS n FROM sources WHERE original_name LIKE 'closing-%'").get()).toEqual({ n: 1 })
    expect(ownerSql.prepare("SELECT count(*) AS n FROM jobs WHERE kind='source.segment'").get()).toEqual({ n: 1 })
  } finally {
    spy.mockRestore()
    f.db = ownerDb
  }
})
