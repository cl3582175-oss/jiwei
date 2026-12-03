import { test, expect } from '@playwright/test'
import { isolatedElectron as electron } from './fixtures/isolateElectron'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import type { NativeParseResult } from '../src/main/services/parsers/nativeDocument'
import { nativeDocxFixture, nativePdfFixture, nativePptxFixture } from '../src/worker/__tests__/fixtures/nativeDocuments'

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
test('compiled production utility worker carries native artifacts and canonical bindings while default ingestion stays legacy', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-native-document-worker-'))
  const fixtures = await Promise.all(
    [
      ['pdf', 'parsePdf', nativePdfFixture],
      ['docx', 'parseDocx', nativeDocxFixture],
      ['pptx', 'parsePptx', nativePptxFixture]
    ].map(async ([ext, task, factory]) => {
      const bytes = await (factory as () => Promise<Uint8Array>)(),
        path = join(directory, 'source.' + ext)
      await writeFile(path, bytes)
      return {
        path,
        task: task as string,
        sourceHash: hash(bytes),
        context: {
          rootRef: { vaultId: 'fixture-vault', entityType: 'source', entityId: 'fixture-' + ext },
          snapshotHash: hash(bytes),
          parserProfileId: uuidv7(),
          revisionId: uuidv7()
        }
      }
    })
  )
  const app = await electron.launch({
    args: ['.', `--user-data-dir=${directory}`],
    env: { ...process.env, JIWEI_LANG: 'zh-CN', JIWEI_SKIP_ONBOARDING: '1', JIWEI_IMPORT_PROVIDERS_FROM: '' }
  })
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    const results = await app.evaluate(async ({ app, utilityProcess }, inputs) => {
      const worker = utilityProcess.fork(`${app.getAppPath()}/out/main/worker.js`)
      const { createHash } = process.getBuiltinModule('node:crypto') as typeof import('node:crypto')
      let sequence = 0
      const run = (task: string, payload: unknown): Promise<{ ok: boolean; result?: unknown; error?: string }> =>
        new Promise((resolve, reject) => {
          const id = String(++sequence)
          const timer = setTimeout(() => {
            worker.off('message', onMessage)
            reject(new Error('native-document-worker-timeout'))
          }, 20_000)
          const onMessage = (message: { id: string; ok: boolean; result?: unknown; error?: string; progress?: number }) => {
            if (message.id !== id || 'progress' in message) return
            clearTimeout(timer)
            worker.off('message', onMessage)
            resolve(message)
          }
          worker.on('message', onMessage)
          worker.postMessage({ id, task, payload })
        })
      try {
        const output = []
        for (const input of inputs) {
          const legacy = await run(input.task, { path: input.path, ext: input.path.split('.').at(-1), name: 'fixture source' })
          const native = await run(input.task, { path: input.path, nativeArtifact: true, sourceIRContext: input.context })
          const invalid = await run(input.task, {
            path: input.path,
            nativeArtifact: true,
            sourceIRContext: { ...input.context, authorized: true }
          })
          const badOption = await run(input.task, { path: input.path, nativeArtifact: 'v99' })
          const mismatch = await run(input.task, {
            path: input.path,
            nativeArtifact: true,
            sourceIRContext: { ...input.context, snapshotHash: '0'.repeat(64) }
          })
          const nativeResult = native.result as NativeParseResult | undefined
          const artifact = nativeResult?.nativeArtifact
          output.push({
            task: input.task,
            legacyOk: legacy.ok,
            legacyIsArray: Array.isArray(legacy.result),
            legacyHasNative: Boolean((legacy.result as NativeParseResult | undefined)?.nativeArtifact),
            nativeOk: native.ok,
            nativeError: native.error,
            version: artifact?.version,
            sourceHash: artifact?.sourceHash,
            artifactHash: artifact?.hash,
            actualHash: artifact && createHash('sha256').update(artifact.bytes).digest('hex'),
            ir: nativeResult?.sourceIR,
            invalidOk: invalid.ok,
            badOptionOk: badOption.ok,
            mismatchError: mismatch.error
          })
        }
        return output
      } finally {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('native-worker-did-not-exit')), 5_000)
          worker.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
          worker.kill()
        })
      }
    }, fixtures)
    for (const [i, result] of results.entries()) {
      expect(result.nativeError).toBeUndefined()
      expect(result.legacyOk).toBe(true)
      expect(result.legacyIsArray).toBe(result.task !== 'parsePdf')
      expect(result.legacyHasNative).toBe(false)
      expect(result.nativeOk).toBe(true)
      expect(result.version).toBe('native-document-v1')
      expect(result.sourceHash).toBe(fixtures[i].sourceHash)
      expect(result.artifactHash).toBe(result.actualHash)
      expect(result.ir!.rootRef).toEqual(fixtures[i].context.rootRef)
      expect(result.ir!.nodes.every((n) => n.nativeRefs.every((r) => r.revisionId === fixtures[i].context.revisionId))).toBe(true)
      expect(result.ir!.capabilities.parse.status).toBe('partial')
      expect(result.invalidOk).toBe(false)
      expect(result.badOptionOk).toBe(false)
      expect(result.mismatchError).toBe('NATIVE_SOURCE_HASH_MISMATCH')
    }
    await test.info().attach('native-worker-protocol', { body: JSON.stringify(results), contentType: 'application/json' })
    // Genuine preload bridge -> import -> guarded source.segment -> utility worker -> segment persistence.
    const imported = await page.evaluate(
      (paths) => window.jiwei.sources.importPaths(paths),
      fixtures.map((f) => f.path)
    )
    expect(imported.imported).toHaveLength(3)
    for (const source of imported.imported)
      await expect.poll(async () => (await page.evaluate((id) => window.jiwei.segments.list(id), source.id)).length).toBeGreaterThan(0)
    const texts = await page.evaluate(
      async (ids) => Promise.all(ids.map(async (id) => (await window.jiwei.segments.list(id)).map((s) => s.text).join('\n'))),
      imported.imported.map((s) => s.id)
    )
    expect(texts.join('\n')).toContain('lower first')
    expect(texts.join('\n')).toContain('First 😀')
    expect(texts.join('\n')).toContain('Presented first')
    for (const fixture of fixtures) expect(hash(await readFile(fixture.path))).toBe(fixture.sourceHash)
  } finally {
    try {
      const page = await app.firstWindow()
      const jobs = await page
        .evaluate(() =>
          window.jiwei.jobs.list().then((items) => items.map(({ kind, status, attempts, error }) => ({ kind, status, attempts, error })))
        )
        .catch(() => [])
      await test.info().attach('actual-ingestion-jobs', { body: JSON.stringify(jobs), contentType: 'application/json' })
    } finally {
      await app.close()
      await rm(directory, { recursive: true, force: true })
    }
  }
})
