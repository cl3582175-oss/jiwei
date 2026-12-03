import { afterEach, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { v7 as uuidv7 } from 'uuid'
import { parseXlsx } from '../xlsx'
import { parseCsv } from '../csv'
import { nativeHash } from '../nativeDocument'
import { xlsxFixture } from './fixtures'

const directories: string[] = []
async function input(ext: string, bytes: Uint8Array | string) {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-table-units-'))
  directories.push(directory)
  const data = typeof bytes === 'string' ? Buffer.from(bytes) : bytes
  const path = join(directory, 'table.' + ext)
  await writeFile(path, data)
  return {
    path,
    data,
    options: {
      nativeArtifact: true as const,
      tableStructure: true as const,
      sourceIRContext: {
        rootRef: { vaultId: 'table-test', entityType: 'source' as const, entityId: 'table-source' },
        snapshotHash: nativeHash(data),
        parserProfileId: uuidv7(),
        revisionId: uuidv7()
      }
    }
  }
}
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function declaredWorkbook(ref = 'A1:C4', headerRows = '2') {
  const zip = await JSZip.loadAsync(await xlsxFixture())
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>产品</t></is></c><c r="B1" t="inlineStr"><is><t>质量（kg）</t></is></c></row>' +
      '<row r="2"><c r="B2" t="inlineStr"><is><t>净重</t></is></c><c r="C2" t="inlineStr"><is><t>毛重</t></is></c></row>' +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>泵</t></is></c><c r="B3"><v>0</v></c><c r="C3"><f>B3+1</f><v>1</v></c></row>' +
      '<row r="4"><c r="A4" t="inlineStr"><is><t>阀</t></is></c><c r="B4"><f>1/0</f></c><c r="C4" t="b"><v>0</v></c></row>' +
      '</sheetData><mergeCells><mergeCell ref="A1:A2"/><mergeCell ref="B1:C1"/></mergeCells><tableParts count="1"><tablePart r:id="table"/></tableParts></worksheet>'
  )
  zip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    '<Relationships><Relationship Id="table" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>'
  )
  zip.file(
    'xl/tables/table1.xml',
    `<table id="1" name="Measures" ref="${ref}" headerRowCount="${headerRows}"><tableColumns count="3"><tableColumn id="1" name="产品"/><tableColumn id="2" name="净重"/><tableColumn id="3" name="毛重"/></tableColumns></table>`
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}

it('builds declared records and multi-level merged headers without evaluating or filling formula caches', async () => {
  const file = await input('xlsx', await declaredWorkbook())
  const result = await parseXlsx(file.path, file.options)
  expect(result).toHaveProperty('semanticUnits')
  const ir = result.sourceIR!,
    units = result.semanticUnits!
  const cell = (address: string) =>
    ir.nodes.find(
      (node) =>
        node.cell?.address === address && node.nativeRefs[0].location.kind === 'sheet' && node.nativeRefs[0].location.sheetId === '1'
    )!
  const record = units.find((unit) => unit.kind === 'record' && unit.nativeRefs.some((span) => span.unitId === cell('B3').id))!
  const leaf = record.relations.find((link) => link.type === 'requires_header' && link.to.unitId === cell('B2').id)!
  expect(leaf).toMatchObject({ basis: 'parser', validationState: 'verified' })
  expect(units.find((unit) => unit.unitId === cell('B2').id)!.relations.some((link) => link.to.unitId === cell('B1').id)).toBe(true)
  expect(record.orderedSpans).toHaveLength(3)
  expect(cell('B3').cell).toMatchObject({ cachedValue: 0, declaredUnit: 'kg' })
  expect(cell('C4').cell?.cachedValue).toBe(false)
  expect(cell('B4').cell).toMatchObject({ formula: '1/0', cachedValue: null })
  expect(ir.contentInventory.unavailable.spans.some((span) => span.unitId === cell('B4').id)).toBe(true)
  expect(ir.capabilities.parse.status).toBe('partial')
  expect(nativeHash(await readFile(file.path))).toBe(nativeHash(file.data))
})

it('anchors record and header relationships to actual source IR nodes rather than a synthetic logical record identity', async () => {
  const file = await input('xlsx', await declaredWorkbook()),
    result = await parseXlsx(file.path, file.options),
    ids = new Set(result.sourceIR!.nodes.map((node) => node.id)),
    relations = result.semanticUnits!.flatMap((unit) => unit.relations)
  expect(relations.length).toBeGreaterThan(0)
  for (const edge of relations) {
    expect(ids.has(edge.from.unitId)).toBe(true)
    expect(ids.has(edge.to.unitId)).toBe(true)
  }
})

it('keeps a very wide CSV row as one whole logical record with its final field', async () => {
  const values = Array.from({ length: 300 }, (_, index) => 'value-' + index)
  const file = await input('csv', values.join(','))
  const result = await parseCsv(file.path, 'wide.csv', file.options)
  expect(result).toHaveProperty('semanticUnits')
  const records = result.semanticUnits!.filter((unit) => unit.kind === 'record')
  expect(records).toHaveLength(1)
  expect(records[0].orderedSpans).toHaveLength(300)
  expect(result.sourceIR!.nodes.find((node) => node.id === records[0].orderedSpans.at(-1)!.unitId)?.cell?.cachedValue).toBe('value-299')
})

it('preserves late records, quoted newlines and leading zeroes without certifying an inferred CSV header', async () => {
  const file = await input(
    'csv',
    '\ufeffname,value\r\n' + Array.from({ length: 260 }, (_, index) => `"row-${index}\r\ncontinued",00${index}`).join('\r\n')
  )
  const result = await parseCsv(file.path, 'late.csv', file.options)
  expect(result).toHaveProperty('semanticUnits')
  const ir = result.sourceIR!,
    records = result.semanticUnits!.filter((unit) => unit.kind === 'record')
  expect(records).toHaveLength(260)
  expect(ir.nodes.some((node) => node.cell?.cachedValue === 'row-259\r\ncontinued')).toBe(true)
  expect(ir.nodes.some((node) => node.cell?.cachedValue === '00259')).toBe(true)
  expect(
    records
      .flatMap((unit) => unit.relations)
      .filter((relation) => relation.type === 'requires_header')
      .every((relation) => relation.validationState === 'suggested')
  ).toBe(true)
  expect(ir.issues.some((issue) => issue.code === 'TABLE_HEADER_INFERRED')).toBe(true)
})

it('does not discard a data-like first CSV row as a supposed header', async () => {
  const file = await input('csv', '001,10\n002,20\n')
  const result = await parseCsv(file.path, 'data.csv', file.options)
  expect(result).toHaveProperty('semanticUnits')
  expect(result.semanticUnits!.filter((unit) => unit.kind === 'record')).toHaveLength(2)
  expect(result.sourceIR!.nodes.some((node) => node.cell?.cachedValue === '001')).toBe(true)
})

it('retains cells and an explicit error for a malformed table declaration', async () => {
  const file = await input('xlsx', await declaredWorkbook('C4:A1'))
  const result = await parseXlsx(file.path, file.options)
  expect(result).toHaveProperty('semanticUnits')
  expect(result.sourceIR!.nodes.some((node) => node.cell?.cachedValue === '阀')).toBe(true)
  expect(result.sourceIR!.issues.some((issue) => issue.code === 'TABLE_DECLARATION_INVALID' && issue.severity === 'error')).toBe(true)
  expect(result.sourceIR!.contentInventory.expected.state).toBe('unknown')
})

it('requires source-bound context for the semantic option instead of claiming an unbound result', async () => {
  const file = await input('csv', 'name,value\nfirst,1')
  await expect(parseCsv(file.path, 'input.csv', { nativeArtifact: true, tableStructure: true })).rejects.toThrow(
    'NATIVE_TABLE_CONTEXT_REQUIRED'
  )
  await expect(
    parseCsv(file.path, 'input.csv', {
      ...file.options,
      sourceIRContext: { ...file.options.sourceIRContext, snapshotHash: 'f'.repeat(64) }
    })
  ).rejects.toThrow('NATIVE_SOURCE_HASH_MISMATCH')
})

it('keeps headerless declared column names as real declaration fields without inventing header cells', async () => {
  const file = await input('xlsx', await declaredWorkbook('A3:C4', '0'))
  const result = await parseXlsx(file.path, file.options)
  expect(result).toHaveProperty('semanticUnits')
  const ir = result.sourceIR!,
    units = result.semanticUnits!
  const record = units.find(
    (unit) => unit.kind === 'record' && unit.nativeRefs.some((span) => ir.nodes.find((n) => n.id === span.unitId)?.cell?.address === 'B3')
  )!
  const label = ir.nodes.find((node) => node.field?.value === '净重')!
  expect(label.nativeRefs[0].location).toMatchObject({ kind: 'field', fieldPath: expect.arrayContaining(['xl/tables/table1.xml']) })
  expect(record.relations).toContainEqual(
    expect.objectContaining({ type: 'requires_context', to: label.nativeRefs[0], validationState: 'verified' })
  )
  expect(record.relations.some((link) => link.type === 'requires_header')).toBe(false)
  expect(
    units
      .filter((unit) => unit.kind === 'record')
      .flatMap((unit) => unit.nativeRefs)
      .some((span) => ir.nodes.find((n) => n.id === span.unitId)?.cell?.cachedValue === '阀')
  ).toBe(true)
})

it('does not certify an unattached table relationship or overlapping declarations', async () => {
  for (const overlap of [false, true]) {
    const zip = await JSZip.loadAsync(await declaredWorkbook())
    const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    zip.file(
      'xl/worksheets/sheet1.xml',
      overlap
        ? xml
            .replace('<tableParts count="1">', '<tableParts count="2">')
            .replace('<tablePart r:id="table"/>', '<tablePart r:id="table"/><tablePart r:id="second"/>')
        : xml.replace(/<tableParts.*?<\/tableParts>/, '')
    )
    if (overlap) {
      zip.file(
        'xl/worksheets/_rels/sheet1.xml.rels',
        '<Relationships><Relationship Id="table" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/><Relationship Id="second" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table2.xml"/></Relationships>'
      )
      zip.file(
        'xl/tables/table2.xml',
        '<table id="2" ref="B1:C4"><tableColumns count="2"><tableColumn id="1" name="x"/><tableColumn id="2" name="y"/></tableColumns></table>'
      )
    }
    const file = await input('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
      result = await parseXlsx(file.path, file.options)
    expect(result).toHaveProperty('semanticUnits')
    expect(
      result.sourceIR!.issues.some((issue) => issue.code === (overlap ? 'TABLE_DECLARATION_OVERLAP' : 'TABLE_DECLARATION_UNATTACHED'))
    ).toBe(true)
    expect(result.sourceIR!.nodes.find((node) => node.cell?.address === 'B3')!.cell?.declaredUnit).toBeNull()
  }
})

it('preserves ambiguous addresses and separated table regions without fabricating a verified mapping', async () => {
  const zip = await JSZip.loadAsync(await xlsxFixture())
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>left</t></is></c><c r="D1" t="inlineStr"><is><t>right</t></is></c></row><row r="2"><c r="A2"><v>1</v></c><c r="D2"><v>2</v></c><c r="D2"><v>3</v></c></row><row r="300"><c r="A300"><v>4</v></c></row></sheetData></worksheet>'
  )
  const file = await input('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(file.path, file.options)
  expect(result).toHaveProperty('semanticUnits')
  expect(result.semanticUnits!.filter((unit) => unit.kind === 'table_region').length).toBeGreaterThanOrEqual(3)
  const represented = new Set(result.semanticUnits!.flatMap((unit) => unit.nativeRefs.map((span) => span.unitId)))
  for (const node of result.sourceIR!.nodes.filter((node) => node.cell)) expect(represented.has(node.id)).toBe(true)
  expect(result.sourceIR!.issues.some((issue) => issue.code === 'CELL_ADDRESS_UNVERIFIED')).toBe(true)
  expect(result.semanticUnits!.flatMap((unit) => unit.relations).every((link) => link.validationState === 'suggested')).toBe(true)
})

it.each([true, false])(
  'rejects ambiguous references or malformed column ownership without certifying units (duplicate=%s)',
  async (duplicate) => {
    const zip = await JSZip.loadAsync(await declaredWorkbook())
    if (duplicate) {
      const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
      zip.file(
        'xl/worksheets/sheet1.xml',
        xml
          .replace('<tableParts count="1">', '<tableParts count="2">')
          .replace('<tablePart r:id="table"/>', '<tablePart r:id="table"/><tablePart r:id="table"/>')
      )
    } else {
      const xml = await zip.file('xl/tables/table1.xml')!.async('string')
      zip.file('xl/tables/table1.xml', xml.replace('<tableColumns count="3">', '').replace('</tableColumns>', ''))
    }
    const file = await input('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
      result = await parseXlsx(file.path, file.options)
    expect(result.sourceIR!.issues.some((issue) => issue.code === 'TABLE_DECLARATION_INVALID' && issue.severity === 'error')).toBe(true)
    expect(result.semanticUnits!.flatMap((unit) => unit.relations).some((link) => link.validationState === 'verified')).toBe(false)
    expect(result.sourceIR!.nodes.find((node) => node.cell?.address === 'B3')!.cell?.declaredUnit).toBeNull()
  }
)

it('retains conflicting unit literals as unknown instead of selecting one', async () => {
  const zip = await JSZip.loadAsync(await declaredWorkbook())
  const xml = await zip.file('xl/tables/table1.xml')!.async('string')
  zip.file('xl/tables/table1.xml', xml.replace('name="净重"', 'name="净重（g）"'))
  const file = await input('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(file.path, file.options)
  const node = result.sourceIR!.nodes.find((node) => node.cell?.address === 'B3')!
  expect(node.cell?.cachedValue).toBe(0)
  expect(node.cell?.declaredUnit).toBeNull()
  expect(
    result.sourceIR!.issues.some((issue) => issue.code === 'TABLE_UNIT_CONFLICT' && issue.spans.some((span) => span.unitId === node.id))
  ).toBe(true)
})

it('reports missing definitions and invalid merges while preserving all native cells', async () => {
  for (const missing of [true, false]) {
    const zip = await JSZip.loadAsync(await declaredWorkbook())
    if (missing) zip.remove('xl/tables/table1.xml')
    else {
      const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
      zip.file('xl/worksheets/sheet1.xml', xml.replace('ref="B1:C1"', 'ref="C1:B1"'))
    }
    const file = await input('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
      result = await parseXlsx(file.path, file.options)
    const ir = result.sourceIR!,
      represented = new Set(result.semanticUnits!.flatMap((unit) => unit.nativeRefs.map((span) => span.unitId)))
    for (const node of ir.nodes.filter((node) => node.cell)) expect(represented.has(node.id)).toBe(true)
    expect(ir.issues.some((issue) => issue.code === (missing ? 'TABLE_DECLARATION_MISSING' : 'TABLE_MERGE_INVALID'))).toBe(true)
    expect(ir.nodes.find((node) => node.cell?.address === 'B3')!.cell?.declaredUnit).toBeNull()
    expect(ir.contentInventory.expected.state).toBe('unknown')
    expect(ir.capabilities.parse.status).toBe('partial')
  }
})

it('keeps blank inputs and ambiguous CSV dialects explicit without a header guess', async () => {
  for (const text of ['', 'name,value;extra\nfirst,1;2']) {
    const file = await input('csv', text),
      result = await parseCsv(file.path, 'input.csv', file.options)
    expect(result.semanticUnits!.length).toBeGreaterThan(0)
    expect(result.sourceIR!.issues.some((issue) => issue.code === 'DELIMITER_AMBIGUOUS')).toBe(true)
    expect(result.sourceIR!.issues.some((issue) => issue.code === 'TABLE_HEADER_INFERRED')).toBe(false)
    expect(result.sourceIR!.contentInventory.expected.state).toBe('unknown')
  }
})

it.each(['nested', 'duplicate_group', 'wrong_count'])('does not use malformed table reference ownership (%s)', async (kind) => {
  const zip = await JSZip.loadAsync(await declaredWorkbook())
  const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string'),
    original = '<tableParts count="1"><tablePart r:id="table"/></tableParts>'
  const replacement =
    kind === 'nested'
      ? `<extLst>${original}</extLst>`
      : kind === 'duplicate_group'
        ? original + original
        : original.replace('count="1"', 'count="2"')
  zip.file('xl/worksheets/sheet1.xml', xml.replace(original, replacement))
  const file = await input('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(file.path, file.options)
  expect(result.semanticUnits!.flatMap((unit) => unit.relations).some((link) => link.validationState === 'verified')).toBe(false)
  expect(
    result.sourceIR!.issues.some((issue) => issue.code === 'TABLE_DECLARATION_INVALID' || issue.code === 'TABLE_DECLARATION_UNATTACHED')
  ).toBe(true)
})

it('keeps graph references reachable and source-bound across multiple declared regions', async () => {
  const zip = await JSZip.loadAsync(await declaredWorkbook())
  let xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  xml = xml.replace(
    '</sheetData>',
    '<row r="300"><c r="E300" t="inlineStr"><is><t>code</t></is></c><c r="F300" t="inlineStr"><is><t>length (m)</t></is></c></row><row r="301"><c r="E301" t="inlineStr"><is><t>late</t></is></c><c r="F301"><v>12</v></c></row></sheetData>'
  )
  xml = xml
    .replace('<tableParts count="1">', '<tableParts count="2">')
    .replace('<tablePart r:id="table"/>', '<tablePart r:id="table"/><tablePart r:id="late"/>')
  zip.file('xl/worksheets/sheet1.xml', xml)
  const rel = await zip.file('xl/worksheets/_rels/sheet1.xml.rels')!.async('string')
  zip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    rel.replace(
      '</Relationships>',
      '<Relationship Id="late" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/late.xml"/></Relationships>'
    )
  )
  zip.file(
    'xl/tables/late.xml',
    '<table id="2" ref="E300:F301"><tableColumns count="2"><tableColumn id="1" name="code"/><tableColumn id="2" name="length (m)"/></tableColumns></table>'
  )
  const file = await input('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(file.path, file.options)
  const ir = result.sourceIR!,
    units = result.semanticUnits!,
    byId = new Map(units.map((unit) => [unit.unitId, unit])),
    nativeIds = new Set(ir.nodes.map((node) => node.id))
  expect(units.filter((unit) => unit.kind === 'table_region')).toHaveLength(3) // two declarations plus the fixture's second sheet
  expect(byId.size).toBe(units.length)
  const late = ir.nodes.find((node) => node.cell?.address === 'F301')!
  expect(late.cell).toMatchObject({ cachedValue: 12, declaredUnit: 'm' })
  const lateRecord = units.find((unit) => unit.kind === 'record' && unit.nativeRefs.some((span) => span.unitId === late.id))!
  expect(
    lateRecord.relations.every(
      (link) => link.to.location.kind === 'field' || (link.to.location.kind === 'sheet' && link.to.location.rowStart === 300)
    )
  ).toBe(true)
  for (const unit of units) {
    for (const span of unit.nativeRefs) {
      expect(nativeIds.has(span.unitId)).toBe(true)
      expect(span.revisionId).toBe(file.options.sourceIRContext.revisionId)
      expect(span.sourceSnapshotHash).toBe(file.options.sourceIRContext.snapshotHash)
    }
    if (unit.parent) expect(byId.get(unit.parent)!.children).toContain(unit.unitId)
    for (const child of unit.children) expect(byId.get(child)!.parent).toBe(unit.unitId)
    for (const link of unit.relations) expect(byId.has(link.to.unitId)).toBe(true)
  }
})

async function bodyMergedWorkbook() {
  const zip = await JSZip.loadAsync(await declaredWorkbook('A1:C4', '1'))
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>item</t></is></c><c r="B1" t="inlineStr"><is><t>length (m)</t></is></c><c r="C1" t="inlineStr"><is><t>mass (kg)</t></is></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>shared-key</t></is></c><c r="B2"><v>12</v></c></row>' +
      '<row r="3"><c r="B3"><v>7</v></c><c r="C3"><v>8</v></c></row>' +
      '<row r="4"><c r="B4"><v>0</v></c><c r="C4"><f>1/0</f></c></row>' +
      '</sheetData><mergeCells count="2"><mergeCell ref="A2:A4"/><mergeCell ref="B2:C2"/></mergeCells><tableParts count="1"><tablePart r:id="table"/></tableParts></worksheet>'
  )
  zip.file(
    'xl/tables/table1.xml',
    '<table id="1" ref="A1:C4"><tableColumns count="3"><tableColumn id="1" name="item"/><tableColumn id="2" name="length (m)"/><tableColumn id="3" name="mass (kg)"/></tableColumns></table>'
  )
  return zip
}

it('uses every covered column of a body merge and leaves conflicting units unresolved', async () => {
  const file = await input('xlsx', await (await bodyMergedWorkbook()).generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(file.path, file.options)
  const ir = result.sourceIR!,
    units = result.semanticUnits!,
    anchor = ir.nodes.find((node) => node.cell?.address === 'B2')!
  expect(anchor.cell).toMatchObject({ cachedValue: 12, mergeRange: 'B2:C2', declaredUnit: null })
  expect(ir.issues.some((issue) => issue.code === 'TABLE_UNIT_CONFLICT' && issue.spans.some((span) => span.unitId === anchor.id))).toBe(
    true
  )
  const record = units.find((unit) => unit.kind === 'record' && unit.nativeRefs.some((span) => span.unitId === anchor.id))!
  const requiredHeaders = record.relations
    .filter((link) => link.type === 'requires_header')
    .map((link) => ir.nodes.find((node) => node.id === link.to.unitId)?.cell?.address)
  expect(requiredHeaders).toEqual(expect.arrayContaining(['B1', 'C1']))
  expect(ir.nodes.find((node) => node.cell?.address === 'B3')!.cell?.declaredUnit).toBe('m')
  expect(ir.nodes.find((node) => node.cell?.address === 'C3')!.cell?.declaredUnit).toBe('kg')
})

it('retains a vertically merged record key as required original anchor context for later rows', async () => {
  const file = await input('xlsx', await (await bodyMergedWorkbook()).generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(file.path, file.options)
  const ir = result.sourceIR!,
    units = result.semanticUnits!,
    anchor = ir.nodes.find((node) => node.cell?.address === 'A2')!
  const anchorUnit = units.find((unit) => unit.unitId === anchor.id)
  expect(anchorUnit).toMatchObject({ kind: 'field', orderedSpans: anchor.nativeRefs })
  for (const address of ['B3', 'B4']) {
    const cell = ir.nodes.find((node) => node.cell?.address === address)!
    const record = units.find((unit) => unit.kind === 'record' && unit.nativeRefs.some((span) => span.unitId === cell.id))!
    expect(record.relations).toContainEqual(
      expect.objectContaining({ type: 'requires_context', to: anchor.nativeRefs[0], basis: 'parser', validationState: 'verified' })
    )
  }
  expect(ir.nodes.some((node) => node.cell?.address === 'A3' || node.cell?.address === 'A4')).toBe(false)
  expect(ir.nodes.find((node) => node.cell?.address === 'B4')!.cell?.cachedValue).toBe(0)
  expect(nativeHash(await readFile(file.path))).toBe(file.options.sourceIRContext.snapshotHash)
})

it('does not certify a body merge that crosses the declared table region', async () => {
  const zip = await bodyMergedWorkbook(),
    table = await zip.file('xl/tables/table1.xml')!.async('string')
  zip.file(
    'xl/tables/table1.xml',
    table.replace('ref="A1:C4"', 'ref="A1:B4"').replace('count="3"', 'count="2"').replace('<tableColumn id="3" name="mass (kg)"/>', '')
  )
  const file = await input('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(file.path, file.options)
  const anchor = result.sourceIR!.nodes.find((node) => node.cell?.address === 'B2')!
  expect(anchor.cell?.declaredUnit).toBeNull()
  expect(
    result.sourceIR!.issues.some(
      (issue) => issue.code === 'TABLE_BODY_MERGE_CROSSES_REGION' && issue.spans.some((span) => span.unitId === anchor.id)
    )
  ).toBe(true)
})

it.each(['nested', 'wrong_root', 'foreign_type', 'invalid_mode', 'ambiguous_id', 'ambiguous_reference'])(
  'does not certify malformed table relationship evidence (%s)',
  async (kind) => {
    const zip = await JSZip.loadAsync(await declaredWorkbook()),
      part = 'xl/worksheets/_rels/sheet1.xml.rels'
    let xml = await zip.file(part)!.async('string')
    if (kind === 'nested')
      xml = xml.replace('<Relationships>', '<Relationships><ext>').replace('</Relationships>', '</ext></Relationships>')
    if (kind === 'wrong_root') xml = `<Envelope>${xml}</Envelope>`
    if (kind === 'foreign_type')
      xml = xml.replace('http://schemas.openxmlformats.org/officeDocument/2006/relationships/table', 'urn:foreign/table')
    if (kind === 'invalid_mode') xml = xml.replace('Target="', 'TargetMode="unknown" Target="')
    if (kind === 'ambiguous_id') xml = xml.replace('Id="table"', 'Id="table" other:Id="foreign"')
    if (kind === 'ambiguous_reference') {
      const worksheet = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
      zip.file('xl/worksheets/sheet1.xml', worksheet.replace('r:id="table"', 'r:id="table" other:id="foreign"'))
    }
    zip.file(part, xml)
    const file = await input('xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
      result = await parseXlsx(file.path, file.options)
    expect(result.semanticUnits!.flatMap((unit) => unit.relations).some((link) => link.validationState === 'verified')).toBe(false)
    expect(
      result.sourceIR!.issues.some(
        (issue) => ['TABLE_RELATIONSHIP_OWNERSHIP_INVALID', 'TABLE_DECLARATION_INVALID'].includes(issue.code) && issue.severity === 'error'
      )
    ).toBe(true)
    expect(result.sourceIR!.nodes.some((node) => node.cell?.cachedValue === '阀')).toBe(true)
    expect(result.sourceIR!.contentInventory.expected.state).toBe('unknown')
  }
)
