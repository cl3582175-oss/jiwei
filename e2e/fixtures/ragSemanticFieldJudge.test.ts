import { afterEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { freezeSemanticCorpus } from './ragSemanticCorpus'
import { createSemanticJudgeInput, type SemanticJudgeSavedAnswer } from './ragSemanticJudge'

const directories: string[] = [],
  hash = (value: string) => createHash('sha256').update(value).digest('hex'),
  rangeBlocked = { status: 'blocked', reasonCode: 'CITATION_ORIGINAL_RANGE_UNVERIFIED' },
  duplicateJson = '{"device":"XJ-017","quantity":1,"quantity":2}\n',
  cyclicYaml = 'root: &root\n  child: *root\n'

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function fixture(
  format: 'json' | 'yaml' | 'xml',
  text: string,
  occurrences: { n: number; fieldPath: (string | number)[]; start: number; end: number; snippet: string }[]
) {
  const directory = await mkdtemp(join(tmpdir(), 'rag-semantic-field-judge-')),
    path = join(directory, 'original.' + format),
    ref = { vaultId: 'independent-field-judge', entityType: 'source' as const, entityId: uuidv7() },
    revisionId = uuidv7()
  directories.push(directory)
  await writeFile(path, text)
  const corpus = await freezeSemanticCorpus({
      version: 'independent-field-ranges-v1',
      sources: [{ key: 'original', path, format, originalHash: hash(text), origin: 'authored_fixture', privacy: 'cloud_authorized' }],
      cases: [
        {
          id: 'field-ranges',
          sourceKey: 'original',
          scenario: 'literal-original-field-occurrences',
          expectedCapability: 'partial',
          gold: {
            state: 'draft',
            author: 'test',
            basis: 'Literal raw original, without object conversion or alias expansion.',
            question: 'Which original occurrences are available, and what remains unresolved?',
            expectedAnswer: 'Preserve each literal occurrence and its limitations.',
            facts: [{ id: 'original', quote: text.trim(), required: [text.trim()], location: { kind: 'field' } }]
          }
        }
      ]
    }),
    answer: SemanticJudgeSavedAnswer = {
      id: uuidv7(),
      status: 'done',
      content: 'The original occurrences remain separate; no unique value or expanded tree is inferred.',
      citations: occurrences.map(({ n, fieldPath, start, end, snippet }) => ({
        n,
        parentType: 'source',
        parentId: ref.entityId,
        snippet,
        evidence: {
          bindingKind: 'durable_manifest',
          versionId: revisionId,
          textRange: { start: 0, end: snippet.length },
          nativeRefs: [
            {
              rootRef: ref,
              revisionId,
              sourceSnapshotHash: hash(text),
              unitId: uuidv7(),
              view: 'machine',
              location: { kind: 'field', fieldPath, start, end, precision: 'unit', validationStatus: 'verified', revisionId }
            }
          ]
        }
      }))
    }
  return { corpus, answer, binding: { ref, revisionId } }
}

it('maps the v31 duplicate JSON counterexample as distinct original ranges without losing either quantity', async () => {
  const data = await fixture('json', duplicateJson, [
      { n: 2, fieldPath: ['$', 0, 'device'], start: 10, end: 18, snippet: '"XJ-017"' },
      { n: 4, fieldPath: ['$', 0, 'quantity'], start: 30, end: 31, snippet: '1' },
      { n: 5, fieldPath: ['$', 0, 'quantity', '$key'], start: 32, end: 42, snippet: '"quantity"' },
      { n: 6, fieldPath: ['$', 0, 'quantity'], start: 43, end: 44, snippet: '2' }
    ]),
    prepared = await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)
  expect(hash(duplicateJson)).toBe('015da74fff0bd114a19b0d283a88ed7355b218f2929f1963580da93dd2a3b9da')
  expect(prepared.status).toBe('ready')
  if (prepared.status !== 'ready') throw new Error(prepared.reasonCode)
  if (prepared.package.protocol !== 'q3-original-text-judge-v2') throw new Error('text protocol required')
  expect(prepared.package.original.text).toBe(duplicateJson)
  expect(prepared.package.citations.map(({ n, excerpt }) => ({ n, excerpt }))).toEqual([
    { n: 2, excerpt: '"XJ-017"' },
    { n: 4, excerpt: '1' },
    { n: 5, excerpt: '"quantity"' },
    { n: 6, excerpt: '2' }
  ])
})

it('maps only the literal key ranges in the v31 YAML counterexample and keeps the unresolved cyclic original', async () => {
  const data = await fixture('yaml', cyclicYaml, [
      { n: 1, fieldPath: ['$', 0, 'root', '$key'], start: 0, end: 4, snippet: 'root' },
      { n: 2, fieldPath: ['$', 0, 'root', 'child', '$key'], start: 14, end: 19, snippet: 'child' }
    ]),
    prepared = await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)
  expect(hash(cyclicYaml)).toBe('0355ed285bb0c77f6188f84dbfb2d192d206aecb4d326336b7f20e841654463a')
  expect(prepared.status).toBe('ready')
  if (prepared.status !== 'ready') throw new Error(prepared.reasonCode)
  if (prepared.package.protocol !== 'q3-original-text-judge-v2') throw new Error('text protocol required')
  expect(prepared.package.original.text).toBe(cyclicYaml)
  expect(prepared.package.citations.map(({ excerpt }) => excerpt)).toEqual(['root', 'child'])
})

it('uses original code points for field locations and saved UTF16 selections without splitting a surrogate pair', async () => {
  const text = '{"emoji":"😀","quantity":2}\r\n',
    data = await fixture('json', text, [{ n: 1, fieldPath: ['$', 0, 'emoji'], start: 9, end: 12, snippet: '"😀"' }]),
    citation = data.answer.citations[0],
    ref = citation.evidence!.nativeRefs![0]
  ref.textRange = { start: 100, end: 103, rangeHash: hash('"😀"') }
  citation.evidence!.textRange = { start: 1, end: 3 }
  citation.snippet = '😀'
  const prepared = await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)
  expect(prepared.status).toBe('ready')
  if (prepared.status !== 'ready') throw new Error(prepared.reasonCode)
  if (prepared.package.protocol !== 'q3-original-text-judge-v2') throw new Error('text protocol required')
  expect(prepared.package.original.text).toBe(text)
  expect(prepared.package.citations[0].excerpt).toBe('😀')
  citation.evidence!.textRange = { start: 1, end: 2 }
  citation.snippet = '\ud83d'
  expect(await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)).toEqual(rangeBlocked)
})

it('keeps XML field-local positions and multi-field assembled references blocked', async () => {
  const xml = await fixture('xml', '<root>value</root>', [{ n: 1, fieldPath: [0, 'root', 0, '#text'], start: 0, end: 5, snippet: '<root' }])
  expect(await createSemanticJudgeInput(xml.corpus, 'field-ranges', xml.answer, xml.binding)).toEqual(rangeBlocked)
  const data = await fixture('json', duplicateJson, [
      { n: 5, fieldPath: ['$', 0, 'quantity', '$key'], start: 19, end: 29, snippet: '"quantity"' }
    ]),
    refs = data.answer.citations[0].evidence!.nativeRefs!,
    other = structuredClone(refs[0])
  // Even an equal string cannot prove that two physical intervals were one leaf.
  other.unitId = uuidv7()
  if (other.location.kind !== 'field') throw new Error('field required')
  other.location.start = 32
  other.location.end = 42
  data.answer.citations[0].evidence!.nativeRefs = [...refs, other]
  expect(await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)).toEqual(rangeBlocked)
})

it('does not discard an unmapped or unverified same-unit alias when another field reference matches', async () => {
  const data = await fixture('json', duplicateJson, [{ n: 4, fieldPath: ['$', 0, 'quantity'], start: 30, end: 31, snippet: '1' }]),
    refs = data.answer.citations[0].evidence!.nativeRefs!,
    alias = structuredClone(refs[0])
  alias.location = {
    kind: 'native',
    recordId: 'opaque-local-field',
    precision: 'unit',
    validationStatus: 'verified',
    revisionId: data.binding.revisionId
  }
  data.answer.citations[0].evidence!.nativeRefs = [...refs, alias]
  expect(await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)).toEqual(rangeBlocked)
  alias.location = { ...refs[0].location, validationStatus: 'unverified' }
  expect(await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)).toEqual(rangeBlocked)
})

it('also keeps an unmapped same-unit text alias blocked instead of silently dropping its provenance', async () => {
  const data = await fixture('json', duplicateJson, [{ n: 4, fieldPath: ['$', 0, 'quantity'], start: 30, end: 31, snippet: '1' }]),
    original = data.answer.citations[0].evidence!.nativeRefs![0]
  original.location = {
    kind: 'text',
    start: 30,
    end: 31,
    precision: 'exact',
    validationStatus: 'verified',
    revisionId: data.binding.revisionId
  }
  expect((await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)).status).toBe('ready')
  data.answer.citations[0].evidence!.nativeRefs = [
    original,
    {
      ...structuredClone(original),
      location: { kind: 'native', recordId: 'opaque', precision: 'unit', validationStatus: 'verified', revisionId: data.binding.revisionId }
    }
  ]
  expect(await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)).toEqual(rangeBlocked)
})

it('rejects invalid, changed, non-original and mismatched canonical field ranges', async () => {
  const data = await fixture('json', duplicateJson, [{ n: 4, fieldPath: ['$', 0, 'quantity'], start: 30, end: 31, snippet: '1' }]),
    original = data.answer.citations[0].evidence!.nativeRefs![0]
  for (const change of [
    { location: { ...original.location, start: 30.5 } },
    { location: { ...original.location, end: 1000 } },
    { location: { ...original.location, validationStatus: 'unverified' as const } },
    { view: 'corrected' as const },
    { view: 'auxiliary' as const },
    { textRange: { start: 10, end: 11, rangeHash: hash('2') } }
  ]) {
    data.answer.citations[0].evidence!.nativeRefs = [{ ...structuredClone(original), ...change }]
    expect(await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)).toEqual(rangeBlocked)
  }
  data.answer.citations[0].evidence!.nativeRefs = [{ ...original, location: { ...original.location, revisionId: uuidv7() } }]
  expect(await createSemanticJudgeInput(data.corpus, 'field-ranges', data.answer, data.binding)).toEqual({
    status: 'blocked',
    reasonCode: 'CITATION_ORIGIN_UNVERIFIED'
  })
})
