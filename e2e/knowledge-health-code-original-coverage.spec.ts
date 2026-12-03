import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { readKnowledgeHealthNetworkMeter, type NetworkMeter } from './fixtures/knowledgeHealthNativeNetworkMeter'
import { coverageMeasurement } from '../src/main/services/knowledgeHealth/coverage'
import type { SourceRef } from '../src/shared/ragCore'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

const originalHash = '4096c8bdd7fb668308e0b38f28ec7a29711204c0afac4e656f19271e53c3d4b7',
  originalText = 'fn main() { /* UNKNOWN_GRAMMAR_FACT */ println!("thirteen"); }\n',
  hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

test.skip(process.env.JIWEI_CODE_COVERAGE_TEST !== '1', 'Explicit fresh workspace and existing local resources required')

test('persists and publicly rereads the exact 63-character Rust original while keeping syntax partial', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(300_000)
  const output = process.env.JIWEI_CODE_COVERAGE_OUTPUT,
    original = process.env.JIWEI_CODE_COVERAGE_ORIGINAL,
    component = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE,
    cache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT,
    repository = await realpath(resolve('.'))
  if (!output || !original || !component || !cache || ![output, original, component, cache].every(isAbsolute))
    throw new Error('CODE_COVERAGE_EXPLICIT_ABSOLUTE_INPUTS_REQUIRED')
  if (process.env.JIWEI_IMPORT_PROVIDERS_FROM || process.env.JIWEI_OCR === '1')
    throw new Error('CODE_COVERAGE_NO_PROVIDERS_OR_OCR_REQUIRED')
  const directory = join(await realpath(dirname(resolve(output))), basename(resolve(output))),
    componentPath = await realpath(component),
    cachePath = await realpath(cache),
    applicationOutput = await realpath(join(repository, 'out'))
  if ([directory, componentPath, cachePath].some((path) => /(?:^|\/)t074-real-quality-live-20261116-v1(?:\/|$)/.test(path)))
    throw new Error('CODE_COVERAGE_RETAINED_T074_RUNTIME_FORBIDDEN')
  if (
    (process.env.JIWEI_RAG_APP_ROOT && (await realpath(process.env.JIWEI_RAG_APP_ROOT)) !== repository) ||
    (process.env.JIWEI_RAG_APP_OUT && (await realpath(process.env.JIWEI_RAG_APP_OUT)) !== applicationOutput)
  )
    throw new Error('CODE_COVERAGE_APPLICATION_ROOT_CHANGED')
  const offset = relative(repository, directory)
  if (!(offset === '..' || offset.startsWith('..' + sep) || isAbsolute(offset)) || existsSync(directory))
    throw new Error('CODE_COVERAGE_FRESH_EXTERNAL_OUTPUT_REQUIRED')
  const stat = await lstat(original),
    bytes = await readFile(original)
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (await realpath(original)) !== original ||
    bytes.length !== 63 ||
    hash(bytes) !== originalHash
  )
    throw new Error('CODE_COVERAGE_FROZEN_ORIGINAL_CHANGED')
  expect(bytes.toString('utf8')).toBe(originalText)
  await mkdir(dirname(directory), { recursive: true })
  await mkdir(directory)
  const runtime = join(directory, 'runtime'),
    input = join(directory, 'code-unknown.rs'),
    helper = join(directory, 'semantic-evidence.cjs'),
    errors: string[] = [],
    stops: { pid: number | null; exitCode: number | null; signalCode: string | null }[] = [],
    network: NetworkMeter[] = [],
    report: Record<string, unknown> = {
      schemaVersion: 'code-original-coverage-product-v1',
      state: 'failed',
      original: { path: original, sha256: originalHash, bytes: 63 },
      runtime,
      rendererErrors: errors,
      appStops: stops,
      network,
      realProviderCalled: false,
      syntaxAccepted: false,
      encodingAccepted: false,
      wholeSourceSemanticCoverage: 'unproved',
      humanAcceptance: false
    }
  await writeFile(input, bytes, { flag: 'wx', mode: 0o600 })
  await mkdir(runtime)
  await build({
    entryPoints: ['e2e/fixtures/ragSemanticEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  report.mainSha256 = hash(await readFile(join(applicationOutput, 'main/index.js')))
  report.nativeProfileSha256 = hash(await readFile(resolve('resources/parsers/docling/native-host-profile.json')))

  let managed: { app: ElectronApplication; child: ReturnType<ElectronApplication['process']> } | undefined, failure: unknown
  const launch = async (restarting: boolean) => {
      const app = await launchRagApp(runtime, '', {
        reuseRetainedModelCache: restarting,
        nativeNetworkMeter: { auditFile: join(directory, restarting ? 'restart-network.jsonl' : 'initial-network.jsonl') }
      })
      managed = { app, child: app.process() }
      const page = await app.firstWindow()
      page.on('pageerror', (error) => errors.push(error.message))
      await page.waitForSelector('nav')
      expect(await page.evaluate(() => window.jiwei.providers.list())).toEqual([])
      return page
    },
    close = async () => {
      if (!managed) return
      const current = managed,
        failures: unknown[] = []
      if (current.child.exitCode === null && current.child.signalCode === null) {
        try {
          network.push(await readKnowledgeHealthNetworkMeter(current.app))
        } catch (error) {
          failures.push(error)
        }
        // A failed observation must never prevent this owned app from closing.
        try {
          await closeHealthApplication(current.app)
        } catch (error) {
          failures.push(error)
        }
      }
      if (current.child.exitCode !== null || current.child.signalCode !== null) managed = undefined
      stops.push({ pid: current.child.pid ?? null, exitCode: current.child.exitCode, signalCode: current.child.signalCode })
      if (failures.length) throw new AggregateError(failures, 'CODE_COVERAGE_APP_CLOSE_FAILED')
      expect(current.child.exitCode).toBe(0)
      expect(current.child.signalCode).toBeNull()
    },
    owner = <T>(operation: string, args: unknown[]): Promise<T> => {
      if (!managed) throw new Error('CODE_COVERAGE_APP_OWNER_REQUIRED')
      return managed.app.evaluate(
        async (_electron, input) => {
          const evidence = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
          return evidence[input.operation](...input.args)
        },
        { helper, operation, args }
      )
    },
    readPublic = async (page: Page, ref: SourceRef) => {
      await expect
        .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id).then((value) => value.serving), ref.entityId), {
          timeout: 120_000
        })
        .toBe('ready')
      const workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
      if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('CODE_COVERAGE_PUBLIC_REVISION_REQUIRED')
      const revisionId = workspace.data.activeRevisionId,
        view = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
          ref,
          revisionId,
          view: 'machine' as const
        })
      if (!view.ok || !view.data.sourceIR) throw new Error('CODE_COVERAGE_PUBLIC_IR_REQUIRED')
      try {
        const sourceIR = view.data.sourceIR,
          units = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), { ref, revisionId, pageSize: 100 })
        if (!units.ok) throw new Error(units.error.code)
        expect(sourceIR.snapshotHash).toBe(originalHash)
        expect(sourceIR.nodes.find((node) => node.parentId === null)?.text).toBe(originalText)
        expect(sourceIR.capabilities.parse).toEqual({ status: 'partial', reasonCode: 'SYNTAX_ENGINE_NOT_RUN' })
        expect(sourceIR.issues.some((issue) => issue.code === 'SYNTAX_UNAVAILABLE')).toBe(true)
        expect(units.data.units.nextCursor).toBeNull()
        expect(units.data.units.items.some((unit) => unit.kind === 'native_block')).toBe(true)
        expect(units.data.units.items.some((unit) => unit.kind === 'code_symbol')).toBe(false)
        expect(units.data.texts.some((item) => item.text === originalText)).toBe(true)
        const measured = coverageMeasurement(sourceIR.contentInventory, sourceIR.contentInventory.represented.spans)
        expect(measured).toEqual({
          value: { state: 'known', value: 63, unit: 'char' },
          denominator: { state: 'known', value: 63, unit: 'char' }
        })
        return { ref, revisionId, sourceIR, measured, unitKinds: units.data.units.items.map((unit) => unit.kind) }
      } finally {
        if (view.data.previewId) {
          const released = await page.evaluate(
            (previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }),
            view.data.previewId
          )
          expect(released.ok).toBe(true)
        }
      }
    }
  try {
    let page = await launch(false)
    report.embeddingResources = await owner('prepareSemanticEmbeddingResources', [])
    await owner('installDocumentEvidenceComponents', [componentPath])
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
    })
    const imported = await page.evaluate((input) => window.jiwei.sources.importPaths([input]), input)
    expect(imported.imported).toHaveLength(1)
    const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((item) => item.active)
    if (!vault) throw new Error('CODE_COVERAGE_ACTIVE_VAULT_REQUIRED')
    const ref = { vaultId: vault.id, entityType: 'source' as const, entityId: imported.imported[0].id },
      before = await readPublic(page, ref)
    await writeFile(join(directory, 'before-restart.json'), JSON.stringify(before, null, 2) + '\n', { flag: 'wx' })
    await close()
    page = await launch(true)
    const after = await readPublic(page, ref)
    await writeFile(join(directory, 'after-restart.json'), JSON.stringify(after, null, 2) + '\n', { flag: 'wx' })
    expect(after).toEqual(before)
    await close()
    expect(network).toHaveLength(2)
    expect(network.every((value) => value.externalDenied === 0 && value.unknownInputRequests === 0)).toBe(true)
    expect(network.reduce((count, value) => count + value.completed, 0)).toBeGreaterThan(0)
    expect(errors).toEqual([])
    expect(hash(await readFile(original))).toBe(originalHash)
    expect(hash(await readFile(input))).toBe(originalHash)
    report.ref = ref
    report.revisionId = before.revisionId
    report.state = 'passed'
  } catch (error) {
    failure = error
  } finally {
    try {
      await close()
    } catch (error) {
      failure ??= error
    }
    if (failure) {
      report.state = 'failed'
      report.reasonCode =
        failure instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(failure.message) ? failure.message : 'CODE_COVERAGE_PRODUCT_FAILED'
    }
    await writeFile(join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  }
  if (failure) throw failure
})
