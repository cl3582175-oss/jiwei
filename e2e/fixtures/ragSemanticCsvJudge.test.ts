import { afterEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { freezeSemanticCorpus } from './ragSemanticCorpus'
import { createSemanticJudgeInput, type SemanticJudgeSavedAnswer } from './ragSemanticJudge'

const directories: string[] = [],
  hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex'),
  blocked = { status: 'blocked', reasonCode: 'CITATION_ORIGINAL_RANGE_UNVERIFIED' },
  utf16Text = 'ID;Limit;Note\r\nCSV-017;001;"first😀\r\nlast"\r\n',
  utf16Rows = [
    ['ID', 'Limit', 'Note'],
    ['CSV-017', '001', 'first😀\r\nlast']
  ]

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function fixture(
  text = utf16Text,
  rows = utf16Rows,
  selections = [
    { n: 1, cells: ['A1', 'B1', 'C1', 'A2', 'B2', 'C2'], text: 'ID\nLimit\nNote\nCSV-017\n001\nfirst😀\r\nlast' },
    { n: 3, cells: ['B1'], text: 'Limit' },
    { n: 4, cells: ['C1'], text: 'Note' },
    { n: 5, cells: ['A2', 'B2', 'C2'], text: 'CSV-017\n001\nfirst😀\r\nlast' }
  ],
  bytes: Uint8Array = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
) {
  const directory = await mkdtemp(join(tmpdir(), 'rag-semantic-csv-judge-')),
    path = join(directory, 'frozen.csv'),
    ref = { vaultId: 'independent-csv-judge', entityType: 'source' as const, entityId: uuidv7() },
    revisionId = uuidv7(),
    ids = new Map<string, string>()
  directories.push(directory)
  await writeFile(path, bytes)
  const corpus = await freezeSemanticCorpus({
      version: 'independent-csv-literals-v1',
      sources: [{ key: 'csv', path, format: 'csv', originalHash: hash(bytes), origin: 'authored_fixture', privacy: 'cloud_authorized' }],
      cases: [
        {
          id: 'csv',
          sourceKey: 'csv',
          scenario: 'literal-original-cells-and-selected-text',
          expectedCapability: 'supported',
          gold: {
            state: 'draft',
            author: 'test',
            basis: 'Independently authored original CSV bytes and ordered literal values.',
            question: 'Which literal values are in the selected original records?',
            expectedAnswer: rows[0][0],
            facts: [{ id: 'literal', quote: rows[0][0], required: [rows[0][0]], location: { kind: 'sheet' } }]
          }
        }
      ]
    }),
    answer: SemanticJudgeSavedAnswer = {
      id: uuidv7(),
      status: 'done',
      content: 'Saved answer retains original cell values.',
      citations: selections.map(({ n, cells, text: selectedText }) => {
        const refs = cells.map((region) => {
          const coordinate = /^([A-Z]+)(\d+)$/.exec(region)!,
            column = [...coordinate[1]].reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0),
            row = Number(coordinate[2]),
            unitId = ids.get(region) ?? uuidv7()
          ids.set(region, unitId)
          return {
            rootRef: ref,
            revisionId,
            sourceSnapshotHash: hash(bytes),
            unitId,
            view: 'machine' as const,
            location: {
              kind: 'sheet' as const,
              sheetId: 'csv-record-grid',
              sheetName: 'original.csv',
              region,
              rowStart: row,
              rowEnd: row,
              columnStart: column,
              columnEnd: column,
              precision: 'unit' as const,
              validationStatus: 'verified' as const,
              revisionId
            }
          }
        })
        return {
          n,
          parentType: 'source',
          parentId: ref.entityId,
          snippet: selectedText,
          evidence: {
            bindingKind: 'durable_manifest',
            versionId: revisionId,
            unitKind: 'semantic_unit',
            unitId: refs.length === 1 ? refs[0].unitId : uuidv7(),
            textRange: { start: 0, end: selectedText.length },
            nativeRefs: refs
          }
        }
      })
    }
  return { corpus, answer, binding: { ref, revisionId } }
}

it('maps every v31 UTF16 CSV citation without converting 001, emoji or quoted CRLF and declares its assembly', async () => {
  const data = await fixture(),
    result = await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)
  expect(data.corpus.sources[0].originalHash).toBe('20abcee02d6f32a0cf7685b8e34dae05f1b4be432f2723e5e22e8fbc8a648d9a')
  expect(result.status).toBe('ready')
  if (result.status !== 'ready' || result.package.protocol !== 'q3-original-text-judge-v2') throw new Error('original text required')
  expect(result.package.original.text).toBe(utf16Text)
  expect(result.package.citations.map(({ n, excerpt }) => ({ n, excerpt }))).toEqual([
    { n: 1, excerpt: 'ID\nLimit\nNote\nCSV-017\n001\nfirst😀\r\nlast' },
    { n: 3, excerpt: 'Limit' },
    { n: 4, excerpt: 'Note' },
    { n: 5, excerpt: 'CSV-017\n001\nfirst😀\r\nlast' }
  ])
  const proof = result.package.citations[0].csv!
  expect(proof.assembly).toBe('ordered_csv_cell_values_lf')
  expect(proof.delimiter).toBe(';')
  expect(proof.originalParts).toEqual(utf16Rows.flat())
  expect(proof.mappedCells.map((cell) => utf16Text.slice(cell.rawUtf16Start, cell.rawUtf16End))).toEqual([
    'ID',
    'Limit',
    'Note',
    'CSV-017',
    '001',
    '"first😀\r\nlast"'
  ])
  expect(result.package.citations[0].basis).toBe('independent_original_csv_fields')
})

it('keeps quoted LF, escaped quotes and repeated values at distinct original cell occurrences', async () => {
  const text = 'id,count,note\nXJ-010,13,"first\nsecond"\nXJ-TAIL-250,13,"does ""not"" require approval"\n',
    rows = [
      ['id', 'count', 'note'],
      ['XJ-010', '13', 'first\nsecond'],
      ['XJ-TAIL-250', '13', 'does "not" require approval']
    ],
    data = await fixture(
      text,
      rows,
      [
        {
          n: 14,
          cells: ['A2', 'B2', 'C2', 'A3', 'B3', 'C3'],
          text: 'XJ-010\n13\nfirst\nsecond\nXJ-TAIL-250\n13\ndoes "not" require approval'
        }
      ],
      Buffer.from(text)
    ),
    result = await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready' || result.package.protocol !== 'q3-original-text-judge-v2') throw new Error('original text required')
  const proof = result.package.citations[0].csv!
  expect(proof.originalParts).toEqual(rows.slice(1).flat())
  expect(proof.mappedCells.map((cell) => cell.region)).toEqual(['A2', 'B2', 'C2', 'A3', 'B3', 'C3'])
  expect(text.slice(proof.mappedCells[5].rawUtf16Start, proof.mappedCells[5].rawUtf16End)).toBe('"does ""not"" require approval"')
})

it('applies a saved partial UTF16 range to the complete mapped row and rejects a split emoji or partial native cell', async () => {
  const data = await fixture(),
    citation = data.answer.citations[3],
    ref = citation.evidence!.nativeRefs![2]
  data.answer.citations = [citation]
  ref.textRange = { start: 21, end: 33, rangeHash: hash('first😀\r\nlast') }
  citation.snippet = '001\nfirst😀'
  citation.evidence!.textRange = { start: 8, end: 19 }
  const result = await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready' || result.package.protocol !== 'q3-original-text-judge-v2') throw new Error('original text required')
  expect(result.package.citations[0].excerpt).toBe('001\nfirst😀')
  citation.snippet = '001\nfirst\ud83d'
  citation.evidence!.textRange = { start: 8, end: 18 }
  expect(await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).toEqual(blocked)
  citation.snippet = '001\nfirst😀'
  citation.evidence!.textRange = { start: 8, end: 19 }
  ref.textRange.start++
  ref.textRange.end++
  expect(await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).toEqual(blocked)
})

it('rejects omitted row references even when the saved partial range fits the remaining prefix', async () => {
  const data = await fixture(),
    originalCitation = data.answer.citations[3]
  for (const kept of [[0, 1], [0, 2], [0]]) {
    const citation = structuredClone(originalCitation)
    citation.evidence!.nativeRefs = kept.map((index) => originalCitation.evidence!.nativeRefs![index])
    citation.evidence!.textRange = { start: 0, end: 3 }
    citation.snippet = 'CSV'
    data.answer.citations = [citation]
    expect(await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).toEqual(blocked)
  }
})

it('does not exchange equal values at distinct physical cell locations', async () => {
  const text = 'a,b,c\nsame,same,same\n',
    data = await fixture(
      text,
      [
        ['a', 'b', 'c'],
        ['same', 'same', 'same']
      ],
      [{ n: 1, cells: ['A2', 'B2', 'C2'], text: 'same\nsame\nsame' }],
      Buffer.from(text)
    ),
    evidence = data.answer.citations[0].evidence!
  expect((await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).status).toBe('ready')
  evidence.nativeRefs = [...evidence.nativeRefs!].reverse()
  expect(await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).toEqual(blocked)
})

it('keeps empty-field ownership unsupported rather than assuming whether a missing native reference was intentionally omitted', async () => {
  const text = 'a,b,c\nx,,z\n'
  for (const cells of [
    ['A2', 'C2'],
    ['A2', 'B2', 'C2']
  ]) {
    const data = await fixture(
      text,
      [
        ['a', 'b', 'c'],
        ['x', '', 'z']
      ],
      [{ n: 1, cells, text: 'x\nz' }],
      Buffer.from(text)
    )
    expect(await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).toEqual(blocked)
  }
})

it('rejects duplicate, reversed, unmapped and geometrically inconsistent references rather than dropping any', async () => {
  const data = await fixture(),
    citation = data.answer.citations[3],
    originalRefs = citation.evidence!.nativeRefs!
  if (originalRefs[1].location.kind !== 'sheet') throw new Error('sheet required')
  const location = originalRefs[1].location
  data.answer.citations = [citation]
  for (const refs of [
    [...originalRefs].reverse(),
    [originalRefs[0], originalRefs[1], originalRefs[1]],
    [originalRefs[0], { ...originalRefs[1], unitId: originalRefs[0].unitId }, originalRefs[2]],
    [originalRefs[0], { ...originalRefs[1], location: { ...location, region: 'C2' } }, originalRefs[2]],
    [originalRefs[0], { ...originalRefs[1], location: { ...location, sheetId: 'another-grid' } }, originalRefs[2]],
    [
      originalRefs[0],
      { ...originalRefs[1], location: { ...originalRefs[1].location, validationStatus: 'unverified' as const } },
      originalRefs[2]
    ],
    [
      originalRefs[0],
      {
        ...originalRefs[1],
        location: {
          kind: 'native' as const,
          recordId: 'opaque',
          precision: 'unit' as const,
          validationStatus: 'verified' as const,
          revisionId: data.binding.revisionId
        }
      },
      originalRefs[2]
    ]
  ]) {
    citation.evidence!.nativeRefs = refs
    expect(await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).toEqual(blocked)
  }
})

it('accepts tab-separated literal cells but does not interpret another text view or native field serialization as plain leaf text', async () => {
  const text = 'id\tvalue\nA\t001\n',
    data = await fixture(
      text,
      [
        ['id', 'value'],
        ['A', '001']
      ],
      [{ n: 1, cells: ['A2', 'B2'], text: 'A\n001' }],
      Buffer.from(text)
    ),
    result = await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)
  expect(result.status).toBe('ready')
  const evidence = data.answer.citations[0].evidence!
  evidence.textView = 'row_zh'
  expect(await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).toEqual(blocked)
  evidence.textView = undefined
  evidence.fieldSelection = { representation: 'native_cell_fields_v1', fields: [] }
  expect(await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).toEqual(blocked)
})

it.each(['id,value;other\nA,001;B\n', 'id,value\n"A"garbage,001\n', 'id,value\n"A,001\n', 'single-column\n001\n'])(
  'keeps ambiguous dialects and malformed quoted originals blocked',
  async (text) => {
    const data = await fixture(text, [['id', 'value']], [{ n: 1, cells: ['A1', 'B1'], text: 'id\nvalue' }], Buffer.from(text))
    expect(await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).toEqual(blocked)
  }
)

it('keeps an unverified fallback encoding blocked instead of claiming an original byte mapping', async () => {
  const data = await fixture(
    '你;value\n',
    [['你', 'value']],
    [{ n: 1, cells: ['A1', 'B1'], text: '你\nvalue' }],
    Buffer.from([0xc4, 0xe3, 0x3b, 0x76, 0x61, 0x6c, 0x75, 0x65, 0x0a])
  )
  expect(await createSemanticJudgeInput(data.corpus, 'csv', data.answer, data.binding)).toEqual(blocked)
})
