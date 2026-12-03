import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { getLoadablePath } from 'sqlite-vec'
import { readFileSync, readdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import { hashText } from '../../lib/derive'
import { EmbeddingDimensionError } from '../../lib/embeddingDimension'

const f = vi.hoisted(() => ({
  dir: '',
  db: null as ReturnType<typeof drizzle> | null,
  sql: null as Database.Database | null,
  calls: 0,
  failAt: 0,
  inputs: [] as string[],
  status: {} as Record<string, unknown>
}))
vi.mock('../../db', () => ({ onDatabaseClosing: () => () => {}, getDb: () => f.db, getSqlite: () => f.sql }))
vi.mock('../../events', () => ({ emit: () => {} }))
vi.mock('electron', () => ({ app: { getPath: () => f.dir } }))
vi.mock('electron-log/main', () => ({ default: { info: () => {} } }))
vi.mock('../settings', () => ({ getSettings: () => ({ ai: { embedding: { mode: 'local' } } }) }))
vi.mock('../jobs', () => ({ enqueue: () => {}, registerJobKind: () => {} }))
vi.mock('../ai/embedding', () => ({
  currentModelId: () => 'controlled',
  isReady: async () => true,
  setStatus: (patch: Record<string, unknown>) => {
    f.status = { ...f.status, ...patch }
  },
  embed: async (texts: string[]) => {
    f.inputs.push(...texts)
    if (++f.calls === f.failAt) throw new EmbeddingDimensionError(768)
    return texts.map(() => [1, ...Array(511).fill(0)])
  }
}))
import * as segments from '../segments'
import { desiredChunks, syncIndex } from '../ai/indexer'

const migrationDir = join(process.cwd(), 'resources/migrations')
const sqlFiles = () =>
  readdirSync(migrationDir)
    .filter((p) => p.endsWith('.sql'))
    .sort()
const apply = (files: string[]) => files.forEach((p) => f.sql!.exec(readFileSync(join(migrationDir, p), 'utf8')))
function source() {
  f.sql!.exec("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('s','合成资料','pdf',1,1,1)")
}
beforeEach(() => {
  f.dir = mkdtempSync(join(tmpdir(), 'jiwei-segment-aliases-'))
  f.sql = openKnowledgeConnection(join(f.dir, 'jiwei.db'))
  registerPayloadFunctions(f.sql)
  writeFileSync(
    join(f.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: f.dir, vaults: [{ id: 'fixture-vault', name: 'Fixture', path: f.dir }] })
  )
  f.sql.loadExtension(getLoadablePath())
  f.db = drizzle(f.sql)
  f.calls = 0
  f.failAt = 0
  f.inputs = []
  f.status = {}
})
afterEach(() => {
  f.sql?.close()
  rmSync(f.dir, { recursive: true, force: true })
})

describe('旧库升级与永久片段身份', () => {
  it('路径进入向量文字和哈希，旧空路径的索引哈希保持不变', async () => {
    apply(sqlFiles())
    source()
    segments.replaceSegments('s', [
      { kind: 'paragraph', text: '合成内容足够检索。', locator: {} },
      { kind: 'paragraph', heading: '合成章节', text: '中文正文。'.repeat(600), locator: {} }
    ])
    const want = desiredChunks().filter((c) => c.parentId === 's')
    expect(want[0].hash).toBe(hashText('合成资料', '合成内容足够检索。'))
    expect(want[1].text).toBe('合成章节\n' + '中文正文。'.repeat(600))
    await syncIndex(
      () => {},
      () => false
    )
    expect(f.inputs[1]).toHaveLength(1800)
    expect(f.sql!.prepare('SELECT count(*) n FROM vec_chunks').get()).toEqual({ n: 2 })
  })
  it('后续云端批次维度出错时停止本轮并移除本轮写入，不留下半个索引', async () => {
    apply(sqlFiles())
    source()
    segments.replaceSegments(
      's',
      Array.from({ length: 33 }, (_, i) => ({ kind: 'paragraph', text: `第${i}条合成检索正文用于维度保护验证。`, locator: {} }))
    )
    f.failAt = 2
    await expect(
      syncIndex(
        () => {},
        () => false
      )
    ).rejects.toThrow('768')
    expect(f.sql!.prepare('SELECT count(*) n FROM vec_chunks').get()).toEqual({ n: 0 })
    expect(f.sql!.prepare('SELECT count(*) n FROM chunks').get()).toEqual({ n: 0 })
    expect(f.status).toMatchObject({ state: 'error' })
  })
  it('迁移保留旧段、识别缓存和FTS，并支持同页多需求及章节搜索', () => {
    const files = sqlFiles(),
      upgradeAt = files.findIndex((p) => /knowledge_retrieval/.test(p))
    expect(upgradeAt).toBeGreaterThan(0)
    // Build an actual old schema, then run every later migration in order.
    // Future triggers must not be installed before the columns they observe.
    apply(files.slice(0, upgradeAt))
    source()
    f.sql!.prepare(
      'INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)'
    ).run('old', 's', 0, 'page', '{"value":"page=1"}', '旧库稀有正文', hashText('page', '旧库稀有正文'), 1, 1)
    f.sql!.exec("INSERT INTO source_pages(source_id,page,need,status,text,updated_at) VALUES('s',1,'table','done','缓存稀有文字',1)")
    apply(files.slice(upgradeAt))
    expect(f.sql!.prepare('SELECT text,heading FROM source_segments WHERE id=?').get('old')).toEqual({ text: '旧库稀有正文', heading: '' })
    expect(f.sql!.prepare('SELECT parse_version FROM sources WHERE id=?').get('s')).toEqual({ parse_version: 0 })
    expect(f.sql!.prepare('SELECT segment_id FROM segments_fts WHERE segments_fts MATCH ?').all('"稀有正文"')).toEqual([
      { segment_id: 'old' }
    ])
    f.sql!.exec("INSERT INTO source_pages(source_id,page,need,updated_at) VALUES('s',1,'figure',2)")
    expect(f.sql!.prepare('SELECT text FROM source_pages WHERE need=?').get('table')).toEqual({ text: '缓存稀有文字' })
    f.sql!.exec("UPDATE source_segments SET heading='第三章合成' WHERE id='old'")
    expect(f.sql!.prepare('SELECT segment_id FROM segments_fts WHERE segments_fts MATCH ?').all('"第三章合成"')).toEqual([
      { segment_id: 'old' }
    ])
  })
  it('未改片段和空路径哈希沿用ID，路径参与身份和查询', () => {
    apply(sqlFiles())
    source()
    const input = [{ kind: 'paragraph', locator: {}, text: '合成证据必须完整保存。' }]
    segments.replaceSegments('s', input)
    const old = segments.listSegments('s')[0]
    expect(f.sql!.prepare('SELECT hash FROM source_segments WHERE id=?').get(old.id)).toEqual({
      hash: hashText(input[0].kind, input[0].text)
    })
    segments.replaceSegments('s', input)
    expect(segments.listSegments('s')[0].id).toBe(old.id)
    segments.replaceSegments('s', [{ ...input[0], heading: '第一章' }])
    const next = segments.listSegments('s')[0]
    expect(next.id).not.toBe(old.id)
    expect(next.heading).toBe('第一章')
    expect(segments.resolveSegmentId(old.id)).toBe(next.id)
    expect(segments.getSegment(old.id)?.id).toBe(next.id)
  })
  it('重切后按页重叠与相似度写别名，批注改写且历史链压平', () => {
    apply(sqlFiles())
    source()
    const input = [{ kind: 'page', locator: { value: 'page=1' }, text: '合成冷却参数与验收范围必须同时核查。' }]
    segments.replaceSegments('s', input)
    const old = segments.listSegments('s')[0]
    f.sql!.prepare('INSERT INTO annotations(id,target_type,target_id,selector,motivation,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(
      'a',
      'source',
      's',
      JSON.stringify({ ownerId: old.id, quote: '冷却参数' }),
      'highlighting',
      1,
      1
    )
    segments.replaceSegments('s', [
      { kind: 'page', locator: { value: 'page=2' }, text: input[0].text + '范围外' },
      { kind: 'page', heading: '验收', locator: { value: 'page=1', pageEnd: 2 }, text: input[0].text + '附加条件。' }
    ])
    const selected = segments.listSegments('s')[1]
    expect(segments.resolveSegmentId(old.id)).toBe(selected.id)
    expect(JSON.parse((f.sql!.prepare('SELECT selector FROM annotations WHERE id=?').get('a') as { selector: string }).selector)).toEqual({
      ownerId: selected.id,
      quote: '冷却参数'
    })
    segments.replaceSegments('s', [{ ...input[0], heading: '新验收', text: input[0].text + '附加条件。下一条件。' }])
    const last = segments.listSegments('s')[0]
    expect(segments.resolveSegmentId(old.id)).toBe(last.id)
    expect(segments.resolveSegmentId(selected.id)).toBe(last.id)
    expect(f.sql!.prepare('SELECT new_id FROM segment_aliases WHERE old_id=?').get(old.id)).toEqual({ new_id: last.id })
    segments.deleteSegments('s')
    expect(segments.resolveSegmentId(old.id)).toBeNull()
    expect(f.sql!.prepare('SELECT count(*) n FROM segment_aliases').get()).toEqual({ n: 0 })
  })
  it('长资料无页码重切时别名匹配不做全量两两比较', () => {
    apply(sqlFiles())
    source()
    // 合成常用汉字段落：相邻段共享部分字词，与真实书籍的二字分布相近。
    const para = (i: number) =>
      Array.from({ length: 80 }, (_, j) => String.fromCharCode(0x4e00 + ((i * 131 + j * 17 + ((j * j) % 23)) % 3000))).join('')
    segments.replaceSegments(
      's',
      Array.from({ length: 6000 }, (_, i) => ({ kind: 'paragraph', locator: {}, text: para(i) }))
    )
    const started = performance.now()
    segments.replaceSegments(
      's',
      Array.from({ length: 2000 }, (_, i) => ({ kind: 'paragraph', locator: {}, text: para(3 * i) + para(3 * i + 1) + para(3 * i + 2) }))
    )
    expect(performance.now() - started).toBeLessThan(15000)
    expect(f.sql!.prepare('SELECT count(*) n FROM segment_aliases').get()).toEqual({ n: 6000 })
  }, 30000)
  it('不同页和低相似度不误配，失败事务不留下半写结果', () => {
    apply(sqlFiles())
    source()
    segments.replaceSegments('s', [{ kind: 'page', locator: { value: 'page=1' }, text: '这是一段完全独立的合成验收证据。' }])
    const old = segments.listSegments('s')[0]
    segments.replaceSegments('s', [{ kind: 'page', locator: { value: 'page=3' }, text: old.text }])
    // 内容相同会沿用 ID；下一次重切才需要通过定位约束建立别名。
    const reused = segments.listSegments('s')[0]
    expect(reused.id).toBe(old.id)
    segments.replaceSegments('s', [
      { kind: 'page', locator: { value: 'page=4' }, text: old.text + '其他页面' },
      { kind: 'page', locator: { value: 'page=3' }, text: '橙色小鸟正在唱歌。' }
    ])
    expect(segments.resolveSegmentId(old.id)).toBeNull()
    const before = segments.listSegments('s')
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => segments.replaceSegments('s', [{ kind: 'paragraph', locator: cyclic, text: '会回滚的资料内容。' }])).toThrow()
    expect(segments.listSegments('s')).toEqual(before)
  })
})

it('owning conversation resolves attachment aliases; defaults and unrelated conversations remain isolated', () => {
  apply(sqlFiles())
  source()
  f.sql!.exec(
    "UPDATE sources SET space='attachment',ai_excluded=1 WHERE id='s'; INSERT INTO conversations(id,title,created_at,updated_at) VALUES('owner','Owner',1,1),('other','Other',1,1); INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('owner','s',1)"
  )
  segments.replaceSegments('s', [{ kind: 'paragraph', text: 'Synthetic private attachment', locator: {} }])
  const old = segments.listSegments('s')[0].id
  segments.replaceSegments('s', [{ kind: 'paragraph', text: 'Synthetic private attachment', heading: 'Chapter', locator: {} }])
  expect(segments.getSegment(old)).toBeNull()
  expect(segments.getSegment(old, 'other')).toBeNull()
  expect(segments.getSegment(old, 'owner')?.text).toBe('Synthetic private attachment')
})

it('keeps aliases for a large old HTML table split into rows and remaps a quoted annotation to its row', () => {
  apply(sqlFiles())
  source()
  const rows = Array.from({ length: 24 }, (_, i) => [`参数${i}`, String.fromCharCode(0x4e00 + i).repeat(8) + `独特数据${i}`])
  const html =
    '<table><tr><th>字段</th><th>数据</th></tr>' + rows.map((r) => '<tr><td>' + r.join('</td><td>') + '</td></tr>').join('') + '</table>'
  segments.replaceSegments('s', [{ kind: 'table', locator: { value: 'page=1' }, text: html }])
  const old = segments.listSegments('s')[0]
  f.sql!.prepare('INSERT INTO annotations(id,target_type,target_id,selector,motivation,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(
    'long-row',
    'source',
    's',
    JSON.stringify({ ownerId: old.id, quote: rows[23][1] }),
    'highlighting',
    1,
    1
  )
  segments.replaceSegments(
    's',
    rows.map((r, i) => ({
      kind: 'table',

      locator: { value: 'page=1', dataStart: i, tableHeaderRows: [0] },
      text: '| 字段 | 数据 |\n| --- | --- |\n| ' + r.join(' | ') + ' |'
    }))
  )
  expect(segments.resolveSegmentId(old.id)).toBeTruthy()
  const annotation = JSON.parse(
    (f.sql!.prepare("SELECT selector FROM annotations WHERE id='long-row'").get() as { selector: string }).selector
  )
  expect(segments.getSegment(annotation.ownerId)?.text).toContain(rows[23][1])
  expect(segments.getSegment(old.id)?.sourceId).toBe('s')
})

it('matches an exact low-diversity data row inside an old table without using repeated header text', () => {
  apply(sqlFiles())
  source()
  const values = Array.from({ length: 12 }, (_, i) => String.fromCharCode(0x4e00 + i).repeat(55) + `唯一参数${i}`)
  const old =
    '<table><tr><th>字段</th><th>值</th></tr>' + values.map((v, i) => `<tr><td>参数${i}</td><td>${v}</td></tr>`).join('') + '</table>'
  segments.replaceSegments('s', [{ kind: 'table', locator: {}, text: old }])
  const id = segments.listSegments('s')[0].id
  segments.replaceSegments(
    's',
    values.map((v, i) => ({
      kind: 'table',

      locator: { tableHeaderRows: [0], dataStart: i },
      text: `| 字段 | 值 |\n| --- | --- |\n| 参数${i} | ${v} |`
    }))
  )
  expect(segments.resolveSegmentId(id)).toBeTruthy()
})

it('leaves legacy non-structural replacement matching unchanged', () => {
  apply(sqlFiles())
  source()
  const values = Array.from({ length: 24 }, (_, i) => String.fromCharCode(0x4e00 + i).repeat(8) + `独特数据${i}`)
  const html =
    '<table><tr><th>字段</th><th>数据</th></tr>' + values.map((v, i) => `<tr><td>参数${i}</td><td>${v}</td></tr>`).join('') + '</table>'
  segments.replaceSegments('s', [{ kind: 'table', locator: {}, text: html }])
  const old = segments.listSegments('s')[0].id
  segments.replaceSegments(
    's',
    values.map((v, i) => ({ kind: 'table', locator: {}, text: `| 字段 | 数据 |\n| --- | --- |\n| 参数${i} | ${v} |` }))
  )
  expect(segments.resolveSegmentId(old)).toBeNull()
})

it('resolves a split wide table through an exact data cell, excluding repeated headers', () => {
  apply(sqlFiles())
  source()
  const original = Array.from({ length: 600 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('')
  const cell = original.slice(300, 324)
  segments.replaceSegments('s', [{ kind: 'table', locator: {}, text: '重复字段；重复字段；\n' + original }])
  const old = segments.listSegments('s')[0].id
  segments.replaceSegments('s', [
    {
      kind: 'table',

      locator: { dataStart: 0 },
      text: '| 重复字段 | 重复字段 |\n| --- | --- |\n| 无关内容'.repeat(3) + ' | 别处的数值 |'
    },
    {
      kind: 'table',

      locator: { dataStart: 1 },
      text: `| 重复字段 | 重复字段 |\n| --- | --- |\n| ${cell} | 另一个字段有独立文字说明，与旧分段没有相同的内容，这部分属于同一物理行的其他单元格。 |`
    }
  ])
  expect(segments.getSegment(old)?.locator.dataStart).toBe(1)
})

it('resolves a merged single-character OCR line only on its original page', () => {
  apply(sqlFiles())
  source()
  segments.replaceSegments('s', [{ kind: 'ocr:scan', locator: { value: 'page=4' }, text: '甲' }])
  const old = segments.listSegments('s')[0].id
  segments.replaceSegments('s', [
    { kind: 'ocr:scan', locator: { value: 'page=1' }, text: '前页正文。\n\n甲' },
    { kind: 'ocr:scan', locator: { value: 'page=3', pageEnd: 5 }, text: '合并后的条款正文。\n\n甲\n\n后续内容。' }
  ])
  expect(segments.getSegment(old)?.locator.value).toBe('page=3')
})

it('keeps a single OCR character bound to its page when another page still contains the old standalone text', () => {
  apply(sqlFiles())
  source()
  segments.replaceSegments('s', [{ kind: 'ocr:scan', locator: { value: 'page=4' }, text: '甲' }])
  const old = segments.listSegments('s')[0].id
  segments.replaceSegments('s', [
    { kind: 'ocr:scan', locator: { value: 'page=1' }, text: '甲' },
    { kind: 'ocr:scan', locator: { value: 'page=4' }, text: '条款正文。\n\n甲\n\n后续内容。' }
  ])
  expect(segments.getSegment(old)?.locator.value).toBe('page=4')
})

it('leaves an ambiguous OCR character unresolved and ignores substring or non-OCR page matches', () => {
  apply(sqlFiles())
  source()
  segments.replaceSegments('s', [{ kind: 'ocr:scan', locator: { value: 'page=4' }, text: '甲' }])
  const old = segments.listSegments('s')[0].id
  segments.replaceSegments('s', [
    { kind: 'ocr:scan', locator: { value: 'page=4' }, text: '条款甲的正文。' },
    { kind: 'page', locator: { value: 'page=4' }, text: '其他文字层。\n甲' },
    { kind: 'ocr:scan', locator: { value: 'page=4' }, text: '第一处\n甲' },
    { kind: 'ocr:scan', locator: { value: 'page=4' }, text: '第二处\n甲' }
  ])
  expect(segments.resolveSegmentId(old)).toBeNull()
})
