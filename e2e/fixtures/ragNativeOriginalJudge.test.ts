import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import * as Y from 'yjs'
import { jsonToYState } from '../../src/main/lib/yjson'
import type { DocJSON } from '../../src/shared/types'
import { freezeSemanticCorpus, type SemanticCorpusInput } from './ragSemanticCorpus'
import { createSemanticJudgeInput, type SemanticJudgeSavedAnswer } from './ragSemanticJudge'
import * as originals from './ragSemanticOriginal'

const directories: string[] = [],
  digest = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex'),
  body = 'FIRST_NATIVE_FACT 😀\r\nThe source remains immutable.',
  tail = 'NOT_IN_SPARSE_GOLD: later facts still require owner authorization.',
  annotationBody = 'ANNOTATION_FACT: exceptions require owner authorization.'
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function fixture(
  options: {
    privacy?: 'local_only' | 'cloud_authorized'
    dependencyPrivacy?: 'local_only' | 'cloud_authorized'
    document?: DocJSON
    dependencyKind?: 'annotations' | 'linked_original'
    state?: Uint8Array
  } = {}
) {
  const directory = await mkdtemp(join(tmpdir(), 'rag-native-original-judge-')),
    path = join(directory, 'original.yjs'),
    annotationPath = join(directory, 'annotations.json'),
    ref = { vaultId: 'native-original-judge', entityType: 'note' as const, entityId: uuidv7() },
    revisionId = uuidv7(),
    bytes =
      options.state ??
      jsonToYState(
        options.document ?? {
          type: 'doc',
          content: [body, body, tail].map((text, index) => ({
            type: 'paragraph',
            attrs: { id: 'paragraph-' + index },
            content: [{ type: 'text', text }]
          }))
        }
      ),
    annotations = [
      {
        id: uuidv7(),
        targetType: 'note',
        targetId: ref.entityId,
        selector: { ownerId: 'paragraph-0' },
        motivation: 'commenting',
        body: annotationBody,
        color: null,
        createdAt: 1,
        updatedAt: 1
      }
    ],
    annotationBytes = JSON.stringify(annotations)
  directories.push(directory)
  await writeFile(path, bytes)
  await writeFile(annotationPath, annotationBytes)
  const input: SemanticCorpusInput = {
      version: 'independent-native-judge-v4-tests',
      sources: [
        {
          key: 'native',
          kind: 'native_note',
          path,
          format: 'native',
          originalHash: digest(bytes),
          origin: 'authored_fixture',
          privacy: options.privacy ?? 'cloud_authorized',
          dependencies: [
            {
              key: 'annotations',
              kind: options.dependencyKind ?? 'annotations',
              path: annotationPath,
              originalHash: digest(annotationBytes),
              privacy: options.dependencyPrivacy ?? 'cloud_authorized'
            }
          ]
        }
      ],
      cases: [
        {
          id: 'native-answer',
          sourceKey: 'native',
          scenario: 'whole-independent-native-original',
          expectedCapability: 'supported',
          gold: {
            state: 'draft',
            author: 'test',
            basis: 'Authored original before any parser or candidate',
            question: 'What conditions apply?',
            expectedAnswer: 'Owner authorization remains required.',
            facts: [{ id: 'first', quote: 'FIRST_NATIVE_FACT', required: ['FIRST_NATIVE_FACT'], location: { kind: 'native' } }]
          }
        }
      ]
    },
    corpus = await freezeSemanticCorpus(input),
    answer: SemanticJudgeSavedAnswer = {
      id: uuidv7(),
      status: 'done',
      content: 'The source remains immutable [7].',
      citations: [
        {
          n: 7,
          parentType: 'note',
          parentId: ref.entityId,
          snippet: body,
          evidence: {
            bindingKind: 'durable_manifest',
            versionId: revisionId,
            textRange: { start: 0, end: body.length },
            nativeRefs: [
              {
                rootRef: ref,
                sourceSnapshotHash: digest(bytes),
                revisionId,
                unitId: uuidv7(),
                view: 'original',
                location: {
                  kind: 'native',
                  recordId: digest('yjs:0.0.0'),
                  blockId: 'paragraph-0',
                  precision: 'unit',
                  validationStatus: 'verified',
                  revisionId
                }
              }
            ]
          }
        }
      ]
    },
    binding = { ref, revisionId }
  return { corpus, path, annotationPath, annotations, answer, binding, input }
}

it('prepares the complete independent Yjs tree and frozen annotation original, not only sparse gold or the answer snippet', async () => {
  const data = await fixture(),
    result = await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') return
  expect(result.package.protocol).toBe('q3-independent-native-judge-v4')
  const serialized = JSON.stringify(result.package)
  expect(serialized).toContain(tail)
  expect(serialized).toContain(annotationBody)
  expect(serialized).toContain(data.corpus.sources[0].originalHash)
  expect(serialized).toContain(data.corpus.sources[0].dependencies![0].originalHash)
  expect(serialized).toContain(digest('yjs:0.0.0'))
  expect(result.package.citations[0]).toMatchObject({ n: 7, excerpt: body, basis: 'independent_original_range' })
  expect(result.packageHash).toBe(digest(JSON.stringify(result.package)))
  expect(result.prompt.endsWith(JSON.stringify(result.package))).toBe(true)
})

it('maps an auxiliary citation to the separately hash-bound annotation rather than searching the note or trusting the snippet', async () => {
  const data = await fixture(),
    citation = data.answer.citations[0],
    ref = citation.evidence!.nativeRefs![0]
  citation.snippet = annotationBody
  citation.evidence!.textRange = { start: 0, end: annotationBody.length }
  ref.view = 'auxiliary'
  ref.location = {
    kind: 'native',
    recordId: digest('annotation:' + data.annotations[0].id),
    precision: 'unit',
    validationStatus: 'verified',
    revisionId: data.binding.revisionId
  }
  const result = await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') return
  expect(result.package.citations[0]).toMatchObject({ n: 7, excerpt: annotationBody })
  expect(JSON.stringify(result.package.citations[0])).toContain(data.corpus.sources[0].dependencies![0].originalHash)
  citation.snippet = 'FAKE_ANNOTATION_NOT_IN_ORIGINAL'
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'CITATION_ORIGINAL_RANGE_UNVERIFIED'
  })
})

it('maps separately verified Cornell cue and body ranges with explicit framing rather than treating a separator as original bytes', async () => {
  const cue = 'CORNELL-017 retention conditions',
    data = await fixture({
      document: {
        type: 'doc',
        content: [
          {
            type: 'cornellRow',
            attrs: { id: 'cornell-row' },
            content: [
              { type: 'cornellCue', content: [{ type: 'paragraph', attrs: { id: 'cue' }, content: [{ type: 'text', text: cue }] }] },
              { type: 'cornellBody', content: [{ type: 'paragraph', attrs: { id: 'body' }, content: [{ type: 'text', text: body }] }] }
            ]
          }
        ]
      }
    }),
    citation = data.answer.citations[0],
    base = citation.evidence!.nativeRefs![0]
  citation.snippet = cue + '\n' + body
  delete citation.evidence!.textRange
  citation.evidence!.nativeRefs = [
    {
      ...base,
      location: {
        kind: 'native',
        recordId: digest('yjs:0.0.0.0.0'),
        blockId: 'cue',
        precision: 'unit',
        validationStatus: 'verified',
        revisionId: data.binding.revisionId
      }
    },
    {
      ...structuredClone(base),
      unitId: uuidv7(),
      location: {
        kind: 'native',
        recordId: digest('yjs:0.0.1.0.0'),
        blockId: 'body',
        precision: 'unit',
        validationStatus: 'verified',
        revisionId: data.binding.revisionId
      }
    }
  ]
  const result = await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready' || result.package.protocol !== 'q3-independent-native-judge-v4') return
  expect(result.package.citations[0]).toMatchObject({
    excerpt: cue + '\n' + body,
    assembly: 'ordered_original_ranges_newline',
    originalParts: [cue, body]
  })
})

it.each(['source', 'dependency'] as const)('never reads or fetches a cloud package for a local-only %s', async (privacy) => {
  const data = await fixture(privacy === 'source' ? { privacy: 'local_only' } : { dependencyPrivacy: 'local_only' }),
    read = vi.spyOn(originals, 'readBoundSemanticOriginal'),
    fetch = vi.fn(() => Promise.reject(new Error('LOCAL_ONLY_SENTINEL_MUST_NOT_LEAVE')))
  vi.stubGlobal('fetch', fetch)
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toEqual({
    status: 'blocked',
    reasonCode: 'SEMANTIC_CLOUD_NOT_AUTHORIZED'
  })
  expect(read).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it.each(['source', 'dependency'] as const)('blocks a drifted %s original instead of preparing its old snippet', async (changed) => {
  const data = await fixture()
  await writeFile(changed === 'source' ? data.path : data.annotationPath, 'DRIFTED_ORIGINAL')
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toEqual({
    status: 'blocked',
    reasonCode: 'ORIGINAL_HASH_CHANGED'
  })
})

it('blocks a missing annotation dependency and a dependency kind without an independent reader', async () => {
  const data = await fixture()
  await rm(data.annotationPath)
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({ status: 'blocked' })
  const unsupported = await fixture({ dependencyKind: 'linked_original' })
  expect(await createSemanticJudgeInput(unsupported.corpus, 'native-answer', unsupported.answer, unsupported.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'NATIVE_DEPENDENCY_SCOPE_UNSUPPORTED'
  })
})

it('blocks invalid UTF-8 annotation bytes instead of certifying replacement text as the independent original', async () => {
  const data = await fixture(),
    bytes = Buffer.from(JSON.stringify(data.annotations)),
    index = bytes.indexOf(annotationBody)
  expect(index).toBeGreaterThan(0)
  bytes[index] = 0xff
  await writeFile(data.annotationPath, bytes)
  data.input.sources[0].dependencies![0].originalHash = digest(bytes)
  const corpus = await freezeSemanticCorpus(data.input)
  expect(await createSemanticJudgeInput(corpus, 'native-answer', data.answer, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'NATIVE_ANNOTATION_ORIGINAL_INVALID'
  })
})

it('keeps canonical codepoint spans distinct from selected UTF-16 ranges and rejects forged span hashes', async () => {
  const data = await fixture(),
    ref = data.answer.citations[0].evidence!.nativeRefs![0]
  ref.textRange = { start: 0, end: [...body].length, rangeHash: digest(body) }
  const result = await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)
  expect(result.status).toBe('ready')
  ref.textRange.rangeHash = digest('FORGED')
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'CITATION_ORIGINAL_RANGE_UNVERIFIED'
  })
})

it('preserves known rich-text marks and blocks a UTF-16 selection that bisects the original emoji', async () => {
  const data = await fixture({
      document: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            attrs: { id: 'paragraph-0' },
            content: [
              { type: 'text', text: 'A😀', marks: [{ type: 'bold' }] },
              { type: 'text', text: 'B', marks: [{ type: 'italic' }] }
            ]
          }
        ]
      }
    }),
    citation = data.answer.citations[0]
  citation.snippet = 'A😀'
  citation.evidence!.textRange = { start: 0, end: 3 }
  const result = await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)
  expect(result.status).toBe('ready')
  if (result.status !== 'ready' || result.package.protocol !== 'q3-independent-native-judge-v4') return
  expect(result.package.original.nodes.filter((node) => node.type === 'text')).toMatchObject([
    { key: 'yjs:0.0.0', text: 'A😀', canonicalStart: 0, canonicalEnd: 2, utf16Start: 0, utf16End: 3, marks: [{ name: 'bold' }] },
    { key: 'yjs:0.0.1', text: 'B', canonicalStart: 2, canonicalEnd: 3, utf16Start: 3, utf16End: 4, marks: [{ name: 'italic' }] }
  ])
  citation.evidence!.textRange = { start: 2, end: 3 }
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'CITATION_ORIGINAL_RANGE_UNVERIFIED'
  })
})

it('requires the second repeated occurrence to use its own global codepoint coordinates', async () => {
  const data = await fixture(),
    ref = data.answer.citations[0].evidence!.nativeRefs![0],
    length = [...body].length
  ref.location = {
    kind: 'native',
    recordId: digest('yjs:0.1.0'),
    blockId: 'paragraph-1',
    precision: 'unit',
    validationStatus: 'verified',
    revisionId: data.binding.revisionId
  }
  ref.textRange = { start: length, end: length * 2, rangeHash: digest(body) }
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({ status: 'ready' })
  ref.textRange = { start: 0, end: length, rangeHash: digest(body) }
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'CITATION_ORIGINAL_RANGE_UNVERIFIED'
  })
})

it('accepts an independently mapped parent/leaf alias but not one opaque unit assigned to two records', async () => {
  const data = await fixture(),
    citation = data.answer.citations[0],
    ref = citation.evidence!.nativeRefs![0]
  citation.evidence!.nativeRefs = [
    ref,
    {
      ...structuredClone(ref),
      unitId: uuidv7(),
      location: {
        kind: 'native',
        recordId: digest('yjs:0.0'),
        blockId: 'paragraph-0',
        precision: 'unit',
        validationStatus: 'verified',
        revisionId: data.binding.revisionId
      }
    }
  ]
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({ status: 'ready' })
  citation.evidence!.nativeRefs = [
    ref,
    {
      ...structuredClone(ref),
      location: {
        kind: 'native',
        recordId: digest('yjs:0.1.0'),
        blockId: 'paragraph-1',
        precision: 'unit',
        validationStatus: 'verified',
        revisionId: data.binding.revisionId
      }
    }
  ]
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'CITATION_ORIGINAL_RANGE_UNVERIFIED'
  })
})

it('does not collapse equal text at distinct native occurrences or accept wrong-root, stale-revision and changed-snapshot citations', async () => {
  const data = await fixture(),
    citation = data.answer.citations[0],
    ref = citation.evidence!.nativeRefs![0],
    original = structuredClone(ref)
  if (ref.location.kind !== 'native') throw new Error('TEST_NATIVE_LOCATION_REQUIRED')
  citation.evidence!.nativeRefs = [
    ref,
    {
      ...structuredClone(ref),
      unitId: uuidv7(),
      location: { ...ref.location, recordId: digest('yjs:0.1.0'), blockId: 'paragraph-1' }
    }
  ]
  const repeated = await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)
  expect(repeated.status).toBe('ready')
  if (repeated.status !== 'ready' || repeated.package.protocol !== 'q3-independent-native-judge-v4') return
  expect(repeated.package.citations[0].mappedRanges).toHaveLength(2)
  expect(new Set(repeated.package.citations[0].mappedRanges.map((range) => range.recordId)).size).toBe(2)
  expect(repeated.package.citations[0].excerpt).toBe(body)
  for (const mutation of [
    { rootRef: { ...original.rootRef, entityId: 'foreign-note' } },
    { revisionId: uuidv7() },
    { sourceSnapshotHash: '0'.repeat(64) }
  ]) {
    citation.evidence!.nativeRefs = [{ ...structuredClone(original), ...mutation }]
    expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({
      status: 'blocked',
      reasonCode: 'CITATION_ORIGIN_UNVERIFIED'
    })
  }
})

it('does not declare unknown nodes or opaque embedded objects to be a complete native original', async () => {
  for (const type of ['unrecognizedWidget', 'embed', 'image']) {
    const data = await fixture({
      document: { type: 'doc', content: [{ type, attrs: { id: 'unknown-original', data: { unverified: 'opaque' } } }] }
    })
    expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({ status: 'blocked' })
  }
})

it.each(['non-fragment root', 'unknown shared map', 'opaque text embed', 'text attributes', 'incomplete causal update'] as const)(
  'blocks %s instead of silently dropping original state',
  async (mutation) => {
    const doc = new Y.Doc()
    let state: Uint8Array | undefined
    try {
      if (mutation === 'non-fragment root') doc.getMap('default').set('uninterpreted', 'ORIGINAL_SENTINEL')
      else {
        const paragraph = new Y.XmlElement('paragraph'),
          text = new Y.XmlText()
        paragraph.setAttribute('id', 'paragraph-0')
        text.insert(0, body)
        paragraph.insert(0, [text])
        doc.getXmlFragment('default').insert(0, [paragraph])
        if (mutation === 'unknown shared map') doc.getMap('evidence-dependencies-v1').set('root', 'UNVERIFIED_DERIVED_DEPENDENCY')
        if (mutation === 'opaque text embed') text.insertEmbed(0, { content: 'UNINTERPRETED_EMBED' })
        if (mutation === 'text attributes') text.setAttribute('uninterpreted', 'ORIGINAL_SENTINEL')
        if (mutation === 'incomplete causal update') {
          const before = Y.encodeStateVector(doc)
          text.insert(text.length, 'dependent update')
          state = Y.encodeStateAsUpdate(doc, before)
        }
      }
      state ??= Y.encodeStateAsUpdate(doc)
    } finally {
      doc.destroy()
    }
    const data = await fixture({ state })
    expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding)).toMatchObject({ status: 'blocked' })
  }
)

it('blocks incomplete answers and a package budget overflow without truncating the original tail', async () => {
  const data = await fixture()
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', { ...data.answer, status: 'stopped' }, data.binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'SAVED_ANSWER_UNAVAILABLE'
  })
  expect(await createSemanticJudgeInput(data.corpus, 'native-answer', data.answer, data.binding, 100)).toEqual({
    status: 'blocked',
    reasonCode: 'INDEPENDENT_JUDGE_INPUT_BUDGET'
  })
  expect(digest(await readFile(data.path))).toBe(data.corpus.sources[0].originalHash)
})
