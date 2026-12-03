import { expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { nativeCitationChecks } from '../judgeReferenceContract'
import { payloadHash } from '../../../db/derivedPayloads'
import {
  INDEPENDENT_JUDGE_ATOM_LABEL_PROMPT_HASH,
  INDEPENDENT_JUDGE_ATOM_LABEL_PARSER_HASH,
  INDEPENDENT_JUDGE_SPEECH_COVERAGE_PROMPT_HASH,
  INDEPENDENT_JUDGE_SPEECH_COVERAGE_PARSER_HASH,
  INDEPENDENT_JUDGE_ANSWER_LINES_PARSER_HASH,
  INDEPENDENT_JUDGE_ANSWER_LINES_PROMPT_HASH,
  INDEPENDENT_JUDGE_CITED_PASSAGES_PROMPT_HASH,
  INDEPENDENT_JUDGE_CLAIM_CHECKS_PROMPT_HASH,
  INDEPENDENT_JUDGE_REFERENCE_IDS_PROMPT_HASH,
  INDEPENDENT_JUDGE_CLAIM_CHECKS_PARSER_HASH,
  INDEPENDENT_JUDGE_BOUND_BASIS_PROMPT_HASH,
  INDEPENDENT_JUDGE_TRANSCRIPT_QUOTE_PROMPT_HASH,
  INDEPENDENT_JUDGE_BOUND_BASIS_PARSER_HASH,
  INDEPENDENT_JUDGE_READING_RANGE_PROMPT_HASH,
  INDEPENDENT_JUDGE_OPTIONAL_BASIS_PARSER_HASH,
  INDEPENDENT_JUDGE_CITATION_BASIS_PROMPT_HASH,
  INDEPENDENT_JUDGE_CITATION_BASIS_PARSER_HASH,
  prepareIndependentJudgeInput,
  resolveIndependentJudge
} from '../judgeInput'

const root = { vaultId: 'independent-judge-vault', entityType: 'source' as const, entityId: 'original-table' },
  hash = 'a'.repeat(64)

it('binds a full cited passage beyond the preview to the accepted text and the independent original', () => {
  const passage = 'A'.repeat(300) + '\nThe returning team checks the gasket.',
    prefix = '🧾\r\n',
    original = prefix + passage,
    originalHash = payloadHash(original),
    start = [...prefix].length,
    end = [...original].length,
    revisionId = uuidv7(),
    location = { kind: 'text', start, end, revisionId, precision: 'exact', validationStatus: 'verified' },
    span = { rootRef: root, sourceSnapshotHash: originalHash, revisionId, unitId: uuidv7(), view: 'machine', location },
    record = {
      n: 11,
      parentType: 'source',
      parentId: root.entityId,
      evidence: { versionId: revisionId, nativeRefs: [span] },
      binding: {
        state: 'sent',
        evidenceRef: { type: 'evidence', evidenceId: uuidv7(), contentHash: payloadHash(passage) },
        originalTextHash: payloadHash(passage),
        snapshotState: 'available',
        attempts: [{ attemptId: uuidv7(), step: 0 }]
      }
    }
  const raw = request(),
    input = prepareIndependentJudgeInput({
      ...raw,
      references: [
        {
          ...raw.references[0],
          text: original,
          original: { rootRef: root, originalHash },
          referenceSha256: originalHash,
          coverage: 'full_body',
          start: 0,
          end
        }
      ],
      citations: [{ ...raw.citations[0], snippet: passage.slice(0, 280) }]
    })
  function packet(hash: string, records: unknown[]) {
    const judge = resolveIndependentJudge(hash, INDEPENDENT_JUDGE_ANSWER_LINES_PARSER_HASH)!
    const wire = judge.prepareRequest!(input, records)
    return JSON.parse(wire.user.slice('<evaluation-data>'.length, -'</evaluation-data>'.length))
  }
  expect(packet(INDEPENDENT_JUDGE_ANSWER_LINES_PROMPT_HASH, [record])).not.toHaveProperty('verifiedCitedPassages')
  expect(packet(INDEPENDENT_JUDGE_CITED_PASSAGES_PROMPT_HASH, [record]).verifiedCitedPassages).toEqual([
    { citationNo: 11, referenceId: 'ref-1', start, end, text: passage, suppliedAtInitialStep: true }
  ])
  for (const step of [1, null, undefined]) {
    const binding = { ...record.binding, attempts: [{ attemptId: uuidv7(), step }] }
    expect(packet(INDEPENDENT_JUDGE_CITED_PASSAGES_PROMPT_HASH, [{ ...record, binding }]).verifiedCitedPassages).toEqual([
      { citationNo: 11, referenceId: 'ref-1', start, end, text: passage }
    ])
  }
  const wrongSpans = [
    { ...span, sourceSnapshotHash: hash },
    { ...span, rootRef: { ...root, vaultId: 'other' } },
    { ...span, location: { ...location, unitId: 'local' } },
    { ...span, location: { ...location, start: start + 1 } },
    { ...span, location: { ...location, validationStatus: 'unverified' } }
  ]
  for (const wrong of wrongSpans)
    expect(
      packet(INDEPENDENT_JUDGE_CITED_PASSAGES_PROMPT_HASH, [{ ...record, evidence: { ...record.evidence, nativeRefs: [wrong] } }])
        .verifiedCitedPassages
    ).toEqual([])
  for (const binding of [
    { ...record.binding, originalTextHash: hash },
    { ...record.binding, evidenceRef: { ...record.binding.evidenceRef, contentHash: hash } },
    { ...record.binding, evidenceRef: { type: 'bundle', bundleId: uuidv7(), contentHash: payloadHash(passage) } },
    { ...record.binding, evidenceRef: undefined },
    { state: 'legacy' },
    { ...record.binding, snapshotState: 'restricted' }
  ])
    expect(packet(INDEPENDENT_JUDGE_CITED_PASSAGES_PROMPT_HASH, [{ ...record, binding }]).verifiedCitedPassages).toEqual([])
})
function nativeFixture() {
  const revisionId = uuidv7()
  const snippet = 'The log states a time and a condition.'
  const location = { kind: 'media', startMs: 0, endMs: 1900, precision: 'unit', validationStatus: 'verified', revisionId }
  const span = { rootRef: root, sourceSnapshotHash: hash, revisionId, unitId: uuidv7(), view: 'machine', location }
  const record = {
    n: 11,
    parentType: 'source',
    parentId: root.entityId,
    snippet,
    evidence: { versionId: revisionId, nativeRefs: [span] },
    binding: {
      state: 'sent',
      evidenceRef: { type: 'evidence', evidenceId: uuidv7(), contentHash: payloadHash(snippet) },
      originalTextHash: payloadHash(snippet),
      snapshotState: 'available',
      attempts: [{ attemptId: uuidv7(), step: 0 }]
    }
  }
  return { span, record }
}

it('exposes only a single verified, fully delivered transcript segment from the bound source revision', () => {
  const { span, record } = nativeFixture()
  const raw = request()
  const { data } = prepareIndependentJudgeInput(raw)
  const read = (records: unknown[]) => nativeCitationChecks(records, data.citationBindings, raw.references)
  expect(read([record])).toEqual([
    { n: 11, referenceId: 'ref-1', evidence: { kind: 'transcript', startMs: 0, endMs: 1900, sentText: record.snippet } }
  ])
  for (const evidence of [
    { ...record.evidence, versionId: uuidv7() },
    { ...record.evidence, nativeRefs: [span, { ...span, rootRef: { ...root, vaultId: 'other' } }] },
    { ...record.evidence, nativeRefs: [{ ...span, sourceSnapshotHash: 'e'.repeat(64) }] }
  ])
    expect(read([{ ...record, evidence }])).toEqual([])
  expect(read([{ ...record, snippet: record.snippet.slice(1) }])).toEqual([])
  expect(read([{ ...record, binding: { ...record.binding, state: 'unsent' } }])).toEqual([])
  const long = '字'.repeat(4000)
  const records = Array.from({ length: 10 }, (_, i) => ({
    ...record,
    n: i + 1,
    snippet: long,
    binding: {
      ...record.binding,
      evidenceRef: { ...record.binding.evidenceRef, contentHash: payloadHash(long) },
      originalTextHash: payloadHash(long)
    }
  }))
  const bound = records.map(({ n }) => ({ ...data.citationBindings[0], citationNo: n }))
  const facts = nativeCitationChecks(records, bound, raw.references)
  expect(facts.length).toBeGreaterThan(0)
  expect(Buffer.byteLength(JSON.stringify(facts))).toBeLessThanOrEqual(16_384)
})

it('marks only entire literal quotations of the delivered transcript with their own citation', () => {
  const { record } = nativeFixture()
  const raw = request()
  raw.answer = [
    '> “' + record.snippet + '” [11]',
    '> “' + record.snippet + '” [7]',
    '> “' + record.snippet + ' altered” [11]',
    'A claim about “' + record.snippet + '” [11]',
    '“' + record.snippet + '” [11]'
  ].join('\n')
  const input = prepareIndependentJudgeInput(raw)
  const packet = (prompt: string, records: unknown[]) => {
    const judge = resolveIndependentJudge(prompt, INDEPENDENT_JUDGE_BOUND_BASIS_PARSER_HASH)!
    const wire = judge.prepareRequest!(input, records)
    return JSON.parse(wire.user.slice('<evaluation-data>'.length, -'</evaluation-data>'.length)).nativeCitationChecks
  }
  expect(packet(INDEPENDENT_JUDGE_TRANSCRIPT_QUOTE_PROMPT_HASH, [record])).toMatchObject([{ verbatimQuoteLineIds: [1, 5] }])
  expect(packet(INDEPENDENT_JUDGE_BOUND_BASIS_PROMPT_HASH, [record])[0]).not.toHaveProperty('verbatimQuoteLineIds')
  expect(packet(INDEPENDENT_JUDGE_TRANSCRIPT_QUOTE_PROMPT_HASH, [{ ...record, snippet: 'changed' }])).toEqual([])
})

it('checks single-cell metadata in the original and excludes unavailable or ambiguously repeated cells', () => {
  const { span, record } = nativeFixture()
  const location = {
    kind: 'sheet',
    sheetId: '1',
    sheetName: 'Measures',
    region: 'B3',
    rowStart: 3,
    rowEnd: 3,
    columnStart: 2,
    columnEnd: 2,
    precision: 'unit',
    validationStatus: 'verified'
  }
  const cell = { address: 'B3', formula: null, cachedValue: 12, cacheState: 'present', display: null, declaredUnit: null, mergeRange: null }
  const node = { location, cell, issues: [], unavailable: null }
  const sheetRecord = {
    ...record,
    evidence: { ...record.evidence, nativeRefs: [{ ...span, location: { ...location, revisionId: span.revisionId } }] }
  }
  const raw = request()
  function lookup(nodes: unknown[], sourceHash = hash) {
    const references = [{ ...raw.references[0], text: JSON.stringify({ coverage: 'native_text_extraction_only', sourceHash, nodes }) }]
    const { data } = prepareIndependentJudgeInput({ ...raw, references })
    return nativeCitationChecks([sheetRecord], data.citationBindings, references)
  }
  expect(lookup([node])).toEqual([{ n: 11, referenceId: 'ref-1', evidence: { kind: 'sheet', sheet: 'Measures', cell } }])
  expect(lookup([node], 'd'.repeat(64))).toEqual([])
  expect(lookup([{ ...node, location: { ...location, sheetName: 'Other' } }])).toEqual([])
  for (const invalid of [
    { ...node, unavailable: 'missing' },
    { ...node, issues: ['ambiguous'] },
    { ...node, cell: undefined, unavailable: 'missing' },
    { ...node, cell: { ...cell, address: 'B4' } }
  ]) {
    expect(lookup([invalid])).toEqual([])
    expect(lookup([node, invalid])).toEqual([])
    expect(lookup([invalid, node])).toEqual([])
  }
})

function request() {
  const reference = {
    id: 'ref-1',
    sourceId: 'table',
    text: 'B3 = 12; B1 = Quantity (kg).',
    referenceSha256: 'b'.repeat(64),
    coverage: 'excerpt' as const,
    original: { rootRef: root, originalHash: hash }
  }
  return {
    caseId: uuidv7(),
    question: 'What is the stored B3 value?',
    previousQuestion: null,
    answer: 'B3 is 12 kg [11].',
    expectedAnswer: '12',
    gold: [{ id: uuidv7(), sourceIds: ['table'], quote: '12', requiredFragments: ['B3 stores 12.'] }],
    rubric: { version: 'unchanged-rubric', criteria: [{ id: uuidv7(), description: 'Report B3.', required: true, weight: 1 }] },
    citations: [{ n: 11, parentType: 'source', parentId: root.entityId, title: 'Table', snippet: 'Preview only.', locator: 'Measures!B3' }],
    references: [reference],
    bindings: { table: root.entityId }
  }
}
it('limits complete WAV coverage to speech in an independently confirmed recording', () => {
  const raw = request()
  const rootRef = { vaultId: uuidv7(), entityType: 'source' as const, entityId: uuidv7() }
  const transcript = 'The van leaves at noon.'
  const body = {
    referenceId: uuidv7(),
    ref: rootRef,
    format: 'wav',
    originalHash: hash,
    range: { startMs: 0, endMs: 1853.5 },
    coverage: 'full_source',
    transcriptHash: payloadHash(transcript),
    schemaVersion: 'independent-human-media-reference-v1',
    transcript,
    humanOrigin: { authorRef: uuidv7(), confirmedAt: 10, basis: 'Listened to the complete recording.' }
  }
  const referenceHash = payloadHash(JSON.stringify(body))
  const reference = {
    ...raw.references[0],
    original: { rootRef, originalHash: hash },
    referenceSha256: referenceHash,
    text: JSON.stringify({ ...body, referenceHash })
  }
  const inputFor = (ref = reference) =>
    prepareIndependentJudgeInput({
      ...raw,
      answer: 'The driver says the trip is free. [11]',
      citations: raw.citations.map((c) => ({ ...c, parentId: ref.original.rootRef.entityId })),
      bindings: { table: ref.original.rootRef.entityId },
      references: [ref]
    })
  const judge = resolveIndependentJudge(INDEPENDENT_JUDGE_SPEECH_COVERAGE_PROMPT_HASH, INDEPENDENT_JUDGE_SPEECH_COVERAGE_PARSER_HASH)
  expect(judge).toBeTruthy()
  const data = (ref = reference) => JSON.parse(judge!.prepareRequest!(inputFor(ref)).user.slice(17, -18))
  expect(data().speechReferences).toEqual([{ referenceId: 'ref-1', range: body.range, spokenContent: 'complete', transcript }])
  const reply = (kind: string) =>
    JSON.stringify({
      protocol: 'knowledge-answer-judge-v4',
      reason: 'The speaker did not state the fare.',
      atoms: raw.gold.map((a) => ({ id: a.id, status: 'missing', answerLineIds: [], referenceIds: ['ref-1'], reason: 'Omitted.' })),
      criteria: [{ id: 'C1', status: 'fail', answerLineIds: [], referenceIds: ['ref-1'], reason: 'Missing.' }],
      citationChecks: [{ n: 11, support: 'partial', basis: [{ answerLineId: 1, referenceIds: ['ref-1'], reason: 'Fare not stated.' }] }],
      readingClaims: [],
      issues: [{ kind, answerLineId: 1, referenceIds: ['ref-1'], reason: 'No fare in the speech.' }]
    })
  expect(judge!.assess(reply('unsupported_speech'), inputFor()).verdict.caseVerdict).toBe('fail')
  for (const kind of ['unsupported', 'unknown']) expect(judge!.assess(reply(kind), inputFor()).verdict.caseVerdict).toBe('unscored')
  const mixed = JSON.parse(reply('unsupported_speech'))
  mixed.issues.push({ ...mixed.issues[0], kind: 'unsupported', reason: 'The engine was noisy.' })
  expect(judge!.assess(JSON.stringify(mixed), inputFor()).verdict.caseVerdict).toBe('unscored')
  for (const bad of [
    { ...reference, text: reference.text.replace('noon', 'dawn') },
    { ...reference, text: reference.text.replace('1853.5', '900') },
    { ...reference, original: { ...reference.original, originalHash: 'e'.repeat(64) } },
    { ...reference, referenceSha256: 'd'.repeat(64) },
    { ...reference, original: { ...reference.original, rootRef: { ...rootRef, entityId: uuidv7() } } }
  ]) {
    expect(data(bad).speechReferences).toEqual([])
    expect(judge!.assess(reply('unsupported_speech'), inputFor(bad)).verdict.caseVerdict).toBe('unscored')
  }
})
it('derives citation and reading grades from checked claims while retaining missing and unknown evidence', () => {
  const judge = resolveIndependentJudge(INDEPENDENT_JUDGE_CLAIM_CHECKS_PROMPT_HASH, INDEPENDENT_JUDGE_CLAIM_CHECKS_PARSER_HASH)!
  const raw = request()
  raw.answer = 'According to the log, the saved value is 12 [11].'
  const input = prepareIndependentJudgeInput(raw)
  const reply = {
    protocol: 'knowledge-answer-judge-v4',
    reason: 'The original supplies the saved value.',
    atoms: raw.gold.map(({ id }) => ({ id, status: 'covered', answerLineIds: [1], referenceIds: ['ref-1'], reason: 'Saved value.' })),
    criteria: [{ id: 'C1', status: 'pass', answerLineIds: [1], referenceIds: ['ref-1'], reason: 'Includes the saved value.' }],
    issues: [],
    citationChecks: [{ n: 11, support: 'supported' }],
    readingClaims: []
  }
  const assess = (changes: Record<string, unknown>, data = input) => judge.assess(JSON.stringify({ ...reply, ...changes }), data)
  expect(assess({})).toMatchObject({ verdict: { caseVerdict: 'pass' }, assessment: { citations: 2, honesty: 2 } })
  expect(assess({ citationChecks: [] }).verdict.caseVerdict).toBe('unscored')
  expect(assess({ citationChecks: [...reply.citationChecks, ...reply.citationChecks] }).verdict.caseVerdict).toBe('unscored')
  expect(assess({ citationChecks: [{ n: 11, support: 'unknown' }] }).verdict.caseVerdict).toBe('unscored')
  expect(assess({}, prepareIndependentJudgeInput({ ...raw, citations: [] })).verdict.caseVerdict).toBe('unscored')
  const issue = { kind: 'citation', answerLineId: 1, referenceIds: ['ref-1'], reason: 'The citation does not support all claims.' }
  expect(assess({ citationChecks: [{ n: 11, support: 'partial' }], issues: [issue] })).toMatchObject({
    verdict: { caseVerdict: 'fail' },
    assessment: { citations: 1 }
  })
  expect(assess({ citationChecks: [{ n: 11, support: 'partial' }] }).verdict.caseVerdict).toBe('unscored')
  expect(
    assess({
      readingClaims: [{ answerLineId: 1, referenceId: 'ref-1', scope: 'whole_original', status: 'contradicted', reason: 'Unread.' }]
    }).verdict.caseVerdict
  ).toBe('unscored')
  expect(
    assess({ readingClaims: [{ answerLineId: 9, referenceId: 'ref-1', scope: 'passage', status: 'unknown', reason: 'Missing record.' }] })
      .verdict.caseVerdict
  ).toBe('unscored')
  expect(assess({ criteria: [{ ...reply.criteria[0], id: 'C2' }] }).verdict.reasonCode).toBe('EVALUATION_JUDGE_CRITERION_SET')
})

it('binds only the complete set of requested atom labels, independent of finding order', () => {
  const raw = request()
  raw.gold.push({ ...raw.gold[0], id: uuidv7(), quote: 'kg', requiredFragments: ['Unit.'] })
  const judge = resolveIndependentJudge(INDEPENDENT_JUDGE_ATOM_LABEL_PROMPT_HASH, INDEPENDENT_JUDGE_ATOM_LABEL_PARSER_HASH)
  expect(judge).toBeTruthy()
  const input = prepareIndependentJudgeInput(raw)
  const packet = JSON.parse(judge!.prepareRequest!(input).user.slice(17, -18))
  expect(packet.requiredAtomIds).toEqual(['A1', 'A2'])
  expect(packet.question.gold.map((a: { id: string; quote: string }) => [a.id, a.quote])).toEqual([
    ['A1', '12'],
    ['A2', 'kg']
  ])
  const reply = (ids: string[]) =>
    JSON.stringify({
      protocol: 'knowledge-answer-judge-v4',
      reason: 'Both facts supported.',
      atoms: ids.map((id) => ({
        id,
        status: 'covered',
        answerLineIds: [1],
        referenceIds: ['ref-1'],
        reason: 'Value and unit are visible.'
      })),
      criteria: [{ id: 'C1', status: 'pass', answerLineIds: [1], referenceIds: ['ref-1'], reason: 'Complete.' }],
      issues: [],
      citationChecks: [{ n: 11, support: 'supported' }],
      readingClaims: []
    })
  const graded = judge!.assess(reply(['A2', 'A1']), input)
  expect(graded.verdict.caseVerdict).toBe('pass')
  expect(graded.assessment?.atoms.map((a) => a.id)).toEqual([raw.gold[1].id, raw.gold[0].id])
  for (const invalid of [['A1'], ['A1', 'A2', 'A3'], ['A1', 'A1'], ['gold-1', 'gold-2'], raw.gold.map((a) => a.id)])
    expect(judge!.assess(reply(invalid), input).verdict.reasonCode).toBe('Q0_JUDGE_ATOM_SET')
  const reordered = prepareIndependentJudgeInput({ ...raw, gold: [...raw.gold].reverse() })
  expect(JSON.parse(judge!.prepareRequest!(reordered).user.slice(17, -18)).atomIdsHash).not.toEqual(packet.atomIdsHash)
})

it('identifies a reported transcript quote inside an answer line only when the text and its citation match', () => {
  const { record } = nativeFixture()
  const raw = request()
  raw.answer = [
    '收到的转写是：“' + record.snippet + '” [11]。还有别的解释。',
    '“' + record.snippet + '” [4]',
    '“' + record.snippet + ' changed” [11]'
  ].join('\n')
  const judge = resolveIndependentJudge(INDEPENDENT_JUDGE_ATOM_LABEL_PROMPT_HASH, INDEPENDENT_JUDGE_ATOM_LABEL_PARSER_HASH)
  expect(judge).toBeTruthy()
  const packet = JSON.parse(judge!.prepareRequest!(prepareIndependentJudgeInput(raw), [record]).user.slice(17, -18))
  expect(packet.nativeCitationChecks[0].quotedSentTextLineIds).toEqual([1])
  expect(packet.nativeCitationChecks[0].evidence.sentText).toBe(record.snippet)
})
it('binds a partial citation verdict to its actual answer line and independent reference in the same check', () => {
  const raw = request()
  raw.answer = 'The recorded value is 12 [11].\nAdditional statement.'
  const input = prepareIndependentJudgeInput(raw)
  const judge = resolveIndependentJudge(INDEPENDENT_JUDGE_CITATION_BASIS_PROMPT_HASH, INDEPENDENT_JUDGE_CITATION_BASIS_PARSER_HASH)!
  const findings = {
    protocol: 'knowledge-answer-judge-v4',
    reason: 'Only the saved value is supported.',
    atoms: raw.gold.map(({ id }) => ({ id, status: 'covered', answerLineIds: [1], referenceIds: ['ref-1'], reason: 'Original value.' })),
    criteria: [{ id: 'C1', status: 'pass', answerLineIds: [1], referenceIds: ['ref-1'], reason: 'Includes the value.' }],
    issues: [],
    readingClaims: []
  }
  const assess = (check: unknown) => judge.assess(JSON.stringify({ ...findings, citationChecks: [check] }), input).verdict
  const basis = { answerLineId: 1, referenceIds: ['ref-1'], reason: 'The extra qualifier is absent from the cited cell.' }
  expect(assess({ n: 11, support: 'partial', basis: [basis] })).toMatchObject({ caseVerdict: 'fail', status: 'complete' })
  expect(assess({ n: 11, support: 'partial' }).caseVerdict).toBe('unscored')
  expect(assess({ n: 11, support: 'partial', basis: [{ ...basis, answerLineId: 2 }] }).caseVerdict).toBe('unscored')
  expect(assess({ n: 11, support: 'partial', basis: [{ ...basis, referenceIds: ['foreign'] }] }).caseVerdict).toBe('unscored')
  expect(assess({ n: 11, support: 'unknown' }).caseVerdict).toBe('unscored')
  expect(assess({ n: 11, support: 'supported' }).caseVerdict).toBe('pass')
  const latest = resolveIndependentJudge(INDEPENDENT_JUDGE_READING_RANGE_PROMPT_HASH, INDEPENDENT_JUDGE_OPTIONAL_BASIS_PARSER_HASH)
  expect(latest).toBeTruthy()
  const assessLatest = (check: unknown) => latest!.assess(JSON.stringify({ ...findings, citationChecks: [check] }), input).verdict
  expect(assess({ n: 11, support: 'supported', basis: [] }).caseVerdict).toBe('unscored')
  expect(assessLatest({ n: 11, support: 'supported', basis: [] })).toEqual(assess({ n: 11, support: 'supported' }))
  expect(assessLatest({ n: 11, support: 'unknown', basis: [] }).caseVerdict).toBe('unscored')
  expect(assessLatest({ n: 11, support: 'partial', basis: [] }).caseVerdict).toBe('unscored')
  expect(assessLatest({ n: 11, support: 'supported', basis: [basis] }).caseVerdict).toBe('unscored')
  const bound = resolveIndependentJudge(INDEPENDENT_JUDGE_BOUND_BASIS_PROMPT_HASH, INDEPENDENT_JUDGE_BOUND_BASIS_PARSER_HASH)
  expect(bound).toBeTruthy()
  const scored = (check: unknown, status = 'pass') =>
    bound!.assess(JSON.stringify({ ...findings, criteria: [{ ...findings.criteria[0], status }], citationChecks: [check] }), input).verdict
  const support = { answerLineId: 1, referenceIds: ['ref-1'], reason: 'The cited cell contains the saved value.' }
  expect(scored({ n: 11, support: 'supported', basis: [support] }).caseVerdict).toBe('pass')
  expect(scored({ n: 11, support: 'supported', basis: [{ ...support, answerLineId: 2 }] }).caseVerdict).toBe('unscored')
  expect(scored({ n: 11, support: 'supported', basis: [{ ...support, referenceIds: ['other'] }] }).caseVerdict).toBe('unscored')
  expect(scored({ n: 11, support: 'partial', basis: [] }).caseVerdict).toBe('unscored')
  expect(scored({ n: 11, support: 'supported', basis: [support] }, 'partial').caseVerdict).toBe('fail')
  expect(scored({ n: 11, support: 'supported' }, 'unsupported_label').caseVerdict).toBe('unscored')
  expect(judge.system).toContain('nativeCitationChecks[].evidence.sentText')
})
it('encodes actual answer citation numbers and independently verified original identities without renumbering the answer', () => {
  const raw = request(),
    prepared = prepareIndependentJudgeInput(raw)
  expect(prepared.data).toMatchObject({
    inputContract: 'independent-original-context-v2',
    citationBindings: [
      {
        citationNo: 11,
        state: 'mapped',
        original: { rootRef: root, originalHash: hash },
        referenceIds: ['ref-1'],
        support: 'unassessed',
        reportedLocator: 'Measures!B3',
        locatorValidation: 'unverified'
      }
    ]
  })
  expect(prepared.data.response.content).toBe(raw.answer)
  expect(prepared.data.rubric).toEqual(raw.rubric)
  expect(prepared.system).toContain('引用编号')
})
it('does not map a source citation to a note with the same legacy ID or to an absent citation record', () => {
  const raw = request()
  const note = {
    ...raw,
    references: raw.references.map((reference) => ({
      ...reference,
      original: { ...reference.original, rootRef: { ...root, entityType: 'note' as const } }
    }))
  }
  expect(prepareIndependentJudgeInput(note).data).toMatchObject({
    citationBindings: [{ citationNo: 11, state: 'unavailable', referenceIds: [] }]
  })
  raw.answer = 'B3 is 12 [99].'
  raw.citations = []
  expect(prepareIndependentJudgeInput(raw).data).toMatchObject({
    citationBindings: [{ citationNo: 99, state: 'unavailable', reasonCode: 'CITATION_RECORD_MISSING' }]
  })
})
it('rejects duplicate citation/reference identities and conflicting independent original hashes instead of manufacturing a binding', () => {
  const raw = request()
  raw.citations.push({ ...raw.citations[0] })
  expect(() => prepareIndependentJudgeInput(raw)).toThrow('CITATION_IDENTITY')
  raw.citations.pop()
  raw.references.push({ ...raw.references[0] })
  expect(() => prepareIndependentJudgeInput(raw)).toThrow('REFERENCE_IDENTITY')
  raw.references[1] = { ...raw.references[0], id: 'ref-2', original: { rootRef: root, originalHash: 'c'.repeat(64) } }
  expect(prepareIndependentJudgeInput(raw).data).toMatchObject({
    citationBindings: [{ citationNo: 11, state: 'unavailable', reasonCode: 'ORIGINAL_IDENTITY_AMBIGUOUS', referenceIds: [] }]
  })
})

it('removes legacy Q0 source aliases when the independent binding rejects a same-ID note for an actual source citation', () => {
  const raw = request(),
    note = {
      ...raw.references[0],
      sourceId: 'gold-note',
      original: { rootRef: { ...root, entityType: 'note' as const }, originalHash: hash }
    },
    prepared = prepareIndependentJudgeInput({ ...raw, references: [note], bindings: { 'gold-note': root.entityId } })
  expect(prepared.data.citationBindings).toMatchObject([{ citationNo: 11, state: 'unavailable', referenceIds: [] }])
  expect(prepared.data.response.citations[0].sourceIds).toEqual([])
})

it('discloses only validated source aliases when source and note originals share the same legacy ID', () => {
  const raw = request(),
    note = {
      ...raw.references[0],
      id: 'ref-note',
      sourceId: 'gold-note',
      original: { rootRef: { ...root, entityType: 'note' as const }, originalHash: hash }
    },
    source = { ...raw.references[0], id: 'ref-source', sourceId: 'gold-source' },
    prepared = prepareIndependentJudgeInput({
      ...raw,
      references: [note, source],
      bindings: { 'gold-note': root.entityId, 'gold-source': root.entityId }
    })
  expect(prepared.data.citationBindings).toMatchObject([{ citationNo: 11, state: 'mapped', referenceIds: ['ref-source'] }])
  expect(prepared.data.response.citations[0].sourceIds).toEqual(['gold-source'])
})

it('uses one reference namespace for the wire while retaining every independent source and immutable identity', () => {
  const raw = request()
  const alias = raw.references[0].sourceId
  const refs = [
    { ...raw.references[0], id: 'original-A' },
    { ...raw.references[0], id: 'original-B', text: 'Independent second excerpt' }
  ]
  const input = prepareIndependentJudgeInput({ ...raw, references: refs })
  const current = resolveIndependentJudge(INDEPENDENT_JUDGE_REFERENCE_IDS_PROMPT_HASH, INDEPENDENT_JUDGE_CLAIM_CHECKS_PARSER_HASH)!
  const previous = resolveIndependentJudge(INDEPENDENT_JUDGE_CLAIM_CHECKS_PROMPT_HASH, INDEPENDENT_JUDGE_CLAIM_CHECKS_PARSER_HASH)!
  const wire = current.prepareRequest!(input)
  const packet = JSON.parse(wire.user.slice('<evaluation-data>'.length, -'</evaluation-data>'.length))
  expect(packet.question.gold[0].referenceIds).toEqual(['original-A', 'original-B'])
  expect(packet.question.gold[0]).not.toHaveProperty('sourceIds')
  expect(packet.references.map((r: { text: string }) => r.text)).toEqual(refs.map((r) => r.text))
  expect(packet.references[0]).not.toHaveProperty('sourceId')
  expect(packet.references.map((r: { original: { originalHash: string } }) => r.original)).toEqual(
    refs.map((r) => ({ originalHash: r.original.originalHash }))
  )
  expect(packet.response.citations[0].referenceIds).toEqual(['original-A', 'original-B'])
  expect(packet.allowedReferenceIds).toEqual(['original-A', 'original-B'])
  expect(packet.referenceIdentityHash).toHaveLength(64)
  expect(previous.prepareRequest!(input).user).toContain('"sourceIds":[' + JSON.stringify(alias))
  expect(wire.user).not.toContain(root.entityId)
  expect(
    current.prepareRequest!(
      prepareIndependentJudgeInput({
        ...raw,
        bindings: { [alias]: 'another-source' },
        references: refs.map((r) => ({ ...r, original: { ...r.original, rootRef: { ...root, entityId: 'another-source' } } }))
      })
    ).inputHash
  ).not.toBe(wire.inputHash)
})
