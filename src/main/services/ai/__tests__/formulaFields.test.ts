import { afterEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import JSZip from 'jszip'
import { v7 as uuidv7 } from 'uuid'
import type { EmbeddingProfile } from '../../../../shared/ragCore'
import { parseXlsx } from '../../parsers/xlsx'
import { xlsxFixture } from '../../parsers/__tests__/fixtures'
import { buildRetrievalProjections } from '../projections'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { serializeLexicalInput, LEXICAL_SERIALIZATION } from '../../../lib/lexical'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
const count = async (text: string) => ({ state: 'known' as const, value: Buffer.byteLength(text), unit: 'tokens' as const })

async function workbook() {
  const zip = await JSZip.loadAsync(await xlsxFixture(1))
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData>' +
      '<row r="2"><c r="B2"><v>0</v></c><c r="C2"><f>B2+1</f><v>1</v></c><c r="D2"><f>1/0</f></c></row>' +
      '<row r="8"><c r="D8"><f>SUM(B2,1)</f></c></row>' +
      '</sheetData></worksheet>'
  )
  const bytes = await zip.generateAsync({ type: 'nodebuffer' }),
    directory = await mkdtemp(join(tmpdir(), 'jiwei-formula-fields-')),
    path = join(directory, 'formulas.xlsx'),
    revisionId = uuidv7()
  directories.push(directory)
  await writeFile(path, bytes)
  const parsed = await parseXlsx(path, {
      nativeArtifact: true,
      tableStructure: true,
      sourceIRContext: {
        rootRef: { vaultId: 'formula-engineering', entityType: 'source', entityId: 'workbook' },
        snapshotHash: sha(bytes),
        revisionId,
        parserProfileId: uuidv7()
      }
    }),
    sourceIR = parsed.sourceIR!,
    semanticUnits = parsed.semanticUnits!,
    profile: EmbeddingProfile = {
      id: uuidv7(),
      model: { mode: 'local', artifactHash: 'a'.repeat(64), modelId: 'unit-byte-counter' },
      adapter: 'unit-test',
      adapterVersion: '1',
      normalizationVersion: '1',
      serializationVersion: 'literal-title-context-v1',
      queryInstruction: 'query: ',
      documentInstruction: 'passage: ',
      titleTemplate: 'title: {title}\n',
      contextTemplate: 'context: {context}\n',
      tokenizer: { id: 'unit-byte-counter', version: '1', artifactHash: null, specialTokenRules: 'none' },
      maxInputTokens: { state: 'known', value: 8192 },
      outputDimension: 2,
      distanceMetric: 'cosine',
      normalize: true,
      mrl: { enabled: false }
    }
  return {
    bytes,
    path,
    sourceIR,
    semanticUnits,
    revisionId,
    profile,
    recipeId: uuidv7(),
    sourceEpoch: 1,
    policyEpoch: 1,
    title: 'Original workbook'
  }
}

it('carries actual formula/cache fields through table semantic units without manufacturing a body', async () => {
  const input = await workbook(),
    missing = input.sourceIR.nodes.find((node) => node.cell?.address === 'D2')!,
    onlyFormula = input.sourceIR.nodes.find((node) => node.cell?.address === 'D8')!,
    record = input.semanticUnits.find((unit) => unit.kind === 'record' && unit.nativeRefs.some((span) => span.unitId === missing.id))!,
    emptyRecord = input.semanticUnits.find(
      (unit) => unit.kind === 'record' && unit.nativeRefs.some((span) => span.unitId === onlyFormula.id)
    )!
  expect(missing).toMatchObject({ text: null, cell: { address: 'D2', formula: '1/0', cachedValue: null, display: null } })
  expect(record).toMatchObject({
    nativeCellFields: expect.arrayContaining([
      {
        nativeRef: missing.nativeRefs[0],
        cell: expect.objectContaining({ address: 'D2', formula: '1/0', cachedValue: null, cacheState: 'missing' })
      }
    ])
  })
  expect(createLogicalContentLayout(input.sourceIR, input.semanticUnits, input.revisionId).bodies.get(emptyRecord.unitId)).toEqual([])
  expect(onlyFormula.text).toBeNull()
  expect(sha(await readFile(input.path))).toBe(sha(input.bytes))
})

it('counts and hashes full typed fields including a formula-only record, with native field coverage', async () => {
  const input = await workbook(),
    before = JSON.stringify(input.sourceIR),
    plan = await buildRetrievalProjections(input, { count, assertCurrent() {} }),
    d8 = input.sourceIR.nodes.find((node) => node.cell?.address === 'D8')!,
    record = input.semanticUnits.find((unit) => unit.kind === 'record' && unit.nativeRefs.some((span) => span.unitId === d8.id))!
  expect(plan.result.status).toBe('complete')
  expect(plan.inputs.some((item) => item.input.text.includes('"formula":"1/0"'))).toBe(true)
  const projection = plan.result.data!.find((item) => item.semanticUnitId === record.unitId)!
  expect(projection).toBeDefined()
  expect(projection).toMatchObject({
    orderedSourceSpans: [d8.nativeRefs[0]],
    encodedNativeFields: [
      expect.objectContaining({
        nativeRef: d8.nativeRefs[0],
        fields: expect.arrayContaining(['address', 'formula', 'cacheState', 'cachedValue'])
      })
    ]
  })
  const encoded = plan.inputs.find((item) => item.projectionId === projection.projectionId)!.input
  expect(encoded.text).toContain('"formula":"SUM(B2,1)"')
  expect(encoded.text).toContain('"cachedValue":null')
  expect(encoded.text).toContain('"cacheState":"missing"')
  for (const item of plan.inputs) {
    expect(item.input.tokens).toMatchObject({ state: 'known', value: Buffer.byteLength(item.input.text) })
    expect(item.input.actualInputHash).toBe(sha(item.input.text))
  }
  expect(JSON.stringify(input.sourceIR)).toBe(before)
})

it('retrieves real typed formula/address fields through the production lexical serializer and SQL predicates', async () => {
  const input = await workbook(),
    d8 = input.sourceIR.nodes.find((node) => node.cell?.address === 'D8')!,
    unit = input.semanticUnits.find((unit) => unit.kind === 'record' && unit.nativeRefs.some((span) => span.unitId === d8.id))!,
    auxiliary = JSON.stringify({ serializationVersion: 'semantic-unit-v1', unit }),
    indexed = serializeLexicalInput(LEXICAL_SERIALIZATION, '', auxiliary, unit),
    db = new Database(':memory:')
  try {
    registerPayloadFunctions(db)
    db.exec("CREATE VIRTUAL TABLE formula_fts USING fts5(text,identifiers,fields,tokenize='trigram')")
    db.prepare('INSERT INTO formula_fts(rowid,text,identifiers,fields) VALUES(1,?,?,?)').run(
      indexed.text,
      indexed.identifiers,
      indexed.fields
    )
    expect(db.prepare('SELECT rowid FROM formula_fts WHERE formula_fts MATCH ?').all('"sum"')).toEqual([{ rowid: 1 }])
    const inputJson = db
      .prepare('SELECT rag_lexical_input(?,?,?,?,?,?,?,?) AS result')
      .get(
        LEXICAL_SERIALIZATION,
        Buffer.from(''),
        sha(''),
        Buffer.from(auxiliary),
        sha(auxiliary),
        indexed.inputHash,
        unit.unitId,
        unit.revisionId
      ) as { result: string }
    expect(JSON.parse(inputJson.result).state).toBe('available')
    expect(db.prepare("SELECT rag_exact_match(json_extract(?, '$.searchText'), ?) AS found").get(inputJson.result, 'D8')).toEqual({
      found: 1
    })
    expect(db.prepare("SELECT rag_exact_match(json_extract(?, '$.searchText'), ?) AS found").get(inputJson.result, 'SUM(B2,1)')).toEqual({
      found: 1
    })
    expect(indexed.text).toBe('')
  } finally {
    db.close()
  }
})

it('rejects tampered field values even when the same literal is present in the title', async () => {
  const input = await workbook(),
    record = input.semanticUnits.find(
      (unit) => unit.kind === 'record' && unit.nativeCellFields?.some((item) => item.cell.address === 'D8')
    )!
  record.nativeCellFields![0].cell.formula = 'TAMPERED_FORMULA'
  input.title = 'TAMPERED_FORMULA'
  await expect(buildRetrievalProjections(input, { count, assertCurrent() {} })).rejects.toThrow('PROJECTION_NATIVE_CELL_FIELD_MISMATCH')
})

it('rejects a disabled null-text cell that is still included in an enabled row', async () => {
  const input = await workbook(),
    d2 = input.sourceIR.nodes.find((node) => node.cell?.address === 'D2')!
  input.semanticUnits.push({
    unitId: uuidv7(),
    revisionId: input.revisionId,
    kind: 'field',
    nativeRefs: d2.nativeRefs,
    orderedSpans: d2.nativeRefs,
    parent: null,
    children: [],
    relations: [],
    basis: 'human',
    manualConstraintRefs: [],
    enabled: false
  })
  await expect(buildRetrievalProjections(input, { count, assertCurrent() {} })).rejects.toThrow('PROJECTION_UNIT_ENABLE_CONFLICT')
})

it('reports an indivisible over-capacity formula as uncovered while retaining other field projections', async () => {
  const input = await workbook(),
    d8 = input.sourceIR.nodes.find((node) => node.cell?.address === 'D8')!,
    record = input.semanticUnits.find(
      (unit) => unit.kind === 'record' && unit.nativeCellFields?.some((item) => item.cell.address === 'D8')
    )!,
    formula = 'SUM(' + 'B2,'.repeat(1800) + '1)'
  d8.cell!.formula = formula
  record.nativeCellFields!.find((item) => item.nativeRef.unitId === d8.id)!.cell.formula = formula
  const navigation = input.semanticUnits.find(
    (unit) => unit.projectionRole === 'navigation' && unit.nativeCellFields?.some((item) => item.nativeRef.unitId === d8.id)
  )!
  navigation.nativeCellFields!.find((item) => item.nativeRef.unitId === d8.id)!.cell.formula = formula
  input.profile = { ...input.profile, maxInputTokens: { state: 'known', value: 1400 } }
  const plan = await buildRetrievalProjections(input, { count, assertCurrent() {} })
  expect(plan.result.status).toBe('partial')
  expect(plan.coverage.nativeFields).toContainEqual(
    expect.objectContaining({ unitId: record.unitId, field: 'formula', state: 'uncovered', reasonCode: 'NATIVE_FIELD_ATOM_OVERSIZE' })
  )
  expect(plan.coverage.nativeFields).toContainEqual(
    expect.objectContaining({ unitId: record.unitId, field: 'cacheState', state: 'encoded' })
  )
  expect(plan.inputs.every((item) => !item.input.text.includes(formula.slice(0, 100)))).toBe(true)
  expect(plan.inputs.every((item) => item.input.tokens.state === 'known' && item.input.tokens.value <= 1400)).toBe(true)
  expect(d8.text).toBeNull()
})

it('retains old lexical inputs and marks metadata without typed proof unknown', async () => {
  const input = await workbook(),
    d8 = input.sourceIR.nodes.find((node) => node.cell?.address === 'D8')!,
    record = input.semanticUnits.find(
      (unit) => unit.kind === 'record' && unit.nativeCellFields?.some((item) => item.cell.address === 'D8')
    )!
  for (const unit of input.semanticUnits) delete unit.nativeCellFields
  const auxiliary = JSON.stringify({ serializationVersion: 'semantic-unit-v1', unit: record }),
    old = serializeLexicalInput('chunk-fields-v2', '', auxiliary, record),
    plan = await buildRetrievalProjections(input, { count, assertCurrent() {} })
  expect(old.fields).toBe('销售')
  expect(old.inputHash).toBe(sha(JSON.stringify(['chunk-fields-v2', 'width-ascii-case-v1', '', auxiliary, '', '', '销售'])))
  expect(plan.coverage.nativeFields).toContainEqual(
    expect.objectContaining({ unitId: record.unitId, nativeRef: d8.nativeRefs[0], field: 'formula', state: 'unknown' })
  )
  expect(plan.inputs.some((item) => item.input.text.includes('SUM(B2,1)'))).toBe(false)
})

it('includes required null-body cell fields with native context refs and rejects their disablement', async () => {
  const input = await workbook(),
    d2 = input.sourceIR.nodes.find((node) => node.cell?.address === 'D2')!,
    d8 = input.sourceIR.nodes.find((node) => node.cell?.address === 'D8')!,
    source = input.semanticUnits.find((unit) => unit.kind === 'record' && unit.orderedSpans.some((ref) => ref.unitId === d2.id))!,
    context = input.semanticUnits.find((unit) => unit.kind === 'record' && unit.orderedSpans.some((ref) => ref.unitId === d8.id))!
  source.relations.push({
    id: uuidv7(),
    from: d2.nativeRefs[0],
    to: d8.nativeRefs[0],
    type: 'requires_context',
    basis: 'parser',
    validationState: 'verified',
    version: 1
  })
  const plan = await buildRetrievalProjections(input, { count, assertCurrent() {} }),
    projection = plan.result.data!.find(
      (item) => item.semanticUnitId === source.unitId && item.encodedNativeFields?.some((field) => field.nativeRef.unitId === d2.id)
    )!,
    actual = plan.inputs.find((item) => item.projectionId === projection.projectionId)!.input
  expect(projection.contextRefs).toContainEqual(d8.nativeRefs[0])
  expect(actual.text).toContain('"formula":"SUM(B2,1)"')
  expect(actual.text).toContain('"formula":"1/0"')
  context.enabled = false
  await expect(buildRetrievalProjections(input, { count, assertCurrent() {} })).rejects.toThrow('PROJECTION_REQUIRED_CONTEXT_DISABLED')
})

it('does not infer a missing legacy cache state merely from null', async () => {
  const input = await workbook(),
    d8 = input.sourceIR.nodes.find((node) => node.cell?.address === 'D8')!
  delete d8.cell!.cacheState
  for (const unit of input.semanticUnits)
    for (const fields of unit.nativeCellFields ?? []) if (fields.nativeRef.unitId === d8.id) delete fields.cell.cacheState
  const plan = await buildRetrievalProjections(input, { count, assertCurrent() {} }),
    encoded = plan.inputs.find((item) => item.input.text.includes('SUM(B2,1)'))!.input
  expect(encoded.text).toContain('"cacheState":"unknown"')
  expect(encoded.text).toContain('"cachedValue":null')
})
