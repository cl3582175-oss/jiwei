import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { linkSync, mkdtempSync, mkdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import JSZip from 'jszip'
import type { GoldAtom } from '@shared/ragCore'
const env = vi.hoisted(() => ({ directory: '', connection: null as Database.Database | null }))
vi.mock('electron', () => ({
  app: { getPath: () => env.directory, getAppPath: () => process.cwd(), isPackaged: false, getLocale: () => 'en', on() {}, once() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  utilityProcess: {
    fork() {
      throw new Error('NO_WORKER_FOR_TEXT')
    }
  },
  net: {
    fetch() {
      throw new Error('NO_JUDGE_NETWORK')
    }
  }
}))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => drizzle(env.connection!),
  assetsDir: () => join(env.directory, 'assets')
}))
vi.mock('../../../events', () => ({ emit() {}, onMainEvent: () => () => {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../jobs', () => ({
  runInWorker: async (task: string, input: { path: string; nativeArtifact: true }) => {
    if (task === 'parseDocx') {
      const { parseDocx } = await import('../../../../worker/docx')
      return parseDocx(input.path, { nativeArtifact: true })
    }
    if (task !== 'parseXlsx') throw new Error('NO_UNEXPECTED_REFERENCE_WORKER')
    const { parseXlsx } = await import('../../parsers/xlsx')
    return parseXlsx(input.path, { nativeArtifact: true })
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'
import { readIndependentJudgeReferences } from '../judgeReferences'
import { captureOriginal, originalRetentionBinding, assertOriginalRetentionBinding } from '../sourceInput'
import { saveIndependentMediaReference } from '../independentMediaReferences'
import { xlsxFixture } from '../../parsers/__tests__/fixtures'
import { prepareIndependentJudgeInput } from '../judgeInput'
import { readJudgeTableContext } from '../judgeTableContext'
import { parseXlsx } from '../../parsers/xlsx'
import { parseDocx } from '../../../../worker/docx'
import { readNativeArtifact } from '../../parsers/nativeDocument'
import { textTokenUpperBound } from '../../../lib/sourceContext'
const vaultId = 'judge-reference-vault',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  text = '😀 Original pressure is 12 kPa.\n',
  original = Buffer.from(text),
  originalHash = payloadHash(original)
let atom: GoldAtom, file: string
beforeEach(() => {
  env.directory = mkdtempSync(join(tmpdir(), 'jiwei-judge-original-'))
  const db = (env.connection = openKnowledgeConnection(join(env.directory, 'jiwei.db')))
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(env.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: env.directory, vaults: [{ id: vaultId, name: 'Engineering original', path: env.directory }] })
  )
  file = storedAssetPath(join(env.directory, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Original','file',?,'library',0,1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('candidate','original',0,'paragraph','{}','CANDIDATE FALSE PRESSURE 99 kPa.',?,1,1)"
  ).run(payloadHash('candidate'))
  atom = {
    id: uuidv7(),
    datasetSourceKey: 'pressure',
    rootRef: root,
    originalHash,
    nativeSpans: [{ rootRef: root, originalHash, location: { kind: 'text', start: 2, end: [...text].length - 1, precision: 'exact' } }],
    fact: 'Pressure is 12 kPa.',
    fieldAssertions: [{ field: 'pressure', expected: 12, unit: 'kPa' }],
    requiredContext: [],
    equivalencePolicy: { version: 'exact-v1', acceptedExpressions: [] },
    humanOrigin: { authorRef: 'engineering-human-label', confirmedAt: 1, basis: 'Original span checked for this test' }
  }
})
afterEach(() => {
  env.connection?.close()
  env.connection = null
  rmSync(env.directory, { recursive: true, force: true })
})
it('reads verified original bytes and codepoint spans independently of false candidate extraction', async () => {
  const result = await readIndependentJudgeReferences({ connection: env.connection!, vaultId }, [atom], [], new AbortController().signal)
  expect(result.references[0]).toMatchObject({ text, sourceId: 'pressure', coverage: 'full_body', referenceSha256: originalHash })
  expect(result.gold[0].quote).toBe('Original pressure is 12 kPa.')
  expect(JSON.stringify(result.references)).not.toContain('99 kPa')
  env.connection!.prepare("UPDATE source_segments SET text='Different candidate' WHERE id='candidate'").run()
  expect(() => result.assertCurrent()).not.toThrow()
  writeFileSync(file, 'changed actual original')
  expect(() => result.assertCurrent()).toThrow()
})
it('rejects wrong original identity and unverifiable native spans before any model call', async () => {
  const opened = { connection: env.connection!, vaultId },
    signal = new AbortController().signal
  await expect(readIndependentJudgeReferences(opened, [{ ...atom, originalHash: 'f'.repeat(64) }], [], signal)).rejects.toThrow()
  await expect(
    readIndependentJudgeReferences(
      opened,
      [{ ...atom, nativeSpans: [{ rootRef: root, originalHash, location: { kind: 'text', start: 0, end: 100000, precision: 'exact' } }] }],
      [],
      signal
    )
  ).rejects.toThrow('EVALUATION_JUDGE_REFERENCE_ANCHOR_UNAVAILABLE')
})
it('revocation invalidates a previously prepared independent reference receipt', async () => {
  const result = await readIndependentJudgeReferences({ connection: env.connection!, vaultId }, [atom], [], new AbortController().signal)
  env.connection!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  expect(() => result.assertCurrent()).toThrow()
})
it('revalidates a persistent original descriptor through its actual input owner without copying bytes', async () => {
  const opened = { connection: env.connection!, vaultId },
    receipt = await captureOriginal(opened, root),
    binding = originalRetentionBinding(opened, receipt.proof)
  expect(binding.proof.snapshotHash).toBe(originalHash)
  expect(typeof binding.assetIdentity).toBe('string')
  expect(JSON.stringify(binding)).not.toContain(text)
  expect(() => assertOriginalRetentionBinding(opened, binding)).not.toThrow()
  env.connection!.prepare("UPDATE source_segments SET text='changed candidate only' WHERE id='candidate'").run()
  expect(() => assertOriginalRetentionBinding(opened, binding)).not.toThrow()
  writeFileSync(file, 'changed original bytes')
  expect(() => assertOriginalRetentionBinding(opened, binding)).toThrow()
  writeFileSync(file, original)
  expect(() => assertOriginalRetentionBinding(opened, binding)).toThrow()
})

it('retains file-backed scoring evidence through backup links and rejects a change with the same size and mtime', async () => {
  const opened = { connection: env.connection!, vaultId },
    snapshot = join(env.directory, 'snapshot.txt'),
    stamp = 1_700_000_000
  utimesSync(file, stamp, stamp)
  const receipt = await captureOriginal(opened, root),
    binding = originalRetentionBinding(opened, receipt.proof),
    originalStat = statSync(file, { bigint: true })

  linkSync(file, snapshot)
  expect(statSync(file, { bigint: true }).ctimeNs).not.toBe(originalStat.ctimeNs)
  expect(() => assertOriginalRetentionBinding(opened, binding)).not.toThrow()
  unlinkSync(snapshot)
  expect(() => assertOriginalRetentionBinding(opened, binding)).not.toThrow()

  writeFileSync(file, Buffer.alloc(original.length, 0x20))
  utimesSync(file, stamp, stamp)
  expect(statSync(file, { bigint: true })).toMatchObject({ ino: originalStat.ino, size: originalStat.size, mtimeNs: originalStat.mtimeNs })
  expect(() => assertOriginalRetentionBinding(opened, binding)).toThrow()
})

function humanAudioFixture() {
  const dataBytes = 93787 * 2,
    bytes = Buffer.alloc(44 + dataBytes)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16000, 24)
  bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(dataBytes, 40)
  const hash = payloadHash(bytes),
    path = storedAssetPath(join(env.directory, 'assets'), hash, 'wav')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
  env.connection!.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(hash, 'wav', 'audio/wav', bytes.length)
  env.connection!.prepare("UPDATE sources SET asset_id=? WHERE id='original'").run(hash)
  const audioAtom: GoldAtom = {
    ...atom,
    originalHash: hash,
    nativeSpans: [{ rootRef: root, originalHash: hash, location: { kind: 'media', startMs: 0, endMs: 5800, precision: 'source' } }]
  }
  return { hash, audioAtom, opened: { connection: env.connection!, vaultId }, signal: new AbortController().signal }
}
it('reads a full-source independent human WAV reference for a contained anchor without inventing temporal word alignment', async () => {
  const { hash, audioAtom, opened, signal } = humanAudioFixture(),
    transcript = 'Human listened independently. Pressure is 12 kPa.',
    receipt = await saveIndependentMediaReference(opened, 'actual-main-human', {
      ref: root,
      referenceId: uuidv7(),
      originalHash: hash,
      range: { startMs: 0, endMs: 5861.6875 },
      coverage: 'full_source',
      transcript,
      basis: 'Controlled independent human full-source listening fixture.',
      confirmedIndependentListening: true
    })
  const result = await readIndependentJudgeReferences(opened, [audioAtom], [], signal)
  expect(result.references[0]).toMatchObject({ sourceId: 'pressure', referenceSha256: receipt.referenceHash })
  expect(JSON.parse(result.references[0].text)).toMatchObject({
    schemaVersion: 'independent-human-media-reference-v1',
    originalHash: hash,
    transcript,
    range: { startMs: 0, endMs: 5861.6875 },
    coverage: 'full_source',
    transcriptHash: payloadHash(transcript),
    referenceHash: receipt.referenceHash,
    humanOrigin: { authorRef: 'actual-main-human' }
  })
  expect(JSON.parse(result.gold[0].quote)).toEqual({
    coverage: 'full_source_context_for_contained_anchor',
    requestedRange: { startMs: 0, endMs: 5800 },
    referenceRange: { startMs: 0, endMs: 5861.6875 },
    temporalWordAlignment: 'unavailable',
    transcript
  })
  expect(JSON.stringify(result)).not.toContain('CANDIDATE FALSE')
  expect(() => result.assertCurrent()).not.toThrow()
  env.connection!.prepare('DELETE FROM derived_payloads WHERE content_hash=?').run(receipt.referenceHash)
  expect(() => result.assertCurrent()).toThrow()
  await expect(readIndependentJudgeReferences(opened, [audioAtom], [], signal)).rejects.toThrow('INDEPENDENT_MEDIA_REFERENCE_UNAVAILABLE')
})
it('leaves WAV anchors unavailable without an independent reference and rejects uncovered or visual anchors', async () => {
  const { hash, audioAtom, opened, signal } = humanAudioFixture()
  await expect(readIndependentJudgeReferences(opened, [audioAtom], [], signal)).rejects.toThrow('INDEPENDENT_MEDIA_REFERENCE_UNAVAILABLE')
  await saveIndependentMediaReference(opened, 'actual-main-human', {
    ref: root,
    referenceId: uuidv7(),
    originalHash: hash,
    range: { startMs: 0, endMs: 5861.6875 },
    coverage: 'full_source',
    transcript: 'Independent human full source.',
    basis: 'Controlled test declaration.',
    confirmedIndependentListening: true
  })
  for (const location of [
    { kind: 'media' as const, startMs: 0, endMs: 6000, precision: 'source' as const },
    {
      kind: 'media' as const,
      startMs: 0,
      endMs: 5800,
      precision: 'source' as const,
      region: { x: 0, y: 0, width: 1, height: 1, coordinateSystem: 'normalized' as const }
    }
  ])
    await expect(
      readIndependentJudgeReferences(opened, [{ ...audioAtom, nativeSpans: [{ rootRef: root, originalHash: hash, location }] }], [], signal)
    ).rejects.toThrow('EVALUATION_JUDGE_REFERENCE_ANCHOR_UNAVAILABLE')
})

async function tableFixture(declared = true, declaredLabel = 'Quantity (kg)', size = { headerSuffix: '', extraRows: 0 }) {
  const zip = await JSZip.loadAsync(await xlsxFixture())
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData>' +
      `<row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Quantity (kg)${size.headerSuffix}</t></is></c></row>` +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>Original item</t></is></c><c r="B3"><v>12</v></c><c r="C3"><f>B3*2</f></c></row>' +
      Array.from(
        { length: size.extraRows },
        (_, i) => `<row r="${i + 4}"><c r="A${i + 4}" t="inlineStr"><is><t>Other item</t></is></c><c r="B${i + 4}"><v>1</v></c></row>`
      ).join('') +
      '</sheetData>' +
      (declared ? '<tableParts count="1"><tablePart r:id="table"/></tableParts>' : '') +
      '</worksheet>'
  )
  zip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    '<Relationships><Relationship Id="table" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>'
  )
  zip.file(
    'xl/tables/table1.xml',
    `<table id="1" name="Measures" ref="A1:B${3 + size.extraRows}" headerRowCount="1"><tableColumns count="2"><tableColumn id="1" name="Item"/><tableColumn id="2" name="${declaredLabel}"/></tableColumns></table>`
  )
  const bytes = await zip.generateAsync({ type: 'nodebuffer' }),
    hash = payloadHash(bytes),
    path = storedAssetPath(join(env.directory, 'assets'), hash, 'xlsx')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
  env
    .connection!.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)')
    .run(hash, 'xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes.length)
  env.connection!.prepare("UPDATE sources SET asset_id=? WHERE id='original'").run(hash)
  const tableAtom: GoldAtom = {
    ...atom,
    originalHash: hash,
    datasetSourceKey: 'measures',
    fact: 'B3 stores 12.',
    fieldAssertions: [{ field: 'cachedValue', expected: 12, unit: null }],
    nativeSpans: [{ rootRef: root, originalHash: hash, location: { kind: 'sheet', sheetId: '1', region: 'B3', precision: 'unit' } }]
  }
  return { hash, path, bytes, tableAtom }
}
it('supplies independent verified table header context while retaining raw null cell metadata and stable serialized judge input', async () => {
  const { hash, tableAtom } = await tableFixture(),
    opened = { connection: env.connection!, vaultId },
    signal = new AbortController().signal,
    citations = [
      {
        n: 11,
        parentType: 'source',
        parentId: root.entityId,
        title: 'Table',
        snippet: 'POISONED candidate preview',
        locator: 'Measures!B3'
      }
    ]
  const first = await readIndependentJudgeReferences(opened, [tableAtom], citations, signal),
    second = await readIndependentJudgeReferences(opened, [tableAtom], citations, signal)
  const native = JSON.parse(first.references[0].text)
  expect(native.nodes.find((node: { cell?: { address: string } }) => node.cell?.address === 'B3').cell.declaredUnit).toBeNull()
  expect(native.tableContext).toMatchObject({
    contract: 'independent-table-context-v1',
    state: 'available',
    originalHash: hash,
    cells: expect.arrayContaining([
      expect.objectContaining({ rawDeclaredUnit: null, unitContext: { state: 'known', value: 'kg', basis: 'verified_header_context' } })
    ])
  })
  expect(JSON.stringify(native.tableContext)).toContain('Quantity (kg)')
  expect(JSON.stringify(native.tableContext)).not.toContain('CANDIDATE FALSE')
  expect(first.references).toEqual(second.references)
  const input = (references: typeof first.references) =>
    prepareIndependentJudgeInput({
      caseId: 'case',
      question: 'B3?',
      previousQuestion: null,
      answer: '12 kg [11].',
      expectedAnswer: '12',
      gold: first.gold,
      rubric: { version: 'unchanged', criteria: [] },
      citations,
      references,
      bindings: first.bindings
    })
  expect(input(first.references).inputHash).toBe(input(second.references).inputHash)
})
it('keeps inferred table header units unknown instead of reading null as absence or promoting candidate units', async () => {
  const { tableAtom } = await tableFixture(false)
  const result = await readIndependentJudgeReferences(
    { connection: env.connection!, vaultId },
    [tableAtom],
    [],
    new AbortController().signal
  )
  const native = JSON.parse(result.references[0].text)
  expect(native.tableContext).toMatchObject({
    state: 'available',
    cells: expect.arrayContaining([
      expect.objectContaining({
        rawDeclaredUnit: null,
        unitContext: { state: 'unknown', value: null, reasonCode: 'NO_VERIFIED_UNIT_CONTEXT' }
      })
    ])
  })
})

it('discards all random transport identities while retaining same-SHA native header locations and relation validation', async () => {
  const { hash, path, bytes, tableAtom } = await tableFixture(),
    parsed = await parseXlsx(path, { nativeArtifact: true }),
    firstTransport = { rootRef: root, snapshotHash: hash, parserProfileId: uuidv7(), revisionId: uuidv7() },
    secondTransport = { ...firstTransport, parserProfileId: uuidv7(), revisionId: uuidv7() },
    first = readJudgeTableContext(parsed.nativeArtifact, firstTransport),
    second = readJudgeTableContext(parsed.nativeArtifact, secondTransport),
    serialized = JSON.stringify(first)
  expect(serialized).toBe(JSON.stringify(second))
  for (const id of [firstTransport.parserProfileId, firstTransport.revisionId, secondTransport.parserProfileId, secondTransport.revisionId])
    expect(serialized).not.toContain(id)
  if (first.state !== 'available') throw new Error('Expected independently derived table context')
  const b3 = first.cells.find((cell) => cell.anchor.location.kind === 'sheet' && cell.anchor.location.region === 'B3')!
  expect(b3.contextGroups.length).toBeGreaterThan(0)
  expect(b3.contextGroups.flatMap((index) => first.groups[index].relations)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        validationState: 'verified',
        targetText: 'Quantity (kg)',
        to: expect.objectContaining({ location: expect.objectContaining({ region: 'B1' }) })
      })
    ])
  )
  expect(first.groups.flatMap((group) => group.relations)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'requires_header',
        basis: 'parser',
        validationState: 'verified',
        targetText: 'Quantity (kg)',
        to: { rootRef: root, originalHash: hash, location: expect.objectContaining({ kind: 'sheet', sheetId: '1', region: 'B1' }) }
      })
    ])
  )
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      expect(['revisionId', 'parserProfileId', 'unitId']).not.toContain(key)
      if (key === 'originalHash') expect(child).toBe(hash)
      if (key === 'rootRef') expect(child).toEqual(root)
      walk(child)
    }
  }
  walk(first)
  const citations = [{ n: 11, parentType: 'source', parentId: root.entityId, title: 'Table', snippet: 'Preview', locator: 'Measures!B3' }],
    read = await readIndependentJudgeReferences(
      { connection: env.connection!, vaultId },
      [tableAtom],
      citations,
      new AbortController().signal
    ),
    common = {
      caseId: uuidv7(),
      question: 'B3?',
      previousQuestion: null,
      answer: '12 kg [11].',
      expectedAnswer: '12',
      gold: read.gold,
      rubric: { version: 'unchanged', criteria: [] },
      citations,
      bindings: read.bindings
    },
    prepare = (tableContext: ReturnType<typeof readJudgeTableContext>) =>
      prepareIndependentJudgeInput({
        ...common,
        references: [{ ...read.references[0], text: JSON.stringify({ ...JSON.parse(read.references[0].text), tableContext }) }]
      }),
    firstInput = prepare(first),
    secondInput = prepare(second)
  expect(firstInput.user).toBe(secondInput.user)
  expect(firstInput.inputHash).toBe(secondInput.inputHash)
  expect(payloadHash(bytes)).toBe(hash)
  expect(() => readJudgeTableContext(parsed.nativeArtifact, { ...firstTransport, snapshotHash: 'f'.repeat(64) })).toThrow(
    'NATIVE_SOURCE_HASH_MISMATCH'
  )
})

it('keeps conflicting independently declared header units unknown without altering raw cells or evaluating formulas', async () => {
  const { tableAtom } = await tableFixture(true, 'Quantity (g)'),
    result = await readIndependentJudgeReferences({ connection: env.connection!, vaultId }, [tableAtom], [], new AbortController().signal),
    native = JSON.parse(result.references[0].text)
  expect(
    native.tableContext.cells.find((cell: { anchor: { location: { region: string } } }) => cell.anchor.location.region === 'B3').unitContext
  ).toEqual({ state: 'unknown', value: null, reasonCode: 'NO_VERIFIED_UNIT_CONTEXT' })
  expect(native.tableContext.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'TABLE_UNIT_CONFLICT' })]))
  expect(native.nodes.find((node: { cell?: { address: string } }) => node.cell?.address === 'B3').cell).toMatchObject({
    formula: null,
    cachedValue: 12,
    declaredUnit: null
  })
  expect(native.nodes.find((node: { cell?: { address: string } }) => node.cell?.address === 'C3').cell).toMatchObject({
    formula: 'B3*2',
    cachedValue: null,
    cacheState: 'missing'
  })
})

it('bounds repeated independent header context without dropping the available raw original cell', async () => {
  const { tableAtom } = await tableFixture(true, 'Quantity (kg)', { headerSuffix: 'x'.repeat(600_000), extraRows: 20 }),
    result = await readIndependentJudgeReferences({ connection: env.connection!, vaultId }, [tableAtom], [], new AbortController().signal),
    native = JSON.parse(result.references[0].text)
  expect(native.tableContext).toMatchObject({ state: 'unavailable', reasonCode: 'TABLE_CONTEXT_RESOURCE_LIMIT' })
  expect(result.gold[0].quote).toBe('12')
  expect(native.nodes.find((node: { cell?: { address: string } }) => node.cell?.address === 'B3').cell).toMatchObject({
    cachedValue: 12,
    declaredUnit: null
  })
})

it('fits a long Word original while preserving every native field, warning and gold quotation', async () => {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
  )
  zip.file(
    '_rels/.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
  )
  const paragraphs = Array.from({ length: 4200 }, (_, index) => '<w:p><w:r><w:t>样本记录 ' + index + ' 😀</w:t></w:r></w:p>').join('')
  const lateText = 'Pressure is 12 kPa.'
  zip.file(
    'word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      paragraphs +
      '<w:p><w:r><w:drawing/></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>' +
      lateText +
      '</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>'
  )
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  const hash = payloadHash(bytes)
  const document = storedAssetPath(join(env.directory, 'assets'), hash, 'docx')
  mkdirSync(dirname(document), { recursive: true })
  writeFileSync(document, bytes)
  env
    .connection!.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)')
    .run(hash, 'docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes.length)
  env.connection!.prepare("UPDATE sources SET asset_id=? WHERE id='original'").run(hash)
  const { nativeArtifact } = await parseDocx(document, { nativeArtifact: true })
  const location = readNativeArtifact(nativeArtifact).nodes.find((node) => node.text === lateText)!.location
  if (location.kind !== 'field') throw new Error('WORD_FIELD_REQUIRED')
  const wordAtom: GoldAtom = {
    ...atom,
    originalHash: hash,
    nativeSpans: [{ rootRef: root, originalHash: hash, location }]
  }
  const opened = { connection: env.connection!, vaultId }
  const signal = new AbortController().signal
  const legacy = await readIndependentJudgeReferences(opened, [wordAtom], [], signal)
  const previous = await readIndependentJudgeReferences(opened, [wordAtom], [], signal, 'docx-field-rows-v1')
  const compact = await readIndependentJudgeReferences(opened, [wordAtom], [], signal, 'docx-field-rows-v2')
  const wireCost = (value: typeof legacy) => textTokenUpperBound(JSON.stringify({ references: value.references }))
  expect(wireCost(legacy)).toBeGreaterThan(1_000_000)
  expect(wireCost(previous)).toBeGreaterThan(1_000_000)
  expect(wireCost(compact)).toBeLessThan(900_000)
  const original = JSON.parse(legacy.references[0].text)
  const { layout, nodeColumns, nodes, pathNames, ...metadata } = JSON.parse(compact.references[0].text)
  expect(layout).toBe('docx-field-rows-v2')
  expect(pathNames).toContain('word/document.xml')
  expect(nodeColumns).toEqual(['key', 'text', 'location', 'locations', 'issues', 'unavailable', 'cell', 'field'])
  const restored = nodes.map(
    ([key, text, location, locations, issues, unavailable, cell, field]: [
      string | null,
      string | null,
      (string | number)[] | object,
      unknown,
      string[],
      boolean | null,
      unknown,
      unknown
    ]) => {
      const path = Array.isArray(location)
        ? location.map((value) => (typeof value === 'number' && value < 0 ? pathNames[-value - 1] : value))
        : null
      return {
        key: key ?? (path ? path[0] + '#' + JSON.stringify(path.slice(1)) : null),
        text,
        location: path
          ? { kind: 'field', fieldPath: path, start: 0, end: [...(text ?? '')].length, precision: 'unit', validationStatus: 'verified' }
          : location,
        ...(locations === null ? {} : { locations }),
        issues,
        ...(unavailable === null ? {} : { unavailable }),
        ...(cell === null ? {} : { cell }),
        ...(field === null ? {} : { field })
      }
    }
  )
  expect({ ...metadata, nodes: restored }).toEqual(original)
  expect(restored.some((node: { issues: string[] }) => node.issues.length > 0)).toBe(true)
  expect(compact.gold).toEqual(legacy.gold)
  expect(compact.gold[0].quote).toBe(lateText)
  expect(compact.references[0]).toMatchObject({ referenceSha256: nativeArtifact.hash, coverage: 'excerpt' })
  env.connection!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  expect(() => compact.assertCurrent()).toThrow()
})
