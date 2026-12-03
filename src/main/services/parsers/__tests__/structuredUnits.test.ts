import { afterEach, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { v7 as uuidv7 } from 'uuid'
import { parseCode } from '../code'
import { nativeHash, readNativeArtifact, createNativeArtifact } from '../nativeDocument'
import { parseCsv } from '../csv'
import { buildCodeResults, buildCodeUnits } from '../codeUnits'
import { actualCst } from './cstFixture'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import type { SemanticUnit, SourceIR } from '../../../../shared/ragCore'
import { coverageMeasurement } from '../../knowledgeHealth/coverage'

const directories: string[] = []
async function input(ext: string, text: string) {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-structured-units-'))
  directories.push(directory)
  const path = join(directory, 'source.' + ext),
    bytes = Buffer.from(text)
  await writeFile(path, bytes)
  return {
    path,
    bytes,
    options: {
      nativeArtifact: true as const,
      codeStructure: true as const,
      sourceIRContext: {
        rootRef: { vaultId: 'structured-test', entityType: 'source' as const, entityId: 'source' },
        snapshotHash: nativeHash(bytes),
        parserProfileId: uuidv7(),
        revisionId: uuidv7()
      }
    }
  }
}
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
const values = (ir: SourceIR, unit: SemanticUnit) =>
  unit.orderedSpans.flatMap((span) => {
    const field = ir.nodes.find((node) => node.id === span.unitId)?.field
    return field ? [field.value] : []
  })

it('keeps nested JSON object records and every duplicate field occurrence rather than an object-map flattening', async () => {
  const file = await input(
    'json',
    '{"orders":[{"id":"001","nested":{"qty":0}},{"id":"002","active":false}],"dup":"first","dup":"last","nullable":null}'
  )
  const result = await parseCode(file.path, 'json', file.options)
  expect(result).toHaveProperty('semanticUnits')
  const ir = result.sourceIR!,
    units = result.semanticUnits!
  const record = units.find((unit) => unit.kind === 'record' && values(ir, unit).includes('001') && !values(ir, unit).includes('002'))!
  expect(record).toBeDefined()
  expect(values(ir, record)).toContain(0)
  const second = units.find((unit) => unit.kind === 'record' && values(ir, unit).includes('002') && !values(ir, unit).includes('001'))!
  expect(values(ir, second)).toContain(false)
  const duplicateValues = ir.nodes.filter((node) => node.field && ['first', 'last'].includes(String(node.field.value)))
  expect(duplicateValues).toHaveLength(2)
  for (const node of duplicateValues)
    expect(units.some((unit) => unit.kind === 'field' && unit.nativeRefs.some((span) => span.unitId === node.id))).toBe(true)
  expect(ir.issues.some((issue) => issue.code === 'DUPLICATE_FIELD_KEY')).toBe(true)
  expect(ir.contentInventory.expected.state).toBe('unknown')
  expect(nativeHash(await readFile(file.path))).toBe(file.options.sourceIRContext.snapshotHash)
})

it('preserves late nested structured records beyond a preview budget with original field ranges', async () => {
  const file = await input(
    'json',
    '\ufeff{\r\n"rows":[' +
      Array.from({ length: 300 }, (_, index) => JSON.stringify({ id: `row-${index}`, value: index, note: '😀' })).join(',\r\n') +
      ']}'
  )
  const result = await parseCode(file.path, 'json', file.options)
  expect(result).toHaveProperty('semanticUnits')
  const ir = result.sourceIR!,
    records = result.semanticUnits!.filter((unit) => unit.kind === 'record')
  const tail = records.find((unit) => values(ir, unit).includes('row-299') && !values(ir, unit).includes('row-0'))!
  expect(values(ir, tail)).toEqual(expect.arrayContaining(['row-299', 299, '😀']))
  const value = ir.nodes.find((node) => node.field?.value === 'row-299')!
  expect(value.nativeRefs[0].location).toMatchObject({ kind: 'field', precision: 'unit', validationStatus: 'verified' })
  expect(result.semanticUnits!.some((unit) => unit.nativeRefs.some((span) => span.unitId === value.id))).toBe(true)
})

it('keeps YAML records, duplicate values and unresolved alias or custom-tag evidence without executing it', async () => {
  const file = await input(
    'yaml',
    'rows:\n  - id: first\n    active: false\n  - id: last\n    qty: 0\ndup: one\ndup: two\ncycle: &cycle [*cycle]\ntagged: !private ignored\n'
  )
  const result = await parseCode(file.path, 'yaml', file.options)
  expect(result).toHaveProperty('semanticUnits')
  const ir = result.sourceIR!,
    records = result.semanticUnits!.filter((unit) => unit.kind === 'record')
  expect(
    records.some((unit) => values(ir, unit).includes('last') && values(ir, unit).includes(0) && !values(ir, unit).includes('first'))
  ).toBe(true)
  expect(ir.issues.map((issue) => issue.code)).toEqual(
    expect.arrayContaining(['DUPLICATE_FIELD_KEY', 'ALIAS_CYCLE_UNRESOLVED', 'CUSTOM_TAG_NOT_EXECUTED'])
  )
  const represented = new Set(result.semanticUnits!.flatMap((unit) => unit.nativeRefs.map((span) => span.unitId)))
  for (const node of ir.nodes.filter((node) => node.kind === 'field')) expect(represented.has(node.id)).toBe(true)
  expect(ir.capabilities.parse.status).toBe('partial')
})

it('keeps repeated XML elements as separate records with attributes and truthful unavailable byte offsets', async () => {
  const file = await input('xml', '<orders><order id="001"><qty>0</qty></order><order id="002"><qty>9</qty></order></orders>')
  const result = await parseCode(file.path, 'xml', file.options)
  expect(result).toHaveProperty('semanticUnits')
  const ir = result.sourceIR!,
    records = result.semanticUnits!.filter((unit) => unit.kind === 'record')
  expect(
    records.some((unit) => values(ir, unit).includes('001') && values(ir, unit).includes('0') && !values(ir, unit).includes('002'))
  ).toBe(true)
  expect(
    records.some((unit) => values(ir, unit).includes('002') && values(ir, unit).includes('9') && !values(ir, unit).includes('001'))
  ).toBe(true)
  expect(ir.issues.some((issue) => issue.code === 'XML_SOURCE_OFFSETS_UNAVAILABLE')).toBe(true)
  expect(ir.nodes.filter((node) => node.field).every((node) => node.nativeRefs[0].location.precision === 'unit')).toBe(true)
})

it('locates XML attributes and decoded text by their actual ordered namespace paths without inventing original-byte ranges', async () => {
  const file = await input(
      'xml',
      '<o:orders xmlns:o="urn:o"><o:order id="001"><o:qty>0</o:qty><o:label>A&amp;B😀</o:label></o:order><o:order id="002"><o:qty>9</o:qty></o:order></o:orders>'
    ),
    result = await parseCode(file.path, 'xml', file.options),
    ir = result.sourceIR!,
    location = (value: string) =>
      ir.nodes.find((node) => node.field?.value === value)!.nativeRefs.find((span) => span.location.kind === 'field')?.location
  expect(location('001')).toMatchObject({
    kind: 'field',
    fieldPath: ['o:orders', 0, 'o:order', 0, '@_id'],
    start: 0,
    end: 3,
    precision: 'unit',
    validationStatus: 'verified'
  })
  expect(location('002')).toMatchObject({
    kind: 'field',
    fieldPath: ['o:orders', 0, 'o:order', 1, '@_id'],
    start: 0,
    end: 3
  })
  expect(location('A&B😀')).toMatchObject({
    kind: 'field',
    fieldPath: ['o:orders', 0, 'o:order', 0, 'o:label', 1, '#text', 0],
    start: 0,
    end: 4
  })
  expect(location('9')).toMatchObject({
    kind: 'field',
    fieldPath: ['o:orders', 0, 'o:order', 1, 'o:qty', 0, '#text', 0],
    start: 0,
    end: 1
  })
  const layout = createLogicalContentLayout(ir, result.semanticUnits!, file.options.sourceIRContext.revisionId),
    record = result.semanticUnits!.find(
      (unit) => unit.kind === 'record' && values(ir, unit).includes('001') && !values(ir, unit).includes('002')
    )!,
    body = layout.content(layout.bodies.get(record.unitId)!)
  expect(body.match(/A&B😀/g)).toHaveLength(1)
  expect(ir.issues.some((issue) => issue.code === 'XML_SOURCE_OFFSETS_UNAVAILABLE')).toBe(true)
  const artifact = readNativeArtifact(result.nativeArtifact)
  expect((artifact.raw as { facts: { sourceRange: unknown }[] }).facts.slice(1).every((fact) => fact.sourceRange === null)).toBe(true)
  expect(nativeHash(await readFile(file.path))).toBe(file.options.sourceIRContext.snapshotHash)
})

it('keeps a whole multiline log stack as event context rather than 120-line fragments', async () => {
  const trace =
    '2026-10-28T10:00:00Z ERROR failed😀\r\nTraceback (most recent call last):\r\n' +
    Array.from({ length: 260 }, (_, index) => `  File "generated.py", line ${index + 1}, in frame_${index}`).join('\r\n') +
    '\r\nValueError: LAST_TRACE\r\n'
  const tail = '2026-10-28T10:00:01Z INFO recovered\r\n',
    file = await input('log', '\ufeff' + trace + tail),
    result = await parseCode(file.path, 'log', file.options)
  expect(result).toHaveProperty('semanticUnits')
  const ir = result.sourceIR!,
    records = result.semanticUnits!.filter((unit) => unit.kind === 'record')
  expect(records).toHaveLength(2)
  const layout = createLogicalContentLayout(ir, result.semanticUnits!, file.options.sourceIRContext.revisionId),
    recordText = records.map((unit) => layout.content(layout.bodies.get(unit.unitId)!))
  expect(recordText[0]).toContain('frame_259')
  expect(recordText[0]).toContain('LAST_TRACE')
  expect(recordText[0]).not.toContain('recovered')
  expect(recordText[1]).toContain('recovered')
  expect(recordText).toEqual([trace, tail])
  const original = [...new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)]
  for (const [index, unit] of records.entries()) {
    const characters = unit.orderedSpans.find((span) => span.location.kind === 'text')?.location
    expect(characters, 'each complete event retains its actual original decoded-character location').toBeDefined()
    if (characters?.kind !== 'text') throw new Error('Original text location missing')
    expect(characters).toMatchObject({ precision: 'exact', validationStatus: 'verified' })
    expect(original.slice(characters.start, characters.end).join('')).toBe(recordText[index])
    expect(unit.nativeRefs.some((span) => span.location.kind === 'code' && span.location.byteStart! >= 3)).toBe(true)
  }
  expect(ir.capabilities.parse.status).toBe('partial')
})

it('accounts the 63 literal v31 Rust source characters without claiming admitted syntax or model coverage', async () => {
  const text = 'fn main() { /* UNKNOWN_GRAMMAR_FACT */ println!("thirteen"); }\n',
    file = await input('rs', text),
    parsed = await parseCode(file.path, 'rs', file.options),
    result = buildCodeResults(parsed.nativeArtifact, {
      ...file.options.sourceIRContext,
      sourceEpoch: 1,
      policyEpoch: 1,
      recipeId: uuidv7(),
      embeddingProfileId: null
    }),
    ir = result.sourceIR.data!,
    inventory = ir.contentInventory
  expect(nativeHash(file.bytes)).toBe('4096c8bdd7fb668308e0b38f28ec7a29711204c0afac4e656f19271e53c3d4b7')
  expect(coverageMeasurement(inventory, inventory.represented.spans)).toEqual({
    value: { state: 'known', value: 63, unit: 'char' },
    denominator: { state: 'known', value: 63, unit: 'char' }
  })
  expect(ir.nodes[0].text).toBe(text)
  expect(ir.nodes[0].nativeRefs[0].location).toMatchObject({ kind: 'code', byteStart: 0, byteEnd: 63 })
  expect(ir.capabilities.parse).toEqual({ status: 'partial', reasonCode: 'SYNTAX_ENGINE_NOT_RUN' })
  expect(ir.issues.some((issue) => issue.code === 'SYNTAX_UNAVAILABLE')).toBe(true)
  expect(result.semanticUnits.data!.some((unit) => unit.kind === 'code_symbol')).toBe(false)
  expect(result.sourceIR.status).toBe('partial')
  expect(inventory.lexicalIndexed.spans).toEqual([])
  expect(inventory.vectorIndexed.spans).toEqual([])
})

it('keeps an unknown grammar full-source and explicitly partial without fabricating syntax units', async () => {
  const text = '\ufeff// 😀\r\n' + Array.from({ length: 600 }, (_, index) => `unknown_${index}`).join('\r\n')
  const file = await input('unadmitted', text),
    result = await parseCode(file.path, 'unadmitted', file.options)
  expect(result).toHaveProperty('semanticUnits')
  expect(result.semanticUnits!.some((unit) => unit.kind === 'code_symbol')).toBe(false)
  expect(result.semanticUnits!.filter((unit) => unit.kind === 'native_block')).toHaveLength(1)
  expect(result.sourceIR!.nodes.some((node) => node.text?.includes('unknown_599'))).toBe(true)
  expect(result.sourceIR!.issues.some((issue) => issue.code === 'SYNTAX_UNAVAILABLE')).toBe(true)
  expect(result.sourceIR!.capabilities.parse.status).toBe('partial')
  expect(coverageMeasurement(result.sourceIR!.contentInventory, result.sourceIR!.contentInventory.represented.spans)).toEqual({
    value: { state: 'known', value: [...text.slice(1)].length, unit: 'char' },
    denominator: { state: 'known', value: [...text.slice(1)].length, unit: 'char' }
  })
})

it('keeps code coverage unknown without an exact original byte mapping or with a mismatched native range', async () => {
  const file = await input('rs', 'placeholder'),
    gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4])
  await writeFile(file.path, gbk)
  file.options.sourceIRContext.snapshotHash = nativeHash(gbk)
  const decoded = await parseCode(file.path, 'rs', file.options)
  expect(decoded.sourceIR!.nodes[0].text).toBe('中文')
  expect(decoded.sourceIR!.contentInventory.expected.state).toBe('unknown')

  const exact = await input('rs', 'same bytes\r\n'),
    parsed = await parseCode(exact.path, 'rs', exact.options),
    payload = readNativeArtifact(parsed.nativeArtifact),
    artifact = createNativeArtifact(
      'code',
      exact.bytes,
      payload.engine,
      payload.nodes.map((node) => ({
        ...node,
        location: {
          kind: 'code',
          fileIdentity: nativeHash(exact.bytes),
          lineStart: 1,
          lineEnd: 2,
          byteStart: 1,
          byteEnd: exact.bytes.length,
          precision: 'unit',
          validationStatus: 'verified'
        }
      })),
      payload.raw
    )
  expect(buildCodeUnits(artifact, exact.options.sourceIRContext).sourceIR.contentInventory.expected.state).toBe('unknown')
})

it('requires code semantic context before processing and keeps the actual source hash binding', async () => {
  const file = await input('json', '{"id":1}')
  let failure: unknown
  try {
    await parseCode(file.path, 'json', { nativeArtifact: true, codeStructure: true })
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toBe('NATIVE_CODE_CONTEXT_REQUIRED')
})

it('continues rejecting XML entities in the semantic path instead of an executable fallback', async () => {
  const file = await input('xml', '<!DOCTYPE r [<!ENTITY external SYSTEM "file:///not-granted">]><r>&external;</r>')
  await expect(parseCode(file.path, 'xml', file.options)).rejects.toThrow('XML')
})

it('rejects conflicting family options on a direct table parser instead of ignoring codeStructure', async () => {
  const file = await input('csv', 'name,value\nfirst,1')
  let failure: unknown
  try {
    await parseCsv(file.path, 'input.csv', { ...file.options, tableStructure: true })
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toBe('NATIVE_PROTOCOL_OPTIONS_INVALID')
})

it('rejects a mismatched source snapshot in the code semantic option', async () => {
  const file = await input('json', '{"id":1}')
  await expect(
    parseCode(file.path, 'json', { ...file.options, sourceIRContext: { ...file.options.sourceIRContext, snapshotHash: 'f'.repeat(64) } })
  ).rejects.toThrow('NATIVE_SOURCE_HASH_MISMATCH')
})

const syntaxEnabled = process.env.JIWEI_SYNTAX_INTEGRATION === '1'
async function syntaxInput(ext: string, language: string, text: string) {
  const file = await input(ext, text),
    native = await parseCode(file.path, ext, { nativeArtifact: true }),
    payload = readNativeArtifact(native.nativeArtifact)
  const syntax = actualCst(file.bytes, language, file.path)
  const artifact = (packet = syntax) =>
    createNativeArtifact('code', file.bytes, payload.engine, payload.nodes, { ...(payload.raw as Record<string, unknown>), syntax: packet })
  return { ...file, syntax, artifact }
}

it.runIf(syntaxEnabled)('keeps an assigned TSX arrow symbol and its original complete expression', async () => {
  const file = await syntaxInput(
    'tsx',
    'tsx',
    '\ufeff// view data\r\nexport const View = (props: {value: string}) => <div>{props.value}</div>;\r\n'
  )
  const result = buildCodeUnits(file.artifact(), file.options.sourceIRContext)
  const arrow = result.semanticUnits.find(
    (unit) =>
      unit.kind === 'code_symbol' && unit.nativeRefs.some((span) => span.location.kind === 'code' && span.location.symbol === 'View')
  )!
  expect(arrow).toBeDefined()
  expect(result.sourceIR.nodes.find((node) => node.id === arrow.orderedSpans[0].unitId)?.text).toContain('<div>{props.value}</div>')
})

it.runIf(syntaxEnabled)('keeps class scope headers and adjacent comments as source-backed method context', async () => {
  const file = await syntaxInput(
    'ts',
    'typescript',
    'class Example {\n  // explanation, never an instruction\n  run(value: number): number { return value + 1; }\n}\n'
  )
  const result = buildCodeUnits(file.artifact(), file.options.sourceIRContext),
    ir = result.sourceIR
  const method = result.semanticUnits.find(
    (unit) => unit.kind === 'code_symbol' && unit.nativeRefs.some((span) => span.location.kind === 'code' && span.location.symbol === 'run')
  )!
  expect(method).toBeDefined()
  const context = method.relations.map((relation) => ({
    state: relation.validationState,
    text: ir.nodes.find((node) => node.id === relation.to.unitId)?.text
  }))
  expect(context).toContainEqual(expect.objectContaining({ state: 'verified', text: expect.stringContaining('class Example') }))
  expect(context).toContainEqual(
    expect.objectContaining({ state: 'suggested', text: expect.stringContaining('explanation, never an instruction') })
  )
})

it.runIf(syntaxEnabled)('retains actual malformed syntax as explicit partial evidence without losing the original source', async () => {
  const file = await syntaxInput('py', 'python', '\ufeffdef broken(:\r\n    value = "😀"\r\n    return value\r\n')
  const result = buildCodeUnits(file.artifact(), file.options.sourceIRContext)
  expect(result.sourceIR.capabilities.parse.status).toBe('partial')
  expect(result.sourceIR.issues.some((issue) => issue.code === 'CST_SYNTAX_ERRORS_PRESENT')).toBe(true)
  expect(result.sourceIR.nodes[0].text).toContain('return value')
  // The 49 original code points survive intact even though the grammar has errors.
  expect(coverageMeasurement(result.sourceIR.contentInventory, result.sourceIR.contentInventory.represented.spans)).toEqual({
    value: { state: 'known', value: 49, unit: 'char' },
    denominator: { state: 'known', value: 49, unit: 'char' }
  })
})

it.runIf(syntaxEnabled)('retains a genuine parser ERROR root as partial original syntax evidence', async () => {
  const file = await syntaxInput('py', 'python', 'def broken(:\n  return (\n')
  const syntax = file.syntax as { hasError: boolean; nodes: { type: string; error: boolean }[] }
  expect(syntax.hasError).toBe(true)
  expect(syntax.nodes[0]).toMatchObject({ type: 'ERROR', error: true })
  const result = buildCodeUnits(file.artifact(), file.options.sourceIRContext)
  expect(result.sourceIR.nodes[0].text).toBe('def broken(:\n  return (\n')
  expect(result.sourceIR.issues.map((issue) => issue.code)).toContain('CST_SYNTAX_ERRORS_PRESENT')
  expect(result.sourceIR.capabilities.parse.status).toBe('partial')
  expect(result.semanticUnits.some((unit) => unit.kind === 'code_symbol')).toBe(false)
})

it.runIf(syntaxEnabled)('maps independently counted BOM CRLF and nonBMP source endpoints for a real function', async () => {
  const file = await syntaxInput('py', 'python', '\ufeff# 😀\r\ndef f():\r\n    return "中😀"\r\n')
  // Literal counts: 3-byte BOM + 6-byte comment + 2-byte CRLF; function is 30 bytes,
  // 25 codepoints and 26 UTF16 units. These expectations do not use the mapper.
  expect(file.bytes.length).toBe(43)
  const result = buildCodeUnits(file.artifact(), file.options.sourceIRContext)
  const unit = result.semanticUnits.find((unit) => unit.kind === 'code_symbol')!
  expect(unit.orderedSpans[0].location).toMatchObject({
    kind: 'code',
    byteStart: 11,
    byteEnd: 41,
    lineStart: 2,
    lineEnd: 3,
    symbol: 'f'
  })
  const node = result.sourceIR.nodes.find((node) => node.id === unit.unitId)!
  expect(node.text).toBe('def f():\r\n    return "中😀"')
  const map = result.sourceIR.sourceMaps.find((map) => map.nativeSpan.unitId === node.id)!
  expect(map.canonicalEnd - map.canonicalStart).toBe(25)
  expect(map.utf8End! - map.utf8Start!).toBe(30)
  expect(map.utf16End! - map.utf16Start!).toBe(26)
  const raw = readNativeArtifact(file.artifact()).raw as { range: unknown }
  expect(raw.range).toMatchObject({
    byteStart: 3,
    byteEnd: 43,
    utf16Start: 0,
    utf16End: 34,
    codepointStart: 0,
    codepointEnd: 32,
    lineStart: 1,
    lineEnd: 4
  })
})

it.runIf(syntaxEnabled)('rejects foreign CST snapshots, unsupported grammar versions and impossible original UTF8 ranges', async () => {
  const file = await syntaxInput('py', 'python', '# 😀\r\ndef sample(value):\r\n    return value\r\n')
  const original = file.syntax as { sourceHash: string; grammar: { version: string }; nodes: { startByte: number; startPoint: number[] }[] }
  const foreign = structuredClone(original)
  foreign.sourceHash = 'f'.repeat(64)
  expect(() => buildCodeUnits(file.artifact(foreign), file.options.sourceIRContext)).toThrow('NATIVE_CST_SOURCE_BINDING_INVALID')
  const version = structuredClone(original)
  version.grammar.version = '999.0.0'
  expect(() => buildCodeUnits(file.artifact(version), file.options.sourceIRContext)).toThrow('NATIVE_CST_GRAMMAR_MISMATCH')
  const range = structuredClone(original)
  const comment = range.nodes.find((node) => node.startByte === 0 && node.startPoint[0] === 0 && node !== range.nodes[0])!
  comment.startByte = 3 // inside the emoji byte sequence
  expect(() => buildCodeUnits(file.artifact(range), file.options.sourceIRContext)).toThrow('NATIVE_CST_RANGE_INVALID')
})
it.runIf(syntaxEnabled).each([
  [
    'py',
    'python',
    '\ufeff# 中文 😀\r\nimport math\r\n# measured routine\r\ndef 长函数(value):\r\n' +
      Array.from({ length: 400 }, (_, index) => `    value += ${index}`).join('\r\n') +
      '\r\n    return value\r\n',
    '长函数'
  ],
  [
    'js',
    'javascript',
    '\ufeff// 😀\r\n// measured routine\r\nfunction longFunction(value) {\r\n' +
      Array.from({ length: 400 }, (_, index) => `  value += ${index};`).join('\r\n') +
      '\r\n  return value;\r\n}\r\n',
    'longFunction'
  ],
  [
    'ts',
    'typescript',
    '\ufeff// 😀\r\n// measured routine\r\nexport function longFunction(value: number): number {\r\n' +
      Array.from({ length: 400 }, (_, index) => `  value += ${index};`).join('\r\n') +
      '\r\n  return value;\r\n}\r\n',
    'longFunction'
  ]
])(
  'derives complete CST symbols and comments from actual pinned grammar (%s)',
  async (ext, language, text, symbol) => {
    const file = await input(ext, text),
      original = await parseCode(file.path, ext, { nativeArtifact: true })
    const payload = readNativeArtifact(original.nativeArtifact),
      syntax = actualCst(file.bytes, language, file.path)
    const enriched = createNativeArtifact('code', file.bytes, payload.engine, payload.nodes, {
      ...(payload.raw as Record<string, unknown>),
      syntax
    })
    expect(() => buildCodeUnits(enriched, file.options.sourceIRContext)).not.toThrow()
    const result = buildCodeUnits(enriched, file.options.sourceIRContext),
      ir = result.sourceIR
    const unit = result.semanticUnits.find(
      (unit) =>
        unit.kind === 'code_symbol' && unit.nativeRefs.some((span) => span.location.kind === 'code' && span.location.symbol === symbol)
    )!
    expect(unit).toBeDefined()
    const node = ir.nodes.find((node) => node.id === unit.orderedSpans[0].unitId)!
    expect(node.text).toContain('value += 399')
    expect(node.text).toContain('return value')
    const location = unit.orderedSpans[0].location
    expect(location.kind).toBe('code')
    if (location.kind === 'code') {
      expect(file.bytes.subarray(location.byteStart, location.byteEnd).toString('utf8')).toBe(node.text)
      expect(location.lineEnd - location.lineStart).toBeGreaterThan(400)
      const before = file.bytes.subarray(3, location.byteStart).toString('utf8')
      const map = ir.sourceMaps.find((map) => map.nativeSpan.unitId === node.id)!
      expect(before).toContain('😀')
      expect(map.canonicalEnd - map.canonicalStart).toBe([...node.text!].length)
    }
    expect(ir.nodes.some((node) => node.text?.includes('measured routine') && node.id !== ir.nodes[0].id)).toBe(true)
    expect(ir.issues.some((issue) => issue.code === 'SYNTAX_UNAVAILABLE')).toBe(false)
    expect(nativeHash(await readFile(file.path))).toBe(file.options.sourceIRContext.snapshotHash)
  },
  30000
)
