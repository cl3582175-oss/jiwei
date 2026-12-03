import { expect, it } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { v7 as uuidv7 } from 'uuid'
import JSZip from 'jszip'
import { xlsxFixture } from '../../parsers/__tests__/fixtures'
import { parseXlsx } from '../../parsers/xlsx'
import { parseCsv } from '../../parsers/csv'
import { readNativeOriginalTable } from '../nativeOriginalTable'
import { payloadHash } from '../../../db/derivedPayloads'

it('reads the original OOXML facts rather than human-corrected IR values and rejects a changed artifact', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-native-original-table-'))
  try {
    const bytes = await xlsxFixture(),
      path = join(directory, 'original.xlsx'),
      revisionId = uuidv7()
    await writeFile(path, bytes)
    const parsed = await parseXlsx(path, {
        nativeArtifact: true,
        tableStructure: true,
        sourceIRContext: {
          rootRef: { vaultId: 'original-table', entityType: 'source', entityId: 'source' },
          snapshotHash: payloadHash(bytes),
          parserProfileId: uuidv7(),
          revisionId
        }
      }),
      ir = parsed.sourceIR!,
      formula = ir.nodes.find((node) => node.cell?.address === 'D2')!,
      originalCell = structuredClone(formula.cell)
    formula.cell!.cachedValue = 99
    formula.cell!.formula = 'HUMAN_IR_VALUE_MUST_NOT_REPLACE_ORIGINAL'
    formula.text = '99'
    const artifact = Buffer.from(parsed.nativeArtifact.bytes),
      table = readNativeOriginalTable(ir, artifact, revisionId)!,
      cell = table.cells.find((cell) => cell.boundUnitId === formula.id)!
    expect(cell.value).toEqual(originalCell)
    expect(cell.value).toMatchObject({ cachedValue: 2, formula: 'B2*2' })
    expect(table.cells.some((cell) => cell.value.cachedValue === false)).toBe(true)
    expect(table.cells.some((cell) => cell.text === '现场生成')).toBe(true)
    const changed = Buffer.from(artifact)
    changed[changed.length - 1] ^= 1
    expect(() => readNativeOriginalTable(ir, changed, revisionId)).toThrow('ARTIFACT_HASH_MISMATCH')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('preserves absent formula caches and cells with unverified addresses instead of filling or dropping them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-original-table-unlocated-'))
  try {
    const zip = await JSZip.loadAsync(await xlsxFixture()),
      part = 'xl/worksheets/sheet1.xml',
      xml = await zip.file(part)!.async('string')
    zip.file(
      part,
      xml.replace(
        '</sheetData>',
        '<row r="8"><c r="D8"><f>1/0</f></c><c r="invalid" t="inlineStr"><is><t>UNLOCATED_ORIGINAL</t></is></c></row></sheetData>'
      )
    )
    const bytes = await zip.generateAsync({ type: 'nodebuffer' }),
      path = join(directory, 'original.xlsx'),
      revisionId = uuidv7()
    await writeFile(path, bytes)
    const parsed = await parseXlsx(path, {
        nativeArtifact: true,
        sourceIRContext: {
          rootRef: { vaultId: 'original-table', entityType: 'source', entityId: 'source' },
          snapshotHash: payloadHash(bytes),
          parserProfileId: uuidv7(),
          revisionId
        }
      }),
      table = readNativeOriginalTable(parsed.sourceIR!, Buffer.from(parsed.nativeArtifact.bytes), revisionId)!
    expect(table.cells.find((cell) => cell.value.address === 'D8')).toMatchObject({
      text: null,
      value: { formula: '1/0', cachedValue: null }
    })
    expect(table.unlocatedCells).toContainEqual(
      expect.objectContaining({ text: 'UNLOCATED_ORIGINAL', value: expect.objectContaining({ address: 'invalid' }) })
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('retains original CSV records, source encoding, separator and literal text after human cell correction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-original-csv-'))
  try {
    const text = 'name;value\r\n"甲😀\r\n乙";001\r\n',
      bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
      path = join(directory, 'original.csv'),
      revisionId = uuidv7()
    await writeFile(path, bytes)
    const parsed = await parseCsv(path, 'original.csv', {
        nativeArtifact: true,
        sourceIRContext: {
          rootRef: { vaultId: 'original-table', entityType: 'source', entityId: 'source' },
          snapshotHash: payloadHash(bytes),
          parserProfileId: uuidv7(),
          revisionId
        }
      }),
      ir = parsed.sourceIR!,
      cell = ir.nodes.find((node) => node.cell?.address === 'B2')!
    cell.cell!.cachedValue = 'HUMAN_VALUE'
    const table = readNativeOriginalTable(ir, Buffer.from(parsed.nativeArtifact.bytes), revisionId)
    expect(table).toMatchObject({
      format: 'csv',
      csv: {
        encoding: 'utf-16le',
        encodingBasis: 'UTF16_BOM',
        delimiter: ';',
        encodingAmbiguity: false,
        delimiterAmbiguity: false,
        originalText: text
      }
    })
    expect(table!.cells.find((original) => original.boundUnitId === cell.id)?.value.cachedValue).toBe('001')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
