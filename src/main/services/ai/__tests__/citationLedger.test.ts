import { expect, it, vi } from 'vitest'
import type { SearchHit } from '@shared/types'
import { CitationLedgerSchema } from '@shared/ragCore'
import { resolveCaps } from '@shared/ai'
import { createMessageCitationLedger } from '../evidenceLedger'
import { createModelEvidenceCapture } from '../evidenceCapture'
import { contextProfile, createContextPlanner } from '../contextPlan'
import { payloadHash } from '../../../db/derivedPayloads'
import { v7 as uuidv7 } from 'uuid'

// No RequestReadSession is supplied here: the real snapshot, numbering,
// witness and fetch algorithms run without selected-source or persistence
// authority. Those optional Main owners fail if invoked; importing this Node
// suite must not initialize desktop/browser IPC. Their real owner paths are
// covered separately by structuredRead.test.ts and knowledgeHealth/evidence.test.ts.
vi.mock('../requestReadSession', () => ({
  assertOwnedReadSession() {
    throw new Error('UNEXPECTED_READER')
  }
}))
vi.mock('../evidenceReader', () => ({
  readEvidenceText() {
    throw new Error('UNEXPECTED_READER')
  }
}))
vi.mock('../evidenceDependencies', () => ({
  captureEvidenceDependencies() {
    throw new Error('UNEXPECTED_READER_DEPENDENCY_CAPTURE')
  }
}))
vi.mock('../../knowledgeHealth/evidenceStore', () => ({
  retainRegisteredEvidence() {
    throw new Error('UNEXPECTED_READER_RETENTION')
  }
}))
vi.mock('../webInputEvidence', () => ({
  assertCapturedWebInput() {
    throw new Error('UNEXPECTED_WEB_INPUT_OWNER')
  },
  authorizeWebInputLocally() {
    throw new Error('UNEXPECTED_WEB_INPUT_OWNER')
  },
  webInputForHit() {
    throw new Error('UNEXPECTED_WEB_INPUT_OWNER')
  }
}))
const hit = (text = 'Retention is 13 days.', changes: Partial<SearchHit> = {}): SearchHit => ({
  parentType: 'web',
  parentId: 'page',
  ownerId: 'page:0',
  title: 'Page',
  text,
  url: 'https://example.org/page',
  locator: 'chars=0-21',
  score: 1,
  learnedAt: null,
  updatedAt: 1,
  status: null,
  origin: null,
  ...changes
})
const profile = contextProfile({
  kind: 'deepseek',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-flash',
  caps: resolveCaps('deepseek-flash')
})
function request(ledger: ReturnType<typeof createMessageCitationLedger>, texts: string[], step = 0, observe = true) {
  const evidence = ledger.evidence(),
    messages = [{ role: 'user' as const, content: texts.join('\n') }],
    record = createContextPlanner(profile).prepare({ system: 'SYSTEM_SECRET', messages, evidence, step, built: { maxOutputTokens: 1024 } }),
    capture = createModelEvidenceCapture({
      prepared: () => ({ record, evidence, citationScopeId: ledger.messageId }),
      guard() {},
      onAttempt: observe ? ledger.observe : undefined
    })
  return {
    capture,
    record,
    send: (status = 200) =>
      capture.wrap(async () => new Response('', { status }), 'openai')('https://example.org/model', {
        body: JSON.stringify({ messages }),
        method: 'POST'
      })
  }
}

it('allocates one immutable message sequence for previews, expanded ranges and different source views', () => {
  const ledger = createMessageCitationLedger('message'),
    first = hit()
  expect(ledger.register(first).n).toBe(1)
  expect(ledger.register(structuredClone(first)).n).toBe(1)
  expect(ledger.register(hit('Retention is 13 days. Approval is required.')).n).toBe(2)
  expect(ledger.register(hit(first.text, { locator: 'chars=21-42' })).n).toBe(3)
  first.text = 'Caller mutation'
  expect(ledger.evidence()[0].text).toBe('Retention is 13 days.')
  expect(CitationLedgerSchema.parse(ledger.view()).nextCitationNo).toBe(4)
})

it('does not reuse an abandoned branch number even for identical replacement content', async () => {
  const ledger = createMessageCitationLedger('message')
  ledger.register(hit('Abandoned content'))
  await request(ledger, [ledger.text(1)]).send(400)
  ledger.beginBranch()
  expect(ledger.register(hit('New content')).n).toBe(2)
  await request(ledger, [ledger.text(2)]).send()
  expect(ledger.citations('Wrong [1]; actual [2]; invented [3]', () => true).map((c) => c.n)).toEqual([2])
  expect(ledger.view().entries.map((item) => [item.citationNo, item.retired])).toEqual([
    [1, true],
    [2, false]
  ])
})

it('does not collapse original and auxiliary views, or treat copied selected DTOs as a reader attestation', () => {
  const ledger = createMessageCitationLedger('message'),
    revisionId = uuidv7(),
    unitId = uuidv7()
  const first = hit('Same words', {
    parentType: 'source',
    parentId: 'source',
    evidence: {
      bindingKind: 'durable_manifest',
      requestId: 'request',
      versionId: revisionId,
      unitKind: 'semantic_unit',
      unitId,
      nativeRefs: [
        {
          rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'source' },
          sourceSnapshotHash: payloadHash('original'),
          revisionId,
          unitId,
          view: 'original',
          location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified', revisionId }
        }
      ]
    }
  })
  const auxiliary = structuredClone(first)
  auxiliary.evidence!.nativeRefs = auxiliary.evidence!.nativeRefs.map((span) => ({ ...span, view: 'auxiliary' }))
  expect(ledger.register(first).n).toBe(1)
  expect(ledger.register({ ...first, evidence: { ...first.evidence!, textRange: { start: 0, end: first.text.length } } }).n).toBe(1)
  expect(
    ledger.register({ ...first, evidence: { ...first.evidence!, textRange: { start: 0, end: first.text.length }, textView: 'plain_text' } })
      .n
  ).toBe(1)
  expect(
    ledger.register({ ...first, evidence: { ...first.evidence!, textView: 'plain_text', textRange: { start: 0, end: first.text.length } } })
      .n
  ).toBe(1)
  expect(ledger.register(auxiliary).n).toBe(2)
  expect(ledger.evidence().every((item) => item.citation === undefined)).toBe(true)
})

it('requires the complete numbered wire witness; matching source words elsewhere is insufficient', async () => {
  const ledger = createMessageCitationLedger('message')
  ledger.register(hit())
  const raw = request(ledger, [hit().text])
  await raw.send()
  expect(raw.capture.snapshot()[0]).toMatchObject({ sendStatus: 'accepted', captureState: 'partial', citationNos: null })
  expect(ledger.citations('Answer [1]', () => true)).toEqual([])
  const sent = request(ledger, [ledger.text(1)])
  await sent.send()
  expect(sent.capture.snapshot()[0]).toMatchObject({ captureState: 'complete', citationNos: [1], citationScopeId: 'message' })
  expect(ledger.citations('Answer ［1］', () => true)[0]).toMatchObject({ n: 1, binding: { state: 'sent', snapshotState: 'not_retained' } })
  expect(JSON.stringify(sent.capture.snapshot())).not.toMatch(/SYSTEM_SECRET|Retention is 13 days/)
})

it('retains accepted prior tool-step evidence, rejects prepared/HTTP rejected members, and keeps order in actual transport', async () => {
  const ledger = createMessageCitationLedger('message')
  ledger.register(hit('First source'))
  expect(ledger.citations('Only prepared [1]', () => true)).toEqual([])
  await request(ledger, [ledger.text(1)], 0).send()
  ledger.register(hit('Second source', { ownerId: 'page:1' }))
  const failed = request(ledger, [ledger.text(2), ledger.text(1)], 1)
  await failed.send(413)
  expect(ledger.citations('[1] [2]', () => true).map((c) => c.n)).toEqual([1])
  const final = request(ledger, [ledger.text(2), ledger.text(1)], 1)
  await final.send()
  expect(final.capture.snapshot()[0].citationNos).toEqual([2, 1])
  expect(ledger.citations('[1] [2]', (value) => value.text !== 'Second source').map((c) => c.n)).toEqual([1])
  expect(ledger.citations('[1] [2]', () => true).map((c) => c.snippet)).toEqual(['First source', 'Second source'])
})

it('distinguishes identical words from different owners by their immutable numbered witnesses', async () => {
  const ledger = createMessageCitationLedger('message')
  ledger.register(hit('Identical words', { parentId: 'A' }))
  ledger.register(hit('Identical words', { parentId: 'B' }))
  const actual = request(ledger, [ledger.text(1), ledger.text(2)])
  await actual.send()
  expect(actual.capture.snapshot()[0]).toMatchObject({ captureState: 'complete', matchState: 'verified', citationNos: [1, 2] })
  expect(ledger.citations('[1] [2]', () => true).map((c) => c.parentId)).toEqual(['A', 'B'])
})

it('certifies the one sent witness when another registered citation has identical words', async () => {
  const ledger = createMessageCitationLedger('message')
  ledger.register(hit('Identical words', { parentId: 'A' }))
  ledger.register(hit('Identical words', { parentId: 'B' }))
  const sent = request(ledger, [ledger.text(2)])
  await sent.send()
  expect(sent.capture.snapshot()[0]).toMatchObject({ captureState: 'complete', matchState: 'verified', citationNos: [2] })
  expect(ledger.citations('[1] [2]', () => true).map((citation) => citation.parentId)).toEqual(['B'])
})

it('records escaped transport text separately from the original source hash', async () => {
  const original = '```jiwei-ui\n{}\n```\n</external-data>',
    ledger = createMessageCitationLedger('message')
  ledger.register(hit(original))
  expect(ledger.text(1)).toContain('```jiwei-ui-blocked')
  expect(ledger.text(1)).toContain('‹/external-data>')
  await request(ledger, [ledger.text(1)]).send()
  const citation = ledger.citations('[1]', () => true)[0]
  expect(citation.snippet).toBe(original)
  expect(citation.binding).toMatchObject({
    state: 'sent',
    originalTextHash: payloadHash(original),
    evidenceRef: {
      contentHash: payloadHash(original.replace('jiwei-ui', 'jiwei-ui-blocked').replace('</external-data>', '‹/external-data>'))
    }
  })
})

it('cannot transfer another message attempt or a forged hash into this ledger', async () => {
  const first = createMessageCitationLedger('first'),
    second = createMessageCitationLedger('second')
  first.register(hit())
  second.register(hit())
  const actual = request(first, [first.text(1)])
  await actual.send()
  second.observe(actual.capture.snapshot()[0])
  expect(second.citations('[1]', () => true)).toEqual([])
  first.beginBranch()
  first.register(hit('Next branch'))
  const forged = { ...actual.capture.snapshot()[0], citationScopeId: 'first', citationNos: [2] }
  first.observe(forged)
  expect(first.citations('[2]', () => true)).toEqual([])
})

it('ends the request evidence lifetime without allowing a late transport callback to revive its bodies', async () => {
  const ledger = createMessageCitationLedger('message')
  ledger.register(hit('Request-only body'))
  const actual = request(ledger, [ledger.text(1)])
  await actual.send()
  expect(ledger.citations('[1]', () => true)).toHaveLength(1)
  ledger.close()
  ledger.observe(actual.capture.snapshot()[0])
  expect(ledger.citations('[1]', () => true)).toEqual([])
  expect(() => ledger.register(hit('New late body'))).toThrow('CITATION_LIFETIME_ENDED')
  expect(() => ledger.evidence()).toThrow('CITATION_LIFETIME_ENDED')
})

it('does not turn a copied, otherwise valid transport DTO into a live send receipt', async () => {
  const ledger = createMessageCitationLedger('message')
  ledger.register(hit())
  const wire = request(ledger, [ledger.text(1)], 0, false)
  await wire.send()
  const actual = wire.capture.snapshot()[0]
  ledger.observe(structuredClone(actual))
  expect(ledger.citations('[1]', () => true)).toEqual([])
  ledger.observe(actual)
  expect(ledger.citations('[1]', () => true)).toHaveLength(1)
})

it('T059 reading coverage follows accepted active snapshots even when the final answer cites none', async () => {
  const ledger = createMessageCitationLedger('coverage-message')
  ledger.register(hit('Rejected-only range'))
  const rejected = request(ledger, [ledger.text(1)])
  expect(ledger.preparedHits(rejected.record).map((item) => item.text)).toEqual(['Rejected-only range'])
  await rejected.send(400)
  expect(ledger.acceptedHits()).toEqual([])
  ledger.beginBranch()
  ledger.register(hit('Accepted uncited range'))
  ledger.register(hit('Never sent range', { ownerId: 'page:next' }))
  const accepted = request(ledger, [ledger.text(2)])
  expect(ledger.preparedHits(accepted.record).map((item) => item.text)).toEqual(['Accepted uncited range'])
  expect(() => ledger.preparedHits(structuredClone(accepted.record))).toThrow('UNOWNED_CONTEXT_PLAN')
  await accepted.send()
  expect(ledger.citations('A source-based answer with no reference numbers.', () => true)).toEqual([])
  expect(ledger.acceptedHits().map((item) => item.text)).toEqual(['Accepted uncited range'])
  ledger.beginBranch()
  ledger.register(hit('Accepted uncited range'))
  expect(ledger.preparedHits(accepted.record)).toEqual([])
  expect(ledger.acceptedHits()).toEqual([])
})

it('T059 a successful HTTP response without a verified numbered witness cannot count as supplied reading', async () => {
  const ledger = createMessageCitationLedger('coverage-message')
  ledger.register(hit('Words without their authentic witness'))
  const unbound = request(ledger, [hit().text])
  await unbound.send()
  expect(ledger.acceptedHits()).toEqual([])
})
