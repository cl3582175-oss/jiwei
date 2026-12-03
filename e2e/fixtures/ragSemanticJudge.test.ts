import { afterEach, expect, it } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import type { Citation } from '../../src/shared/types'
import { freezeSemanticCorpus, type SemanticCorpusInput } from './ragSemanticCorpus'

const directories: string[] = [],
  hash = (text: string) => createHash('sha256').update(text).digest('hex'),
  sampleText = '2026-03-07 ERROR device=XJ-017 failed😀\r\nRuntimeError: interlock not restored\r\nINFO recovery pending\r\n'
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
async function fixture(privacy: 'cloud_authorized' | 'local_only' = 'cloud_authorized', text = sampleText) {
  const directory = await mkdtemp(join(tmpdir(), 'rag-semantic-judge-')),
    path = join(directory, 'original.log'),
    revisionId = uuidv7(),
    ref = { vaultId: 'judge-vault', entityType: 'source' as const, entityId: 'source' }
  directories.push(directory)
  await writeFile(path, text)
  const input: SemanticCorpusInput = {
      version: 'independent-judge-contract-v2',
      sources: [{ key: 'log', path, format: 'log', originalHash: hash(text), origin: 'authored_fixture', privacy }],
      cases: [
        {
          id: 'log-question',
          sourceKey: 'log',
          scenario: 'failure-and-recovery',
          expectedCapability: 'supported',
          gold: {
            state: 'draft',
            author: 'test',
            basis: 'Independently authored original',
            question: 'Why did it fail, and is recovery complete?',
            expectedAnswer: 'Interlock not restored; recovery pending',
            facts: [{ id: 'error', quote: 'RuntimeError', required: ['RuntimeError'], location: { kind: 'text' } }]
          }
        }
      ]
    },
    corpus = await freezeSemanticCorpus(input),
    citation: Citation = {
      n: 7,
      parentType: 'source',
      parentId: ref.entityId,
      ownerId: '',
      title: 'log',
      snippet: text.slice(0, 40),
      locator: null,
      learnedAt: null,
      updatedAt: null,
      status: null,
      origin: null,
      evidence: {
        bindingKind: 'durable_manifest',
        requestId: 'request',
        versionId: revisionId,
        unitKind: 'semantic_unit',
        unitId: 'unit',
        textRange: { start: 0, end: text.length },
        nativeRefs: [
          {
            rootRef: ref,
            sourceSnapshotHash: hash(text),
            revisionId,
            unitId: 'node',
            view: 'machine',
            location: { kind: 'text', start: 0, end: [...text].length, precision: 'exact', validationStatus: 'verified', revisionId }
          }
        ]
      }
    },
    answer = { id: uuidv7(), status: 'done' as const, content: 'The device XJ-017 failed; recovery is pending [7].', citations: [citation] }
  return { path, text, corpus, ref, revisionId, answer }
}

it('judges the saved answer against the whole independent original and its actual numbered citation, not the sparse facts alone', async () => {
  const { createSemanticJudgeInputV2 } = await import('./ragSemanticJudge'),
    data = await fixture()
  expect(createSemanticJudgeInputV2).toBeTypeOf('function')
  const result = await createSemanticJudgeInputV2(data.corpus, 'log-question', data.answer, { ref: data.ref, revisionId: data.revisionId })
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error(result.reasonCode)
  expect(result.package.protocol).toBe('q3-original-text-judge-v2')
  expect(result.package.original.text).toBe(data.text)
  expect(result.package.citations).toEqual([expect.objectContaining({ n: 7, excerpt: data.text })])
  expect(result.package.answer.content).toBe(data.answer.content)
  expect(result.package.original.sha256).toBe(hash(data.text))
  expect(result.prompt).toContain('recovery pending')
  expect(result.packageHash).toBe(hash(JSON.stringify(result.package)))
  expect(
    await createSemanticJudgeInputV2(
      data.corpus,
      'log-question',
      data.answer,
      { ref: data.ref, revisionId: data.revisionId },
      JSON.stringify(result.package).length
    )
  ).toEqual({ status: 'blocked', reasonCode: 'INDEPENDENT_JUDGE_INPUT_BUDGET' })
})
it('blocks an altered original, a different-origin citation, and a budget that cannot carry the complete original', async () => {
  const { createSemanticJudgeInputV2 } = await import('./ragSemanticJudge'),
    data = await fixture(),
    binding = { ref: data.ref, revisionId: data.revisionId }
  const foreign = structuredClone(data.answer)
  foreign.citations[0].parentId = 'another-source'
  expect(await createSemanticJudgeInputV2(data.corpus, 'log-question', foreign, binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'CITATION_ORIGIN_UNVERIFIED'
  })
  const limited = await createSemanticJudgeInputV2(data.corpus, 'log-question', data.answer, binding, 20)
  expect(limited).toEqual({ status: 'blocked', reasonCode: 'INDEPENDENT_JUDGE_INPUT_BUDGET' })
  await writeFile(data.path, data.text + 'changed')
  expect(await createSemanticJudgeInputV2(data.corpus, 'log-question', data.answer, binding)).toMatchObject({
    status: 'blocked',
    reasonCode: 'ORIGINAL_HASH_CHANGED'
  })
})
it('checks cloud privacy before opening an original and does not invent a numerical grade for missing evidence', async () => {
  const { createSemanticJudgeInputV2 } = await import('./ragSemanticJudge'),
    data = await fixture('local_only')
  await rm(data.path)
  expect(
    await createSemanticJudgeInputV2(data.corpus, 'log-question', data.answer, { ref: data.ref, revisionId: data.revisionId })
  ).toEqual({ status: 'blocked', reasonCode: 'SEMANTIC_CLOUD_NOT_AUTHORIZED' })
})

it('selects the original-text protocol for a new matrix answer without falling back to sparse assertions', async () => {
  const module = await import('./ragSemanticJudge'),
    data = await fixture()
  expect(module.createSemanticJudgeInput).toBeTypeOf('function')
  const prepared = await module.createSemanticJudgeInput(data.corpus, 'log-question', data.answer, {
    ref: data.ref,
    revisionId: data.revisionId
  })
  expect(prepared.status).toBe('ready')
  if (prepared.status !== 'ready') throw new Error(prepared.reasonCode)
  expect(prepared.package.protocol).toBe('q3-original-text-judge-v2')
  expect(prepared.prompt).toContain('recovery pending')
  expect(prepared.package.citations[0]).toMatchObject({ n: 7, excerpt: data.text })
})

it('maps container and text-leaf aliases only when each independently resolves to the same original character interval', async () => {
  const { createSemanticJudgeInputV2 } = await import('./ragSemanticJudge'),
    data = await fixture(),
    original = data.answer.citations[0].evidence!.nativeRefs![0],
    alias = { ...structuredClone(original), unitId: 'container-alias' }
  data.answer.citations[0].evidence!.nativeRefs = [original, alias]
  const result = await createSemanticJudgeInputV2(data.corpus, 'log-question', data.answer, { ref: data.ref, revisionId: data.revisionId })
  expect(result.status).toBe('ready')
  if (result.status !== 'ready') throw new Error(result.reasonCode)
  expect(result.package.citations[0]).toMatchObject({ n: 7, excerpt: data.text })
  expect(result.package.citations).toHaveLength(1)
})

it('does not merge equal quoted text at distinct original locations or an alias without an independently mapped range', async () => {
  const { createSemanticJudgeInputV2 } = await import('./ragSemanticJudge'),
    data = await fixture('cloud_authorized', sampleText + sampleText),
    citation = data.answer.citations[0],
    ref = citation.evidence!.nativeRefs![0],
    length = [...sampleText].length
  ref.location = { kind: 'text', start: 0, end: length, precision: 'exact', validationStatus: 'verified', revisionId: data.revisionId }
  citation.evidence!.textRange = { start: 0, end: sampleText.length }
  citation.evidence!.nativeRefs = [
    ref,
    {
      ...structuredClone(ref),
      unitId: 'different-occurrence',
      location: { ...ref.location, start: length, end: 2 * length }
    }
  ]
  const binding = { ref: data.ref, revisionId: data.revisionId }
  expect(await createSemanticJudgeInputV2(data.corpus, 'log-question', data.answer, binding)).toEqual({
    status: 'blocked',
    reasonCode: 'CITATION_ORIGINAL_RANGE_UNVERIFIED'
  })
  citation.evidence!.nativeRefs = [
    ref,
    {
      ...structuredClone(ref),
      unitId: 'unmapped-alias',
      location: { kind: 'native', recordId: 'opaque', precision: 'unit', validationStatus: 'verified', revisionId: data.revisionId }
    }
  ]
  expect(await createSemanticJudgeInputV2(data.corpus, 'log-question', data.answer, binding)).toEqual({
    status: 'blocked',
    reasonCode: 'CITATION_ORIGINAL_RANGE_UNVERIFIED'
  })
})
