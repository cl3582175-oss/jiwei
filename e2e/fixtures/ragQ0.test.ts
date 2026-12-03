import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  hashQ0,
  readQ0Dataset,
  scoreQ0Question,
  summarizeQ0,
  q0Regressions,
  restoreQ0Retrieval,
  resumeQ0Answer,
  assertQ0FrozenIndex,
  q0SourceIngestionComplete,
  type Q0Question
} from './ragQ0'
import type { EvalHit } from './ragMetrics'

// Small engineering controls exercise the scorer; they never enter the real Q0 dataset or quality report.
const question: Q0Question = {
  id: 'engineering-multi',
  category: 'multi',
  q: 'Compare A and B',
  scopeSourceIds: [],
  goldAtoms: [
    { id: 'a', sourceIds: ['source-a'], quote: 'A is 12 mm', requiredFragments: ['A', '12 mm'], locators: [] },
    { id: 'b', sourceIds: ['source-b'], quote: 'B is not 12 mm', requiredFragments: ['B', 'not 12 mm'], locators: [] }
  ]
}
const hit = (parentId: string, text: string): EvalHit => ({
  parentId,
  text,
  title: 'Same title',
  parentType: 'source',
  ownerId: parentId,
  score: 99
})
const bindings = { 'source-a': 'actual-a', 'source-b': 'actual-b' }

describe('Q0 ordinary source ingestion settlement', () => {
  const segment = { kind: 'source.segment', key: 'segment:source:actual-a', status: 'done' as const, createdAt: 1 },
    ingest = { kind: 'ingest.project', key: 'ingest:source:actual-a', status: 'done' as const, createdAt: 2 }

  it('waits through the real segment-done to asynchronous ordinary-enqueue gap', () => {
    expect(q0SourceIngestionComplete([], 'actual-a')).toBe(false)
    expect(q0SourceIngestionComplete([segment], 'actual-a')).toBe(false)
    expect(q0SourceIngestionComplete([segment, { ...ingest, key: 'ingest:source:actual-b' }], 'actual-a')).toBe(false)
  })

  it.each(['failed', 'canceled', 'paused'] as const)('requires a successful current ordinary execution after %s', (status) => {
    expect(q0SourceIngestionComplete([segment, { ...ingest, status }], 'actual-a')).toBe(false)
    expect(q0SourceIngestionComplete([segment, ingest, { ...ingest, status, createdAt: 3 }], 'actual-a')).toBe(false)
    expect(q0SourceIngestionComplete([segment, { ...ingest, status }, { ...ingest, createdAt: 3 }], 'actual-a')).toBe(true)
  })

  it('does not accept a successful old execution while any owned processing is still active', () => {
    for (const status of ['queued', 'running'] as const) {
      expect(q0SourceIngestionComplete([segment, ingest, { ...ingest, status, createdAt: 3 }], 'actual-a')).toBe(false)
      expect(q0SourceIngestionComplete([{ ...segment, status }, ingest], 'actual-a')).toBe(false)
      expect(q0SourceIngestionComplete([segment, ingest, { ...ingest, key: 'ingest:source:actual-b', status }], 'actual-a')).toBe(true)
    }
  })

  it('rejects an ambiguous newest timestamp containing an unsuccessful ordinary execution regardless of input order', () => {
    const failed = { ...ingest, status: 'failed' as const }
    expect(q0SourceIngestionComplete([ingest, failed], 'actual-a')).toBe(false)
    expect(q0SourceIngestionComplete([failed, ingest], 'actual-a')).toBe(false)
  })
})

describe('frozen external Q0 evaluation', () => {
  it('binds frozen index observation to exactly the dataset roots and rejects any selected revision change', () => {
    const state = {
      manifestId: 'manifest',
      memberHash: 'h',
      roots: [
        { type: 'source', id: 'actual-a', revisionId: 'revision-a' },
        { type: 'source', id: 'actual-b', revisionId: 'revision-b' }
      ]
    }
    const initial = assertQ0FrozenIndex(state, bindings)
    expect(assertQ0FrozenIndex(state, bindings, initial)).toBe(initial)
    expect(() => assertQ0FrozenIndex({ ...state, manifestId: 'other' }, bindings, initial)).toThrow('Q0_FROZEN_INDEX_CHANGED')
    expect(() => assertQ0FrozenIndex({ ...state, roots: state.roots.slice(1) }, bindings)).toThrow('Q0_FROZEN_ROOTS_MISMATCH')
    expect(() =>
      assertQ0FrozenIndex({ ...state, roots: [...state.roots, { type: 'note', id: 'unfrozen', revisionId: 'r' }] }, bindings)
    ).toThrow('Q0_FROZEN_ROOTS_MISMATCH')
  })

  it('keeps completed answers for missing judges, archives stopped attempts and blocks unsettled requests', () => {
    const done = { message: { status: 'done' }, conversationId: 'completed' }
    const stopped = { message: { status: 'stopped' }, conversationId: 'timed-out' }
    expect(resumeQ0Answer({ response: done })).toEqual({ response: done, answerAttempts: [] })
    const previous = { response: stopped, answerAttempts: [done] }
    expect(resumeQ0Answer(previous)).toEqual({ response: undefined, answerAttempts: [done, stopped] })
    expect(previous.answerAttempts).toEqual([done])
    expect(() => resumeQ0Answer({ response: { message: { status: 'streaming' } } })).toThrow('Q0_ANSWER_UNSETTLED')
  })

  it('resumes only returned real hits, recomputes their scores and leaves unrun cases unknown', () => {
    const identity = { datasetHash: 'd'.repeat(64), commit: 'c'.repeat(40), label: 'engineering-resume' }
    const hits8 = [hit('actual-a', 'A is 12 mm')]
    const saved = {
      ...identity,
      mode: 'retrieval',
      bindings,
      retrievalRows: [{ ...scoreQ0Question(question, hits8, [], bindings), recall8: 1, hits8, hits30: [], queryUsed: question.q }]
    }
    const rows = restoreQ0Retrieval(saved, identity, [question], bindings)
    expect(rows).toMatchObject([{ id: question.id, recall8: 0.5, hits8, hits30: [], queryUsed: question.q }])
    expect(summarizeQ0([question, { ...question, id: 'not-run' }], rows, []).multi).toMatchObject({
      expected: 2,
      retrievalMeasured: 1,
      recall8: null,
      answerAccuracy: null
    })
    expect(saved.retrievalRows[0].recall8).toBe(1)
  })

  it('rejects resume input from a different run, dataset, source binding, duplicate or unknown case', () => {
    const identity = { datasetHash: 'd'.repeat(64), commit: 'c'.repeat(40), label: 'engineering-resume' }
    const row = { ...scoreQ0Question(question, [], [], bindings), hits8: [], hits30: [] }
    const saved = { ...identity, mode: 'retrieval', bindings, retrievalRows: [row] }
    for (const patch of [
      { datasetHash: 'x' },
      { commit: 'x' },
      { label: 'x' },
      { mode: 'answers' },
      { bindings: { ...bindings, 'source-a': 'different-source' } },
      { retrievalRows: [row, row] },
      { retrievalRows: [{ ...row, id: 'not-frozen' }] },
      { retrievalRows: [{ ...row, hits8: [{ text: 'no identity' }] }] }
    ])
      expect(() => restoreQ0Retrieval({ ...saved, ...patch }, identity, [question], bindings)).toThrow()
  })

  it('unions explicitly declared supporting spans from one accepted source while preserving same-record matching', () => {
    const split = { ...question, goldAtoms: [{ ...question.goldAtoms[0], matchPolicy: 'source_union' as const }] }
    const hits = [hit('actual-a', 'A'), hit('actual-a', '12 mm')]
    expect(scoreQ0Question(split, hits, [], bindings)).toMatchObject({ recall8: 1, atomRanks8: [2] })
    expect(scoreQ0Question(split, [hit('actual-a', 'A'), hit('actual-b', '12 mm')], [], bindings).recall8).toBe(0)
    const record = { ...split, goldAtoms: [{ ...split.goldAtoms[0], matchPolicy: 'same_hit' as const }] }
    expect(scoreQ0Question(record, hits, [], bindings).recall8).toBe(0)
  })

  it('counts every required atom and binds content to an accepted actual source rather than title or ranking score', () => {
    const partial = scoreQ0Question(question, [hit('actual-a', 'A is 12 mm')], [hit('actual-a', 'A is 12 mm')], bindings)
    expect(partial).toMatchObject({ recall8: 0.5, evidenceHit8: 0, recall30: 0.5 })
    const wrong = scoreQ0Question(question, [hit('actual-a', 'A is 12 mm; B is not 12 mm')], [], bindings)
    expect(wrong.recall8).toBe(0.5)
    const full = scoreQ0Question(question, [hit('actual-a', 'Ａ is １２ mm'), hit('actual-b', 'B is not 12 mm')], [], bindings)
    expect(full).toMatchObject({ recall8: 1, evidenceHit8: 1 })
  })

  it('keeps missing and failed judge results unknown and never calls mean rubric points accuracy', () => {
    const retrieval = scoreQ0Question(question, [hit('actual-a', 'A is 12 mm')], [], bindings)
    expect(summarizeQ0([question], [retrieval], []).multi).toMatchObject({ answerAccuracy: null, answerMeasured: 0 })
    expect(
      summarizeQ0([question], [retrieval], [{ id: question.id, score: { correct: 2, complete: 1 }, error: null }]).multi
    ).toMatchObject({ answerAccuracy: 0, answerMeasured: 1 })
    expect(
      summarizeQ0([question], [retrieval], [{ id: question.id, score: { correct: 2, complete: 2 }, error: 'network' }]).multi.answerAccuracy
    ).toBeNull()
  })

  it('retains absent retrieval rows in the expected denominator as unmeasured instead of silently dropping them', () => {
    expect(summarizeQ0([question], [], []).multi).toMatchObject({ expected: 1, retrievalMeasured: 0, recall8: null, evidenceHit8: null })
  })

  it('blocks decreases strictly above three percentage points, including a lost known metric', () => {
    const metric = {
      expected: 5,
      retrievalMeasured: 5,
      answerMeasured: 5,
      recall8: 1,
      recall30: 1,
      evidenceHit8: 1,
      evidenceHit30: 1,
      answerAccuracy: 1
    }
    expect(q0Regressions({ multi: metric }, { multi: { ...metric, recall8: 0.97 } })).toEqual([])
    expect(q0Regressions({ multi: metric }, { multi: { ...metric, recall8: 0.969 } })).toMatchObject([
      { category: 'multi', metric: 'recall8' }
    ])
    expect(q0Regressions({ multi: metric }, { multi: { ...metric, answerAccuracy: null } })).toMatchObject([
      { category: 'multi', metric: 'answerAccuracy', reason: 'unmeasured' }
    ])
  })

  it('rejects a tampered frozen envelope and a category with fewer than five cases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'q0-scorer-control-')),
      path = join(dir, 'dataset.json')
    const payload = { schemaVersion: 1, version: 'engineering-control', categories: ['multi'], sources: [], questions: [question] }
    writeFileSync(path, JSON.stringify({ datasetHash: hashQ0(payload), payload }))
    expect(() => readQ0Dataset(path)).toThrow('Q0_CATEGORY_UNDERSIZED')
    const envelope = JSON.parse(readFileSync(path, 'utf8'))
    envelope.payload.questions[0].q = 'Changed after freezing'
    writeFileSync(path, JSON.stringify(envelope))
    expect(() => readQ0Dataset(path)).toThrow('Q0_HASH_MISMATCH')
  })
})
