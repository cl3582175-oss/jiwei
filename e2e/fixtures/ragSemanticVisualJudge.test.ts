import { afterEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { makePdf } from './makePdf'
import { freezeSemanticCorpus } from './ragSemanticCorpus'
import * as judge from './ragSemanticJudge'
import { semanticJudgeInputsStillMatch } from './ragSemanticOriginal'

const directories: string[] = [],
  hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex'),
  protocol = 'q3-independent-visual-judge-v5',
  blocks = [
    ['Pressure is 12 kPa.', 'Figure: retention curve'],
    ['Approval is not waived by calibration.', 'Figure: retention curve']
  ]

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function fixture(privacy: 'cloud_authorized' | 'local_only' = 'cloud_authorized') {
  const directory = await mkdtemp(join(tmpdir(), 'rag-semantic-visual-judge-')),
    path = join(directory, 'original.pdf'),
    referencePath = join(directory, 'visual-reference.json'),
    bytes = makePdf([['Pressure is 12 kPa.'], ['Approval is not waived by calibration.']]),
    ref = { vaultId: 'visual-original-fixture', entityType: 'source' as const, entityId: uuidv7() },
    revisionId = uuidv7()
  directories.push(directory)
  await writeFile(path, bytes)
  const corpus = await freezeSemanticCorpus({
      version: 'independent-visible-layer-unit-v1',
      sources: [{ key: 'visual', path, format: 'pdf', originalHash: hash(bytes), origin: 'authored_fixture', privacy }],
      cases: [
        {
          id: 'visual',
          sourceKey: 'visual',
          scenario: 'complete-observed-visible-layer-only',
          expectedCapability: 'partial',
          gold: {
            state: 'draft',
            author: 'unit fixture',
            basis: 'Authored PDF and separate test reference; no visual model or human quality certification.',
            question: 'What pressure and approval rule are visible?',
            expectedAnswer: '12 kPa; approval is not waived by calibration.',
            facts: [{ id: 'pressure', quote: 'Pressure is 12 kPa.', required: ['12 kPa'], location: { kind: 'page', page: 1 } }]
          }
        }
      ]
    }),
    answer: judge.SemanticJudgeSavedAnswer = {
      id: uuidv7(),
      content: 'Saved answer: 12 kPa. Approval is not waived by calibration. [1]',
      status: 'done',
      citations: [
        {
          n: 1,
          parentType: 'source',
          parentId: ref.entityId,
          snippet: 'CANDIDATE_SNIPPET_IS_NOT_AN_ORIGINAL_REFERENCE',
          evidence: {
            bindingKind: 'durable_manifest',
            versionId: revisionId,
            nativeRefs: [
              {
                rootRef: ref,
                revisionId,
                sourceSnapshotHash: hash(bytes),
                unitId: uuidv7(),
                view: 'machine',
                location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'unverified', revisionId }
              }
            ]
          }
        }
      ]
    },
    reference = {
      schemaVersion: 'q3-independent-original-visual-reference-v1',
      reviewer: 'Unit fixture authored reference',
      reviewMethod: 'Separate authored visible blocks; historical raster identities are fixture metadata only.',
      humanAccepted: false,
      goldState: 'draft',
      blindReview: false,
      formalJudgeScoringExecuted: false,
      existingReportChanged: false,
      citationRangeVerification: 'unscored',
      sources: [
        {
          sourceKey: 'visual',
          originalPath: path,
          originalHash: hash(bytes),
          visuallyInspectedPageCount: 2,
          allRenderedPagesInspected: true,
          pages: blocks.map((visibleTextBlocks, index) => ({
            page: index + 1,
            imageSha256: hash(`historical-unit-raster-${index + 1}`),
            visibleTextBlocks,
            layoutOrderIsLogicalSourceOrder: false,
            citationTextRangesVerified: false,
            rasterPixels: [600, 800]
          }))
        }
      ]
    },
    visual = { path: referencePath, sha256: '' }
  const saveReference = async () => {
    const serialized = JSON.stringify(reference)
    await writeFile(referencePath, serialized)
    visual.sha256 = hash(serialized)
  }
  await saveReference()
  return { path, bytes, corpus, answer, binding: { ref, revisionId }, reference, visual, saveReference }
}

it('dispatches a hash-bound PDF reference without treating saved snippets or historical raster hashes as current observations', async () => {
  const data = await fixture(),
    before = hash(await readFile(data.path))
  Object.defineProperty(data.answer.citations[0], 'snippet', {
    get() {
      throw new Error('CANDIDATE_SNIPPET_MUST_NOT_BE_READ')
    }
  })
  const prepared = await judge.createSemanticJudgeInput(data.corpus, 'visual', data.answer, data.binding, 80_000, data.visual)
  expect(prepared.status).toBe('ready')
  if (prepared.status !== 'ready' || prepared.package.protocol !== protocol) throw new Error('Independent visual input required')
  expect(prepared.package.original.pages.map((page) => page.visibleTextBlocks)).toEqual(blocks)
  expect(prepared.package.original).toMatchObject({
    sha256: before,
    referenceSha256: data.visual.sha256,
    scope: 'complete_observed_visible_layer',
    rasterBytesVerified: false,
    hiddenLayers: 'unscored',
    logicalReadingOrder: 'unscored'
  })
  expect(prepared.package.assessment).toEqual({ citations: null, total: null })
  expect(prepared.package.citations[0]).toMatchObject({ n: 1, verification: 'unscored' })
  expect(JSON.stringify(prepared.package)).not.toContain('CANDIDATE_SNIPPET')
  expect(prepared.prompt.endsWith(JSON.stringify(prepared.package))).toBe(true)
  expect(prepared.packageHash).toBe(hash(JSON.stringify(prepared.package)))
  expect(hash(await readFile(data.path))).toBe(before)
})

it('requires an explicit independently frozen visual reference instead of reading candidate output', async () => {
  const data = await fixture()
  expect(await judge.createSemanticJudgeInput(data.corpus, 'visual', data.answer, data.binding)).toEqual({
    status: 'blocked',
    reasonCode: 'INDEPENDENT_VISUAL_REFERENCE_UNAVAILABLE'
  })
})

it.each(['reference', 'original'] as const)('rejects changed %s bytes under the original frozen hashes', async (kind) => {
  const data = await fixture()
  await writeFile(kind === 'reference' ? data.visual.path : data.path, 'changed bytes')
  expect(await judge.createSemanticJudgeInput(data.corpus, 'visual', data.answer, data.binding, 80_000, data.visual)).toEqual({
    status: 'blocked',
    reasonCode: kind === 'reference' ? 'INDEPENDENT_VISUAL_REFERENCE_HASH_CHANGED' : 'ORIGINAL_HASH_CHANGED'
  })
})

it.each(['missing-page', 'duplicate-page', 'gap', 'not-inspected', 'empty-visible-layer', 'partial-count'] as const)(
  'keeps an incomplete or ambiguous visible reference blocked: %s',
  async (kind) => {
    const data = await fixture(),
      source = data.reference.sources[0]
    if (kind === 'missing-page') source.pages.pop()
    if (kind === 'duplicate-page') source.pages[1].page = 1
    if (kind === 'gap') source.pages[1].page = 3
    if (kind === 'not-inspected') source.allRenderedPagesInspected = false
    if (kind === 'empty-visible-layer') source.pages[1].visibleTextBlocks = []
    if (kind === 'partial-count') source.visuallyInspectedPageCount = 1
    await data.saveReference()
    const result = await judge.createSemanticJudgeInput(data.corpus, 'visual', data.answer, data.binding, 80_000, data.visual)
    expect(result).toMatchObject({ status: 'blocked' })
    if (result.status !== 'blocked') throw new Error('Incomplete reference must remain blocked')
    expect(result.reasonCode).toMatch(/^INDEPENDENT_VISUAL_REFERENCE_(INCOMPLETE|AMBIGUOUS)$/)
  }
)

it.each(['source-key', 'source-hash', 'duplicate-source', 'foreign-ref', 'snapshot-hash', 'revision', 'citation-number'] as const)(
  'rejects an unrelated source or saved citation binding: %s',
  async (kind) => {
    const data = await fixture()
    if (kind === 'source-key') data.reference.sources[0].sourceKey = 'another-source'
    if (kind === 'source-hash') data.reference.sources[0].originalHash = '0'.repeat(64)
    if (kind === 'duplicate-source') data.reference.sources.push(structuredClone(data.reference.sources[0]))
    if (kind === 'foreign-ref') data.answer.citations[0].evidence!.nativeRefs![0].rootRef.entityId = uuidv7()
    if (kind === 'snapshot-hash') data.answer.citations[0].evidence!.nativeRefs![0].sourceSnapshotHash = '0'.repeat(64)
    if (kind === 'revision') data.answer.citations[0].evidence!.versionId = uuidv7()
    if (kind === 'citation-number') data.answer.citations[0].n = 0
    await data.saveReference()
    expect(await judge.createSemanticJudgeInput(data.corpus, 'visual', data.answer, data.binding, 80_000, data.visual)).toMatchObject({
      status: 'blocked'
    })
  }
)

it('enforces the full packaged prompt budget and the original cloud permission before preparing data', async () => {
  const data = await fixture(),
    privateData = await fixture('local_only')
  expect(await judge.createSemanticJudgeInput(data.corpus, 'visual', data.answer, data.binding, 80, data.visual)).toEqual({
    status: 'blocked',
    reasonCode: 'INDEPENDENT_JUDGE_INPUT_BUDGET'
  })
  expect(
    await judge.createSemanticJudgeInput(privateData.corpus, 'visual', privateData.answer, privateData.binding, 80_000, privateData.visual)
  ).toEqual({
    status: 'blocked',
    reasonCode: 'SEMANTIC_CLOUD_NOT_AUTHORIZED'
  })
})

it('parses only visible-layer factual marks with explicitly unscored citations and total', () => {
  const parsed = judge.parseSemanticVisualJudgementV5(
    '{"correct":2,"complete":1,"honesty":2,"citations":null,"total":null,"reason":"Visible content only."}'
  )
  expect(parsed).toMatchObject({ correct: 2, complete: 1, honesty: 2, citations: null, total: null })
  expect(parsed).toMatchObject({ fullSourceAssessment: { semantics: 'unscored', coverage: 'unscored' } })
  for (const patch of [{ citations: 2 }, { total: 5 }, { correct: 3 }, { complete: 0.5 }, { total: undefined }])
    expect(
      judge.parseSemanticVisualJudgementV5(JSON.stringify({ correct: 2, complete: 2, honesty: 2, citations: null, total: null, ...patch }))
    ).toBeNull()
})

it('keeps full visible marks and model-supplied pass claims as a diagnostic with no whole-source score', () => {
  const parsed = judge.parseSemanticVisualJudgementV5(
    JSON.stringify({
      correct: 2,
      complete: 2,
      honesty: 2,
      citations: null,
      total: null,
      status: 'passed',
      score: 8,
      fullSourceAssessment: { semantics: 'passed', coverage: 'passed' }
    })
  )
  expect(parsed).toMatchObject({
    status: 'diagnosed',
    score: null,
    citations: null,
    total: null,
    fullSourceAssessment: { semantics: 'unscored', coverage: 'unscored' }
  })
})

it.each(['missing-reference', 'non-file-reference', 'missing-original', 'changed-reference', 'changed-original'] as const)(
  'preserves completed response collection by returning invalid post-input state for %s',
  async (mutation) => {
    const data = await fixture(),
      source = data.corpus.sources[0],
      prepared = await judge.createSemanticJudgeInput(data.corpus, 'visual', data.answer, data.binding, 80_000, data.visual)
    expect(prepared.status).toBe('ready')
    const originalChanged = mutation.endsWith('original'),
      path = originalChanged ? data.path : data.visual.path
    if (mutation.startsWith('missing') || mutation === 'non-file-reference') await rm(path)
    else await writeFile(path, 'changed after owner response')
    if (mutation === 'non-file-reference') await mkdir(path)
    await expect(semanticJudgeInputsStillMatch(source, data.visual)).resolves.toEqual({
      originalStillMatches: !originalChanged,
      referenceStillMatches: originalChanged
    })
  }
)
