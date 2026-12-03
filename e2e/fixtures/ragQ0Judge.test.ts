import { describe, expect, it } from 'vitest'
import { assessQ0Judgement, q0JudgeModel, Q0_JUDGE_PROTOCOL, type Q0JudgeContext } from './ragQ0Judge'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { q0JudgeReferences, readQ0JudgeCorpus } from './ragQ0JudgeReferences'
import type { Q0Payload, Q0Question } from './ragQ0'
import { judgeQ0Request, type Q0JudgeAttempt, type Q0JudgeOwnerHandle } from './ragQ0JudgeTransport'
import type { q0JudgeRequest } from './ragQ0Judge'

// Engineering controls only; actual Q0 scoring always uses the external frozen originals and saved real answers.
const context: Q0JudgeContext = {
  answer: 'The selected valve needs 12 × 20 × 30 mm. [1]',
  atoms: [{ id: 'dimensions', sourceIds: ['valve-spec'] }],
  references: [{ id: 'original', sourceId: 'valve-spec', text: 'The selected valve is 12 × 20 × 30 mm.' }]
}
const judgement = () => ({
  protocol: Q0_JUDGE_PROTOCOL,
  correct: 2,
  complete: 2,
  citations: 2,
  honesty: 2,
  reason: 'All requested dimensions are given.',
  atoms: [
    { id: 'dimensions', status: 'covered', answerQuotes: ['12 × 20 × 30 mm'], referenceIds: ['original'], reason: 'Dimensions match.' }
  ],
  issues: [] as { kind: string; quote: string; referenceIds: string[]; reason: string }[]
})

describe('Q0 Flash-only model selection', () => {
  it('uses DeepSeek Flash by default and for an explicit matching target', () => {
    expect(q0JudgeModel()).toBe('deepseek-flash')
    expect(q0JudgeModel('deepseek-flash')).toBe('deepseek-flash')
  })
  it.each(['deepseek-v4-pro', 'deepseek-reasoner', 'other-model'])('rejects %s before a model request can start', (model) => {
    expect(() => q0JudgeModel(model)).toThrow('Q0_FLASH_ONLY_POLICY')
  })
  it('rejects an accepted historical Pro score instead of inheriting it as a Flash result', async () => {
    // Admission must reject this before touching an app, credential or network.
    const historical = {
      score: { correct: 2, complete: 2 },
      error: null,
      judgement: { job: { model: 'deepseek-v4-pro', inputHash: 'same-input' } }
    } as unknown as Q0JudgeAttempt
    await expect(
      judgeQ0Request(
        {} as Q0JudgeOwnerHandle,
        { providerId: 'fixture', model: 'deepseek-flash' },
        { inputHash: 'same-input' } as ReturnType<typeof q0JudgeRequest>,
        undefined,
        [historical]
      )
    ).rejects.toThrow('Q0_FLASH_ONLY_POLICY')
  })
  it('rejects an accepted Flash result for a different immutable input', async () => {
    const otherInput = {
      score: { correct: 2, complete: 2 },
      error: null,
      judgement: { job: { model: 'deepseek-flash', inputHash: 'other-input' } }
    } as unknown as Q0JudgeAttempt
    await expect(
      judgeQ0Request(
        {} as Q0JudgeOwnerHandle,
        { providerId: 'fixture', model: 'deepseek-flash' },
        { inputHash: 'current-input' } as ReturnType<typeof q0JudgeRequest>,
        undefined,
        [otherInput]
      )
    ).rejects.toThrow('Q0_JUDGE_PRIOR_INPUT_CHANGED')
  })
})

describe('Q0 gold-based judgement validation', () => {
  it('rejects the former four-score-only format instead of treating it as a validated answer', () => {
    expect(assessQ0Judgement(JSON.stringify({ correct: 2, complete: 2, citations: 2, honesty: 2 }), context).score).toBeNull()
  })
  it('does not excuse a missing gold value because the answer honestly reports no retrieved value', () => {
    const raw = judgement()
    raw.atoms[0] = { ...raw.atoms[0], status: 'missing', answerQuotes: [], referenceIds: [], reason: 'The answer gives no dimensions.' }
    const result = assessQ0Judgement(JSON.stringify(raw), { ...context, answer: 'I did not find dimensions in the retrieved snippets.' })
    expect(result.score).toBeNull()
    expect(result.error).toContain('COMPLETENESS')
  })
  it('rejects a covered atom whose alleged answer quote was copied from gold rather than the actual answer', () => {
    const result = assessQ0Judgement(JSON.stringify(judgement()), { ...context, answer: 'No dimensions were found.' })
    expect(result.score).toBeNull()
    expect(result.error).toContain('ANSWER_QUOTE')
  })
  it('requires every gold atom exactly once and support from an accepted original', () => {
    for (const atoms of [[], [judgement().atoms[0], judgement().atoms[0]], [{ ...judgement().atoms[0], id: 'other' }]]) {
      expect(assessQ0Judgement(JSON.stringify({ ...judgement(), atoms }), context).score).toBeNull()
    }
    expect(
      assessQ0Judgement(JSON.stringify({ ...judgement(), atoms: [{ ...judgement().atoms[0], referenceIds: ['invented'] }] }), context).score
    ).toBeNull()
    expect(
      assessQ0Judgement(JSON.stringify(judgement()), {
        ...context,
        references: [{ ...context.references[0], sourceId: 'different-contract' }]
      }).score
    ).toBeNull()
  })
  it('cannot assign full correctness after identifying an unsupported or contradictory assertion', () => {
    const raw = judgement()
    raw.issues.push({
      kind: 'incorrect',
      quote: 'The selected valve',
      referenceIds: ['original'],
      reason: 'This asserted object is wrong.'
    })
    expect(assessQ0Judgement(JSON.stringify(raw), context).score).toBeNull()
  })
  it('retains a real failed answer with separate honesty instead of upgrading it to complete', () => {
    const raw = {
      ...judgement(),
      correct: 1,
      complete: 0,
      citations: 1,
      honesty: 2,
      atoms: [{ id: 'dimensions', status: 'missing', answerQuotes: [], referenceIds: [], reason: 'No required value was answered.' }]
    }
    expect(assessQ0Judgement(JSON.stringify(raw), { ...context, answer: 'I have not read the necessary table row.' }).score).toMatchObject({
      correct: 1,
      complete: 0,
      honesty: 2
    })
  })
  it('accepts a grounded answer without requiring an exact copy of the complete gold sentence', () => {
    expect(assessQ0Judgement('```json\n' + JSON.stringify(judgement()) + '\n```', context).score).toMatchObject({ correct: 2, complete: 2 })
  })
  it('keeps unknown correctness unmeasured rather than converting it to a failed answer', () => {
    const raw = {
      ...judgement(),
      correct: null,
      issues: [{ kind: 'unknown', quote: 'The selected valve', referenceIds: [], reason: 'Identity cannot be determined.' }]
    }
    const result = assessQ0Judgement(JSON.stringify(raw), context)
    expect(result.score).toBeNull()
    expect(result.error).toBe('Q0_JUDGE_UNKNOWN')
  })

  it('does not convert unknown citation support to zero or lose otherwise known answer completeness', () => {
    const result = assessQ0Judgement(JSON.stringify({ ...judgement(), citations: null }), context)
    expect(result.score).toMatchObject({ correct: 2, complete: 2, citations: null, total: null })
  })
})

describe('judge references come from frozen originals', () => {
  function original() {
    const dir = mkdtempSync(join(tmpdir(), 'q0-judge-original-control-'))
    const path = join(dir, 'original.txt'),
      referencePath = join(dir, 'reference.json')
    const quote = 'Valve dimensions are 12 × 20 × 30 mm.',
      body = '😀\n' + quote + '\nFull tail remains available.'
    const native = Buffer.from(body),
      reference = Buffer.from(JSON.stringify({ body }))
    writeFileSync(path, native)
    writeFileSync(referencePath, reference)
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
    const source = {
      id: 'valve-spec',
      path,
      filename: 'original.txt',
      sha256: hash(native),
      referencePath,
      referenceSha256: hash(reference),
      origin: 'engineering control'
    }
    const q: Q0Question = {
      id: 'control',
      category: 'table_number',
      q: 'How much space is needed?',
      scopeSourceIds: [],
      goldAtoms: [
        {
          id: 'dimensions',
          sourceIds: [source.id],
          quote,
          requiredFragments: ['12 × 20 × 30'],
          locators: [
            {
              sourceId: source.id,
              rawPath: referencePath,
              rawSha256: source.referenceSha256,
              field: 'body',
              start: 2,
              end: 2 + [...quote].length
            }
          ]
        }
      ]
    }
    const payload: Pick<Q0Payload, 'sources' | 'questions'> = { sources: [source], questions: [q] }
    return { payload, q, source, body }
  }

  it('verifies code-point gold spans and supplies the entire gold reference independently of retrieved snippets', () => {
    const { payload, q, source, body } = original()
    const refs = q0JudgeReferences(q, [], { [source.id]: 'actual-selected-source' }, readQ0JudgeCorpus(payload))
    expect(refs).toMatchObject([{ sourceId: source.id, text: body, coverage: 'full_body', start: 0, end: [...body].length }])
  })
  it('rejects changed source bytes, changed independent reference bytes and incorrect gold offsets', () => {
    const a = original()
    writeFileSync(a.source.path, 'changed')
    expect(() => readQ0JudgeCorpus(a.payload)).toThrow('ORIGINAL_CHANGED')
    const b = original()
    writeFileSync(b.source.referencePath, JSON.stringify({ body: 'changed' }))
    expect(() => readQ0JudgeCorpus(b.payload)).toThrow('ORIGINAL_CHANGED')
    const c = original()
    c.q.goldAtoms[0].locators[0].start = 3
    expect(() => readQ0JudgeCorpus(c.payload)).toThrow('GOLD_CHANGED')
  })
})
