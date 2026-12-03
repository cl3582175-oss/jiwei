import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test, expect, type KnowledgeHealthApp } from './fixtures/knowledgeHealthApp'
import { isolateEmbeddingCache } from './fixtures/embeddingCache'

const endpoint = process.env.JIWEI_TEST_CLOUD_EMBEDDING_URL
const model = process.env.JIWEI_TEST_CLOUD_EMBEDDING_MODEL
const localCache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT
const gatedDocument = '等待服务的资料正文'
const headingBody = '这台仪器的校准周期是 11 周，编号 HEADING-PATH-827。'

test.skip(!endpoint || !model, 'Requires an isolated OpenAI-compatible model with a tokenizer')

async function proxyEmbedding(origin: string) {
  let release!: () => void
  let gate: Promise<void>
  let blocked = false
  let available = true
  let headingInput: string | undefined
  const hold = () => {
    release?.()
    blocked = false
    gate = new Promise<void>((resolve) => {
      release = resolve
    })
  }
  hold()
  const server = createServer((req, res) => {
    void (async () => {
      if (!available) {
        res.writeHead(503).end()
        return
      }
      if (!['/tokenize', '/v1/embeddings', '/v1/models'].includes(req.url ?? '')) {
        res.writeHead(404).end()
        return
      }
      const parts: Buffer[] = []
      for await (const part of req) parts.push(Buffer.from(part))
      const body = Buffer.concat(parts)
      if (req.url === '/v1/embeddings') {
        const input = JSON.parse(body.toString()).input?.[0]
        if (typeof input === 'string' && input.includes(headingBody)) headingInput = input
      }
      if (body.toString().includes(gatedDocument)) {
        blocked = true
        await gate
      }
      if (res.destroyed) return
      if (!available) {
        res.writeHead(503).end()
        return
      }
      const answer = await fetch(origin + req.url!, {
        method: req.method,
        ...(req.method === 'POST' ? { body, headers: { 'Content-Type': 'application/json' } } : {}),
        redirect: 'error'
      })
      res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(Buffer.from(await answer.arrayBuffer()))
    })().catch(() => res.writeHead(502).end())
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    blocked: () => blocked,
    headingInput: () => headingInput,
    setAvailable: (next: boolean) => {
      available = next
    },
    hold,
    release: () => release(),
    close: async () => {
      release()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
  }
}

async function enableLocal(health: KnowledgeHealthApp) {
  await isolateEmbeddingCache(health.app, localCache)
  await health.page.evaluate(async () => {
    const { ai } = await window.jiwei.settings.get()
    await window.jiwei.settings.set({ ai: { ...ai, embedding: { mode: 'local', providerId: null, model: null } } })
    await window.jiwei.embedding.reindex()
  })
}

async function configureCloud(health: KnowledgeHealthApp, baseUrl: string) {
  await health.page.evaluate(
    async ({ baseUrl, model }) => {
      const provider = await window.jiwei.providers.save({
        kind: 'custom',
        name: 'Switch target',
        baseUrl,
        models: [model],
        enabled: true
      })
      const { ai } = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...ai, embedding: { mode: 'cloud', providerId: provider.id, model } } })
      await window.jiwei.embedding.reindex()
    },
    { baseUrl, model: model! }
  )
}

function activeVectorManifest(health: KnowledgeHealthApp) {
  return health.app.evaluate(({ app }, directory) => {
    if (app.getPath('userData') !== directory) throw new Error('Expected isolated test data')
    const Database = process.getBuiltinModule('module')!.createRequire(app.getAppPath() + '/package.json')('better-sqlite3')
    const db = new Database(directory + '/data/jiwei.db', { readonly: true })
    try {
      return db
        .prepare(
          `SELECT a.sequence, json_extract(p.profile,'$.model.mode') AS mode,
        json_extract(m.vector_binding,'$.physicalIndexId') AS physical, m.embedding_profile_id AS profile,
        (SELECT json_group_array(revision_id) FROM (SELECT revision_id FROM index_manifest_entries
          WHERE manifest_id=m.id ORDER BY root_id)) AS revisions
        FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id
        JOIN embedding_profiles p ON p.id=m.embedding_profile_id WHERE a.key='retrieval'`
        )
        .get() as { sequence: number; mode: 'local' | 'remote'; physical: string; profile: string; revisions: string }
    } finally {
      db.close()
    }
  }, health.directory)
}

function searchSource(health: KnowledgeHealthApp, term: string, id: string) {
  return health.page.evaluate(({ term, id }) => window.jiwei.knowledge.search(term, { type: 'items', notes: [], sources: [id] }), {
    term,
    id
  })
}

test('backfills a searchable keyword library using its selected cloud embedding service', async ({ health }) => {
  test.setTimeout(90_000)
  const url = new URL(endpoint!)
  expect(url.protocol).toBe('http:')
  expect(url.hostname).toBe('127.0.0.1')
  expect(url.pathname).toMatch(/\/v1$/)
  const page = health.page
  await page.evaluate(async () => {
    const { ai } = await window.jiwei.settings.get()
    await window.jiwei.settings.set({ ai: { ...ai, embedding: { mode: 'off', providerId: null, model: null } } })
    await window.jiwei.embedding.reindex()
  })
  const query = 'QUARTZ-CLOUD-017'
  const path = join(health.directory, 'inputs', '项目检查记录.txt')
  writeFileSync(path, `${gatedDocument}，质检编号 ${query}。石英传感器每隔三个月需要校准。`)
  const { imported } = await page.evaluate((file) => window.jiwei.sources.importPaths([file]), path)
  expect(imported).toHaveLength(1)
  const id = imported[0].id
  const status = () => page.evaluate((source) => window.jiwei.sources.indexStatus(source), id)
  const search = () =>
    page.evaluate(({ id, query }) => window.jiwei.knowledge.search(query, { type: 'items', notes: [], sources: [id] }), { id, query })
  await expect.poll(status).toMatchObject({ serving: 'ready', semantic: false, embedded: 0 })
  const keyword = (await search()).find((hit) => hit.parentId === id && hit.via === 'keyword')
  expect(keyword?.evidence?.versionId).toBeTruthy()
  const versionIdBeforeEncoding = keyword!.evidence!.versionId

  const proxy = await proxyEmbedding(url.origin)
  try {
    await page.evaluate(
      async ({ baseUrl, model }) => {
        const provider = await window.jiwei.providers.save({
          kind: 'custom',
          name: 'Isolated embedding service',
          baseUrl,
          models: [model],
          enabled: true
        })
        const { ai } = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...ai, embedding: { mode: 'cloud', providerId: provider.id, model } } })
        await window.jiwei.embedding.reindex()
      },
      { baseUrl: proxy.baseUrl, model: model! }
    )
    await expect.poll(proxy.blocked, { timeout: 12_000 }).toBe(true)
    expect(await search()).toContainEqual(
      expect.objectContaining({ parentId: id, via: 'keyword', evidence: expect.objectContaining({ versionId: versionIdBeforeEncoding }) })
    )
    proxy.release()
    await expect.poll(status, { timeout: 30_000 }).toMatchObject({ serving: 'ready', semantic: true, embedded: 1 })
    expect(await search()).toContainEqual(
      expect.objectContaining({
        parentId: id,
        via: 'both',
        text: expect.stringContaining(query),
        evidence: expect.objectContaining({ versionId: versionIdBeforeEncoding })
      })
    )
    expect(await page.evaluate(() => window.jiwei.embedding.status())).toMatchObject({ mode: 'cloud', state: 'ready' })
    proxy.hold()

    const term = 'NETWORK-HOLD-681',
      delayedPath = join(health.directory, 'inputs', '远端等待中的资料.txt')
    writeFileSync(delayedPath, `${gatedDocument}包含检验编号 ${term} 和全新的校准记录。`)
    const next = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), delayedPath)).imported[0].id
    await expect.poll(proxy.blocked).toBe(true)
    const newStatus = () => page.evaluate((source) => window.jiwei.sources.indexStatus(source), next)
    const searchNew = () =>
      page.evaluate(({ id, term }) => window.jiwei.knowledge.search(term, { type: 'items', notes: [], sources: [id] }), { id: next, term })
    await expect.poll(newStatus, { timeout: 6_000 }).toMatchObject({ serving: 'ready', semantic: false, embedded: 0 })
    expect(await searchNew()).toContainEqual(expect.objectContaining({ parentId: next, via: 'keyword' }))
    expect(await search()).toContainEqual(expect.objectContaining({ parentId: id, via: 'both' }))
    proxy.release()
    await expect.poll(newStatus, { timeout: 30_000 }).toMatchObject({ serving: 'ready', semantic: true, embedded: 1 })
    expect(await searchNew()).toContainEqual(expect.objectContaining({ parentId: next, via: 'both' }))

    proxy.setAvailable(false)
    expect(await searchNew()).toContainEqual(expect.objectContaining({ parentId: next, via: 'keyword' }))
    expect(await newStatus()).toMatchObject({ serving: 'ready', semantic: false })
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByRole('tab', { name: 'AI 模型', exact: true }).click()
    await expect(page.getByText('等待云端向量索引可用。关键词检索可继续使用。')).toBeVisible()
    proxy.setAvailable(true)
    await page.getByRole('button', { name: '重新验证服务', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.jiwei.embedding.status())).toMatchObject({ mode: 'cloud', state: 'ready' })
    const versionId = (await searchNew()).find((hit) => hit.parentId === next && hit.via === 'both')?.evidence?.versionId
    expect(versionId).toBeTruthy()

    await health.restart()
    await expect.poll(() => health.page.evaluate(() => window.jiwei.embedding.status())).toMatchObject({ mode: 'cloud', state: 'ready' })
    const reopened = await health.page.evaluate(
      ({ id, term }) => window.jiwei.knowledge.search(term, { type: 'items', notes: [], sources: [id] }),
      { id: next, term }
    )
    expect(reopened).toContainEqual(
      expect.objectContaining({ parentId: next, via: 'both', evidence: expect.objectContaining({ versionId }) })
    )

    const headingNote = join(health.directory, 'inputs', '设备规程.md')
    writeFileSync(headingNote, `# 设备维护\n\n## 石英传感器\n\n${headingBody}\n`)
    const headingSource = (await health.page.evaluate((file) => window.jiwei.sources.importPaths([file]), headingNote)).imported[0].id
    await expect
      .poll(() => health.page.evaluate((source) => window.jiwei.sources.indexStatus(source), headingSource))
      .toMatchObject({ serving: 'ready', semantic: true })
    expect(proxy.headingInput()).toMatch(/title: 设备规程(?:\.md)?\ncontext:\n设备维护\n石英传感器\n\ncontent:\n这台仪器的校准周期/)
  } finally {
    await proxy.close()
  }
})

test('switches an existing local library to cloud vectors in one publication', async ({ health }) => {
  test.skip(!localCache, 'Requires an installed copy of the supported local model and runtime')
  test.setTimeout(90_000)
  const url = new URL(endpoint!)
  expect(url.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  const page = health.page
  await enableLocal(health)
  const query = 'ATOMIC-SWITCH-327',
    inputs = [query, 'ATOMIC-SWITCH-854'],
    files = inputs.map((term) => join(health.directory, 'inputs', `${term}.txt`))
  files.forEach((file, index) => writeFileSync(file, `${index === 0 ? gatedDocument : '另一份原始资料。'} 编号 ${inputs[index]}。`))
  const { imported } = await page.evaluate((paths) => window.jiwei.sources.importPaths(paths), files)
  const ids = imported.map(({ id }) => id)
  expect(ids).toHaveLength(2)
  const status = () => page.evaluate((sources) => Promise.all(sources.map((id) => window.jiwei.sources.indexStatus(id))), ids)
  await expect.poll(status, { timeout: 30_000 }).toEqual(ids.map(() => expect.objectContaining({ semantic: true, embedded: 1 })))
  const search = (term: string, id: string) => searchSource(health, term, id)
  const manifest = () => activeVectorManifest(health)
  const before = await manifest()
  expect(before.mode).toBe('local')
  const hit = (await search(query, ids[0])).find((result) => result.parentId === ids[0])
  expect(hit).toMatchObject({ via: 'both' })
  expect(hit?.evidence?.versionId).toBeTruthy()
  const proxy = await proxyEmbedding(url.origin)
  try {
    await configureCloud(health, proxy.baseUrl)
    await expect.poll(proxy.blocked, { timeout: 12_000 }).toBe(true)
    expect(await manifest()).toEqual(before)
    expect(await search(query, ids[0])).toContainEqual(expect.objectContaining({ via: 'both', parentId: ids[0] }))
    proxy.release()
    await expect
      .poll(manifest, { timeout: 30_000 })
      .toMatchObject({ mode: 'remote', sequence: before.sequence + 1, revisions: before.revisions })
    const switched = await manifest()
    expect(switched.physical).not.toBe(before.physical)
    expect(switched.profile).not.toBe(before.profile)
    for (const [index, term] of inputs.entries()) {
      expect(await search(term, ids[index])).toContainEqual(expect.objectContaining({ via: 'both', parentId: ids[index] }))
    }
    expect(await search(query, ids[0])).toContainEqual(
      expect.objectContaining({ evidence: expect.objectContaining({ versionId: hit?.evidence?.versionId }) })
    )

    const second = await proxyEmbedding(url.origin)
    try {
      await configureCloud(health, second.baseUrl)
      await expect.poll(second.blocked).toBe(true)
      expect(await manifest()).toEqual(switched)
      expect(await search(query, ids[0])).toContainEqual(expect.objectContaining({ via: 'keyword', parentId: ids[0] }))
      second.release()
      await expect.poll(manifest).toMatchObject({ mode: 'remote', sequence: switched.sequence + 1, revisions: before.revisions })
    } finally {
      await second.close()
    }
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByRole('tab', { name: 'AI 模型', exact: true }).click()
    await page.getByRole('button', { name: '内置（本地）', exact: true }).click()
    await expect.poll(manifest, { timeout: 30_000 }).toMatchObject({
      mode: 'local',
      sequence: switched.sequence + 2,
      profile: before.profile,
      revisions: before.revisions
    })
    expect(await search(query, ids[0])).toContainEqual(
      expect.objectContaining({
        via: 'both',
        evidence: expect.objectContaining({ versionId: hit?.evidence?.versionId })
      })
    )
  } finally {
    await proxy.close()
  }
})

test('keeps the old index after cancellation or provider failure and includes imports on retry', async ({ health }) => {
  test.skip(!localCache, 'Requires an installed copy of the supported local model and runtime')
  test.setTimeout(120_000)
  const url = new URL(endpoint!)
  expect(url.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  const page = health.page
  await enableLocal(health)
  const importSource = async (term: string, text: string) => {
    const file = join(health.directory, 'inputs', `${term}.txt`)
    writeFileSync(file, `${text} 编号 ${term}。`)
    return (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), file)).imported[0].id
  }
  const first = 'RECOVER-ATOMIC-731',
    firstId = await importSource(first, gatedDocument)
  await expect
    .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id), firstId), { timeout: 30_000 })
    .toMatchObject({ semantic: true, embedded: 1 })
  const manifest = () => activeVectorManifest(health),
    before = await manifest()
  const proxy = await proxyEmbedding(url.origin)
  const reindex = () => page.evaluate(() => window.jiwei.embedding.reindex())
  const job = (id: string) => page.evaluate(async (id) => (await window.jiwei.jobs.list()).find((job) => job.id === id), id)
  const running = () =>
    page.evaluate(async () =>
      (await window.jiwei.jobs.list()).find((job) => job.kind === 'index.switchEmbedding' && job.status === 'running')
    )
  const verifyOldSearch = async () => {
    expect(await manifest()).toEqual(before)
    expect(await searchSource(health, first, firstId)).toContainEqual(expect.objectContaining({ via: 'both', parentId: firstId }))
  }
  try {
    await configureCloud(health, proxy.baseUrl)
    await expect.poll(proxy.blocked).toBe(true)
    const canceled = (await running())!.id
    await page.evaluate((id) => window.jiwei.jobs.cancel(id), canceled)
    proxy.release()
    await expect.poll(() => job(canceled)).toMatchObject({ status: 'canceled' })
    await verifyOldSearch()

    proxy.hold()
    await reindex()
    await expect.poll(proxy.blocked).toBe(true)
    const failed = (await running())!.id
    proxy.setAvailable(false)
    proxy.release()
    await expect.poll(() => job(failed)).toMatchObject({ status: 'failed' })
    await verifyOldSearch()

    proxy.setAvailable(true)
    proxy.hold()
    await reindex()
    await expect.poll(proxy.blocked).toBe(true)
    const next = 'RECOVER-ATOMIC-922',
      nextId = await importSource(next, '并发导入的新资料。')
    await expect
      .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id), nextId))
      .toMatchObject({ serving: 'ready', semantic: false })
    expect(await searchSource(health, next, nextId)).toContainEqual(expect.objectContaining({ via: 'keyword', parentId: nextId }))
    const appended = await manifest()
    expect(appended).toMatchObject({ mode: 'local', physical: before.physical, sequence: before.sequence + 1 })
    const revisedTitle = '切换期间修订的资料标题'
    await page.evaluate(({ id, title }) => window.jiwei.sources.update(id, { title }), { id: firstId, title: revisedTitle })
    await expect.poll(manifest).toMatchObject({ mode: 'local', physical: before.physical, sequence: appended.sequence + 1 })
    const edited = await manifest()
    expect(edited.revisions).not.toBe(appended.revisions)
    expect(await searchSource(health, first, firstId)).toContainEqual(expect.objectContaining({ title: revisedTitle, via: 'keyword' }))
    proxy.release()
    await expect.poll(manifest, { timeout: 30_000 }).toMatchObject({
      mode: 'remote',
      sequence: edited.sequence + 1,
      revisions: edited.revisions
    })
    expect(await searchSource(health, first, firstId)).toContainEqual(expect.objectContaining({ title: revisedTitle, via: 'both' }))
    expect(await searchSource(health, next, nextId)).toContainEqual(expect.objectContaining({ via: 'both', parentId: nextId }))
  } finally {
    await proxy.close()
  }
})
