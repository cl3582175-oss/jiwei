import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import type { EmbeddingAuthorityProbe, probeInstalledEmbeddingAuthority } from './fixtures/installedEmbeddingAuthority'

test.skip(process.env.JIWEI_EMBEDDING_AUTHORITY_TEST !== '1', 'Explicit real installed model authority test')

test('installed tokenization and encoding validate the live owner once per check and reject stale results', async () => {
  test.setTimeout(180_000)
  const directory = mkdtempSync(join(tmpdir(), 'rag-embedding-authority-')),
    helper = join(directory, 'installed-embedding-authority.cjs'),
    observations: Awaited<ReturnType<typeof probeInstalledEmbeddingAuthority>>[] = []
  const app = await launchRagApp(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
    })
    const note = await page.evaluate(() => window.jiwei.notes.create({ title: 'Public synthetic embedding authority owner' }))
    const location = await app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('fs'),
        path = process.getBuiltinModule('path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
      return {
        dbPath: path.join(config.dataDir, 'jiwei.db'),
        vaultId: config.vaults.find((v: { path: string }) => v.path === config.dataDir).id as string
      }
    })
    await build({
      entryPoints: ['e2e/fixtures/installedEmbeddingAuthority.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': resolve('src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
    })
    const probe = async (scenario: Pick<EmbeddingAuthorityProbe, 'operation' | 'action' | 'boundary'>) => {
      const observation: Awaited<ReturnType<typeof probeInstalledEmbeddingAuthority>> = await app.evaluate(
        async (_electron, input) =>
          process.getBuiltinModule('module').createRequire(input.helper)(input.helper).probeInstalledEmbeddingAuthority(input.probe),
        { helper, probe: { ...location, noteId: note.id, ...scenario } }
      )
      observations.push(observation)
      writeFileSync(
        test.info().outputPath('installed-embedding-authority.json'),
        JSON.stringify({ directory, observations }, null, 2) + '\n'
      )
      return observation
    }
    for (const operation of ['count', 'embed'] as const) {
      const healthy = await probe({ operation, action: 'none', boundary: 'before' })
      expect(healthy).toMatchObject({ directOwnerCalls: 1, endpointCalls: 1, settledStatuses: [200], delivered: true, error: null })
      expect(healthy.resultShape).toEqual(
        operation === 'count' ? { kind: 'tokens', known: true } : { kind: 'vectors', count: 1, dimension: 768 }
      )
      for (const action of ['revoke', 'cancel', 'stop', 'configuration'] as const) {
        for (const boundary of ['before', 'settled'] as const) {
          const stale = await probe({ operation, action, boundary })
          expect(stale).toMatchObject({
            directOwnerCalls: 1,
            boundaryApplied: true,
            endpointCalls: boundary === 'before' ? 0 : 1,
            delivered: false,
            resultShape: null
          })
          expect(stale.error).toBe(
            action === 'revoke'
              ? 'SOURCE_UNAUTHORIZED'
              : action === 'cancel'
                ? 'OWNED_JOB_CANCELED'
                : action === 'configuration'
                  ? 'STALE_INPUT'
                  : '本地模型服务已停止'
          )
        }
      }
    }
  } finally {
    await app.close()
    if (process.env.JIWEI_KEEP_EMBEDDING_AUTHORITY_DATA !== '1') rmSync(directory, { recursive: true, force: true })
  }
})
