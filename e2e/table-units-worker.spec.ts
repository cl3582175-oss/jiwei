import { expect, test } from '@playwright/test'
import { isolatedElectron as electron } from './fixtures/isolateElectron'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import JSZip from 'jszip'
import { xlsxFixture } from '../src/main/services/parsers/__tests__/fixtures'
import type { NativeIRContext, NativeParseResult } from '../src/main/services/parsers/nativeDocument'

test('compiled table utility produces source-bound semantic units and rejects invalid options', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-table-units-worker-'))
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  const zip = await JSZip.loadAsync(await xlsxFixture())
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>mass (kg)</t></is></c></row><row r="2"><c r="A2"><v>0</v></c></row><row r="3"><c r="A3"><f>1/0</f></c></row></sheetData><tableParts><tablePart r:id="table"/></tableParts></worksheet>'
  )
  zip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    '<Relationships><Relationship Id="table" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>'
  )
  zip.file(
    'xl/tables/table1.xml',
    '<table id="1" name="Data" ref="A1:A3"><tableColumns count="1"><tableColumn id="1" name="mass (kg)"/></tableColumns></table>'
  )
  const workbook = await zip.file('xl/workbook.xml')!.async('string'),
    workbookRelationships = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
  zip.file('xl/workbook.xml', workbook.replace('</sheets>', '<sheet name="Merged body" sheetId="3" r:id="body"/></sheets>'))
  zip.file(
    'xl/_rels/workbook.xml.rels',
    workbookRelationships.replace('</Relationships>', '<Relationship Id="body" Target="worksheets/sheet3.xml"/></Relationships>')
  )
  zip.file(
    'xl/worksheets/sheet3.xml',
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>item</t></is></c><c r="B1" t="inlineStr"><is><t>length (m)</t></is></c><c r="C1" t="inlineStr"><is><t>mass (kg)</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>shared-key</t></is></c><c r="B2"><v>12</v></c></row><row r="3"><c r="B3"><v>7</v></c><c r="C3"><v>8</v></c></row></sheetData><mergeCells count="2"><mergeCell ref="A2:A3"/><mergeCell ref="B2:C2"/></mergeCells><tableParts count="1"><tablePart r:id="table"/></tableParts></worksheet>'
  )
  zip.file(
    'xl/worksheets/_rels/sheet3.xml.rels',
    '<Relationships><Relationship Id="table" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/body.xml"/></Relationships>'
  )
  zip.file(
    'xl/tables/body.xml',
    '<table id="2" ref="A1:C3"><tableColumns count="3"><tableColumn id="1" name="item"/><tableColumn id="2" name="length (m)"/><tableColumn id="3" name="mass (kg)"/></tableColumns></table>'
  )
  const inputs: { ext: 'xlsx' | 'csv'; task: 'parseXlsx' | 'parseCsv'; path: string; sourceHash: string; context: NativeIRContext }[] = []
  for (const [ext, task, data] of [
    ['xlsx', 'parseXlsx', await zip.generateAsync({ type: 'nodebuffer' })],
    [
      'csv',
      'parseCsv',
      Buffer.from('name,value\r\n' + Array.from({ length: 260 }, (_, index) => `"row-${index}\r\ncontinued",00${index}`).join('\r\n'))
    ]
  ] as const) {
    const path = join(directory, `source.${ext}`),
      sourceHash = hash(data)
    await writeFile(path, data)
    inputs.push({
      ext,
      task,
      path,
      sourceHash,
      context: {
        rootRef: { vaultId: 'table-test', entityType: 'source' as const, entityId: `source-${ext}` },
        snapshotHash: sourceHash,
        parserProfileId: uuidv7(),
        revisionId: uuidv7()
      }
    })
  }
  const app = await electron.launch({
    args: ['.', `--user-data-dir=${directory}`],
    env: { ...process.env, JIWEI_LANG: 'zh-CN', JIWEI_SKIP_ONBOARDING: '1', JIWEI_IMPORT_PROVIDERS_FROM: '' }
  })
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    const results = await app.evaluate(async ({ app, utilityProcess }, inputs) => {
      const worker = utilityProcess.fork(`${app.getAppPath()}/out/main/worker.js`)
      let sequence = 0
      const run = (task: string, payload: unknown): Promise<{ ok: boolean; result?: unknown; error?: string }> =>
        new Promise((resolve, reject) => {
          const id = String(++sequence)
          const timer = setTimeout(() => {
            worker.off('message', onMessage)
            reject(new Error('table-worker-timeout'))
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
          const options = { path: input.path, nativeArtifact: true, sourceIRContext: input.context }
          const semantic = await run(input.task, { ...options, tableStructure: true })
          const native = await run(input.task, options)
          const legacy = await run(input.task, { path: input.path })
          const missing = await run(input.task, { path: input.path, nativeArtifact: true, tableStructure: true })
          const mismatch = await run(input.task, {
            ...options,
            tableStructure: true,
            sourceIRContext: { ...input.context, snapshotHash: 'f'.repeat(64) }
          })
          const invalidContext = await run(input.task, {
            ...options,
            tableStructure: true,
            sourceIRContext: { ...input.context, authorized: true }
          })
          const invalid = []
          for (const value of [false, 'true', {}, 1]) invalid.push(await run(input.task, { ...options, tableStructure: value }))
          const unsupported = await run('parseCode', { ...options, ext: 'ts', tableStructure: true })
          const otherTasks = []
          for (const [task, payload] of [
            ['sleep', { ms: 0 }],
            ['parseICS', { body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR', range: { startAt: 0, endAt: 1 } }],
            ['renderPdfPage', { path: input.path, page: 1 }],
            ['import.convert', { text: '# local input', filename: 'input.md' }]
          ] as const)
            otherTasks.push(await run(task, { ...payload, tableStructure: true }))
          const normalSleep = await run('sleep', { ms: 0 })
          output.push({ semantic, native, legacy, missing, mismatch, invalidContext, invalid, unsupported, otherTasks, normalSleep })
        }
        return output
      } finally {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('table-worker-did-not-exit')), 5_000)
          worker.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
          worker.kill()
        })
      }
    }, inputs)
    for (const [index, result] of results.entries()) {
      expect(result.semantic.ok, result.semantic.error).toBe(true)
      const parsed = result.semantic.result as NativeParseResult
      expect(parsed.semanticUnits).toBeDefined()
      expect(parsed.sourceIR!.snapshotHash).toBe(inputs[index].sourceHash)
      expect(
        parsed.sourceIR!.nodes.every((node) => node.nativeRefs.every((span) => span.revisionId === inputs[index].context.revisionId))
      ).toBe(true)
      expect(parsed.sourceIR!.capabilities.parse.status).toBe('partial')
      expect(parsed.sourceIR!.contentInventory.expected.state).toBe('unknown')
      const records = parsed.semanticUnits!.filter((unit) => unit.kind === 'record')
      expect(records.length).toBe(index === 0 ? 6 : 260)
      if (index === 0) {
        expect(
          records.filter((unit) => unit.nativeRefs[0].location.kind === 'sheet' && unit.nativeRefs[0].location.sheetId === '1').length
        ).toBe(2)
        expect(
          records.filter((unit) => unit.nativeRefs[0].location.kind === 'sheet' && unit.nativeRefs[0].location.sheetId === '2').length
        ).toBe(2)
        const body = parsed.sourceIR!.nodes.filter(
          (node) => node.nativeRefs[0].location.kind === 'sheet' && node.nativeRefs[0].location.sheetId === '3'
        )
        const key = body.find((node) => node.cell?.address === 'A2')!,
          mergedValue = body.find((node) => node.cell?.address === 'B2')!
        expect(mergedValue.cell).toMatchObject({ cachedValue: 12, declaredUnit: null, mergeRange: 'B2:C2' })
        expect(
          parsed.sourceIR!.issues.some(
            (issue) => issue.code === 'TABLE_UNIT_CONFLICT' && issue.spans.some((span) => span.unitId === mergedValue.id)
          )
        ).toBe(true)
        const lateCell = body.find((node) => node.cell?.address === 'B3')!
        const later = records.find((unit) => unit.nativeRefs.some((span) => span.unitId === lateCell.id))!
        expect(later.relations).toContainEqual(
          expect.objectContaining({ type: 'requires_context', to: key.nativeRefs[0], validationState: 'verified' })
        )
        const zero = parsed.sourceIR!.nodes.find((node) => node.cell?.address === 'A2' && node.cell.cachedValue === 0)!
        expect(zero.cell!.declaredUnit).toBe('kg')
        const missing = parsed.sourceIR!.nodes.find((node) => node.cell?.formula === '1/0')!
        expect(missing.cell!.cachedValue).toBeNull()
        expect(parsed.sourceIR!.contentInventory.unavailable.spans.some((span) => span.unitId === missing.id)).toBe(true)
      } else {
        expect(parsed.sourceIR!.nodes.some((node) => node.cell?.cachedValue === 'row-259\r\ncontinued')).toBe(true)
        expect(parsed.sourceIR!.nodes.some((node) => node.cell?.cachedValue === '00259')).toBe(true)
        expect(records.flatMap((unit) => unit.relations).every((link) => link.validationState === 'suggested')).toBe(true)
      }
      expect(result.native.ok).toBe(true)
      expect((result.native.result as NativeParseResult).semanticUnits).toBeUndefined()
      expect(result.legacy.ok).toBe(true)
      expect(Array.isArray(result.legacy.result)).toBe(true)
      expect(result.missing).toMatchObject({ ok: false, error: 'NATIVE_TABLE_CONTEXT_REQUIRED' })
      expect(result.mismatch).toMatchObject({ ok: false, error: 'NATIVE_SOURCE_HASH_MISMATCH' })
      expect(result.invalidContext.ok).toBe(false)
      for (const invalid of [...result.invalid, result.unsupported, ...result.otherTasks])
        expect(invalid).toMatchObject({ ok: false, error: 'NATIVE_PROTOCOL_OPTIONS_INVALID' })
      expect(result.normalSleep).toMatchObject({ ok: true, result: { slept: 0 } })
      expect(hash(await readFile(inputs[index].path))).toBe(inputs[index].sourceHash)
    }
    await test.info().attach('table-worker-counts', {
      body: JSON.stringify(
        results.map((result) => {
          const parsed = result.semantic.result as NativeParseResult
          return {
            nodes: parsed.sourceIR!.nodes.length,
            records: parsed.semanticUnits!.filter((unit) => unit.kind === 'record').length,
            sourceHash: parsed.nativeArtifact.sourceHash,
            artifactHash: parsed.nativeArtifact.hash
          }
        })
      ),
      contentType: 'application/json'
    })
  } finally {
    await app.close()
    if (test.info().status === test.info().expectedStatus) await rm(directory, { recursive: true, force: true })
    else await test.info().attach('preserved-fixture-directory', { body: directory, contentType: 'text/plain' })
  }
})
