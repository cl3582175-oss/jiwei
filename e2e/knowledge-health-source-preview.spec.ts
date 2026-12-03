import { test, expect } from './fixtures/knowledgeHealthApp'
import { navTo } from './fixtures/nav'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

for (const encoding of ['utf-16le', 'utf-16be'] as const) {
  test(`an original ${encoding} CSV remains readable without an immutable representation`, async ({ health }) => {
    const path = join(health.directory, 'original-bom.csv'),
      text = '名称;数值\r\n"甲😀\r\n乙";001\r\n',
      bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
    if (encoding === 'utf-16be') bytes.swap16()
    await writeFile(path, bytes)
    const source = (await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)).imported[0],
      vault = (await health.page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!,
      ref = { vaultId: vault.id, entityType: 'source' as const, entityId: source.id },
      original = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.loadRepresentation({ ref, view: 'original' }), ref)
    expect(original).toMatchObject({
      ok: true,
      data: { identity: { kind: 'captured_current', snapshotHash: createHash('sha256').update(bytes).digest('hex') }, sourceIR: null }
    })
    if (!original.ok || !original.data.previewId) throw new Error('Original preview proof missing')
    await health.page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), original.data.previewId)
    await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await health.page.getByTestId('health-overview').getByLabel('搜索来源名称', { exact: true }).fill(source.title)
    await health.page.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).first().click()
    await health.page.getByTestId('health-source-detail').getByRole('button', { name: '只读查看', exact: true }).click()
    const comparison = health.page.getByTestId('source-comparison'),
      capturedText = comparison.getByTestId('controlled-original-text'),
      nativeTable = comparison.getByTestId('controlled-native-table')
    await expect(capturedText.or(nativeTable)).toBeVisible()
    if (await nativeTable.isVisible()) {
      // Automatic parsing can publish the original table after the captured
      // preview above. Both native routes must still retain the same bytes.
      await nativeTable.locator('details:has([data-testid="controlled-original-csv-text"]) > summary').click()
      expect(await nativeTable.getByTestId('controlled-original-csv-text').textContent()).toBe(text)
      await expect(nativeTable.getByRole('cell', { name: '001', exact: true })).toBeVisible()
    } else expect(await capturedText.textContent()).toBe(text)
    expect(await readFile(path)).toEqual(bytes)
  })
}

test('Settings controlled original/text/PDF/audio reading returns without workspace navigation or original mutation', async ({
  health
}) => {
  test.setTimeout(120_000)
  const { page } = health,
    errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const paths = [health.files.markdown, health.files.pdf, health.formats.files['tone.wav']]
  const hashes = await Promise.all(
    paths.map(async (p) =>
      createHash('sha256')
        .update(await readFile(p))
        .digest('hex')
    )
  )
  const imported = await page.evaluate((paths) => window.jiwei.sources.importPaths(paths), paths)
  expect(imported.imported).toHaveLength(3)
  const md = imported.imported.find((source) => source.kind === 'document')!,
    pdf = imported.imported.find((source) => source.kind === 'pdf')!,
    audio = imported.imported.find((source) => source.kind === 'audio')!
  await expect.poll(() => page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), md.id)).toBeGreaterThan(0)
  await expect.poll(() => page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), pdf.id)).toBeGreaterThan(0)
  const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((item) => item.active)!
  await expect
    .poll(() =>
      page.evaluate(
        async (ref) => {
          const workspace = await window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref, pageSize: 50 })
          return workspace.ok && workspace.data.revisions.items.some((revision) => revision.current && revision.origin === 'machine')
        },
        { vaultId: vault.id, entityType: 'source', entityId: md.id }
      )
    )
    .toBe(true)
  await navTo(page, /资料库/)
  await page.getByText(md.title, { exact: true }).first().dblclick()
  await expect(page.locator('[data-activity-area="source"]')).toContainText('确定性导入内容')
  const before = await page.locator('[data-activity-area="source"]').innerText()
  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const overview = page.getByTestId('health-overview')
  const open = async (title: string) => {
    await overview.getByLabel('搜索来源名称', { exact: true }).fill(title)
    await overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).first().click()
    await page.getByTestId('health-source-detail').getByRole('button', { name: '只读查看', exact: true }).click()
  }
  const comparison = page.getByTestId('source-comparison')
  await open(md.title)
  await expect(comparison.getByTestId('controlled-original-text')).toContainText('确定性导入内容')
  await comparison.getByRole('radio', { name: '机器提取', exact: true }).click()
  await expect(comparison.getByTestId('controlled-text')).toContainText('确定性导入内容')
  await comparison.getByRole('button', { name: '定位此单元' }).first().click()
  await expect(comparison).toContainText('已保存的不可变表示')
  await expect(comparison).toContainText('当前定位 · 单元级定位')
  await comparison.getByRole('radio', { name: '人工修订', exact: true }).click()
  await expect(comparison.getByRole('alert')).toContainText('尚无这种内容版本')
  await comparison.getByRole('button', { name: '返回来源详情' }).click()
  await page.getByTestId('health-source-detail').getByRole('button', { name: '关闭详情', exact: true }).click()
  await open(pdf.title)
  await expect(comparison.getByTestId('controlled-pdf').locator('canvas')).toBeVisible()
  await comparison.getByRole('button', { name: '返回来源详情' }).click()
  await page.getByTestId('health-source-detail').getByRole('button', { name: '关闭详情', exact: true }).click()
  await open(audio.title)
  const player = comparison.getByTestId('controlled-media')
  await expect(player).toBeVisible()
  await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.duration)).toBeGreaterThan(0)
  await player.evaluate((el: HTMLMediaElement) => {
    el.currentTime = 0.25
    el.pause()
  })
  await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.currentTime)).toBeCloseTo(0.25, 1)
  await comparison.getByRole('button', { name: '返回来源详情' }).click()
  await page.getByTestId('health-source-detail').getByRole('button', { name: '关闭详情', exact: true }).click()
  expect(await page.locator('[data-activity-area="source"]').innerText()).toBe(before)
  expect(
    await Promise.all(
      paths.map(async (p) =>
        createHash('sha256')
          .update(await readFile(p))
          .digest('hex')
      )
    )
  ).toEqual(hashes)
  expect(errors).toEqual([])
})

test('actual bridge leases, range validation, release and source revocation reject stale previews', async ({ health }) => {
  const { page } = health
  const item = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), health.files.pdf)).imported[0]
  await expect
    .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id), item.id), { timeout: 45_000 })
    .toMatchObject({ serving: 'ready' })
  const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!,
    ref = { vaultId: vault.id, entityType: 'source' as const, entityId: item.id }
  const loaded = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadRepresentation({ ref, view: 'original' }), ref)
  expect(loaded).toMatchObject({ ok: true })
  if (!loaded.ok || loaded.data.reading?.original.state !== 'available' || !loaded.data.previewId)
    throw new Error('Original receipt unavailable')
  const { url, size } = loaded.data.reading.original,
    previewId = loaded.data.previewId
  expect(url).not.toContain(previewId)
  expect(await page.evaluate(async (id) => (await fetch('jiwei://health-preview/' + id)).status, previewId)).toBe(404)
  expect(await page.evaluate(async (url) => (await fetch(url)).status, 'jiwei://health-preview/' + '0'.repeat(64))).toBe(403)
  expect(
    await page.evaluate(async (url) => {
      const response = await fetch(url, { headers: { Range: 'bytes=0-4' } })
      return { status: response.status, length: (await response.arrayBuffer()).byteLength, range: response.headers.get('content-range') }
    }, url)
  ).toEqual({ status: 206, length: 5, range: `bytes 0-4/${size}` })
  expect(await page.evaluate(async (url) => (await fetch(url, { headers: { Range: 'bytes=4-2' } })).status, url)).toBe(416)
  expect(
    await page.evaluate(async (url) => {
      const response = await fetch(url, { method: 'HEAD' })
      return { status: response.status, length: response.headers.get('content-length'), body: (await response.arrayBuffer()).byteLength }
    }, url)
  ).toEqual({ status: 200, length: String(size), body: 0 })
  expect(await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), previewId)).toMatchObject({
    ok: true
  })
  expect(await page.evaluate(async (url) => (await fetch(url)).status, url)).toBe(403)
})

test('genuine foreign readonly originals use the selected vault and disappear after foreign revocation', async ({ health }) => {
  const { page } = health,
    item = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), health.files.markdown)).imported[0]
  await expect
    .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id), item.id), { timeout: 45_000 })
    .toMatchObject({ serving: 'ready' })
  const { registeredFixture } = await import('./fixtures/knowledgeHealthRegisteredVaults')
  await registeredFixture(health)
  const before = await health.app.evaluate(({ app }, sourceId) => {
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path'),
      crypto = process.getBuiltinModule('crypto'),
      { createRequire } = process.getBuiltinModule('module'),
      Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const directory = path.join(app.getPath('userData'), 'registered-clone'),
      db = new Database(path.join(directory, 'jiwei.db')),
      bytes = Buffer.from('Foreign exact original bytes'),
      id = crypto.createHash('sha256').update(bytes).digest('hex'),
      file = path.join(directory, 'assets', id.slice(0, 2), id.slice(2, 4), id + '.txt')
    let previous: { revisionId: string; originalHash: string }
    try {
      db.function('rag_sha256', { deterministic: true }, (b: Uint8Array | string) => crypto.createHash('sha256').update(b).digest('hex'))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, bytes)
      db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(id, 'txt', 'text/plain', bytes.length)
      previous = db
        .prepare(
          `SELECT e.revision_id revisionId,r.original_content_hash originalHash
             FROM active_index a JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id
             JOIN representation_revisions r ON r.id=e.revision_id
             WHERE a.key='retrieval' AND e.root_type='source' AND e.root_id=?`
        )
        .get(sourceId)
      db.prepare('UPDATE sources SET asset_id=? WHERE id=?').run(id, sourceId)
      db.pragma('wal_checkpoint(TRUNCATE)')
    } finally {
      db.close()
    }
    return {
      databaseHash: crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(directory, 'jiwei.db')))
        .digest('hex'),
      previous,
      originalHash: id
    }
  }, item.id)
  expect(before.previous.originalHash).not.toBe(before.originalHash)
  const ref = { vaultId: 'registered-clone', entityType: 'source' as const, entityId: item.id },
    loaded = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadRepresentation({ ref, view: 'original' }), ref)
  expect(loaded).toMatchObject({
    ok: true,
    data: {
      ref,
      revisionId: null,
      sourceIR: null,
      precision: 'unknown',
      identity: { kind: 'captured_current', snapshotHash: before.originalHash },
      reading: { original: { state: 'available' }, rows: [] }
    }
  })
  if (!loaded.ok || !loaded.data.previewId || loaded.data.reading?.original.state !== 'available')
    throw new Error('Missing foreign preview')
  const { url } = loaded.data.reading.original
  expect(await page.evaluate(async (url) => (await fetch(url)).text(), url)).toBe('Foreign exact original bytes')
  const previous = await page.evaluate(
    ({ ref, revisionId }) => window.jiwei.knowledgeHealth.loadRepresentation({ ref, view: 'original', revisionId }),
    { ref, revisionId: before.previous.revisionId }
  )
  expect(previous).toMatchObject({
    ok: true,
    data: {
      identity: { kind: 'immutable_revision', revisionId: before.previous.revisionId, snapshotHash: before.previous.originalHash },
      reading: { original: { state: 'unavailable', reasonCode: 'HISTORICAL_ORIGINAL_UNAVAILABLE' }, rows: [] }
    }
  })
  if (previous.ok && previous.data.previewId)
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), previous.data.previewId)
  const after = await health.app.evaluate(({ app }) => {
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path'),
      crypto = process.getBuiltinModule('crypto')
    return crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(app.getPath('userData'), 'registered-clone', 'jiwei.db')))
      .digest('hex')
  })
  expect(after).toBe(before.databaseHash)
  await health.app.evaluate(({ app }, sourceId) => {
    const path = process.getBuiltinModule('path'),
      { createRequire } = process.getBuiltinModule('module'),
      Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3'),
      db = new Database(path.join(app.getPath('userData'), 'registered-clone', 'jiwei.db'))
    try {
      db.prepare("UPDATE sources SET space='attachment' WHERE id=?").run(sourceId)
    } finally {
      db.close()
    }
  }, item.id)
  expect(
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.verifySourcePreview({ previewId }), loaded.data.previewId)
  ).toMatchObject({ ok: false })
  expect(await page.evaluate(async (url) => (await fetch(url)).status, url)).toBe(403)
  await expect
    .poll(() => health.app.evaluate(({ app }) => app.getAppMetrics().filter((p) => p.name === 'jiwei-health-reader').length))
    .toBe(0)
})

async function previewSeed(health: import('./fixtures/knowledgeHealthApp').KnowledgeHealthApp) {
  const { build } = await import('esbuild'),
    { resolve } = await import('node:path')
  const outfile = join(health.directory, 'preview-seed.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthPreviewSeed.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` },
    logLevel: 'silent'
  })
  return health.app.evaluate(({ app }, file) => {
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path'),
      config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    return { file, dbPath: path.join(config.dataDir, 'jiwei.db'), directory: config.dataDir }
  }, outfile)
}

test('immutable bridge location stays revision-bound and returns the actual displayed containing row', async ({ health }) => {
  const seed = await previewSeed(health),
    vault = (await health.page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!
  const fixture = await health.app.evaluate(
    (_e, { seed, vaultId }) => process.getBuiltinModule('module').createRequire(seed.file)(seed.file).seedRevision(seed.dbPath, vaultId),
    { seed, vaultId: vault.id }
  )
  const result = await health.page.evaluate(
    (f) => window.jiwei.knowledgeHealth.loadRepresentation({ ref: f.ref, revisionId: f.revisionId, view: 'machine' }),
    fixture
  )
  expect(result).toMatchObject({ ok: true, data: { identity: { kind: 'immutable_revision' }, reading: { rows: [{ text: '完整正文' }] } } })
  if (!result.ok || !result.data.previewId) throw new Error('Missing historical preview')
  const input = {
    ref: fixture.ref,
    revisionId: fixture.revisionId,
    previewId: result.data.previewId,
    location: { ...fixture.location, start: 1, end: 2 }
  }
  expect(await health.page.evaluate((input) => window.jiwei.knowledgeHealth.resolveLocation(input), input)).toMatchObject({
    ok: true,
    data: { status: 'historical', actualPrecision: 'unit', target: { displayRowId: fixture.rowId, location: { start: 1, end: 2 } } }
  })
  for (const location of [
    { ...input.location, end: 99 },
    { ...input.location, blockId: 'wrong' },
    { ...input.location, validationStatus: 'unverified' },
    { ...input.location, revisionId: '019a0000-0000-7000-8000-000000000099' }
  ]) {
    const resolved = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.resolveLocation(input), { ...input, location })
    expect(resolved.ok ? resolved.data.target : null).toBeNull()
  }
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.resolveLocation(input), {
      ...input,
      ref: { ...input.ref, entityId: 'other' }
    })
  ).toMatchObject({ ok: true, data: { status: 'invalid', reasonCode: 'SOURCE_MISMATCH' } })
  await health.page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), result.data.previewId)
})

test('real recording original plays, locked encryption is unavailable, and deleteAudio immediately clears the viewer', async ({
  health
}) => {
  test.setTimeout(60_000)
  const seed = await previewSeed(health),
    { page } = health
  const bytes = await page.evaluate(async () => {
    const context = new AudioContext(),
      oscillator = context.createOscillator(),
      destination = context.createMediaStreamDestination()
    oscillator.connect(destination)
    const recorder = new MediaRecorder(destination.stream, { mimeType: 'audio/webm;codecs=opus' }),
      chunks: Blob[] = []
    let audioBytes = 0,
      samplesReady!: () => void
    const samples = new Promise<void>((resolve) => {
      samplesReady = resolve
    })
    const stopped = new Promise<Blob>((resolve) => {
      recorder.ondataavailable = (e) => {
        chunks.push(e.data)
        audioBytes += e.data.size
        if (audioBytes > 500) samplesReady()
      }
      recorder.onstop = () => resolve(new Blob(chunks))
    })
    await context.resume()
    recorder.start(100)
    oscillator.start()
    await samples
    recorder.stop()
    oscillator.stop()
    const blob = await stopped
    await context.close()
    destination.stream.getTracks().forEach((track) => track.stop())
    return [...new Uint8Array(await blob.arrayBuffer())]
  })
  await test.info().attach('generated-tone.webm', { body: Buffer.from(bytes), contentType: 'audio/webm' })
  expect(bytes.length).toBeGreaterThan(500)
  const plain = '019a0000-0000-7000-8000-000000000071',
    locked = '019a0000-0000-7000-8000-000000000072'
  const recovery = await health.app.evaluate(
    async (_e, { seed, bytes, plain, locked }) => {
      const helper = process.getBuiltinModule('module').createRequire(seed.file)(seed.file)
      await helper.seedRecording(seed.dbPath, seed.directory, plain, bytes)
      return helper.seedRecording(seed.dbPath, seed.directory, locked, bytes, true)
    },
    { seed, bytes, plain, locked }
  )
  const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!,
    ref = { vaultId: vault.id, entityType: 'source' as const, entityId: locked }
  const denied = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadRepresentation({ ref, view: 'original' }), ref)
  expect(denied).toMatchObject({
    ok: true,
    data: { identity: { kind: 'unavailable' }, reading: null, state: 'unavailable', reasonCode: 'RECORDING_LOCKED' }
  })
  if (denied.ok && denied.data.previewId)
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), denied.data.previewId)
  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const overview = page.getByTestId('health-overview')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('Original recording fixture')
  await overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).first().click()
  await page.getByTestId('health-source-detail').getByRole('button', { name: '只读查看', exact: true }).click()
  const comparison = page.getByTestId('source-comparison'),
    player = comparison.getByTestId('controlled-media')
  await expect(player).toBeVisible()
  const originalUrl = await player.evaluate((el: HTMLMediaElement) => el.src)
  expect(
    await player.evaluate(async (el: HTMLMediaElement) => {
      const response = await fetch(el.src)
      return { status: response.status, bytes: [...new Uint8Array(await response.arrayBuffer())] }
    })
  ).toEqual({ status: 200, bytes })
  await player.evaluate((el: HTMLMediaElement) => el.play())
  await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.currentTime)).toBeGreaterThan(0)
  await player.evaluate((el: HTMLMediaElement) => el.pause())
  await page.evaluate((id) => window.jiwei.recording.deleteAudio(id), plain)
  await expect(player).toHaveCount(0)
  await expect(comparison.getByRole('heading')).toHaveCount(0)
  const unavailable = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadRepresentation({ ref, view: 'original' }), {
    ...ref,
    entityId: plain
  })
  expect(unavailable).toMatchObject({ ok: true, data: { state: 'unavailable', reasonCode: 'RECORDING_ORIGINAL_UNAVAILABLE' } })
  if (unavailable.ok && unavailable.data.previewId)
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), unavailable.data.previewId)
  expect(await page.evaluate(async (url) => (await fetch(url)).status, originalUrl)).toBe(403)
  await expect(comparison.getByRole('alert')).toContainText('录音原件已不可用')
  await comparison.getByRole('button', { name: '重新读取' }).click()
  await expect(comparison.getByRole('alert')).toContainText('录音原件已不可用')
  await expect(player).toHaveCount(0)
  await comparison.getByRole('button', { name: '返回来源详情' }).click()
  await expect(page.getByTestId('health-source-detail')).toHaveCount(0)
  // Only the generated fixture's recovery code is used; the actual existing owner
  // decrypts the stored recording, without an unlock control in the preview UI.
  await page.evaluate((code) => window.jiwei.recording.unlock(code), recovery)
  await expect.poll(() => page.evaluate(() => window.jiwei.recording.cryptoStatus().then((s) => s.progress.state))).not.toBe('running')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('Locked recording fixture')
  await overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).first().click()
  await page.getByTestId('health-source-detail').getByRole('button', { name: '只读查看', exact: true }).click()
  await expect(player).toBeVisible()
  expect(await player.evaluate(async (el: HTMLMediaElement) => [...new Uint8Array(await (await fetch(el.src)).arrayBuffer())])).toEqual(
    bytes
  )
  expect(
    await player.evaluate(async (el: HTMLMediaElement) => [
      ...new Uint8Array(await (await fetch(el.src, { headers: { Range: 'bytes=17-29' } })).arrayBuffer())
    ])
  ).toEqual(bytes.slice(17, 30))
  await player.evaluate((el: HTMLMediaElement) => el.play())
  await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.currentTime)).toBeGreaterThan(0)
  await comparison.getByRole('button', { name: '返回来源详情' }).click()
})

test('current source changes refresh the title and deletion clears the body, with retry and visible return', async ({ health }) => {
  const { page } = health,
    item = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), health.files.markdown)).imported[0]
  await expect.poll(() => page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), item.id)).toBeGreaterThan(0)
  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  await page.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).first().click()
  await page.getByTestId('health-source-detail').getByRole('button', { name: '只读查看', exact: true }).click()
  const comparison = page.getByTestId('source-comparison')
  await expect(comparison.getByTestId('controlled-original-text')).toContainText('确定性导入内容')
  await page.evaluate((id) => window.jiwei.sources.update(id, { title: 'Renamed fixture' }), item.id)
  await expect(comparison.getByRole('heading', { name: item.title, exact: true })).toHaveCount(0)
  await expect(comparison.getByRole('heading')).toHaveText('Renamed fixture')
  await expect(comparison.getByTestId('controlled-original-text')).toContainText('确定性导入内容')
  await comparison.getByRole('radio', { name: '机器提取', exact: true }).click()
  await comparison.getByRole('radio', { name: '人工修订', exact: true }).click()
  await expect(comparison.getByRole('alert')).toContainText('尚无这种内容版本')
  await expect(comparison).not.toContainText('确定性导入内容')
  await comparison.getByRole('radio', { name: '原件', exact: true }).click()
  await expect(comparison.getByTestId('controlled-original-text')).toBeVisible()
  await page.evaluate((id) => window.jiwei.sources.trash(id), item.id)
  await expect(comparison.getByRole('heading')).toHaveCount(0)
  await expect(comparison.getByTestId('controlled-original-text')).toHaveCount(0)
  await comparison.getByRole('button', { name: '重新读取' }).click()
  await expect(comparison.getByRole('alert')).toContainText('当前权限无法读取此来源')
  await comparison.getByRole('button', { name: '返回来源详情' }).click()
  await expect(comparison).toHaveCount(0)
})

test('native immutable media locations reach the controlled original player with zero and fractional milliseconds', async ({ health }) => {
  const { page } = health,
    source = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), health.formats.files['tone.wav'])).imported[0]
  const seed = await previewSeed(health),
    vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!
  await health.app.evaluate(
    (_e, { seed, vaultId, sourceId }) =>
      process.getBuiltinModule('module').createRequire(seed.file)(seed.file).seedMediaRevision(seed.dbPath, vaultId, sourceId),
    { seed, vaultId: vault.id, sourceId: source.id }
  )
  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  await page.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).first().click()
  const risk = page.getByTestId('health-native-risk-map'),
    comparison = page.getByTestId('source-comparison')
  for (const [i, seconds] of [0, 0.3755].entries()) {
    await risk.getByRole('radio').nth(i).click()
    await risk.getByRole('button', { name: '在只读视图中定位', exact: true }).click()
    await expect(comparison).toContainText('历史表示 · 单元级定位')
    await comparison.getByRole('radio', { name: '原件', exact: true }).click()
    const player = comparison.getByTestId('controlled-media')
    await expect(player).toBeVisible()
    await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.readyState)).toBeGreaterThan(0)
    await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.currentTime)).toBeCloseTo(seconds, 4)
    await expect(comparison).toContainText('未声称精确范围或几何高亮')
    await comparison.getByRole('button', { name: '返回来源详情' }).click()
  }
})

test('cancel and view switch discard delayed genuine IPC results and release their actual receipts', async ({ health }) => {
  const { page } = health,
    source = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), health.files.markdown)).imported[0]
  await expect.poll(() => page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), source.id)).toBeGreaterThan(0)
  // Delay delivery only: the original validated handler executes and issues the actual
  // receipt. No response/body is fabricated and no production hook is introduced.
  await health.app.evaluate(({ ipcMain }) => {
    const ipc = ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, (...args: unknown[]) => Promise<unknown>> },
      channel = 'knowledgeHealth:loadRepresentation',
      original = ipc._invokeHandlers.get(channel)!
    const state = { hold: true, id: null as string | null, send: null as (() => void) | null }
    Object.assign(globalThis, { previewDelivery: state })
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (...args) => {
      const hold = state.hold
      state.hold = false
      const result = (await original(...args)) as { ok: boolean; data?: { previewId: string } }
      if (hold) {
        state.id = result.data?.previewId ?? null
        await new Promise<void>((resolve) => (state.send = resolve))
      }
      return result
    })
  })
  const held = () => health.app.evaluate(() => (globalThis as unknown as { previewDelivery: { id: string | null } }).previewDelivery.id)
  const send = () => health.app.evaluate(() => (globalThis as unknown as { previewDelivery: { send: () => void } }).previewDelivery.send())
  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  await page.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).first().click()
  await page.getByTestId('health-source-detail').getByRole('button', { name: '只读查看', exact: true }).click()
  const comparison = page.getByTestId('source-comparison')
  await expect.poll(held).not.toBeNull()
  const canceled = (await held())!
  await comparison.getByRole('button', { name: '取消读取', exact: true }).click()
  await send()
  await expect(comparison).toContainText('已取消读取')
  await expect(comparison.getByRole('heading')).toHaveCount(0)
  await expect
    .poll(() => page.evaluate((previewId) => window.jiwei.knowledgeHealth.verifySourcePreview({ previewId }).then((r) => r.ok), canceled))
    .toBe(false)
  await comparison.getByRole('button', { name: '重新读取', exact: true }).click()
  await expect(comparison.getByTestId('controlled-original-text')).toBeVisible()
  await health.app.evaluate(() =>
    Object.assign((globalThis as unknown as { previewDelivery: object }).previewDelivery, { hold: true, id: null, send: null })
  )
  await comparison.getByRole('radio', { name: '机器提取', exact: true }).click()
  await expect.poll(held).not.toBeNull()
  const switched = (await held())!
  await comparison.getByRole('radio', { name: '人工修订', exact: true }).click()
  await expect(comparison.getByRole('alert')).toContainText('尚无这种内容版本')
  await send()
  await expect
    .poll(() => page.evaluate((previewId) => window.jiwei.knowledgeHealth.verifySourcePreview({ previewId }).then((r) => r.ok), switched))
    .toBe(false)
  await expect(comparison).not.toContainText('确定性导入内容')
  await comparison.getByRole('button', { name: '返回来源详情', exact: true }).click()
  await expect(comparison).toHaveCount(0)
})

async function holdNextResolve(
  health: import('./fixtures/knowledgeHealthApp').KnowledgeHealthApp,
  rejectDelivery = false,
  failResult = false
) {
  await health.app.evaluate(
    ({ ipcMain }, { rejectDelivery, failResult }) => {
      const ipc = ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, (...args: unknown[]) => Promise<unknown>> },
        channel = 'knowledgeHealth:resolveLocation',
        original = ipc._invokeHandlers.get(channel)!
      const state = { ready: false, delivered: false, send: null as (() => void) | null, hold: true }
      Object.assign(globalThis, { previewLocateDelivery: state })
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (...args) => {
        const hold = state.hold
        state.hold = false
        const result = await original(
          ...(hold && failResult ? [args[0], { ...(args[1] as object), previewId: '019a0000-0000-7000-8000-000000000099' }] : args)
        )
        if (hold) {
          state.ready = true
          await new Promise<void>((resolve) => (state.send = resolve))
          state.delivered = true
          if (rejectDelivery) throw new Error('FIXTURE_IPC_DELIVERY_FAILED')
        }
        return result
      })
    },
    { rejectDelivery, failResult }
  )
}
async function releaseResolve(health: import('./fixtures/knowledgeHealthApp').KnowledgeHealthApp) {
  await health.app.evaluate(() => (globalThis as unknown as { previewLocateDelivery: { send: () => void } }).previewLocateDelivery.send())
  await expect
    .poll(() =>
      health.app.evaluate(
        () => (globalThis as unknown as { previewLocateDelivery: { delivered: boolean } }).previewLocateDelivery.delivered
      )
    )
    .toBe(true)
  await health.page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
}
for (const scenario of [
  'reset',
  'newer row',
  'obsolete rejection',
  'current rejection',
  'initial reset',
  'initial newer row',
  'obsolete error',
  'newer row obsolete error',
  'initial obsolete rejection'
] as const) {
  test(`latest location intent wins over delayed genuine resolution: ${scenario}`, async ({ health }) => {
    const { page } = health
    await page.evaluate(() => {
      Object.assign(window, { previewUnhandled: 0 })
      window.addEventListener('unhandledrejection', () => {
        ;(window as unknown as { previewUnhandled: number }).previewUnhandled++
      })
    })
    const initial = scenario.startsWith('initial'),
      source = (
        await page.evaluate(
          (path) => window.jiwei.sources.importPaths([path]),
          initial ? health.formats.files['tone.wav'] : health.files.markdown
        )
      ).imported[0]
    if (initial) {
      const seed = await previewSeed(health),
        vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!
      await health.app.evaluate(
        (_e, { seed, vaultId, sourceId }) =>
          process.getBuiltinModule('module').createRequire(seed.file)(seed.file).seedMediaRevision(seed.dbPath, vaultId, sourceId),
        { seed, vaultId: vault.id, sourceId: source.id }
      )
    } else
      await expect
        .poll(() => page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), source.id))
        .toBeGreaterThan(1)
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).first().click()
    if (initial) {
      await holdNextResolve(health, scenario.includes('rejection'), scenario.includes('error'))
      await page.getByTestId('health-native-risk-map').getByRole('button', { name: '在只读视图中定位', exact: true }).click()
    } else {
      await page.getByTestId('health-source-detail').getByRole('button', { name: '只读查看', exact: true }).click()
      await page.getByTestId('source-comparison').getByRole('radio', { name: '机器提取', exact: true }).click()
      await holdNextResolve(health, scenario.includes('rejection'), scenario.includes('error'))
    }
    const comparison = page.getByTestId('source-comparison'),
      rows = comparison.locator('[data-preview-row]')
    await expect(rows.nth(1)).toBeVisible()
    if (!initial) await rows.first().getByRole('button', { name: '定位此单元' }).click()
    await expect
      .poll(() =>
        health.app.evaluate(() => (globalThis as unknown as { previewLocateDelivery: { ready: boolean } }).previewLocateDelivery.ready)
      )
      .toBe(true)
    if (scenario.includes('newer row')) {
      await rows.nth(1).getByRole('button', { name: '定位此单元' }).click()
      await expect(rows.nth(1)).toBeFocused()
    } else if (scenario !== 'current rejection') await comparison.getByRole('button', { name: '重置定位' }).click()
    await releaseResolve(health)
    if (scenario.includes('newer row')) await expect(rows.nth(1)).toBeFocused()
    else if (scenario === 'current rejection') await expect(comparison.getByRole('alert')).toContainText('无法读取记录中的位置')
    else {
      await expect(comparison.getByRole('status').filter({ hasText: '单元级定位' })).toHaveCount(0)
      await expect(comparison.getByRole('alert')).toHaveCount(0)
    }
    expect(await page.evaluate(() => (window as unknown as { previewUnhandled: number }).previewUnhandled)).toBe(0)
  })
}

for (const failure of ['locator', 'limit'] as const) {
  test(`valid original remains readable when current extraction fails: ${failure}`, async ({ health }) => {
    const { page } = health,
      source = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), health.files.markdown)).imported[0]
    await expect
      .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id), { timeout: 45_000 })
      .toMatchObject({ serving: 'ready' })
    const seed = await previewSeed(health),
      bytes = await readFile(health.files.markdown),
      hash = createHash('sha256').update(bytes).digest('hex')
    const legacy: { sourceId: string; revisionId: string } = await health.app.evaluate(
      (_e, { seed, sourceId, failure }) =>
        process.getBuiltinModule('module').createRequire(seed.file)(seed.file).seedDamagedLegacyExtraction(seed.dbPath, sourceId, failure),
      { seed, sourceId: source.id, failure }
    )
    const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!,
      ref = { vaultId: vault.id, entityType: 'source' as const, entityId: legacy.sourceId }
    const original = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadRepresentation({ ref, view: 'original' }), ref)
    expect(original).toMatchObject({
      ok: true,
      data: {
        identity: { kind: 'captured_current', snapshotHash: hash },
        precision: 'unknown',
        reading: { rows: [], original: { state: 'available' } }
      }
    })
    if (!original.ok || !original.data.previewId) throw new Error('Missing actual original')
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), original.data.previewId)
    const historical = await page.evaluate(
      ({ ref, revisionId }) => window.jiwei.knowledgeHealth.loadRepresentation({ ref, view: 'original', revisionId }),
      { ref: { ...ref, entityId: source.id }, revisionId: legacy.revisionId }
    )
    expect(historical).toMatchObject({
      ok: true,
      data: {
        identity: { kind: 'immutable_revision', revisionId: legacy.revisionId, snapshotHash: hash },
        reading: { rows: [], original: { state: 'available' } }
      }
    })
    if (historical.ok && historical.data.previewId)
      await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), historical.data.previewId)
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('health-overview').getByLabel('搜索来源名称', { exact: true }).fill('Damaged legacy extraction fixture')
    await page.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).first().click()
    await page.getByTestId('health-source-detail').getByRole('button', { name: '只读查看', exact: true }).click()
    const comparison = page.getByTestId('source-comparison')
    await expect(comparison.getByTestId('controlled-original-text')).toHaveText(bytes.toString('utf8'))
    await comparison.getByRole('radio', { name: '机器提取', exact: true }).click()
    await expect(comparison.getByRole('alert')).toContainText(failure === 'locator' ? '当前提取内容已损坏' : '当前提取内容超过读取上限')
    await expect(comparison.locator('[data-preview-row]')).toHaveCount(0)
    await comparison.getByRole('radio', { name: '原件', exact: true }).click()
    await expect(comparison.getByTestId('controlled-original-text')).toHaveText(bytes.toString('utf8'))
    expect(
      createHash('sha256')
        .update(await readFile(health.files.markdown))
        .digest('hex')
    ).toBe(hash)
  })
}
