import { afterEach, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import JSZip from 'jszip'
import { v7 as uuidv7 } from 'uuid'
import { jsonToYState } from '../../src/main/lib/yjson'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { collectNativeCellFields } from '../../src/main/lib/nativeCellFields'
import { buildNativeUnits, createNativeNoteArtifact } from '../../src/main/services/parsers/nativeUnits'
import { parseXlsx } from '../../src/main/services/parsers/xlsx'
import { freezeSemanticCorpus, type SemanticCorpus } from './ragSemanticCorpus'
import { analyseSemanticOriginalSnapshot, type SemanticSnapshot } from './ragSemanticAnalysis'
import { verifyOriginalOccurrences } from './ragOriginalOccurrences'
import { createSemanticOfficeJudgeInputV3 } from './ragSemanticJudge'

const directories: string[] = [],
  hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function fixture(
  format: 'native' | 'xlsx',
  long = false,
  variant:
    'plain' | 'repeated' | 'rich' | 'ambiguous' | 'formula-shared' | 'formula-array' | 'unknown-cell-type' | 'unknown-native' = 'plain'
) {
  const directory = await mkdtemp(join(tmpdir(), 'rag-original-occurrences-'))
  directories.push(directory)
  const sourceId = uuidv7(),
    ref = {
      vaultId: 'original-occurrences',
      entityType: format === 'native' ? ('note' as const) : ('source' as const),
      entityId: sourceId
    },
    revisionId = uuidv7(),
    path = join(directory, format === 'native' ? 'original.yjs' : 'original.xlsx'),
    annotationPath = join(directory, 'annotations.json'),
    annotations = [
      {
        id: 'original-annotation',
        targetType: 'note' as const,
        targetId: sourceId,
        selector: { type: 'TextQuoteSelector', exact: 'GOLD_HEAD', ownerId: 'paragraph-head' },
        motivation: 'commenting' as const,
        body: 'Separate original annotation 😀',
        createdAt: 1,
        updatedAt: 1
      }
    ]
  let bytes: Uint8Array
  if (format === 'native')
    bytes = jsonToYState({
      type: 'doc',
      content: ['GOLD_HEAD 😀\r\n原件继续', 'UNSCORED_TAIL original', ...(variant === 'repeated' ? ['UNSCORED_TAIL original'] : [])].map(
        (text, index) => ({
          type: variant === 'unknown-native' && index === 1 ? 'unrecognizedWidget' : 'paragraph',
          attrs: { id: index === 0 ? 'paragraph-head' : 'paragraph-tail-' + index },
          content: [{ type: 'text', text }]
        })
      )
    })
  else {
    const zip = new JSZip()
    zip.file('xl/workbook.xml', '<workbook xmlns:r="r"><sheets><sheet name="Values" sheetId="8" r:id="rValues"/></sheets></workbook>')
    zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rValues" Target="worksheets/sheet7.xml"/></Relationships>')
    zip.file(
      'xl/worksheets/sheet7.xml',
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>GOLD_HEAD</t></is></c></row>' +
        (long ? '<row r="2"><c r="A2" t="inlineStr"><is><t>' + 'original data '.repeat(7000) + '</t></is></c></row>' : '') +
        '<row r="999"><c r="A999" t="inlineStr"><is><t>UNSCORED_TAIL original</t></is></c>' +
        '<c r="B999"' +
        (variant === 'unknown-cell-type' ? ' t="mystery"' : '') +
        '><f>1+2</f></c>' +
        '<c r="C999" t="b"><v>0</v></c><c r="D999"><f' +
        (variant === 'formula-shared'
          ? ' t="shared" si="3" ref="D999:D1000"'
          : variant === 'formula-array'
            ? ' t="array" ref="D999:D1000"'
            : '') +
        '>1+0</f><v>1</v></c>' +
        (variant === 'ambiguous' ? '<c r="E999"><v>1</v><v>2</v></c>' : '') +
        '</row></sheetData></worksheet>'
    )
    if (variant === 'rich') {
      zip.file(
        'xl/workbook.xml',
        '<workbook xmlns:r="r"><sheets><sheet name="Values" sheetId="8" r:id="rValues"/><sheet name="Other" sheetId="2" r:id="rOther"/></sheets></workbook>'
      )
      zip.file(
        'xl/_rels/workbook.xml.rels',
        '<Relationships><Relationship Id="rOther" Target="worksheets/sheet1.xml"/><Relationship Id="rValues" Target="worksheets/sheet7.xml"/></Relationships>'
      )
      zip.file('xl/sharedStrings.xml', '<sst><si><r><t>Shared </t></r><rPh><t>phonetic-only</t></rPh><r><t>😀 original</t></r></si></sst>')
      zip.file(
        'xl/worksheets/sheet1.xml',
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="str"><v>false</v></c><c r="C1"><v>13</v></c></row></sheetData><mergeCells><mergeCell ref="C1:D1"/></mergeCells></worksheet>'
      )
    }
    bytes = await zip.generateAsync({ type: 'uint8array' })
  }
  await writeFile(path, bytes)
  const annotationBytes = Buffer.from(JSON.stringify(annotations))
  await writeFile(annotationPath, annotationBytes)
  const context = { rootRef: ref, snapshotHash: hash(bytes), parserProfileId: uuidv7(), revisionId },
    parsed =
      format === 'native'
        ? buildNativeUnits(createNativeNoteArtifact(sourceId, bytes, { annotations }), context)
        : await parseXlsx(path, { nativeArtifact: true, tableStructure: true, sourceIRContext: context })
  if (!parsed.sourceIR || !parsed.semanticUnits) throw new Error('ACTUAL_PARSER_RESULT_REQUIRED')
  const layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId),
    snapshot: SemanticSnapshot = {
      revisionId,
      sourceIR: parsed.sourceIR,
      units: parsed.semanticUnits,
      unitTexts: parsed.semanticUnits.map((unit) => ({ unitId: unit.unitId, text: layout.content(layout.bodies.get(unit.unitId)!) })),
      texts: parsed.sourceIR.nodes.filter((node) => node.text).map((node) => ({ span: node.nativeRefs[0], text: node.text! })),
      projections: [],
      physical: null,
      wire: { tokens: [], embeddings: [] },
      dependencyHashes: format === 'native' ? [{ key: 'annotations', originalHash: hash(annotationBytes) }] : []
    },
    corpus: SemanticCorpus = await freezeSemanticCorpus({
      version: 'independent-original-occurrences-v1',
      sources: [
        {
          key: 'original',
          path,
          kind: format === 'native' ? 'native_note' : 'file',
          format,
          originalHash: hash(bytes),
          origin: 'authored_fixture',
          privacy: long ? 'cloud_authorized' : 'local_only',
          ...(format === 'native'
            ? {
                dependencies: [
                  {
                    key: 'annotations',
                    kind: 'annotations',
                    path: annotationPath,
                    originalHash: hash(annotationBytes),
                    privacy: 'local_only'
                  }
                ]
              }
            : {})
        }
      ],
      cases: [
        {
          id: 'original-case',
          sourceKey: 'original',
          scenario: 'sparse-facts-do-not-account-for-the-whole-original',
          expectedCapability: 'partial',
          gold: {
            state: 'draft',
            author: 'authored-original',
            basis: 'The head fact is deliberately insufficient to prove the remaining original.',
            facts: [
              { id: 'head', quote: 'GOLD_HEAD', required: ['GOLD_HEAD'], location: { kind: format === 'native' ? 'native' : 'sheet' } }
            ],
            question: 'What is the head?',
            expectedAnswer: 'GOLD_HEAD'
          }
        }
      ]
    })
  return { corpus, snapshot, annotations, annotationPath, path, binding: { ref, revisionId } }
}

it('fails when an unselected native original tail changes despite the sparse head fact surviving', async () => {
  const data = await fixture('native'),
    tail = data.snapshot.sourceIR.nodes.find((node) => node.text === 'UNSCORED_TAIL original')!
  tail.text = 'UNSCORED_TAIL tampered'
  const result = await analyseSemanticOriginalSnapshot(data.corpus, 'original-case', data.snapshot)
  expect(result.observations.find((row) => row.dimension === 'structure')?.status).toBe('passed')
  expect(result.observations.find((row) => row.dimension === 'coverage')?.status).toBe('failed')
})

it('fails when a stored XLSX formula without an original cache is silently filled with zero', async () => {
  const data = await fixture('xlsx'),
    missing = data.snapshot.sourceIR.nodes.find((node) => node.cell?.address === 'B999')!
  expect(missing.cell!.cachedValue).toBeNull()
  missing.cell!.cachedValue = 0
  // A one-sided IR change must still fail the production projection guard.
  expect(() => createLogicalContentLayout(data.snapshot.sourceIR, data.snapshot.units, data.snapshot.revisionId)).toThrow(
    'PROJECTION_NATIVE_CELL_FIELD_MISMATCH'
  )
  // Model an internally consistent bad pipeline, including its typed field
  // copies, so the independent original comparison remains the failing owner.
  missing.cell!.cacheState = 'present'
  const affected = data.snapshot.units.filter((unit) => unit.nativeCellFields?.some((item) => item.nativeRef.unitId === missing.id))
  expect(affected.length).toBeGreaterThan(0)
  for (const unit of affected) unit.nativeCellFields = collectNativeCellFields(data.snapshot.sourceIR, unit.orderedSpans)
  const result = await analyseSemanticOriginalSnapshot(data.corpus, 'original-case', data.snapshot)
  expect(result.observations.find((row) => row.dimension === 'structure')?.status).toBe('passed')
  expect(result.observations.find((row) => row.dimension === 'coverage')?.status).toBe('failed')
  expect(result.originalVerification).toMatchObject({ status: 'failed', reasonCode: 'ORIGINAL_OCCURRENCE_MISMATCH' })
  expect(result.originalVerification.caches.differing).toEqual([
    { key: JSON.stringify(['8', 'B999']) + ':value', expectedHash: hash('null'), actualHash: hash('0') }
  ])
  expect(hash(await readFile(data.path))).toBe(data.corpus.sources[0].originalHash)
})

it.each(['native', 'xlsx'] as const)(
  'verifies the complete independent %s occurrence scope without upgrading the original coverage gate',
  async (format) => {
    const data = await fixture(format),
      result = await analyseSemanticOriginalSnapshot(data.corpus, 'original-case', data.snapshot),
      proof = result.originalVerification
    expect(proof.status, JSON.stringify(proof)).toBe('passed')
    expect(proof.identity.expected).toBe(format === 'native' ? 6 : 5)
    expect(proof.identity.actual).toBe(proof.identity.expected)
    expect(proof.identity.orderMatches).toBe(true)
    expect(proof.wholeSourceCoverage).toBe('unproved')
    for (const name of ['text', 'types', 'caches', 'ranges'] as const) expect(proof[name].differing).toEqual([])
    expect(result.observations.find((row) => row.dimension === 'coverage')).toMatchObject({
      status: 'blocked',
      reasonCode: 'ORIGINAL_COVERAGE_UNVERIFIABLE'
    })
    expect(data.snapshot.sourceIR.contentInventory.expected.state).toBe('unknown')
    if (format === 'xlsx') expect(proof.originalUnavailableCaches).toEqual([JSON.stringify(['8', 'B999'])])
  }
)

it.each(['native', 'xlsx'] as const)('detects a missing %s tail occurrence independently of the sparse gold fact', async (format) => {
  const data = await fixture(format),
    node = data.snapshot.sourceIR.nodes.find((node) => node.text === 'UNSCORED_TAIL original')!
  data.snapshot.sourceIR.nodes = data.snapshot.sourceIR.nodes.filter((item) => item.id !== node.id)
  data.snapshot.sourceIR.sourceMaps = data.snapshot.sourceIR.sourceMaps.filter((item) => item.nativeSpan.unitId !== node.id)
  const proof = await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)
  expect(proof.status).toBe('failed')
  expect(proof.identity.missing).toHaveLength(1)
})

it.each(['native', 'xlsx'] as const)('rejects duplicate %s identities even when all original strings are still present', async (format) => {
  const data = await fixture(format),
    node = structuredClone(data.snapshot.sourceIR.nodes.find((node) => node.text === 'UNSCORED_TAIL original')!)
  node.id = uuidv7()
  node.order = Math.max(...data.snapshot.sourceIR.nodes.map((item) => item.order)) + 1
  node.nativeRefs.forEach((ref) => {
    ref.unitId = node.id
  })
  data.snapshot.sourceIR.nodes.push(node)
  const proof = await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)
  expect(proof.status).toBe('failed')
  expect(proof.identity.duplicates).toHaveLength(1)
})

it('reports native identity, body, type and canonical range differences separately', async () => {
  const data = await fixture('native'),
    source = data.corpus.sources[0],
    original = structuredClone(data.snapshot.sourceIR),
    tail = original.nodes.find((node) => node.text === 'UNSCORED_TAIL original')!
  for (const change of ['identity', 'body', 'type', 'range'] as const) {
    const ir = structuredClone(original),
      node = ir.nodes.find((node) => node.id === tail.id)!
    if (change === 'identity') {
      const location = node.nativeRefs[0].location
      if (location.kind !== 'native') throw new Error('ACTUAL_NATIVE_IDENTITY_REQUIRED')
      location.recordId = hash('other-original-occurrence')
    } else if (change === 'body') node.text = 'UNSCORED_TAIL tampered'
    else if (change === 'type') node.kind = 'paragraph'
    else ir.sourceMaps.find((map) => map.nativeSpan.unitId === node.id)!.canonicalEnd++
    const proof = await verifyOriginalOccurrences(source, ir)
    expect(proof.status, change).toBe('failed')
    if (change === 'identity') expect(proof.identity.missing).toHaveLength(1)
    if (change === 'body') expect(proof.text.differing).toHaveLength(1)
    if (change === 'type') expect(proof.types.differing).toHaveLength(1)
    if (change === 'range') expect(proof.ranges.differing).toHaveLength(1)
  }
})

it('distinguishes XLSX string, boolean and numeric caches, formulas and source ranges without evaluating formulas', async () => {
  const data = await fixture('xlsx'),
    source = data.corpus.sources[0]
  for (const change of ['type', 'formula', 'range', 'body'] as const) {
    const ir = structuredClone(data.snapshot.sourceIR)
    if (change === 'type') ir.nodes.find((node) => node.cell?.address === 'C999')!.cell!.cachedValue = 0
    if (change === 'formula') ir.nodes.find((node) => node.cell?.address === 'D999')!.cell!.formula = '1+1'
    if (change === 'body') ir.nodes.find((node) => node.cell?.address === 'A999')!.text = 'UNSCORED_TAIL tampered'
    if (change === 'range') {
      const location = ir.nodes.find((node) => node.cell?.address === 'A999')!.nativeRefs[0].location
      if (location.kind !== 'sheet') throw new Error('ACTUAL_SHEET_RANGE_REQUIRED')
      location.sheetName = 'Other original'
    }
    const proof = await verifyOriginalOccurrences(source, ir)
    expect(proof.status, change).toBe('failed')
    if (change === 'type') expect(proof.types.differing).toHaveLength(1)
    if (change === 'formula') expect(proof.caches.differing).toHaveLength(1)
    if (change === 'body') expect(proof.text.differing).toHaveLength(1)
    if (change === 'range') expect(proof.ranges.differing).toHaveLength(1)
  }
})

it('requires the real complete annotation dependency, including its identity and body', async () => {
  const data = await fixture('native'),
    source = data.corpus.sources[0],
    annotation = data.snapshot.sourceIR.nodes.find((node) => node.nativeRefs[0].view === 'auxiliary')!
  const changed = structuredClone(data.snapshot.sourceIR)
  changed.nodes.find((node) => node.id === annotation.id)!.text = 'Other annotation'
  expect((await verifyOriginalOccurrences(source, changed)).text.differing).toHaveLength(1)
  const missing = structuredClone(data.snapshot.sourceIR)
  missing.nodes = missing.nodes.filter((node) => node.id !== annotation.id)
  expect((await verifyOriginalOccurrences(source, missing)).identity.missing).toHaveLength(1)
  await writeFile(data.annotationPath, JSON.stringify([]))
  expect(await verifyOriginalOccurrences(source, data.snapshot.sourceIR)).toMatchObject({
    status: 'invalidated',
    reasonCode: 'ORIGINAL_HASH_CHANGED'
  })
  await rm(data.annotationPath)
  expect(await verifyOriginalOccurrences(source, data.snapshot.sourceIR)).toMatchObject({
    status: 'blocked',
    reasonCode: 'INDEPENDENT_ORIGINAL_UNREADABLE'
  })
})

it('reads a real late XLSX original beyond the unchanged 80k judge package limit', async () => {
  const data = await fixture('xlsx', true),
    zip = await JSZip.loadAsync(await readFile(data.path)),
    xml = await zip.file('xl/worksheets/sheet7.xml')!.async('string')
  expect(xml.indexOf('UNSCORED_TAIL original')).toBeGreaterThan(80_000)
  const proof = await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)
  expect(proof.status, JSON.stringify(proof)).toBe('passed')
  expect(proof.identity.expected).toBe(6)
  expect(proof.text.compared).toBe(6)
  expect(proof.originalUnavailableCaches).toEqual([JSON.stringify(['8', 'B999'])])
  const judge = await createSemanticOfficeJudgeInputV3(
    data.corpus,
    'original-case',
    {
      id: 'saved-budget-guard-input',
      status: 'done',
      content: 'Protocol budget guard input; no model request.',
      citations: []
    },
    data.binding
  )
  expect(judge).toMatchObject({ status: 'blocked', reasonCode: 'INDEPENDENT_JUDGE_INPUT_BUDGET' })
  const tail = data.snapshot.sourceIR.nodes.find((node) => node.cell?.address === 'A999')!
  tail.text = 'UNSCORED_TAIL tampered'
  expect((await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)).text.differing).toHaveLength(1)
})

it('keeps equal Yjs text occurrences distinct and preserves raw emoji and CRLF range units', async () => {
  const data = await fixture('native', false, 'repeated'),
    proof = await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)
  expect(proof.status, JSON.stringify(proof)).toBe('passed')
  expect(proof.identity.expected).toBe(8)
  const repeated = data.snapshot.sourceIR.nodes.filter((node) => node.text === 'UNSCORED_TAIL original')
  expect(repeated).toHaveLength(2)
  expect(repeated[0].nativeRefs[0].location).not.toEqual(repeated[1].nativeRefs[0].location)
  repeated[1].text = 'UNSCORED_TAIL tampered'
  expect((await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)).text.differing).toHaveLength(1)
})

it('reads every related sheet, shared string, typed cache and declared merge from real original XML', async () => {
  const data = await fixture('xlsx', false, 'rich'),
    proof = await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)
  expect(proof.status, JSON.stringify(proof)).toBe('passed')
  expect(proof.identity.expected).toBe(8)
  expect(data.snapshot.sourceIR.nodes.find((node) => node.text === 'Shared 😀 original')?.cell?.cachedValue).toBe('Shared 😀 original')
  expect(data.snapshot.sourceIR.nodes.find((node) => node.cell?.address === 'B1')?.cell?.cachedValue).toBe('false')
  expect(data.snapshot.sourceIR.nodes.find((node) => node.cell?.address === 'C999')?.cell?.cachedValue).toBe(false)
  expect(data.snapshot.sourceIR.nodes.find((node) => node.cell?.address === 'C1')?.cell?.mergeRange).toBe('C1:D1')
})

it('keeps ambiguous original cell content unproved instead of accepting the parser first value', async () => {
  const data = await fixture('xlsx', false, 'ambiguous'),
    proof = await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)
  expect(proof).toMatchObject({ status: 'blocked', reasonCode: 'XLSX_ORIGINAL_CELL_CONTENT_AMBIGUOUS', wholeSourceCoverage: 'unproved' })
})

it('keeps a source with no independent visual or original inventory blocked', async () => {
  const data = await fixture('xlsx'),
    source = { ...data.corpus.sources[0], format: 'pdf' }
  expect(await verifyOriginalOccurrences(source, data.snapshot.sourceIR)).toMatchObject({
    status: 'blocked',
    scope: 'unsupported',
    wholeSourceCoverage: 'unproved'
  })
  await writeFile(data.path, 'drifted original')
  expect(await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)).toMatchObject({
    status: 'invalidated',
    reasonCode: 'ORIGINAL_HASH_CHANGED'
  })
})

it('does not claim scoped Office proof while a declared original dependency has no supported reader', async () => {
  const data = await fixture('xlsx'),
    source = {
      ...data.corpus.sources[0],
      dependencies: [
        {
          key: 'linked-original',
          kind: 'linked_original' as const,
          path: data.path + '.missing',
          originalHash: hash('unread original'),
          privacy: 'local_only' as const
        }
      ]
    }
  expect(await verifyOriginalOccurrences(source, data.snapshot.sourceIR)).toMatchObject({
    status: 'blocked',
    reasonCode: 'INDEPENDENT_ORIGINAL_DEPENDENCIES_UNSUPPORTED'
  })
})

it.each(['formula-shared', 'formula-array'] as const)('keeps %s semantics outside the supported formula-text scope', async (variant) => {
  const data = await fixture('xlsx', false, variant),
    formula = data.snapshot.sourceIR.nodes.find((node) => node.cell?.address === 'D999')!
  expect(formula.cell).toMatchObject({ formula: '1+0', cachedValue: 1 })
  expect(await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)).toMatchObject({
    status: 'blocked',
    reasonCode: 'XLSX_ORIGINAL_FORMULA_ATTRIBUTES_UNSUPPORTED',
    wholeSourceCoverage: 'unproved'
  })
})

it('keeps an unknown original cell type without a stored v unproved instead of treating it as a supported missing cache', async () => {
  const data = await fixture('xlsx', false, 'unknown-cell-type'),
    cell = data.snapshot.sourceIR.nodes.find((node) => node.cell?.address === 'B999')!
  expect(cell.cell!.cachedValue).toBeNull()
  expect(await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)).toMatchObject({
    status: 'blocked',
    reasonCode: 'XLSX_ORIGINAL_CELL_TYPE_UNSUPPORTED',
    wholeSourceCoverage: 'unproved'
  })
})

it('does not equate an unknown original Yjs XmlElement with a proved generic native kind', async () => {
  const data = await fixture('native', false, 'unknown-native'),
    unknown = data.snapshot.sourceIR.nodes.find((node) => node.text === 'UNSCORED_TAIL original')!,
    parent = data.snapshot.sourceIR.nodes.find((node) => node.id === unknown.parentId)!
  expect(parent.kind).toBe('native')
  expect(await verifyOriginalOccurrences(data.corpus.sources[0], data.snapshot.sourceIR)).toMatchObject({
    status: 'blocked',
    reasonCode: 'NATIVE_ORIGINAL_ELEMENT_UNSUPPORTED',
    wholeSourceCoverage: 'unproved'
  })
})
