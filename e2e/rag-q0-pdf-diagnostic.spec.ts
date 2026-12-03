import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { readQ0Dataset } from './fixtures/ragQ0'

test.skip(!process.env.JIWEI_Q0_DATASET || !process.env.JIWEI_Q0_COMPONENT_SOURCE, 'Explicit frozen PDF/component test')
test('complete frozen PDF remains within the actual bounded parser pipeline', async () => {
  test.setTimeout(1_200_000)
  const frozen = readQ0Dataset(resolve(process.env.JIWEI_Q0_DATASET!)),
    selectedId = process.env.JIWEI_Q0_PDF_SOURCE_ID,
    selection = frozen.payload.sources.filter(
      (entry) => extname(entry.filename).toLowerCase() === '.pdf' && (!selectedId || entry.id === selectedId)
    )
  if (selection.length !== 1) throw new Error('Specify one frozen PDF using JIWEI_Q0_PDF_SOURCE_ID')
  const [source] = selection
  expect(createHash('sha256').update(readFileSync(source.path)).digest('hex')).toBe(source.sha256)
  const directory = mkdtempSync(join(tmpdir(), 'rag-q0-pdf-diagnostic-')),
    app = await launchRagApp(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: {
          ...settings.ai,
          embedding: { mode: 'cloud', providerId: null, model: null },
          recognition: { ...settings.ai.recognition, auto: false, mode: 'off', providerId: null, model: null, figures: false }
        }
      })
    })
    const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), source.path)
    expect(imported.imported).toHaveLength(1)
    await expect
      .poll(
        async () =>
          !(await page.evaluate(() => window.jiwei.jobs.list())).some(
            (j) => j.key?.endsWith(imported.imported[0].id) && ['queued', 'running'].includes(j.status)
          ),
        { timeout: 120_000 }
      )
      .toBe(true)
    const helper = join(directory, 'q0-pdf-owner.cjs'),
      outputRoot = resolve(process.env.JIWEI_Q0_OUTPUT_ROOT!)
    mkdirSync(outputRoot, { recursive: true })
    const output = join(outputRoot, `pdf-diagnostic-${Date.now()}.json`)
    await build({
      entryPoints: ['e2e/fixtures/ragQ0PdfDiagnostic.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': resolve('src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
    })
    const measured = await app.evaluate(
      async (_electron, p) =>
        process
          .getBuiltinModule('module')
          .createRequire(p.helper)(p.helper)
          .measureFrozenPdf(p.sourceId, p.sourceHash, p.componentSource, p.output),
      {
        helper,
        sourceId: imported.imported[0].id,
        sourceHash: source.sha256,
        componentSource: resolve(process.env.JIWEI_Q0_COMPONENT_SOURCE!),
        output
      }
    )
    console.log(JSON.stringify({ output, datasetHash: frozen.datasetHash, measured }))
    expect(measured.status).toBe('success')
  } finally {
    await app.close()
  }
})
