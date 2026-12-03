import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { finalizeStalePreviewApp, observeStalePreviewAppProcess } from './fixtures/ragStalePreviewLifecycle'
import {
  epochRebuildMarkers,
  epochRebuildWorkbook,
  type inspectEpochRebuild,
  type readEpochRebuildLexical,
  type stopEpochRebuildWire
} from './fixtures/ragEpochRebuild'

test.skip(
  process.env.JIWEI_INGEST_MODEL_TEST !== '1',
  'Requires an exclusive native window and already installed local resources; no downloads, model substitute or quality-gold claim'
)
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
type Observation = Awaited<ReturnType<typeof inspectEpochRebuild>>

// A clearIndex call, a partial member rebuild, fake success without local sends,
// activation, startup epoch renewal or mutation of saved state must fail here.
// eslint-disable-next-line no-empty-pattern
test('the existing reindex gesture recovers a drifted local epoch as a complete unactivated candidate and keeps the old lexical index across restart', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const directory = mkdtempSync(join(tmpdir(), 'rag-epoch-rebuild-ui-')),
    helper = join(directory, 'epoch-rebuild-owner.cjs'),
    originals = await Promise.all(
      ([0, 1] as const).map(async (index) => {
        const bytes = await epochRebuildWorkbook(index),
          file = join(directory, `original-${index + 1}.xlsx`)
        writeFileSync(file, bytes, { flag: 'wx', mode: 0o444 })
        return { file, bytes, hash: hash(bytes) }
      })
    ),
    events: unknown[] = [],
    rendererErrors: string[] = [],
    lifecycles: unknown[] = []
  let app: ElectronApplication | undefined,
    readProcess: ReturnType<typeof observeStalePreviewAppProcess> | undefined,
    passed = false,
    wireOwned = false,
    closeSequence = 0
  const closeOwnedApp = async (cleanup: boolean) => {
    const lifecycle = await finalizeStalePreviewApp({
      closeApp: app ? () => app!.close() : null,
      readProcess: () => readProcess?.() ?? null,
      persistClose: (receipt) =>
        writeFileSync(join(directory, `epoch-rebuild-close-${++closeSequence}.json`), JSON.stringify(receipt, null, 2) + '\n', {
          flag: 'wx',
          mode: 0o600
        }),
      inspectDatabases: () => {
        const databases = [join(directory, 'data/jiwei.db'), join(directory, 'profile/memory.db')],
          paths = databases.flatMap((path) => [path, path + '-wal', path + '-shm'].filter(existsSync))
        if (databases.some((path) => !existsSync(path)))
          return { paths, status: null, signal: null, errorCode: 'DATABASE_PATH_MISSING', pids: [], stderrPresent: false }
        const audit = spawnSync('lsof', ['-t', ...paths], { encoding: 'utf8', timeout: 5000, maxBuffer: 65536 })
        return {
          paths,
          status: audit.status,
          signal: audit.signal,
          errorCode: (audit.error as NodeJS.ErrnoException | undefined)?.code ?? (audit.error ? 'LSOF_FAILED' : null),
          pids: audit.stdout.trim().split(/\s+/).filter(Boolean),
          stderrPresent: !!audit.stderr.trim()
        }
      },
      cleanupResources: () =>
        cleanup
          ? [helper, join(directory, 'rag-bootstrap.cjs'), join(directory, 'model-appdata')].map((path) => {
              try {
                if (!existsSync(path)) return { path, state: 'absent' }
                const audit = spawnSync('lsof', ['-t', ...(lstatSync(path).isDirectory() ? ['+D', path] : [path])], {
                  encoding: 'utf8',
                  timeout: 5000,
                  maxBuffer: 65536
                })
                if (audit.status !== 1 || audit.error || audit.signal || audit.stdout.trim() || audit.stderr.trim())
                  return { path, state: 'preserved_pending_process_audit' }
                rmSync(path, { recursive: true, force: true })
                return { path, state: 'removed_after_no_open_handles' }
              } catch {
                return { path, state: 'preserved_pending_process_audit', errorCode: 'RESOURCE_CLEANUP_FAILED' }
              }
            })
          : []
    })
    lifecycles.push(lifecycle)
    if (lifecycle.complete) {
      app = undefined
      readProcess = undefined
    }
    return lifecycle
  }
  const launch = async () => {
    app = await launchRagApp(directory, '')
    readProcess = observeStalePreviewAppProcess(app.process())
    const page = await app.firstWindow()
    page.on('pageerror', (error) => rendererErrors.push(error.message))
    await page.waitForSelector('nav')
    events.push({ stage: 'actual-app-process', process: readProcess() })
    return page
  }
  const call = async <T>(method: string, args: unknown[]): Promise<T> =>
    app!.evaluate(
      async (_electron, input) => {
        const owner = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
        return owner[input.method](...input.args)
      },
      { helper, method, args }
    )
  const assertOriginals = () => {
    for (const original of originals) {
      expect(readFileSync(original.file).equals(original.bytes)).toBe(true)
      expect(hash(readFileSync(original.file))).toBe(original.hash)
    }
  }
  const assertLexical = async (sourceIds: string[], baseline: Observation) => {
    for (const marker of epochRebuildMarkers) {
      const result = await call<Awaited<ReturnType<typeof readEpochRebuildLexical>>>('readEpochRebuildLexical', [
        directory,
        sourceIds,
        marker
      ])
      events.push({ stage: 'actual-old-manifest-lexical-retrieval', marker, result })
      expect(result.method).toBe('lexical')
      expect(['ready', 'partial']).toContain(result.availability)
      expect(result.reasonCodes).toContain('VECTOR_QUERY_UNAVAILABLE')
      expect(result.selectedVectorBinding).toMatchObject({ state: 'available', compatibilityEpoch: baseline.preserved.active.epochId })
      expect(result.selectedEpoch).toEqual({ id: baseline.preserved.active.epochId, state: 'drifted', reasonCode: 'OBSERVED_SPACE_DRIFT' })
      expect(result.queryFacets.length).toBeGreaterThan(0)
      expect(result.queryFacets.every((facet) => facet.vector === 'unavailable')).toBe(true)
      expect(result.manifestIds).toEqual([baseline.preserved.active.manifestId])
      expect(result.lexicalBinding).toEqual(JSON.parse(baseline.preserved.active.lexicalBinding))
      expect(result.hits.some((hit) => hit.matched)).toBe(true)
      expect(
        result.hits.every(
          (hit) =>
            hit.via === 'keyword' &&
            hit.evidence?.bindingKind === 'durable_manifest' &&
            baseline.roots.some((root) => root.rootId === hit.parentId && root.revisionId === hit.evidence?.versionId)
        )
      ).toBe(true)
    }
  }
  try {
    await build({
      stdin: {
        contents:
          "export * from './e2e/fixtures/ragEpochRebuild'; export { prepareStructuredEvidenceResources } from './e2e/fixtures/knowledgeHealthStructuredEvidence';",
        resolveDir: resolve('.'),
        loader: 'ts'
      },
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': resolve('src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
    })
    let page: Page = await launch()
    events.push({ stage: 'existing-installed-resources-verified', resources: await call('prepareStructuredEvidenceResources', []) })
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } },
        retrieval: { autoUpgrade: false }
      })
      await window.jiwei.embedding.installLocal()
    })
    const sourceIds: string[] = []
    for (const original of originals) {
      const imported = await page.evaluate((file) => window.jiwei.sources.importPaths([file]), original.file)
      expect(imported.imported).toHaveLength(1)
      const sourceId = imported.imported[0].id
      sourceIds.push(sourceId)
      await expect
        .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 150_000 })
        .toBe('ready')
    }
    // Keep the observation window about the explicit recovery gesture. Let all
    // ordinary importer work and its existing legacy index catch up first.
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.jiwei.jobs.list()))
            .filter((job) => ['ingest.project', 'source.segment'].includes(job.kind))
            .every((job) => ['done', 'failed', 'canceled'].includes(job.status)),
        { timeout: 150_000 }
      )
      .toBe(true)
    await expect
      .poll(
        async () => {
          const status = await page.evaluate(() => window.jiwei.embedding.status())
          return status.state === 'ready' && status.indexed === status.total
        },
        { timeout: 150_000 }
      )
      .toBe(true)
    const ordinaryJobs = (await page.evaluate(() => window.jiwei.jobs.list())).filter((job) =>
      ['ingest.project', 'source.segment'].includes(job.kind)
    )
    expect(ordinaryJobs.filter((job) => job.kind === 'ingest.project').every((job) => job.status === 'done')).toBe(true)
    events.push({ stage: 'ordinary-import-jobs-settled', jobs: ordinaryJobs })
    const history = await call<{ conversationId: string; messageId: string }>('saveEpochRebuildHistory', [directory]),
      memory = await page.evaluate(() =>
        window.jiwei.memory.save({
          kind: 'fact',
          key: 'epoch-rebuild-preservation',
          content: 'Saved manual learning fact must survive index recovery.',
          pinned: true
        })
      ),
      baseline = await call<Observation>('inspectEpochRebuild', [directory, sourceIds])
    expect(baseline).toMatchObject({ readonly: true, totalChanges: { before: [0, 0], after: [0, 0] } })
    expect(baseline.epochs).toHaveLength(1)
    expect(baseline.epochs[0]).toMatchObject({ state: 'verified', reasonCode: 'PINNED_IDENTITY' })
    expect(baseline.preserved.knowledge.messages.count).toBe(1)
    expect(baseline.preserved.profile.memories.count).toBeGreaterThan(0)
    expect(baseline.preserved.settings.learning).toMatchObject({ autoLearn: '0', learnSkills: '0', fingerprint: { count: 2 } })
    expect(baseline.preserved.settings.knowledge.keys).toEqual(expect.arrayContaining(['ai', 'retrieval']))
    expect(await page.evaluate(() => window.jiwei.memory.settings())).toEqual({ autoLearn: false, learnSkills: false })
    expect(baseline.preserved.oldCache.count).toBeGreaterThan(0)
    expect(baseline.preserved.storedOriginals.map((original) => original.hash).sort()).toEqual(
      originals.map((original) => original.hash).sort()
    )
    expect(baseline.preserved.oldVectors.reduce((sum, index) => sum + index.count, 0)).toBeGreaterThan(0)
    expect(baseline.inputs.length).toBeGreaterThan(1)
    expect(baseline.candidates).toEqual([])
    expect(baseline.jobs).toEqual([])
    assertOriginals()
    events.push({
      stage: 'ordinary-two-source-serving-baseline',
      originals: originals.map(({ file, hash }) => ({ file, hash })),
      history,
      memoryId: memory.id,
      baseline
    })
    const fault = await call<{ manifestId: string; epochId: string; state: string }>('invalidateEpochRebuildSpace', [directory, sourceIds])
    expect(fault).toEqual({
      manifestId: baseline.preserved.active.manifestId,
      epochId: baseline.preserved.active.epochId,
      state: 'drifted'
    })
    events.push({ stage: 'production-Main-invalidateEmbeddingSpace', fault })
    await call('startEpochRebuildWire', [directory])
    wireOwned = true
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    const settings = page.getByTestId('settings-dialog')
    await settings.locator('nav').getByRole('tab', { name: 'AI 模型', exact: true }).click()
    await settings.getByRole('button', { name: '重建索引', exact: true }).click()
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.kind === 'index.rebuildActiveCandidate')?.status,
        { timeout: 180_000 }
      )
      .toBe('done')
    const encoded = await call<ReturnType<typeof stopEpochRebuildWire>>('stopEpochRebuildWire', [])
    wireOwned = false
    const recovered = await call<Observation>('inspectEpochRebuild', [directory, sourceIds, baseline.preserved.active.epochId])
    expect(recovered.preserved).toEqual(baseline.preserved)
    expect(await page.evaluate(() => window.jiwei.memory.settings())).toEqual({ autoLearn: false, learnSkills: false })
    expect(recovered.epochs).toHaveLength(2)
    expect(recovered.epochs[0]).toMatchObject({ id: baseline.epochs[0].id, state: 'drifted', reasonCode: 'OBSERVED_SPACE_DRIFT' })
    const target = recovered.epochs[1]
    expect(target).toMatchObject({
      profileId: baseline.preserved.active.profileId,
      epoch: baseline.epochs[0].epoch + 1,
      state: 'verified',
      reasonCode: 'EXPLICIT_LOCAL_FULL_REBUILD'
    })
    expect(recovered.jobs).toHaveLength(1)
    expect(recovered.jobs[0]).toMatchObject({ status: 'done', error: null })
    expect(JSON.parse(recovered.jobs[0].result!)).toMatchObject({ state: 'candidate_ready' })
    expect(recovered.candidates).toHaveLength(1)
    const candidate = recovered.candidates[0],
      members = recovered.candidateMembers[0]
    expect(candidate).toMatchObject({
      state: 'candidate_ready',
      purpose: 'health_correction',
      baseManifestId: baseline.preserved.active.manifestId,
      profileId: target.profileId,
      epochId: target.id
    })
    expect(members.roots).toEqual(baseline.roots)
    expect(members.lexical).toEqual(baseline.preserved.lexical)
    expect(members.vectors).toEqual(baseline.inputs.map((input) => ({ ...input, profileId: target.profileId, epochId: target.id })))
    expect(members.physical).toHaveLength(1)
    expect(members.physical[0]).toMatchObject({
      profileId: target.profileId,
      epochId: target.id,
      dimension: 768,
      state: 'ready',
      vectors: { count: baseline.inputs.length }
    })
    const expectedHashes = baseline.inputs.map((input) => input.inputHash).sort()
    for (const path of ['/tokenize', '/v1/embeddings']) {
      const sent = encoded.filter((entry) => entry.path === path)
      expect(sent.length).toBeGreaterThan(0)
      expect(sent.every((entry) => entry.status === 200)).toBe(true)
      expect(sent.flatMap((entry) => entry.inputHashes).sort()).toEqual(expectedHashes)
    }
    assertOriginals()
    events.push({ stage: 'complete-candidate-new-epoch-real-local-requests-old-state-preserved', recovered, encoded })
    await assertLexical(sourceIds, baseline)
    const firstClose = await closeOwnedApp(false)
    expect(firstClose.complete, JSON.stringify(firstClose)).toBe(true)
    page = await launch()
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.jiwei.jobs.list()))
            .filter((job) => ['ingest.project', 'source.segment', 'index.rebuildActiveCandidate'].includes(job.kind))
            .every((job) => ['done', 'failed', 'canceled'].includes(job.status)),
        { timeout: 150_000 }
      )
      .toBe(true)
    events.push({ stage: 'restart-background-jobs-settled', jobs: await page.evaluate(() => window.jiwei.jobs.list()) })
    const restarted = await call<Observation>('inspectEpochRebuild', [directory, sourceIds, baseline.preserved.active.epochId])
    expect(restarted.preserved).toEqual(baseline.preserved)
    expect(await page.evaluate(() => window.jiwei.memory.settings())).toEqual({ autoLearn: false, learnSkills: false })
    expect(restarted.epochs).toEqual(recovered.epochs)
    expect(restarted.candidates).toEqual(recovered.candidates)
    expect(restarted.candidateMembers).toEqual(recovered.candidateMembers)
    expect(restarted.jobs).toEqual(recovered.jobs)
    expect((await page.evaluate((id) => window.jiwei.chat.messages(id), history.conversationId)).map((message) => message.id)).toEqual([
      history.messageId
    ])
    assertOriginals()
    await assertLexical(sourceIds, baseline)
    expect(rendererErrors).toEqual([])
    events.push({ stage: 'real-restart-retains-candidate-without-activation-or-renewal', restarted })
    passed = true
  } finally {
    if (wireOwned && app) await call('stopEpochRebuildWire', []).catch(() => {})
    const lifecycle = await closeOwnedApp(true)
    if (!lifecycle.complete) passed = false
    const receipt = {
      passed,
      directory,
      material:
        'Two generated original XLSX inputs through ordinary import, actual Main fault and existing reindex UI; no fabricated active index, gate or model response.',
      qualityAccepted: false,
      humanAccepted: false,
      originalHashes: originals.map((original) => original.hash),
      events,
      rendererErrors,
      lifecycles
    }
    writeFileSync(join(directory, 'epoch-rebuild-result.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    writeFileSync(testInfo.outputPath('epoch-rebuild-result.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    expect(lifecycle.complete, JSON.stringify(lifecycle)).toBe(true)
  }
})
