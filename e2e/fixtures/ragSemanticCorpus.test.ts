import { afterEach, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SemanticCorpusInput } from './ragSemanticCorpus'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'rag-semantic-corpus-'))
  directories.push(directory)
  const path = join(directory, 'literal.csv'),
    bytes = Buffer.from('ID,Limit\r\nSEM-017,001\r\n')
  await writeFile(path, bytes)
  const source: SemanticCorpusInput['sources'][number] = {
    key: 'literal',
    path,
    format: 'csv',
    originalHash: createHash('sha256').update(bytes).digest('hex'),
    origin: 'authored_fixture' as const,
    privacy: 'cloud_authorized' as const
  }
  return {
    source,
    input: {
      version: 'q3-corpus-v1',
      sources: [source],
      cases: [
        {
          id: 'literal-record',
          sourceKey: source.key,
          scenario: 'quoted-string',
          expectedCapability: 'supported' as const,
          gold: {
            state: 'draft' as const,
            author: 'fixture-author',
            basis: 'Authored original bytes before parsing',
            facts: [
              { id: 'literal-limit', quote: 'SEM-017', required: ['SEM-017', '001'], location: { kind: 'sheet' as const, region: 'A2:B2' } }
            ],
            question: 'What is the exact Limit string for SEM-017?',
            expectedAnswer: '001'
          }
        }
      ]
    }
  }
}

it('freezes an explicit speech matching policy before a candidate and rejects policy changes on a frozen corpus', async () => {
  const { freezeSemanticCorpus, semanticReport } = await import('./ragSemanticCorpus'),
    { input } = await fixture(),
    spoken: SemanticCorpusInput = structuredClone(input)
  spoken.sources[0].format = 'wav'
  spoken.cases[0].gold.facts[0].location = { kind: 'media' }
  Object.assign(spoken.cases[0].gold.facts[0], { textMatching: 'en-speech-cardinal-case-v1' })
  await expect(freezeSemanticCorpus(spoken)).resolves.toMatchObject({
    cases: [{ gold: { facts: [{ textMatching: 'en-speech-cardinal-case-v1' }] } }]
  })
  const frozen = await freezeSemanticCorpus(spoken),
    tampered = structuredClone(frozen)
  Object.assign(tampered.cases[0].gold.facts[0], { textMatching: 'literal-v1' })
  expect(() => semanticReport(tampered, [])).toThrow('SEMANTIC_CORPUS_CHANGED')
  const legacy = await freezeSemanticCorpus(input)
  expect(legacy.cases[0].gold.facts[0]).not.toHaveProperty('textMatching')
})

it('does not allow a speech policy to normalize written identifiers or source characters', async () => {
  const { freezeSemanticCorpus } = await import('./ragSemanticCorpus'),
    { input } = await fixture()
  Object.assign(input.cases[0].gold.facts[0], { textMatching: 'en-speech-cardinal-case-v1' })
  await expect(freezeSemanticCorpus(input)).rejects.toThrow()
  const writtenSource: SemanticCorpusInput = structuredClone(input)
  writtenSource.cases[0].gold.facts[0].location = { kind: 'media' }
  await expect(freezeSemanticCorpus(writtenSource)).rejects.toThrow()
})

it('retains every expected dimension when no work ran instead of reporting an empty passing matrix', async () => {
  const { freezeSemanticCorpus, semanticReport } = await import('./ragSemanticCorpus'),
    { input } = await fixture(),
    corpus = await freezeSemanticCorpus(input),
    report = semanticReport(corpus, [])
  expect(report.counts).toEqual({ expected: 6, passed: 0, failed: 0, blocked: 0, not_run: 6, invalidated: 0, unscored: 0 })
  expect(report.cells.map((cell) => cell.dimension)).toEqual(['structure', 'coverage', 'location', 'encoding', 'semantics', 'reparse'])
  expect(report.qualityAccepted).toBe(false)
  expect(report.goldReview).toEqual({ expected: 1, confirmed: 0, draft: 1 })
})

it('keeps missing engines and changed original hashes in the frozen denominator and rejects duplicate or foreign observations', async () => {
  const { freezeSemanticCorpus, semanticReport } = await import('./ragSemanticCorpus'),
    { input, source } = await fixture(),
    corpus = await freezeSemanticCorpus(input),
    blocked = {
      caseId: 'literal-record',
      dimension: 'encoding' as const,
      status: 'blocked' as const,
      originalHash: source.originalHash,
      reasonCode: 'MODEL_UNAVAILABLE',
      basis: 'real_pipeline' as const,
      witnesses: ['actual-job:failed']
    },
    changed = {
      ...blocked,
      dimension: 'structure' as const,
      status: 'passed' as const,
      originalHash: 'a'.repeat(64),
      reasonCode: 'OBSERVED'
    },
    report = semanticReport(corpus, [blocked, changed])
  expect(report.counts).toEqual({ expected: 6, passed: 0, failed: 0, blocked: 1, not_run: 4, invalidated: 1, unscored: 0 })
  expect(report.qualityAccepted).toBe(false)
  expect(() => semanticReport(corpus, [blocked, blocked])).toThrow('SEMANTIC_DUPLICATE_CELL')
  expect(() => semanticReport(corpus, [{ ...blocked, caseId: 'not-in-frozen-corpus' }])).toThrow('SEMANTIC_FOREIGN_CELL')
})

it('refuses modified original bytes or changed gold instead of regenerating a matching candidate gold', async () => {
  const { freezeSemanticCorpus, semanticReport } = await import('./ragSemanticCorpus'),
    { input, source } = await fixture(),
    corpus = await freezeSemanticCorpus(input)
  if (!source.path) throw new Error('TEST_ORIGINAL_PATH_MISSING')
  await writeFile(source.path, 'ID,Limit\nSEM-017,999\n')
  await expect(freezeSemanticCorpus(input)).rejects.toThrow('SEMANTIC_ORIGINAL_HASH_MISMATCH')
  const changed = structuredClone(corpus)
  changed.cases[0].gold.expectedAnswer = '999'
  expect(() => semanticReport(changed, [])).toThrow('SEMANTIC_CORPUS_CHANGED')
})

it('does not promote parser observations or authored draft annotations to human semantic quality', async () => {
  const { freezeSemanticCorpus, semanticReport } = await import('./ragSemanticCorpus'),
    { input, source } = await fixture(),
    corpus = await freezeSemanticCorpus(input),
    observation = {
      caseId: 'literal-record',
      dimension: 'semantics' as const,
      status: 'passed' as const,
      originalHash: source.originalHash,
      reasonCode: 'ANSWER_CHECKED',
      basis: 'real_pipeline' as const,
      witnesses: ['actual:representation']
    }
  expect(() => semanticReport(corpus, [observation])).toThrow('SEMANTIC_MODEL_OR_HUMAN_REQUIRED')
  const report = semanticReport(corpus, [
    { ...observation, basis: 'real_model', model: { kind: 'local', id: 'actual-model', responseHash: 'b'.repeat(64) } }
  ])
  expect(report.counts.passed).toBe(1)
  expect(report.qualityAccepted).toBe(false)
})

it('keeps local-only originals out of cloud semantic requests even when the parser and embedding succeeded', async () => {
  const { freezeSemanticCorpus, mayAnswerSemanticCase } = await import('./ragSemanticCorpus'),
    { input } = await fixture()
  input.sources[0] = { ...input.sources[0], privacy: 'local_only' }
  const corpus = await freezeSemanticCorpus(input)
  expect(mayAnswerSemanticCase(corpus, 'literal-record', 'cloud')).toBe(false)
  expect(mayAnswerSemanticCase(corpus, 'literal-record', 'local')).toBe(true)
  expect(() => mayAnswerSemanticCase(corpus, 'not-in-corpus', 'cloud')).toThrow('SEMANTIC_FOREIGN_CELL')
})

it('keeps an unavailable spoken fixture as six blocked cells without inventing an original hash or an ASR answer', async () => {
  const { freezeSemanticCorpus, semanticReport, mayAnswerSemanticCase } = await import('./ragSemanticCorpus'),
    { input } = await fixture()
  const corpus = await freezeSemanticCorpus({
    ...input,
    sources: [{ ...input.sources[0], path: null, originalHash: null, unavailableReason: 'SPOKEN_FIXTURE_UNAVAILABLE' }]
  })
  const report = semanticReport(corpus, [])
  expect(report.counts).toEqual({ expected: 6, passed: 0, failed: 0, blocked: 6, not_run: 0, invalidated: 0, unscored: 0 })
  expect(report.cells.every((cell) => cell.originalHash === null && cell.reasonCode === 'SPOKEN_FIXTURE_UNAVAILABLE')).toBe(true)
  expect(mayAnswerSemanticCase(corpus, 'literal-record', 'local')).toBe(false)
})

async function withAnnotations() {
  const { input, source } = await fixture(),
    path = join(source.path!, '..', 'annotations.json'),
    original = '[{"body":"Exceptions require owner approval","selector":{"ownerId":"record-017"}}]',
    originalHash = createHash('sha256').update(original).digest('hex')
  await writeFile(path, original)
  Object.assign(input.sources[0], {
    dependencies: [{ key: 'annotations', kind: 'annotations', path, originalHash, privacy: 'cloud_authorized' }]
  })
  return { input, source, path, original, originalHash }
}

it('freezes independently authored annotation originals and detects their drift even when the primary bytes do not change', async () => {
  const { freezeSemanticCorpus } = await import('./ragSemanticCorpus'),
    { input, path, original, originalHash } = await withAnnotations(),
    corpus = await freezeSemanticCorpus(input)
  expect(corpus.sources[0].dependencies).toMatchObject([{ key: 'annotations', originalHash }])
  const relocated = join(path, '..', 'same-annotations.json')
  await writeFile(relocated, original)
  const { schemaVersion: _originalSchema, corpusHash: _originalCorpusHash, ...same } = structuredClone(corpus)
  same.sources[0].dependencies![0].path = relocated
  expect((await freezeSemanticCorpus(same)).corpusHash).toBe(corpus.corpusHash)
  await writeFile(path, '[{"body":"Approval is waived"}]')
  await expect(freezeSemanticCorpus(input)).rejects.toThrow('SEMANTIC_ORIGINAL_HASH_MISMATCH')
  await writeFile(relocated, '[{"body":"Approval is waived"}]')
  const changed = structuredClone(corpus),
    dependency = changed.sources[0].dependencies![0]
  dependency.path = relocated
  dependency.originalHash = createHash('sha256').update('[{"body":"Approval is waived"}]').digest('hex')
  dependency.bytes = undefined
  const { schemaVersion: _schema, corpusHash: _hash, ...next } = changed,
    nextCorpus = await freezeSemanticCorpus(next)
  expect(nextCorpus.sources[0].originalHash).toBe(corpus.sources[0].originalHash)
  expect(nextCorpus.corpusHash).not.toBe(corpus.corpusHash)
})

it('requires actual owner dependency witnesses and invalidates changed annotation input rather than passing on the Yjs hash alone', async () => {
  const { freezeSemanticCorpus, semanticReport, verifySemanticDependencies } = await import('./ragSemanticCorpus'),
    { input, original, originalHash, source } = await withAnnotations(),
    corpus = await freezeSemanticCorpus(input),
    row = {
      caseId: 'literal-record',
      dimension: 'structure' as const,
      status: 'passed' as const,
      originalHash: source.originalHash,
      reasonCode: 'ORIGINAL_FACTS_PRESERVED',
      basis: 'real_pipeline' as const,
      witnesses: ['revision:actual-input']
    }
  expect(semanticReport(corpus, [row]).cells[0]).toMatchObject({ status: 'unscored', reasonCode: 'ORIGINAL_DEPENDENCIES_UNVERIFIED' })
  const dependencyHashes = verifySemanticDependencies(corpus, source.key, { annotations: original })
  expect(dependencyHashes).toEqual([{ key: 'annotations', originalHash }])
  expect(semanticReport(corpus, [{ ...row, dependencyHashes }]).cells[0].status).toBe('passed')
  expect(() => verifySemanticDependencies(corpus, source.key, {})).toThrow('SEMANTIC_DEPENDENCY_NOT_VERIFIED')
  expect(() => verifySemanticDependencies(corpus, source.key, { annotations: 'changed actual annotations' })).toThrow(
    'SEMANTIC_DEPENDENCY_CHANGED'
  )
  expect(
    semanticReport(corpus, [{ ...row, dependencyHashes: [{ key: 'annotations', originalHash: 'b'.repeat(64) }] }]).cells[0]
  ).toMatchObject({ status: 'invalidated', reasonCode: 'ORIGINAL_DEPENDENCY_CHANGED' })
})

it('does not send a cloud-authorized primary with local-only annotations to cloud answers', async () => {
  const { freezeSemanticCorpus, mayAnswerSemanticCase } = await import('./ragSemanticCorpus'),
    { input } = await withAnnotations()
  const raw = input as SemanticCorpusInput
  raw.sources[0].dependencies![0].privacy = 'local_only'
  const corpus = await freezeSemanticCorpus(raw)
  expect(mayAnswerSemanticCase(corpus, 'literal-record', 'cloud')).toBe(false)
  expect(mayAnswerSemanticCase(corpus, 'literal-record', 'local')).toBe(true)
})
