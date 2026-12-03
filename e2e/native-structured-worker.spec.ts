import { test, expect } from '@playwright/test'
import { isolatedElectron as electron } from './fixtures/isolateElectron'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import type { NativeParseResult } from '../src/main/services/parsers/nativeDocument'
import { xlsxFixture } from '../src/main/services/parsers/__tests__/fixtures'
import JSZip from 'jszip'

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
test('compiled structured utility worker preserves native input and normal import job readers remain compatible', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-native-structured-worker-'))
  const zip = await JSZip.loadAsync(await xlsxFixture())
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>native sheet</t></is></c><c r="B1"><f>1+2</f></c></row></sheetData></worksheet>'
  )
  const generated: [string, string, Uint8Array | string][] = [
    ['xlsx', 'parseXlsx', await zip.generateAsync({ type: 'nodebuffer' })],
    ['csv', 'parseCsv', '\ufeffname;value\r\n"😀\r\nx";001\r\nlast;'],
    ['ts', 'parseCode', '\ufeff// 😀\r\n' + Array.from({ length: 241 }, (_, i) => `const x${i} = ${i}`).join('\r\n')],
    ['json', 'parseCode', '{"rows":[{"id":1},{"id":2}],"dup":"first","dup":"last"}'],
    ['xml', 'parseCode', '<r xmlns:x="urn:test"><x:a id="1">first</x:a><x:a id="2">last</x:a></r>'],
    [
      'yaml',
      'parseCode',
      'rows:\n  - id: 1\n  - id: 2\ndup: first\ndup: last\ncycle: &cycle [*cycle]\n9007199254740992: unsafe-first\n9007199254740993: unsafe-second\n9007199254740993: unsafe-repeat\n'
    ]
  ]
  const fixtures = await Promise.all(
    generated.map(async ([ext, task, data]) => {
      const bytes = typeof data === 'string' ? Buffer.from(data) : data,
        path = join(directory, 'source.' + ext)
      await writeFile(path, bytes)
      return {
        path,
        task,
        ext,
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
  const malformed = await Promise.all(
    [
      ['csv', 'parseCsv', 'a,b\n"unclosed'],
      ['json', 'parseCode', '{"bad":'],
      ['xml', 'parseCode', '<!DOCTYPE r [<!ENTITY e SYSTEM "file:///private">]><r>&e;</r>'],
      ['yaml', 'parseCode', 'a: [1,']
    ].map(async ([ext, task, text]) => {
      const path = join(directory, 'malformed.' + ext)
      await writeFile(path, text)
      return { ext, task, path }
    })
  )
  const app = await electron.launch({
    args: ['.', `--user-data-dir=${directory}`],
    env: { ...process.env, JIWEI_LANG: 'zh-CN', JIWEI_SKIP_ONBOARDING: '1', JIWEI_IMPORT_PROVIDERS_FROM: '' }
  })
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    const results = await app.evaluate(
      async ({ app, utilityProcess }, { inputs, malformed }) => {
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
            const native = await run(input.task, { path: input.path, ext: input.ext, nativeArtifact: true, sourceIRContext: input.context })
            const invalid = await run(input.task, {
              path: input.path,
              nativeArtifact: true,
              ext: input.ext,
              sourceIRContext: { ...input.context, authorized: true }
            })
            const badOption = await run(input.task, { path: input.path, nativeArtifact: 'v99' })
            const mismatch = await run(input.task, {
              path: input.path,
              nativeArtifact: true,
              ext: input.ext,
              sourceIRContext: { ...input.context, snapshotHash: '0'.repeat(64) }
            })
            if (input.task === 'parseCode') {
              const codeOptions = {
                path: input.path,
                ext: input.ext,
                nativeArtifact: true,
                codeStructure: true,
                sourceIRContext: input.context
              }
              const code = await run(input.task, codeOptions)
              if (!code.ok || !(code.result as NativeParseResult | undefined)?.semanticUnits?.length)
                throw new Error('Expected real native code semantic units: ' + code.error)
              for (const documentStructure of [true, false, 'invalid', null]) {
                const conflict = await run(input.task, { ...codeOptions, documentStructure })
                if (conflict.ok || conflict.error !== 'NATIVE_PROTOCOL_OPTIONS_INVALID')
                  throw new Error('Conflicting documentStructure was not rejected: ' + String(documentStructure))
              }
            }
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
          for (const input of malformed) {
            const result = await run(input.task, { path: input.path, ext: input.ext, nativeArtifact: true })
            if (result.ok || !result.error) throw new Error('Malformed native input did not reject: ' + input.ext)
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
      },
      { inputs: fixtures, malformed }
    )
    for (const [i, result] of results.entries()) {
      expect(result.nativeError).toBeUndefined()
      expect(result.legacyOk).toBe(true)
      expect(result.legacyIsArray).toBe(true)
      expect(result.legacyHasNative).toBe(false)
      expect(result.nativeOk).toBe(true)
      expect(result.version).toBe('native-input-v2')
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
    expect(imported.imported).toHaveLength(6)
    for (const source of imported.imported)
      await expect.poll(async () => (await page.evaluate((id) => window.jiwei.segments.list(id), source.id)).length).toBeGreaterThan(0)
    const texts = await page.evaluate(
      async (ids) => Promise.all(ids.map(async (id) => (await window.jiwei.segments.list(id)).map((s) => s.text).join('\n'))),
      imported.imported.map((s) => s.id)
    )
    expect(texts[0]).toContain('native sheet')
    expect(texts[1]).toContain('001')
    expect(texts[2]).toContain('const x240 = 240')
    for (const text of texts.slice(3)) expect(text).toContain('last')
    expect(results[0].ir!.nodes.find((n) => n.cell?.formula === '1+2')!.cell!.cachedValue).toBeNull()
    expect(results[1].ir!.nodes.filter((n) => n.cell).map((n) => n.cell!.cachedValue)).toEqual([
      'name',
      'value',
      '😀\r\nx',
      '001',
      'last',
      ''
    ])
    expect(results[2].ir!.nodes.filter((n) => n.kind === 'code')).toHaveLength(1)
    expect(results[2].ir!.nodes[0].text).toContain('const x240 = 240')
    for (const result of results.slice(3)) {
      expect(result.ir!.formatFamily).toBe('structured')
      expect(
        result.ir!.nodes.filter((n) => n.field && ['first', 'last'].includes(String(n.field.value))).map((n) => n.field!.value)
      ).toEqual(['first', 'last'])
    }
    expect(results[5].ir!.issues.map((i) => i.code)).toContain('ALIAS_CYCLE_UNRESOLVED')
    const unsafeValues = results[5].ir!.nodes.filter(
      (n) => n.field && ['unsafe-first', 'unsafe-second', 'unsafe-repeat'].includes(String(n.field.value))
    )
    expect(unsafeValues.map((n) => n.field)).toEqual([
      { path: ['$', 0, 4], value: 'unsafe-first' },
      { path: ['$', 0, 5], value: 'unsafe-second' },
      { path: ['$', 0, 6], value: 'unsafe-repeat' }
    ])
    expect(new Set(unsafeValues.map((n) => n.parentId)).size).toBe(3)
    for (const node of unsafeValues) {
      const codes = results[5].ir!.issues.filter((i) => i.spans.some((s) => s.unitId === node.id)).map((i) => i.code)
      expect(codes).toContain('FIELD_KEY_IDENTITY_UNKNOWN')
      expect(codes).not.toContain('DUPLICATE_FIELD_KEY')
    }
    expect(texts[5]).toContain('unsafe-repeat')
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
      if (test.info().status === test.info().expectedStatus) await rm(directory, { recursive: true, force: true })
      else await test.info().attach('preserved-fixture-directory', { body: directory, contentType: 'text/plain' })
    }
  }
})
