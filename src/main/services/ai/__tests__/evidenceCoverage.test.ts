import { expect, it, vi } from 'vitest'
vi.mock('electron', () => ({
  app: { getPath: () => process.cwd(), getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false, on() {}, once() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
import { v7 as uuidv7 } from 'uuid'
import type { SearchHit } from '@shared/types'
import type { SourceSpanRef } from '@shared/ragCore'
import type { EvidenceTextView } from '../evidenceReader'
import { prepareQuery, resolveQueryScope, bindQueryPlan } from '../queryPlan'
import { assessEvidenceCoverage, assessAnswerSupport, supplementEvidence } from '../evidenceCoverage'
import { sourceIntegrity } from '../../sourceIntegrity'
import { evidenceReadState } from '../structuredRead'

function plan() {
  const intent = prepareQuery({ text: 'AAA-1的响应时间；BBB-2的响应时间；CCC-3的响应时间' })
  return bindQueryPlan(intent, resolveQueryScope(intent, []), { requestId: uuidv7(), scopeHash: 'a'.repeat(64) })
}
function source(id: string, text: string): { hit: SearchHit; view: EvidenceTextView } {
  const revisionId = uuidv7(),
    unitId = uuidv7(),
    rootRef = { vaultId: 'test', entityType: 'source' as const, entityId: id }
  const span: SourceSpanRef = {
    rootRef,
    sourceSnapshotHash: 'b'.repeat(64),
    revisionId,
    unitId,
    view: 'original',
    location: { kind: 'native', recordId: id, revisionId, precision: 'unit', validationStatus: 'verified' }
  }
  const hit: SearchHit = {
    parentType: 'source',
    parentId: id,
    ownerId: id,
    title: id,
    text,
    locator: null,
    score: 1,
    sim: 0.9,
    learnedAt: null,
    updatedAt: null,
    status: null,
    origin: null,
    evidence: {
      bindingKind: 'durable_manifest',
      requestId: uuidv7(),
      versionId: revisionId,
      unitKind: 'semantic_unit',
      unitId,
      nativeRefs: [span],
      textRange: { start: 0, end: text.length }
    }
  }
  const empty = { spans: [] }
  const view: EvidenceTextView = {
    rootRef,
    title: id,
    binding: { kind: 'durable_manifest', rootRef, manifestId: uuidv7(), revisionId },
    units: [
      { identity: { kind: 'semantic_unit', id: unitId }, ordinal: 0, text, heading: '', nativeRefs: [span], nativeId: id, locator: {} }
    ],
    excludedUnitCount: 0,
    nativeNote: null,
    coverage: {
      kind: 'durable_manifest',
      inventory: {
        unit: 'unit',
        expected: { state: 'known', value: [span] },
        basis: 'controlled exact inventory',
        represented: { spans: [span] },
        lexicalIndexed: empty,
        vectorIndexed: empty,
        explicitlyExcluded: empty,
        unavailable: empty,
        unknown: empty
      }
    }
  }
  return { hit, view }
}

it('T050 two strong pieces about A do not cover B or C', () => {
  const a = source('a', 'AAA-1 响应时间：4h'),
    a2 = source('a2', 'AAA-1 响应时间：4h。补充说明。')
  const result = assessEvidenceCoverage(plan(), [a.hit, a2.hit], [sourceIntegrity(a.view, [a.hit]), sourceIntegrity(a2.view, [a2.hit])])
  expect(result.relevance.state).toBe('strong')
  expect(result.facets.map((facet) => facet.state)).toEqual(['covered', 'unread', 'unread'])
  expect(result.sufficiency).toBe('partial')
  expect(result.answerSupport.state).toBe('not_generated')
})

it('T050 all requested field witnesses plus fully read known sources can establish evidence sufficiency', () => {
  const inputs = ['AAA-1', 'BBB-2', 'CCC-3'].map((id, i) => source(id, `${id} 响应时间：${i + 1}h`))
  const result = assessEvidenceCoverage(
    plan(),
    inputs.map((x) => x.hit),
    inputs.map((x) => sourceIntegrity(x.view, [x.hit]))
  )
  expect(result.facets.every((facet) => facet.state === 'covered')).toBe(true)
  expect(result.sufficiency).toBe('enough')
  // Evidence sufficiency is not a generated-answer accuracy judgement.
  expect(
    assessAnswerSupport(
      'AAA-1 的响应时间是 99h [1]。',
      inputs.map((x) => x.hit)
    )
  ).toMatchObject({ state: 'unverified', citationState: 'linked' })
})

it.each(['excluded', 'gap', 'visual', 'empty'] as const)(
  'Q1 review: extracted text cannot certify %s original content as complete',
  (kind) => {
    const a = source('inventory-review', 'AAA-1 响应时间：4h')
    if (a.view.coverage.kind !== 'durable_manifest') throw new Error('fixture')
    const inventory = a.view.coverage.inventory
    if (kind === 'excluded') inventory.explicitlyExcluded = { spans: [...inventory.represented.spans], reasonCode: 'EXCLUDED' }
    if (kind === 'gap') inventory.represented = { spans: [] }
    if (kind === 'visual') inventory.unknown = { spans: [...inventory.expected.value!], reasonCode: 'CHART_UNREAD' }
    if (kind === 'empty') inventory.expected = { state: 'known', value: [] }
    expect(sourceIntegrity(a.view, [a.hit]).knownContentComplete).toBe(false)
    const state = evidenceReadState(a.view)
    expect(state.complete).toBe(true)
    expect(state.mode).not.toBe('full')
    expect(state.completeness).not.toBe('known_content_complete')
    expect(state.reasonCodes.length).toBeGreaterThan(0)
  }
)

it('Q1 review: a value for an unrequested identifier cannot satisfy the requested object', () => {
  const intent = prepareQuery({ text: 'AAA-1 的响应时间是多少？' })
  const query = bindQueryPlan(intent, resolveQueryScope(intent, []), { requestId: uuidv7(), scopeHash: 'a'.repeat(64) })
  for (const text of [
    'AAA-1 的响应时间尚未规定，BBB-2 的响应时间：4h',
    'BBB-2 的响应时间：4h，AAA-1 的响应时间尚未规定',
    'AAA-1 的响应时间尚未规定（BBB-2 的响应时间：4h）'
  ]) {
    const a = source('other-object', text)
    const result = assessEvidenceCoverage(query, [a.hit], [sourceIntegrity(a.view, [a.hit])])
    expect(result.facets[0].state).not.toBe('covered')
    expect(result.sufficiency).not.toBe('enough')
  }
})

it('T050 unread charts, unknown original coverage and mixed versions never become full reading', () => {
  const a = source('a', 'AAA-1 响应时间：4h')
  if (a.view.coverage.kind !== 'durable_manifest') throw new Error('fixture')
  a.view.coverage.inventory.unknown = { spans: [a.hit.evidence!.nativeRefs[0]], reasonCode: 'CHART_UNREAD' }
  expect(sourceIntegrity(a.view, [a.hit])).toMatchObject({ knownContentComplete: false, state: 'partial' })
  const other = { ...a.hit, evidence: { ...a.hit.evidence!, versionId: uuidv7() } }
  expect(sourceIntegrity(a.view, [other]).readTextUnits).toBe(0)
  a.view.coverage.inventory.expected = { state: 'unknown', value: null, reasonCode: 'ORIGINAL_INVENTORY_UNKNOWN' }
  expect(sourceIntegrity(a.view, [a.hit]).expectedNativeSpans).toBeNull()
})

it('T050 part of a long unit is partial reading and repeated overlapping ranges do not make it full', () => {
  const a = source('a', 'AAA-1 响应时间：4h；后续例外正文尚未提供')
  const hit = { ...a.hit, text: a.hit.text.slice(0, 8), evidence: { ...a.hit.evidence!, textRange: { start: 0, end: 8 } } }
  expect(sourceIntegrity(a.view, [hit, hit])).toMatchObject({
    state: 'partial',
    textComplete: false,
    readTextUnits: 0,
    partiallyReadTextUnits: 1
  })
  const tail = { ...a.hit, text: a.hit.text.slice(8), evidence: { ...a.hit.evidence!, textRange: { start: 8, end: a.hit.text.length } } }
  expect(sourceIntegrity(a.view, [hit, tail])).toMatchObject({ textComplete: true, readTextUnits: 1, partiallyReadTextUnits: 0 })
})

it('counts same-span text aliases once while leaving equal text at another location unread', () => {
  const { view, hit } = source('aliases', 'Text from one original paragraph.')
  const [unit] = view.units
  const alias = { ...unit, identity: { ...unit.identity, id: uuidv7() } }
  const blank = { ...unit, identity: { ...unit.identity, id: uuidv7() }, text: ' ' }
  const other = {
    ...unit,
    identity: { ...unit.identity, id: uuidv7() },
    nativeRefs: unit.nativeRefs.map((ref) => ({ ...ref, unitId: uuidv7() }))
  }

  expect(sourceIntegrity({ ...view, units: [unit, alias, blank] }, [hit])).toMatchObject({
    availableTextUnits: 1,
    readTextUnits: 1,
    textComplete: true
  })
  expect(sourceIntegrity({ ...view, units: [unit, alias, blank, other] }, [hit])).toMatchObject({
    availableTextUnits: 2,
    readTextUnits: 1,
    textComplete: false
  })
  expect(sourceIntegrity({ ...view, units: [unit, { ...blank, text: null }] }, [hit])).toMatchObject({
    textComplete: false,
    reasonCodes: expect.arrayContaining(['SELECTED_TEXT_UNAVAILABLE'])
  })
})

it('T050 all weak candidates or no vectors cannot be labelled enough', () => {
  for (const sim of [0.2, undefined]) {
    const inputs = ['AAA-1', 'BBB-2', 'CCC-3'].map((id) => source(id, `${id} 响应时间：4h`))
    const hits = inputs.map((x) => ({ ...x.hit, sim }))
    const result = assessEvidenceCoverage(
      plan(),
      hits,
      inputs.map((x) => sourceIntegrity(x.view, hits))
    )
    expect(result.sufficiency).not.toBe('enough')
    expect(result.relevance.state).toBe(sim === undefined ? 'unknown' : 'weak')
  }
})

it('T050 a bare field label and object identifier are not a value or absence proof', () => {
  const a = source('a', 'AAA-1\n响应时间')
  const result = assessEvidenceCoverage(plan(), [a.hit], [sourceIntegrity(a.view, [a.hit])])
  expect(result.facets[0].state).toBe('partial')
  expect(result.sufficiency).toBe('partial')
  expect(result.answerSupport.state).toBe('not_generated')
})

it('T050 a field belonging only to A cannot cover B in the same passage', () => {
  const intent = prepareQuery({ text: '比较 AAA-1 和 BBB-2 的响应时间' })
  const query = bindQueryPlan(intent, resolveQueryScope(intent, []), { requestId: uuidv7(), scopeHash: 'a'.repeat(64) })
  const a = source('a', 'AAA-1 响应时间：4h。BBB-2 见附件。')
  const result = assessEvidenceCoverage(query, [a.hit], [sourceIntegrity(a.view, [a.hit])])
  expect(result.facets.find((facet) => facet.id === query.facets.find((facet) => facet.focus === 'BBB-2')!.id)?.state).not.toBe('covered')
  expect(result.sufficiency).not.toBe('enough')
})

it('T050 citations to registry entries omitted from the actual request remain unsupported', () => {
  const a = source('a', 'AAA-1 响应时间：4h')
  expect(assessAnswerSupport('见 [1]。', [a.hit], { suppliedNumbers: [] })).toMatchObject({
    state: 'unverified',
    citationState: 'invalid',
    invalidCitationNumbers: [1],
    accuracy: null
  })
})

it('T050 conflicting literal values remain partial even after both whole sources were read', () => {
  const intent = prepareQuery({ text: 'AAA-1 的响应时间是多少？' })
  const query = bindQueryPlan(intent, resolveQueryScope(intent, []), { requestId: uuidv7(), scopeHash: 'a'.repeat(64) })
  const a = source('a', 'AAA-1 响应时间：4h'),
    b = source('b', 'AAA-1 响应时间：5h')
  const result = assessEvidenceCoverage(query, [a.hit, b.hit], [sourceIntegrity(a.view, [a.hit]), sourceIntegrity(b.view, [b.hit])])
  expect(result.sourceCompleteness).toBe('full')
  expect(result.facets[0]).toMatchObject({
    state: 'partial',
    conflictingFields: ['响应时间'],
    reasonCodes: ['POTENTIAL_FIELD_VALUE_CONFLICT']
  })
  expect(result.sufficiency).not.toBe('enough')
})

it('T050 an explicit unavailable field value with punctuation is still unknown', () => {
  const intent = prepareQuery({ text: 'AAA-1 的响应时间是多少？' })
  const query = bindQueryPlan(intent, resolveQueryScope(intent, []), { requestId: uuidv7(), scopeHash: 'a'.repeat(64) })
  const a = source('a', 'AAA-1 响应时间：未提供，待确认')
  expect(assessEvidenceCoverage(query, [a.hit], [sourceIntegrity(a.view, [a.hit])]).facets[0].state).toBe('partial')
})

it.each(['Alice 的响应时间是多少？', 'Alice 管理的 AAA-1 的响应时间是多少？'])(
  'T050 unparsed object/relationship semantics stay unverified: %s',
  (text) => {
    const intent = prepareQuery({ text })
    const query = bindQueryPlan(intent, resolveQueryScope(intent, []), { requestId: uuidv7(), scopeHash: 'a'.repeat(64) })
    const a = source('a', 'Bob 管理 AAA-1。AAA-1 响应时间：4h')
    const result = assessEvidenceCoverage(query, [a.hit], [sourceIntegrity(a.view, [a.hit])])
    expect(result.facets[0].state).not.toBe('covered')
    expect(result.sufficiency).not.toBe('enough')
  }
)

it('T050 supplemental retrieval stops after all pending facets make no progress and preserves the selected identities', async () => {
  const a = source('a', 'AAA-1 响应时间：4h'),
    queryPlan = plan(),
    guard = vi.fn(),
    search = vi.fn(async (_request: { facetId: string }) => [a.hit])
  const result = await supplementEvidence({
    plan: queryPlan,
    hits: [a.hit],
    integrity: [],
    guard,
    search,
    limits: { maxCalls: 2, maxDurationMs: 5000, maxAddedHits: 8 }
  })
  expect(search).toHaveBeenCalledTimes(2)
  expect(result.hits).toEqual([a.hit])
  expect(result.stopReason).toBe('no_progress')
  expect(guard.mock.calls.length).toBeGreaterThanOrEqual(2)
  expect(search.mock.calls.map(([request]) => request.facetId)).toEqual([queryPlan.facets[1].id, queryPlan.facets[2].id])
})

it('T050 a duplicate result for one missing facet does not prevent another facet from receiving its remaining search budget', async () => {
  const a = source('a', 'AAA-1 响应时间：4h'),
    c = source('c', 'CCC-3 响应时间：6h'),
    queryPlan = plan(),
    search = vi.fn(async (request: { facetId: string; query: string }) => {
      if (request.facetId === queryPlan.facets[1].id) return [a.hit]
      expect(request.facetId).toBe(queryPlan.facets[2].id)
      expect(request.query).toBe(queryPlan.facets[2].question)
      return [c.hit]
    })
  const result = await supplementEvidence({
    plan: queryPlan,
    hits: [a.hit],
    integrity: [],
    guard() {},
    search,
    limits: { maxCalls: 2, maxDurationMs: 5000, maxAddedHits: 8 }
  })
  expect(search).toHaveBeenCalledTimes(2)
  expect(result.hits).toEqual([a.hit, c.hit])
  expect(result.calls).toBe(2)
  expect(result.added).toBe(1)
  expect(result.assessment.facets.map((facet) => facet.state)).toEqual(['covered', 'unread', 'covered'])
  expect(result.assessment.sufficiency).toBe('partial')
  expect(result.assessment.sourceCompleteness).toBe('unknown')
})

it('T050 spends supplemental budget on a missing derived object before repeating its broad parent query', async () => {
  const intent = prepareQuery({ text: '比较 AAA-1 和 BBB-2 的响应时间' }),
    queryPlan = bindQueryPlan(intent, resolveQueryScope(intent, []), { requestId: uuidv7(), scopeHash: 'a'.repeat(64) }),
    missing = queryPlan.facets.find((facet) => facet.focus === 'BBB-2')!,
    a = source('a', 'AAA-1 响应时间：4h'),
    b = source('b', 'BBB-2 响应时间：6h'),
    search = vi.fn(async (request: { facetId: string }) => (request.facetId === missing.id ? [b.hit] : [a.hit]))
  const result = await supplementEvidence({ plan: queryPlan, hits: [a.hit], integrity: [], guard() {}, search })
  expect(search.mock.calls.map(([request]) => request.facetId)).toEqual([missing.id])
  expect(result.hits).toEqual([a.hit, b.hit])
  expect(result.calls).toBe(1)
  expect(result.assessment.facets.every((facet) => facet.state === 'covered')).toBe(true)
  expect(result.assessment.sufficiency).toBe('partial')
  expect(result.assessment.sourceCompleteness).toBe('unknown')
})

it('T050 revocation after a supplement is not converted to ordinary missing evidence', async () => {
  const a = source('a', 'AAA-1 响应时间：4h')
  let revoked = false
  const search = vi.fn(async () => {
    revoked = true
    return [a.hit]
  })
  await expect(
    supplementEvidence({
      plan: plan(),
      hits: [],
      integrity: [],
      guard: () => {
        if (revoked) throw new Error('READ_SESSION_POLICY_CHANGED')
      },
      search
    })
  ).rejects.toThrow('READ_SESSION_POLICY_CHANGED')
  expect(search).toHaveBeenCalledTimes(1)
})

it('T050 independently enforces call, result and cooperative time budgets', async () => {
  const inputs = ['AAA-1', 'BBB-2', 'CCC-3'].map((id) => source(id, `${id} 响应时间：4h`).hit)
  const query = plan()
  let clock = 0
  const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
  try {
    const calls = vi.fn(async () => [inputs[0], inputs[1], inputs[2]])
    const none = await supplementEvidence({
      plan: query,
      hits: [],
      integrity: [],
      guard() {},
      search: calls,
      limits: { maxCalls: 0, maxDurationMs: 5000, maxAddedHits: 8 }
    })
    expect(none).toMatchObject({ calls: 0, stopReason: 'call_budget' })
    expect(calls).not.toHaveBeenCalled()
    const limited = await supplementEvidence({
      plan: query,
      hits: [],
      integrity: [],
      guard() {},
      search: calls,
      limits: { maxCalls: 2, maxDurationMs: 5000, maxAddedHits: 1 }
    })
    expect(limited).toMatchObject({ calls: 1, added: 1, stopReason: 'result_budget' })
    const timed = await supplementEvidence({
      plan: query,
      hits: [],
      integrity: [],
      guard() {},
      search: async () => {
        clock = 6000
        return [inputs[0]]
      }
    })
    expect(timed).toMatchObject({ calls: 1, added: 1, stopReason: 'time_budget' })
    clock = 0
    let index = 0
    const capped = await supplementEvidence({
      plan: query,
      hits: [],
      integrity: [],
      guard() {},
      search: async () => [inputs[index++]],
      limits: { maxCalls: 100, maxDurationMs: 5000, maxAddedHits: 8 }
    })
    expect(capped).toMatchObject({ calls: 2, added: 2, stopReason: 'call_budget' })
  } finally {
    now.mockRestore()
  }
})
