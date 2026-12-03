import { afterEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { v7 as uuidv7 } from 'uuid'
import type { EmbeddingProfile, SourceSpanRef } from '../../src/shared/ragCore'
import { parseXlsx } from '../../src/main/services/parsers/xlsx'
import { buildRetrievalProjections } from '../../src/main/services/ai/projections'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { tableProjectionWorkbook } from './knowledgeHealthTables'
import { freezeSemanticCorpus } from './ragSemanticCorpus'
import { analyseSemanticOriginalSnapshot, type SemanticSnapshot } from './ragSemanticAnalysis'

const directories: string[] = [],
  hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function fixture(title = 'Generated workbook', representation: 'legacy_body' | 'native_fields' = 'legacy_body') {
  const directory = await mkdtemp(join(tmpdir(), 'rag-formula-input-evidence-')),
    path = join(directory, 'original.xlsx'),
    bytes = await tableProjectionWorkbook(),
    originalHash = hash(bytes),
    revisionId = uuidv7()
  directories.push(directory)
  await writeFile(path, bytes)
  // Freeze the independent OOXML assertions before calling the production parser.
  const corpus = await freezeSemanticCorpus({
      version: 'formula-input-evidence-v1',
      sources: [{ key: 'workbook', path, format: 'xlsx', originalHash, origin: 'authored_fixture', privacy: 'local_only' }],
      cases: [
        {
          id: 'formula-caches',
          sourceKey: 'workbook',
          scenario: 'original-formulas-and-unavailable-cache-are-not-leaf-text',
          expectedCapability: 'partial',
          gold: {
            state: 'draft',
            author: 'generated-OOXML-contract',
            basis: 'C2 and D2 original XML fields; no model or human quality claim.',
            question: 'What are the original formulas and cache states of C2 and D2? Do not calculate them.',
            expectedAnswer: 'C2 formula B2+1 has cache 1; D2 formula 1/0 has no cached value.',
            facts: [
              {
                id: 'cached',
                quote: 'FIRST_TABLE_FACT',
                required: ['FIRST_TABLE_FACT'],
                location: { kind: 'sheet', sheetName: 'Measures' },
                cell: { address: 'C2', formula: 'B2+1', cachedValue: 1 }
              },
              {
                id: 'missing-cache',
                quote: 'FIRST_TABLE_FACT',
                required: ['FIRST_TABLE_FACT'],
                location: { kind: 'sheet', sheetName: 'Measures' },
                cell: { address: 'D2', formula: '1/0', cachedValue: null }
              }
            ]
          }
        }
      ]
    }),
    parsed = await parseXlsx(path, {
      nativeArtifact: true,
      tableStructure: true,
      sourceIRContext: {
        rootRef: { vaultId: 'formula-input-engineering', entityType: 'source', entityId: uuidv7() },
        snapshotHash: originalHash,
        revisionId,
        parserProfileId: uuidv7()
      }
    })
  if (!parsed.sourceIR || !parsed.semanticUnits) throw new Error('REAL_XLSX_PARSER_RESULT_REQUIRED')
  // Retain the historical body-only representation as an explicit fixture.
  // Its original cell facts are unchanged, but those old unit rows had no
  // typed field descriptors. Current production inputs are tested separately.
  const units = parsed.semanticUnits.map((unit) => {
      const copy = structuredClone(unit)
      if (representation === 'legacy_body') Reflect.deleteProperty(copy, 'nativeCellFields')
      return copy
    }),
    profile: EmbeddingProfile = {
      id: uuidv7(),
      model: { mode: 'local', artifactHash: 'a'.repeat(64), modelId: 'offline-serializer-only-no-model' },
      adapter: 'offline-unit-transport',
      adapterVersion: '1',
      normalizationVersion: '1',
      serializationVersion: 'literal-title-context-v1',
      queryInstruction: 'query: ',
      documentInstruction: 'passage: ',
      titleTemplate: 'title: {title}\n',
      contextTemplate: 'context: {context}\n',
      tokenizer: { id: 'offline-byte-count', version: '1', artifactHash: null, specialTokenRules: 'no-model-contract' },
      maxInputTokens: { state: 'known', value: 4096 },
      outputDimension: 2,
      distanceMetric: 'cosine',
      normalize: true,
      mrl: { enabled: false }
    },
    plan = await buildRetrievalProjections(
      {
        sourceIR: parsed.sourceIR,
        semanticUnits: units,
        profile,
        revisionId,
        recipeId: uuidv7(),
        sourceEpoch: 1,
        policyEpoch: 1,
        title
      },
      {
        assertCurrent() {},
        // Only the production serialization is exercised. These controlled
        // count/HTTP facts do not claim a real tokenizer, model or physical index.
        count: async (text) => ({ state: 'known', value: Buffer.byteLength(text), unit: 'tokens' })
      }
    ),
    layout = createLogicalContentLayout(parsed.sourceIR, units, revisionId),
    snapshot: SemanticSnapshot = {
      revisionId,
      sourceIR: parsed.sourceIR,
      units,
      unitTexts: units.map((unit) => ({ unitId: unit.unitId, text: layout.content(layout.bodies.get(unit.unitId)!) })),
      texts: parsed.sourceIR.nodes.filter((node) => node.text).map((node) => ({ span: node.nativeRefs[0], text: node.text! })),
      projections: plan.result.data ?? [],
      physical: {
        manifestId: uuidv7(),
        revisionId,
        profileId: profile.id,
        compatibilityEpoch: uuidv7(),
        dimension: 2,
        maxInputTokens: 4096,
        readyProjectionIds: plan.inputs.map((input) => input.projectionId),
        vectorErrors: []
      },
      wire: {
        tokens: plan.inputs.map(({ input }) => ({ hash: input.actualInputHash, count: input.tokens.value! })),
        embeddings: plan.inputs.map(({ input }) => ({ hash: input.actualInputHash, text: input.text, status: 200, dimensions: [2] }))
      }
    }
  return { path, bytes, corpus, snapshot, plan }
}

it('binds the current production input slot to independently frozen native formulas without awarding a quality score', async () => {
  const data = await fixture('Generated workbook', 'native_fields'),
    native = data.snapshot.projections.filter((projection) => Reflect.get(projection, 'nativeFieldContent'))
  // Removing field projections, binding a title-only literal, or changing a
  // missing cache to zero must fail this boundary assertion.
  expect(native.length).toBeGreaterThan(0)
  for (const expected of [
    { address: 'C2', formula: 'B2+1', cachedValue: 1, cacheState: 'present' },
    { address: 'D2', formula: '1/0', cachedValue: null, cacheState: 'missing' }
  ]) {
    const node = data.snapshot.sourceIR.nodes.find((node) => node.cell?.address === expected.address)!,
      projection = native.find((projection) => {
        const field = Reflect.get(projection, 'nativeFieldContent') as { nativeRef: SourceSpanRef; fields: string[] }
        return field.nativeRef.unitId === node.id && field.fields.includes('formula') && field.fields.includes('cachedValue')
      })!
    expect(projection).toBeDefined()
    const descriptor = Reflect.get(projection, 'nativeFieldContent') as {
        nativeRef: SourceSpanRef
        fields: string[]
        valuesHash: string
      },
      input = data.plan.inputs.find((input) => input.projectionId === projection.projectionId)!.input,
      slot = JSON.parse(input.text.split('native_cell_fields:\n').at(-1)!)
    expect(slot.nativeRef).toEqual(node.nativeRefs[0])
    expect(slot.nativeRef.textRange).toBeUndefined()
    expect(slot.cell).toMatchObject(expected)
    expect(descriptor.nativeRef).toEqual(slot.nativeRef)
    expect(descriptor.fields).toEqual(Object.keys(slot.cell))
    expect(descriptor.valuesHash).toBe(hash(JSON.stringify(slot.cell)))
    expect(input.actualInputHash).toBe(hash(input.text))
    expect(input.tokens).toEqual({ state: 'known', value: Buffer.byteLength(input.text), unit: 'tokens' })
  }
  const result = await analyseSemanticOriginalSnapshot(data.corpus, 'formula-caches', data.snapshot)
  expect(result.originalVerification.status).toBe('passed')
  expect(result.observations.find((row) => row.dimension === 'encoding')?.status).not.toBe('passed')
  expect(hash(await readFile(data.path))).toBe(hash(data.bytes))
})

it('reports formula literals absent from serialized legacy body-only inputs without converting an unavailable cache into encoded text', async () => {
  const data = await fixture(),
    frozen = JSON.stringify(data.corpus),
    xml = await (await JSZip.loadAsync(data.bytes)).file('xl/worksheets/sheet1.xml')!.async('string'),
    absent = data.snapshot.sourceIR.nodes.find((node) => node.cell?.address === 'D2')!
  expect(xml).toContain('<c r="D2"><f>1/0</f></c>')
  expect(absent).toMatchObject({ text: null, cell: { formula: '1/0', cachedValue: null, display: null } })
  expect(data.plan.inputs.length).toBeGreaterThan(0)
  expect(data.plan.inputs.every(({ input }) => !input.text.includes('1/0') && !input.text.includes('B2+1'))).toBe(true)
  expect(data.snapshot.projections.flatMap((projection) => projection.orderedSourceSpans).some((span) => span.unitId === absent.id)).toBe(
    false
  )
  const result = await analyseSemanticOriginalSnapshot(data.corpus, 'formula-caches', data.snapshot)
  expect(result.originalVerification.status).toBe('passed')
  expect(result.cellMetadataEncoding).toMatchObject({
    status: 'not_encoded',
    scope: 'original-formula-literals',
    reasonCode: 'ORIGINAL_FORMULA_LITERAL_ABSENT_FROM_MODEL_INPUTS',
    originalHash: hash(data.bytes),
    facts: [
      { factId: 'cached', formulaHash: hash('B2+1'), status: 'literal_absent' },
      {
        factId: 'missing-cache',
        nativeFieldsHash: hash(JSON.stringify(absent.cell)),
        goldFieldsHash: hash(JSON.stringify({ address: 'D2', formula: '1/0', cachedValue: null })),
        formulaHash: hash('1/0'),
        status: 'literal_absent'
      }
    ]
  })
  const encoding = result.observations.find((row) => row.dimension === 'encoding')!
  expect(encoding).toMatchObject({ status: 'unscored', reasonCode: 'ACTUAL_INPUT_RANGE_UNVERIFIABLE' })
  const persisted = encoding.witnesses.find((witness) => witness.startsWith('cell-metadata-input:'))!
  expect(JSON.parse(persisted.slice('cell-metadata-input:'.length))).toEqual(result.cellMetadataEncoding)
  expect(JSON.stringify(data.corpus)).toBe(frozen)
  expect(hash(await readFile(data.path))).toBe(hash(data.bytes))
})

it('does not treat a matching literal in an unrelated title as a bound original cell field', async () => {
  const data = await fixture('Unrelated title mentions 1/0 and B2+1'),
    result = await analyseSemanticOriginalSnapshot(data.corpus, 'formula-caches', data.snapshot)
  expect(result.cellMetadataEncoding).toMatchObject({
    status: 'unproved',
    reasonCode: 'FORMULA_LITERAL_HAS_NO_NATIVE_FIELD_BINDING',
    facts: [{ status: 'unbound_literal_occurrence' }, { status: 'unbound_literal_occurrence' }]
  })
  expect(result.observations.find((row) => row.dimension === 'encoding')?.status).toBe('unscored')
})

it.each(['wire hash', 'token count', 'profile', 'native context'] as const)(
  'keeps formula input diagnostics unproved when the actual %s witness is invalid',
  async (mutation) => {
    const data = await fixture()
    if (mutation === 'wire hash') data.snapshot.wire.embeddings[0].text += ' changed after hash'
    else if (mutation === 'token count') data.snapshot.wire.tokens[0].count++
    else if (mutation === 'profile') data.snapshot.physical!.profileId = uuidv7()
    else {
      const context = structuredClone(data.snapshot.projections[0].orderedSourceSpans[0])
      context.unitId = uuidv7()
      data.snapshot.projections[0].contextRefs.push(context)
    }
    const result = await analyseSemanticOriginalSnapshot(data.corpus, 'formula-caches', data.snapshot)
    expect(result.cellMetadataEncoding).toMatchObject({ status: 'unproved' })
    expect(result.cellMetadataEncoding.facts).toEqual([])
    expect(result.observations.find((row) => row.dimension === 'encoding')?.status).not.toBe('passed')
  }
)

it('does not diagnose a missing original field from candidate metadata that no longer matches the frozen XLSX', async () => {
  const data = await fixture(),
    cell = data.snapshot.sourceIR.nodes.find((node) => node.cell?.address === 'D2')!
  cell.cell!.cachedValue = 0
  const result = await analyseSemanticOriginalSnapshot(data.corpus, 'formula-caches', data.snapshot)
  expect(result.originalVerification.status).toBe('failed')
  expect(result.cellMetadataEncoding).toMatchObject({ status: 'unproved', reasonCode: 'INDEPENDENT_CELL_ORIGINAL_UNVERIFIED', facts: [] })
  expect(result.observations.find((row) => row.dimension === 'coverage')?.status).toBe('failed')
})

it('requires the same frozen original bytes when examining recorded model inputs', async () => {
  const data = await fixture()
  await writeFile(data.path, Buffer.from('The frozen workbook was replaced after its inputs were recorded.'))
  const result = await analyseSemanticOriginalSnapshot(data.corpus, 'formula-caches', data.snapshot)
  expect(result.originalVerification.status).not.toBe('passed')
  expect(result.cellMetadataEncoding).toMatchObject({ status: 'unproved', reasonCode: 'INDEPENDENT_CELL_ORIGINAL_UNVERIFIED', facts: [] })
  expect(result.observations.find((row) => row.dimension === 'encoding')?.status).toBe('unscored')
})
