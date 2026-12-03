import { afterEach, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { v7 as uuidv7 } from 'uuid'
import { parseXlsx } from '../xlsx'
import { parseCsv } from '../csv'
import { parseCode } from '../code'
import { createNativeArtifact, nativeHash, readNativeArtifact, type NativeNode } from '../nativeDocument'
import { UnboundSourceLocationSchema, SourceLocationSchema } from '../../../../shared/ragCore'
import { xlsxFixture } from './fixtures'

const dirs: string[] = []
async function file(name: string, data: string | Uint8Array) {
  const dir = await mkdtemp(join(tmpdir(), 'jiwei-health-structure-'))
  dirs.push(dir)
  const path = join(dir, name)
  const bytes = typeof data === 'string' ? Buffer.from(data) : data
  await writeFile(path, bytes)
  const sourceHash = nativeHash(bytes)
  return {
    path,
    bytes,
    sourceHash,
    options: {
      nativeArtifact: true as const,
      sourceIRContext: {
        rootRef: { vaultId: 'test', entityType: 'source' as const, entityId: 'generated' },
        snapshotHash: sourceHash,
        parserProfileId: uuidv7(),
        revisionId: uuidv7()
      }
    }
  }
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

it('native XLSX preserves formula, nullable cache, merge, native types and sheet order without first-row header inference', async () => {
  const zip = await JSZip.loadAsync(await xlsxFixture())
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Actual label</t></is></c><c r="B1"><f>1+2</f><v>3</v></c><c r="C1"><f>1/0</f></c><c r="D1" t="b"><v>0</v></c></row></sheetData><mergeCells><mergeCell ref="A1:A2"/></mergeCells></worksheet>'
  )
  const input = await file('typed.xlsx', await zip.generateAsync({ type: 'nodebuffer' }))
  const result = await parseXlsx(input.path, input.options)
  expect(result.nativeArtifact.version).toBe('native-input-v2')
  const payload = readNativeArtifact(result.nativeArtifact)
  const cells = result.sourceIR!.nodes.filter((n) => n.cell).map((n) => n.cell!)
  expect(cells.slice(0, 4)).toEqual([
    {
      address: 'A1',
      formula: null,
      cachedValue: 'Actual label',
      cacheState: 'present',
      display: 'Actual label',
      declaredUnit: null,
      mergeRange: 'A1:A2'
    },
    { address: 'B1', formula: '1+2', cachedValue: 3, cacheState: 'present', display: null, declaredUnit: null, mergeRange: null },
    { address: 'C1', formula: '1/0', cachedValue: null, cacheState: 'missing', display: null, declaredUnit: null, mergeRange: null },
    { address: 'D1', formula: null, cachedValue: false, cacheState: 'present', display: null, declaredUnit: null, mergeRange: null }
  ])
  expect(payload.format).toBe('xlsx')
  expect(result.sourceIR!.formatFamily).toBe('table')
  expect(result.sourceIR!.issues.map((i) => i.code)).toContain('HEADER_SEMANTICS_UNKNOWN')
  expect(nativeHash(await readFile(input.path))).toBe(input.sourceHash)
})

it('native CSV preserves multiline record fields and original BOM/CRLF/Unicode bytes without typed guesses', async () => {
  const input = await file('r.csv', '\ufeffname;value\r\n"😀\r\nx";001\r\nlast;')
  const result = await parseCsv(input.path, 'r.csv', input.options)
  expect(result.sourceIR!.nodes.filter((n) => n.cell).map((n) => n.cell!.cachedValue)).toEqual([
    'name',
    'value',
    '😀\r\nx',
    '001',
    'last',
    ''
  ])
  const payload = readNativeArtifact(result.nativeArtifact)
  expect(payload.format).toBe('csv')
  expect(result.sourceIR!.formatFamily).toBe('table')
  expect(nativeHash(await readFile(input.path))).toBe(input.sourceHash)
})

it('native code retains a long source as partial native input, without legacy120line semantic claims', async () => {
  const raw = '\ufeff// 😀\r\n' + Array.from({ length: 300 }, (_, i) => `  const x${i} = ${i}`).join('\r\n')
  const input = await file('long.ts', raw)
  const result = await parseCode(input.path, 'ts', input.options)
  const nodes = result.sourceIR!.nodes.filter((n) => n.kind === 'code')
  expect(nodes).toHaveLength(1)
  expect(nodes[0].text).toBe(raw.slice(1))
  expect(nodes[0].nativeRefs[0].location).toMatchObject({
    kind: 'code',
    byteStart: 3,
    byteEnd: input.bytes.length,
    lineStart: 1,
    lineEnd: 301
  })
  expect(result.sourceIR!.issues.map((i) => i.code)).toContain('SYNTAX_UNAVAILABLE')
  expect(result.sourceIR!.capabilities.parse.status).toBe('partial')
  expect((await parseCode(input.path, 'ts')).length).toBe(3)
})

it.each([
  ['json', '{"rows":[{"id":1},{"id":2}],"dup":"first","dup":"last"}', ['first', 'last']],
  ['yaml', 'rows:\n  - id: 1\n  - id: 2\ndup: first\ndup: last\n', ['first', 'last']],
  ['xml', '<r xmlns:x="urn:test"><x:a id="1">first</x:a><x:a id="2">last</x:a></r>', ['first', 'last']]
])('native %s retains ordered field records and duplicate occurrences', async (ext, raw, expected) => {
  const input = await file('tree.' + ext, raw)
  const result = await parseCode(input.path, ext, input.options)
  expect(result.sourceIR!.formatFamily).toBe('structured')
  expect(result.sourceIR!.nodes.filter((n) => n.field && expected.includes(String(n.field.value))).map((n) => n.field!.value)).toEqual(
    expected
  )
  expect(nativeHash(await readFile(input.path))).toBe(input.sourceHash)
})

it.each([
  ['json', '{"x":'],
  ['xml', '<!DOCTYPE r [<!ENTITY e SYSTEM "file:///private">]><r>&e;</r>'],
  ['yaml', 'a: [1,']
])('native malformed/unsafe %s rejects rather than returning a partial prefix', async (ext, raw) => {
  const input = await file('bad.' + ext, raw)
  await expect(parseCode(input.path, ext, input.options)).rejects.toThrow()
})

it('CSV raw offsets address actual original bytes and logical records, including quotes and missing fields', async () => {
  const input = await file('ranges.csv', '\ufeffa,b,c\r\n"😀\r\nx",,\r\nonly')
  const result = await parseCsv(input.path, undefined, input.options)
  const raw = readNativeArtifact(result.nativeArtifact).raw as {
    gridBasis: string
    records: {
      fields: {
        value: string
        range: { byteStart: number; byteEnd: number; codepointStart: number; codepointEnd: number; lineStart: number; lineEnd: number }
      }[]
    }[]
  }
  expect(raw.gridBasis).toBe('CSV_RECORD_GRID')
  expect(raw.records.map((r) => r.fields.length)).toEqual([3, 3, 1])
  const multiline = raw.records[1].fields[0]
  expect(multiline.range).toMatchObject({ byteStart: 10, byteEnd: 19, codepointStart: 7, codepointEnd: 13, lineStart: 2, lineEnd: 3 })
  expect(Buffer.from(input.bytes.subarray(multiline.range.byteStart, multiline.range.byteEnd)).toString()).toBe('"😀\r\nx"')
  expect(raw.records[1].fields[2].value).toBe('')
  expect(result.sourceIR!.nodes.filter((n) => n.cell).at(-1)!.nativeRefs[0].location).toMatchObject({ rowStart: 3, region: 'A3' })
})

it('GBK retains original bytes with unavailable interior byte map, never UTF8-after-GBK offsets', async () => {
  const bytes = Uint8Array.from([0xc3, 0xfb, 0xb3, 0xc6, 44, 118, 10, 0xbc, 0xd7, 44, 50])
  const input = await file('gbk.csv', bytes)
  const result = await parseCsv(input.path, undefined, input.options)
  const raw = readNativeArtifact(result.nativeArtifact).raw as {
    encoding: string
    byteMapping: string
    sourceBytes: Uint8Array
    records: { fields: { range: { byteStart: null; byteEnd: null; bytePrecision: string } }[] }[]
  }
  expect(raw.encoding).toBe('gbk')
  expect(raw.byteMapping).toBe('UNAVAILABLE')
  expect(Uint8Array.from(raw.sourceBytes)).toEqual(bytes)
  expect(raw.records[1].fields[0].range).toMatchObject({ byteStart: null, byteEnd: null, bytePrecision: 'unavailable' })
  expect(result.sourceIR!.nodes.filter((n) => n.cell).map((n) => n.cell!.cachedValue)).toEqual(['名称', 'v', '甲', '2'])
})

it.each(['utf-16le', 'utf-16be'] as const)(
  'native CSV preserves %s BOM, multiline fields and independently counted original byte ranges',
  async (encoding) => {
    const original = 'name;value\r\n"甲😀\r\n乙";001\r\n',
      bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(original, 'utf16le')])
    if (encoding === 'utf-16be') bytes.swap16()
    const input = await file('bom.csv', bytes),
      result = await parseCsv(input.path, 'bom.csv', input.options),
      raw = readNativeArtifact(result.nativeArtifact).raw as {
        encoding: string
        encodingBasis: string
        encodingAmbiguity: boolean
        bomBytes: number
        byteMapping: string
        sourceBytes: Uint8Array
        records: { fields: { value: string; range: Record<string, unknown> }[] }[]
      }
    expect(raw).toMatchObject({
      encoding,
      encodingBasis: 'UTF16_BOM',
      encodingAmbiguity: false,
      bomBytes: 2,
      byteMapping: 'ORIGINAL_BYTES_ROUNDTRIP_VERIFIED'
    })
    expect(Uint8Array.from(raw.sourceBytes)).toEqual(Uint8Array.from(bytes))
    expect(raw.records[1].fields[0]).toMatchObject({
      value: '甲😀\r\n乙',
      range: { byteStart: 26, byteEnd: 42, codepointStart: 12, codepointEnd: 19, lineStart: 2, lineEnd: 3, bytePrecision: 'exact' }
    })
    expect(new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(26, 42))).toBe('"甲😀\r\n乙"')
    expect(result.sourceIR!.nodes.filter((node) => node.cell).map((node) => node.cell!.cachedValue)).toEqual([
      'name',
      'value',
      '甲😀\r\n乙',
      '001'
    ])
    expect((await parseCsv(input.path)).map((segment) => segment.text).join('\n')).toContain('甲😀')
  }
)

it('does not reinterpret invalid declared UTF8 bytes as a different CSV encoding', async () => {
  const input = await file('invalid-declared.csv', Uint8Array.from([0xef, 0xbb, 0xbf, 0xd6, 0xd0, 0x41]))
  await expect(parseCsv(input.path, undefined, input.options)).rejects.toThrow('NATIVE_TEXT_DECODE_FAILED')
})

it('XLSX raw cache/display/style/header facts stay distinct and unsafe numbers never round to confirmed values', async () => {
  const zip = await JSZip.loadAsync(await xlsxFixture())
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData><row r="1"><c r="A1" s="1"><f t="shared" si="0" ref="A1:A2">1+1</f><v/></c><c r="B1"><v>9007199254740993</v></c><c r="C1"><v>0.10000000000000001</v></c><c r="D1"><v>-0</v></c><c r="E1" t="e"><v>#DIV/0!</v></c></row></sheetData><tableParts><tablePart r:id="tbl"/></tableParts></worksheet>'
  )
  zip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    '<Relationships><Relationship Id="tbl" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>'
  )
  zip.file(
    'xl/tables/table1.xml',
    '<table ref="A1:E2" headerRowCount="1"><tableColumns><tableColumn id="1" name="Declared"/></tableColumns></table>'
  )
  zip.file(
    'xl/styles.xml',
    '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="0.00"/></numFmts><cellXfs><xf/><xf numFmtId="164"/></cellXfs></styleSheet>'
  )
  const input = await file('states.xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(input.path, input.options)
  const cells = result.sourceIR!.nodes.filter((n) => n.cell).slice(0, 5)
  expect(cells.map((n) => n.cell!.cachedValue)).toEqual([null, null, null, -0, '#DIV/0!'])
  expect(Object.is(cells[3].cell!.cachedValue, -0)).toBe(true)
  expect(cells[0].cell!.display).toBeNull()
  const raw = readNativeArtifact(result.nativeArtifact).raw as {
    sheets: { rows: { cells: unknown[] }[]; tables: unknown[] }[]
    styles: unknown
    parts: Record<string, string>
  }
  expect(raw.sheets[0].rows[0].cells[0]).toMatchObject({
    state: 'empty',
    cachePresent: true,
    cacheLexical: '',
    styleIndex: '1',
    formula: { attrs: { '@_t': 'shared', '@_si': '0', '@_ref': 'A1:A2' } }
  })
  expect(raw.sheets[0].tables[0]).toMatchObject({ state: 'native-declaration', part: 'xl/tables/table1.xml' })
  expect(Buffer.from(raw.parts['xl/styles.xml'], 'base64').toString()).toContain('formatCode="0.00"')
  expect(cells[1].nativeRefs[0].location.kind).toBe('sheet')
  expect(result.sourceIR!.issues.map((i) => i.code)).toContain('CELL_NUMERIC_VALUE_UNSAFE')
})

it('invalid/duplicate XLSX addresses do not inherit verified fallback coordinates', async () => {
  const zip = await JSZip.loadAsync(await xlsxFixture())
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData><row r="2"><c r="A2"><v>1</v></c><c r="A2"><v>2</v></c><c r="XFE2"><v>3</v></c><c><v>4</v></c><c r="B1"><v>5</v></c></row></sheetData></worksheet>'
  )
  const input = await file('bad-address.xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(input.path, input.options)
  expect(
    result
      .sourceIR!.nodes.filter((n) => n.cell)
      .slice(0, 5)
      .every((n) => n.nativeRefs[0].location.kind === 'native')
  ).toBe(true)
  expect(result.sourceIR!.issues.filter((i) => i.code === 'CELL_ADDRESS_UNVERIFIED')).toHaveLength(5)
})

it('YAML aliases/cycles/custom tags and complex keys stay unresolved native data, while actual null stays null', async () => {
  const input = await file(
    'aliases.yaml',
    'root: &root [*root]\ntagged: !run forbidden\nnullValue: null\nemptyMap: {}\n? [a, b]\n: value\n'
  )
  const result = await parseCode(input.path, 'yaml', input.options),
    payload = readNativeArtifact(result.nativeArtifact)
  const issues = result.sourceIR!.issues.map((i) => i.code)
  expect(issues).toContain('ALIAS_CYCLE_UNRESOLVED')
  expect(issues).toContain('CUSTOM_TAG_NOT_EXECUTED')
  expect(issues).toContain('COMPLEX_FIELD_KEY')
  expect(result.sourceIR!.nodes.some((n) => n.field?.path.at(-1) === 'nullValue' && n.field.value === null)).toBe(true)
  expect(result.sourceIR!.nodes.some((n) => n.field?.path.at(-1) === 'tagged')).toBe(false)
  expect((payload.raw as { facts: { state: string }[] }).facts.map((f) => f.state)).toEqual(
    expect.arrayContaining(['alias-cycle-unresolved', 'unsupported-tag', 'null', 'object'])
  )
})

it('structured Unicode ranges and unsafe decimal/large integer values retain lexical source without rounded typed fields', async () => {
  const input = await file('values.json', '\ufeff{"😀":"tail","n":9007199254740993,"fraction":0.10000000000000001,"z":-0}')
  const result = await parseCode(input.path, 'json', input.options)
  const tail = result.sourceIR!.nodes.find((n) => n.field?.value === 'tail')!
  expect(tail.nativeRefs[0].location).toMatchObject({ kind: 'field', start: 5, end: 11 })
  expect(result.sourceIR!.issues.filter((i) => i.code === 'FIELD_VALUE_UNREPRESENTABLE')).toHaveLength(2)
  expect(result.sourceIR!.nodes.some((n) => n.field?.path.at(-1) === 'n')).toBe(false)
  expect(Object.is(result.sourceIR!.nodes.find((n) => n.field?.path.at(-1) === 'z')!.field!.value, -0)).toBe(true)
})

it('unknown syntax and native size limits never claim grammar support or truncate the tail', async () => {
  const input = await file('unknown.xyz', 'head\n' + 'a'.repeat(40000) + '\ntail')
  const result = await parseCode(input.path, 'xyz', input.options)
  expect(result.sourceIR!.nodes[0].text!.endsWith('\ntail')).toBe(true)
  expect(result.sourceIR!.issues.map((i) => i.code)).toContain('SYNTAX_UNAVAILABLE')
  const large = await file('too-big.xyz', 'x'.repeat(8 * 1024 * 1024 + 1))
  await expect(parseCode(large.path, 'xyz', large.options)).rejects.toThrow('NATIVE_TEXT_SIZE_LIMIT')
})

it('YAML typed keys remain distinct from equal-looking string keys and XLSX phonetic annotations do not alter literal values', async () => {
  const yaml = await file('keys.yaml', 'true: boolean-key\n"true": string-key\n')
  const result = await parseCode(yaml.path, 'yaml', yaml.options)
  expect(result.sourceIR!.issues.some((i) => i.code === 'DUPLICATE_FIELD_KEY')).toBe(false)
  const zip = await JSZip.loadAsync(await xlsxFixture())
  zip.file('xl/sharedStrings.xml', '<sst><si><t>正文</t><rPh sb="0" eb="2"><t>phonetic</t></rPh></si></sst>')
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>字</t><rPh sb="0" eb="1"><t>zi</t></rPh></is></c></row></sheetData></worksheet>'
  )
  const input = await file('phonetic.xlsx', await zip.generateAsync({ type: 'nodebuffer' }))
  const xlsx = await parseXlsx(input.path, input.options)
  expect(
    xlsx
      .sourceIR!.nodes.filter((n) => n.cell)
      .slice(0, 2)
      .map((n) => n.cell!.cachedValue)
  ).toEqual(['正文', '字'])
})

it.each([
  ['distinct', '9007199254740992', '9007199254740993'],
  ['repeated', '9007199254740993', '9007199254740993']
])('unsafe YAML keys retain separate native occurrences and unknown equality for %s lexicals', async (_, first, second) => {
  const input = await file('unsafe-keys.yaml', `${first}: first\n${second}: second\n`)
  const result = await parseCode(input.path, 'yaml', input.options)
  const values = result.sourceIR!.nodes.filter((n) => n.field && ['first', 'second'].includes(String(n.field.value)))
  expect(values.map((n) => n.field)).toEqual([
    { path: ['$', 0, 0], value: 'first' },
    { path: ['$', 0, 1], value: 'second' }
  ])
  expect(new Set(values.map((n) => n.parentId)).size).toBe(2)
  expect(result.sourceIR!.issues.some((i) => i.code === 'DUPLICATE_FIELD_KEY')).toBe(false)
  for (const node of values)
    expect(result.sourceIR!.issues.some((i) => i.code === 'FIELD_KEY_IDENTITY_UNKNOWN' && i.spans.some((s) => s.unitId === node.id))).toBe(
      true
    )
  const facts = (
    readNativeArtifact(result.nativeArtifact).raw as {
      facts: { state: string; keyIdentity?: unknown; occurrence?: number | null; order?: number }[]
    }
  ).facts
  expect(
    facts.filter((f) => f.state === 'pair').map((f) => ({ keyIdentity: f.keyIdentity, occurrence: f.occurrence, order: f.order }))
  ).toEqual([
    {
      keyIdentity: {
        state: 'unrepresentable',
        equality: 'unknown',
        pathBasis: 'mapping-entry-ordinal',
        type: 'number',
        lexical: first,
        tag: null
      },
      occurrence: null,
      order: 0
    },
    {
      keyIdentity: {
        state: 'unrepresentable',
        equality: 'unknown',
        pathBasis: 'mapping-entry-ordinal',
        type: 'number',
        lexical: second,
        tag: null
      },
      occurrence: null,
      order: 1
    }
  ])
  expect(nativeHash(await readFile(input.path))).toBe(input.sourceHash)
})

it('custom-tag and unresolved alias keys do not acquire confirmed scalar equality or field names', async () => {
  const input = await file('unsupported-keys.yaml', '!first key: first\n!second key: second\nbase: &label key\n*label : third\n')
  const result = await parseCode(input.path, 'yaml', input.options)
  const values = result.sourceIR!.nodes.filter((n) => n.field && ['first', 'second', 'third'].includes(String(n.field.value)))
  expect(values.map((n) => n.field!.path)).toEqual([
    ['$', 0, 0],
    ['$', 0, 1],
    ['$', 0, 3]
  ])
  expect(result.sourceIR!.issues.some((i) => i.code === 'DUPLICATE_FIELD_KEY')).toBe(false)
  const pairs = (
    readNativeArtifact(result.nativeArtifact).raw as {
      facts: { state: string; keyIdentity?: { state: string; equality: string; type: string } }[]
    }
  ).facts.filter((f) => f.state === 'pair')
  expect(pairs.map((p) => p.keyIdentity?.state)).toEqual(['unsupported-tag', 'unsupported-tag', 'known', 'unresolved-alias'])
})

it('representable typed keys retain confirmed repeats without conflating boolean and string keys', async () => {
  const input = await file('known-keys.yaml', 'key: first\nkey: second\ntrue: boolean-value\n"true": string-value\n')
  const result = await parseCode(input.path, 'yaml', input.options)
  const pairs = (
    readNativeArtifact(result.nativeArtifact).raw as {
      facts: { state: string; occurrence?: number; keyIdentity?: { type: string; equality: string } }[]
    }
  ).facts.filter((f) => f.state === 'pair')
  expect(pairs.map((p) => p.occurrence)).toEqual([0, 1, 0, 0])
  expect(pairs.map((p) => p.keyIdentity?.type)).toEqual(['string', 'string', 'boolean', 'string'])
  expect(pairs.every((p) => p.keyIdentity?.equality === 'typed-scalar')).toBe(true)
  const repeated = result.sourceIR!.nodes.find((n) => n.field?.value === 'second')!
  expect(result.sourceIR!.issues.some((i) => i.code === 'DUPLICATE_FIELD_KEY' && i.spans.some((s) => s.unitId === repeated.id))).toBe(true)
  expect(result.sourceIR!.issues.some((i) => i.code === 'FIELD_KEY_IDENTITY_UNKNOWN')).toBe(false)
})

it('malformed merge syntax is not published as a verified cell merge', async () => {
  const zip = await JSZip.loadAsync(await xlsxFixture())
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><mergeCells><mergeCell ref="A1:B2:C3"/></mergeCells></worksheet>'
  )
  const input = await file('bad-merge.xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(input.path, input.options)
  expect(result.sourceIR!.nodes.find((n) => n.cell?.address === 'A1')!.cell!.mergeRange).toBeNull()
  expect(result.sourceIR!.issues.map((i) => i.code)).toContain('MERGE_RANGE_AMBIGUOUS')
})

it('excessive merge lookup work is explicit while every native declaration and tail cell remains retained', async () => {
  const zip = await JSZip.loadAsync(await xlsxFixture())
  const rows = Array.from({ length: 2100 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i + 1}</v></c></row>`).join('')
  const merges = Array.from({ length: 2000 }, (_, i) => `<mergeCell ref="B${10000 + i * 2}:B${10001 + i * 2}"/>`).join('')
  zip.file('xl/worksheets/sheet1.xml', `<worksheet><sheetData>${rows}</sheetData><mergeCells>${merges}</mergeCells></worksheet>`)
  const input = await file('merge-work.xlsx', await zip.generateAsync({ type: 'nodebuffer' })),
    result = await parseXlsx(input.path, input.options)
  expect(result.sourceIR!.nodes.find((n) => n.cell?.address === 'A2100')!.cell!.cachedValue).toBe(2100)
  expect(result.sourceIR!.issues.map((i) => i.code)).toContain('MERGE_LOOKUP_UNAVAILABLE')
  const raw = readNativeArtifact(result.nativeArtifact).raw as { sheets: { merges: string[] }[] }
  expect(raw.sheets[0].merges).toHaveLength(2000)
  expect(nativeHash(await readFile(input.path))).toBe(input.sourceHash)
})

it('bound and unbound canonical coordinates share strict shape and A1/range refinements without pretend revisions', () => {
  const location = {
    kind: 'sheet',
    sheetId: 's',
    sheetName: 'Sheet',
    region: 'A1:B2',
    rowStart: 1,
    rowEnd: 2,
    columnStart: 1,
    columnEnd: 2,
    precision: 'unit',
    validationStatus: 'verified'
  }
  expect(UnboundSourceLocationSchema.safeParse(location).success).toBe(true)
  expect(UnboundSourceLocationSchema.safeParse({ ...location, revisionId: uuidv7() }).success).toBe(false)
  expect(SourceLocationSchema.safeParse(location).success).toBe(false)
  const invalid = [
    { ...location, columnEnd: 3 },
    { ...location, region: 'B2:A1' },
    { ...location, unknown: true },
    {
      kind: 'code',
      fileIdentity: 'f',
      byteStart: 2,
      byteEnd: 1,
      lineStart: 1,
      lineEnd: 1,
      precision: 'unit',
      validationStatus: 'verified'
    },
    { kind: 'field', fieldPath: ['a'], start: 4, end: 2, precision: 'unit', validationStatus: 'verified' }
  ]
  for (const value of invalid) {
    expect(UnboundSourceLocationSchema.safeParse(value).success).toBe(false)
    expect(SourceLocationSchema.safeParse({ ...value, revisionId: uuidv7() }).success).toBe(false)
  }
})

it('native protocol rejects cross-family coordinates, invalid ranges and version/engine mismatch before caller context', () => {
  const node: NativeNode = {
    key: 'a',
    parent: null,
    kind: 'code',
    text: 'x',
    issues: [],
    location: {
      kind: 'code',
      fileIdentity: 'f',
      byteStart: 0,
      byteEnd: 1,
      lineStart: 1,
      lineEnd: 1,
      precision: 'unit',
      validationStatus: 'verified'
    }
  }
  expect(() => createNativeArtifact('csv', Buffer.from('x'), { name: 'jiwei-csv', version: 'native-v2' }, [node], {})).toThrow(
    'NATIVE_LOCATION_FORMAT_MISMATCH'
  )
  expect(() =>
    createNativeArtifact(
      'code',
      Buffer.from('x'),
      { name: 'jiwei-code-input', version: 'native-v2' },
      [{ ...node, location: { ...node.location, byteEnd: -1 } } as NativeNode],
      {}
    )
  ).toThrow()
  expect(() => createNativeArtifact('code', Buffer.from('x'), { name: 'pretend-ast', version: 'native-v2' }, [node], {})).toThrow(
    'NATIVE_ENGINE_IDENTITY_INVALID'
  )
  const artifact = createNativeArtifact('code', Buffer.from('x'), { name: 'jiwei-code-input', version: 'native-v2' }, [node], {})
  expect(() => readNativeArtifact({ ...artifact, version: 'native-document-v1' })).toThrow('NATIVE_ARTIFACT_IDENTITY_MISMATCH')
  expect(() => readNativeArtifact({ ...artifact, hash: '0'.repeat(64) })).toThrow('NATIVE_ARTIFACT_HASH_MISMATCH')
})
