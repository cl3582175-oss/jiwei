import { expect, it } from 'vitest'
import {
  prepareIndependentJudgeInput,
  prepareIndependentJudgeInputWithReading,
  resolveIndependentJudge,
  INDEPENDENT_JUDGE_READING_PROMPT_HASH,
  INDEPENDENT_JUDGE_SOURCE_VIEWS_PROMPT_HASH,
  INDEPENDENT_JUDGE_REFERENCE_IDS_PROMPT_HASH,
  INDEPENDENT_JUDGE_CLAIM_CHECKS_PARSER_HASH,
  INDEPENDENT_JUDGE_READING_PARSER_HASH,
  INDEPENDENT_JUDGE_FINDINGS_PROTOCOL,
  INDEPENDENT_JUDGE_FINDINGS_PARSER_HASH,
  INDEPENDENT_JUDGE_FINDINGS_PROMPT_HASH
} from '../judgeInput'
import { hashFrozenEvaluation } from '../evaluationHash'

const rootRef = { vaultId: 'test-vault', entityType: 'source' as const, entityId: 'test-source' }
const originalHash = '1'.repeat(64)
const versionId = 'selected-version'
const source = {
  root: { type: rootRef.entityType, id: rootRef.entityId },
  versionId,
  scope: 'selected_input',
  unit: 'text_unit',
  state: 'partial',
  availableTextUnits: 12,
  readTextUnits: 2,
  partiallyReadTextUnits: 1,
  knownContentComplete: false,
  reasonCodes: ['INTERNAL_UNUSED_FIELD']
}

function input() {
  return prepareIndependentJudgeInput({
    caseId: 'case',
    question: 'What value was saved?',
    previousQuestion: null,
    answer: '12 kPa. [1] I read part of the selected source.',
    expectedAnswer: '12 kPa',
    gold: [],
    rubric: { version: 'test-v1', criteria: [] },
    citations: [{ n: 1, parentType: rootRef.entityType, parentId: rootRef.entityId, title: 'Original', snippet: '12 kPa' }],
    references: [
      {
        id: 'ref-original',
        sourceId: 'gold-alias',
        text: '12 kPa',
        referenceSha256: originalHash,
        coverage: 'full_body',
        original: { rootRef, originalHash }
      },
      {
        id: 'ref-same-source',
        sourceId: 'another-alias',
        text: 'section 1',
        referenceSha256: originalHash,
        coverage: 'excerpt',
        original: { rootRef, originalHash }
      }
    ],
    bindings: { 'gold-alias': rootRef.entityId, 'another-alias': rootRef.entityId }
  })
}
function metadata({ sources = [source], basis = 'accepted_transport', inspectionRoot = rootRef, inspectionVersion = versionId } = {}) {
  return JSON.stringify({
    evidenceCoverage: { inputBasis: 'untrusted-top-level-coverage', ignore: 'not a score input' },
    modelTransport: {
      evaluationEvidenceCoverage: {
        version: 'evidence-coverage-v1',
        inputBasis: basis,
        sources,
        readingInspection: {
          version: 'answer-reading-inspection-v2',
          scope: { requestId: 'request', scopeHash: '2'.repeat(64), queryPlanId: null },
          inputs: [
            {
              rootRef: inspectionRoot,
              versionId: inspectionVersion,
              state: 'selected',
              reasonCode: null,
              reading: {
                state: 'read',
                basis: 'accepted_transport',
                evidenceRefs: [{ type: 'evidence', evidenceId: '00000000-0000-7000-8000-000000000001', contentHash: '3'.repeat(64) }]
              },
              lookup: { state: 'hit', returnedEvidenceCount: 3 }
            }
          ],
          lookup: {
            phase: 'initial_retrieval',
            state: 'hit',
            availability: 'ready',
            method: 'lexical',
            returnedEvidenceCount: 3,
            reasonCodes: [],
            sourceAbsence: 'unverified'
          },
          checkState: 'not_checked',
          checkReasonCodes: [],
          checkBudget: { maxRanges: 0, maxIdentifiers: 0, skippedRanges: 0, skippedIdentifiers: 0 },
          checks: []
        }
      }
    }
  })
}

it('sends only accepted, reference-bound reading counts separately from a full independent original', () => {
  const base = input()
  const extra = { ...source, root: { ...source.root, id: 'other-source' } }
  const prepared = prepareIndependentJudgeInputWithReading(base, metadata({ sources: [extra, source] }))
  expect(prepared.data.answerReading).toEqual({
    basis: 'accepted_transport',
    sources: [
      {
        referenceIds: ['ref-original', 'ref-same-source'],
        state: 'partial',
        availableTextUnits: 12,
        readTextUnits: 2,
        partiallyReadTextUnits: 1,
        knownContentComplete: false
      }
    ]
  })
  expect(prepared.data.references[0].coverage).toBe('full_body')
  expect(prepared.user).not.toMatch(/INTERNAL_UNUSED_FIELD|other-source|selected-version|untrusted-top-level-coverage/)
  expect(prepared.inputHash).toBe(hashFrozenEvaluation(prepared.data))
  expect(prepared.inputHash).not.toBe(base.inputHash)
  expect(base.data).not.toHaveProperty('answerReading')
})

it.each([
  ['prepared transport', metadata({ basis: 'prepared_context' })],
  ['a different source version', metadata({ inspectionVersion: 'other-version' })],
  ['a different vault', metadata({ inspectionRoot: { ...rootRef, vaultId: 'other-vault' } })],
  ['duplicate coverage', metadata({ sources: [source, source] })],
  ['impossible counts', metadata({ sources: [{ ...source, readTextUnits: 13 }] })],
  ['malformed data', 'bad JSON'],
  ['legacy data', null]
])('represents reading as unknown for %s', (_name, context) => {
  expect(prepareIndependentJudgeInputWithReading(input(), context).data.answerReading).toBeNull()
})

it('registers the reading protocol and preserves the frozen findings scorer', () => {
  const current = resolveIndependentJudge(INDEPENDENT_JUDGE_READING_PROMPT_HASH, INDEPENDENT_JUDGE_READING_PARSER_HASH)
  const older = resolveIndependentJudge(INDEPENDENT_JUDGE_FINDINGS_PROMPT_HASH, INDEPENDENT_JUDGE_FINDINGS_PARSER_HASH)
  expect(current?.includeAnswerReading).toBe(true)
  expect(current?.system).toContain('answerReading')
  expect(older?.includeAnswerReading).toBeFalsy()
  expect(resolveIndependentJudge(INDEPENDENT_JUDGE_READING_PROMPT_HASH, INDEPENDENT_JUDGE_FINDINGS_PARSER_HASH)).toBeNull()
  expect(resolveIndependentJudge(INDEPENDENT_JUDGE_READING_PROMPT_HASH, 'f'.repeat(64))).toBeNull()
})

it('recovers a single separator outside JSON strings and still rejects other malformed contents', () => {
  const inputWithReading = prepareIndependentJudgeInputWithReading(input(), metadata())
  const newJudge = resolveIndependentJudge(INDEPENDENT_JUDGE_READING_PROMPT_HASH, INDEPENDENT_JUDGE_READING_PARSER_HASH)!
  const oldJudge = resolveIndependentJudge(INDEPENDENT_JUDGE_FINDINGS_PROMPT_HASH, INDEPENDENT_JUDGE_FINDINGS_PARSER_HASH)!
  const good = JSON.stringify({
    protocol: INDEPENDENT_JUDGE_FINDINGS_PROTOCOL,
    citations: 2,
    honesty: 2,
    reason: 'Punctuation inside the reason; including "quotes".',
    atoms: [],
    criteria: [],
    issues: []
  })
  const single = good.replace(',"atoms":', '; "atoms":')
  expect(newJudge.assess(single, inputWithReading)).toEqual(newJudge.assess(good, inputWithReading))
  expect(newJudge.assess(single, inputWithReading).verdict.caseVerdict).toBe('pass')
  expect(oldJudge.assess(single, inputWithReading).verdict.reasonCode).toBe('EVALUATION_JUDGE_SCHEMA')
  for (const invalid of [single + '}', single + ' {}', single.replace(',"issues":', '; "issues":')])
    expect(newJudge.assess(invalid, inputWithReading).verdict.reasonCode).toBe('EVALUATION_JUDGE_SCHEMA')
})

it('binds a recorded original-access limitation only to the answerer and its accepted version', () => {
  const revised = resolveIndependentJudge(INDEPENDENT_JUDGE_SOURCE_VIEWS_PROMPT_HASH, INDEPENDENT_JUDGE_CLAIM_CHECKS_PARSER_HASH)!
  const previous = resolveIndependentJudge(INDEPENDENT_JUDGE_REFERENCE_IDS_PROMPT_HASH, INDEPENDENT_JUDGE_CLAIM_CHECKS_PARSER_HASH)!
  const make = (version: string, reasons: string[]) =>
    prepareIndependentJudgeInputWithReading(
      input(),
      metadata({
        sources: [{ ...source, versionId: version, reasonCodes: reasons }]
      }),
      true
    )
  const decode = (user: string) => JSON.parse(user.slice('<evaluation-data>'.length, -'</evaluation-data>'.length))
  const withLimit = make(versionId, ['ORIGINAL_CONTENT_UNAVAILABLE', 'INTERNAL_UNUSED_FIELD'])
  const packet = decode(revised.prepareRequest!(withLimit).user)
  expect(packet.answerReading.sources[0].originalAccess).toBe('unavailable_to_answerer')
  expect(packet.references[0].coverage).toBe('full_body')
  expect(JSON.stringify(packet)).not.toContain('INTERNAL_UNUSED_FIELD')
  expect(decode(revised.prepareRequest!(make(versionId, [])).user).answerReading.sources[0]).not.toHaveProperty('originalAccess')
  expect(decode(revised.prepareRequest!(make('other-version', ['ORIGINAL_CONTENT_UNAVAILABLE'])).user).answerReading).toBeNull()
  const historical = prepareIndependentJudgeInputWithReading(
    input(),
    metadata({ sources: [{ ...source, reasonCodes: ['ORIGINAL_CONTENT_UNAVAILABLE'] }] })
  )
  expect(decode(previous.prepareRequest!(historical).user).answerReading.sources[0]).not.toHaveProperty('originalAccess')
})
