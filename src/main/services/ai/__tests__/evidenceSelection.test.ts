import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import type { SearchHit } from '@shared/types'
import { selectEvidence, groupEvidence, foldEvidenceCopies } from '../evidenceSelection'

describe('single evidence allocation', () => {
  it('T044 keeps verified exact facets ahead of overlapping generic query facets', () => {
    const result = selectEvidence(
      [
        { key: 'generic', score: 100, value: 'generic', facetIds: ['field-a', 'field-b'] },
        { key: 'exact', score: 0.01, value: 'exact', facetIds: ['identifier'] }
      ],
      1,
      ['identifier', 'field-a', 'field-b'],
      { facetTiers: [['identifier']] }
    )
    expect(result.selected).toEqual(['exact'])
    expect(result.facets.find((facet) => facet.id === 'field-a')?.state).toBe('budget_exhausted')
  })
  it('spends two slots on two independent required facets before additional evidence for one facet', () => {
    const candidates = [
      { key: 'a-first', score: 10, value: 'A first', facetIds: ['A'] },
      { key: 'a-second', score: 9, value: 'A second', facetIds: ['A'] },
      { key: 'b', score: 0.01, value: 'B', facetIds: ['B'] }
    ]
    expect(selectEvidence(candidates, 2, ['A', 'B']).selected).toEqual(['A first', 'B'])
    expect(selectEvidence(candidates.toReversed(), 2, ['B', 'A']).selected).toEqual(['A first', 'B'])
  })

  it('keeps a matched heading and its body within the slots left after required facets', () => {
    const candidates = [
      { key: 'heading', score: 10, value: 'heading', facetIds: ['exact'] },
      { key: 'filler', score: 9, value: 'filler' },
      { key: 'other', score: 2, value: 'other required evidence', facetIds: ['other'] },
      { key: 'body', score: 1, value: 'body' }
    ]
    const options = { facetTiers: [['exact']], followingPassages: new Map([['heading', 'body']]) }
    expect(selectEvidence(candidates, 2, ['exact', 'other'], options).selectedKeys).toEqual(['heading', 'other'])
    const selected = selectEvidence(candidates, 3, ['exact', 'other'], options)
    expect(selected.selectedKeys).toEqual(['heading', 'other', 'body'])
    expect(selected.omitted).toEqual([{ key: 'filler', reason: 'result_budget' }])
    expect(selectEvidence(candidates, 4, ['exact', 'other'], options).selectedKeys).toEqual(['heading', 'other', 'body', 'filler'])
  })

  it('reports capacity exhaustion separately from a facet with no candidate', () => {
    const result = selectEvidence(
      [
        { key: 'a', score: 2, value: 'A', facetIds: ['A'] },
        { key: 'b', score: 1, value: 'B', facetIds: ['B'] }
      ],
      1,
      ['A', 'B', 'C']
    )
    expect(result.selected).toEqual(['A'])
    expect(result.facets).toEqual([
      { id: 'A', candidateCount: 1, selectedCount: 1, state: 'covered' },
      { id: 'B', candidateCount: 1, selectedCount: 0, state: 'budget_exhausted' },
      { id: 'C', candidateCount: 0, selectedCount: 0, state: 'unmatched' }
    ])
  })

  it('rejects duplicate identities rather than silently replacing a different evidence member', () => {
    expect(() =>
      selectEvidence(
        [
          { key: 'same', score: 1, value: 'old' },
          { key: 'same', score: 2, value: 'new' }
        ],
        2
      )
    ).toThrow('AMBIGUOUS_EVIDENCE_IDENTITY')
  })

  it('retains the published location for an identical captured annotation and keeps distinct evidence', () => {
    const make = (key: string, parentId: string, text: string, evidence: SearchHit['evidence']) => ({
      key,
      score: key === 'published' ? 1 : 2,
      facetIds: key === 'published' ? ['original'] : ['fresh'],
      value: {
        parentType: 'note',
        parentId,
        ownerId: key,
        title: 'Fixture note',
        heading: key,
        text,
        evidence,
        locator: null,
        score: key === 'published' ? 1 : 2,
        learnedAt: null,
        updatedAt: null,
        status: null,
        origin: null
      } satisfies SearchHit
    })
    const captured = {
        bindingKind: 'transient_snapshot',
        requestId: 'request',
        versionId: 'snapshot',
        unitKind: 'native_annotation',
        unitId: 'comment-a',
        nativeRefs: []
      } as const,
      published = make('published', 'note-a', 'Retain the original.', {
        bindingKind: 'durable_manifest',
        requestId: 'request',
        versionId: 'published-revision',
        unitKind: 'semantic_unit',
        unitId: 'unit',
        nativeRefs: [
          {
            rootRef: { vaultId: 'vault', entityType: 'note', entityId: 'note-a' },
            revisionId: 'published-revision',
            unitId: 'unit',
            sourceSnapshotHash: 'a'.repeat(64),
            view: 'auxiliary',
            location: {
              kind: 'native',
              recordId: createHash('sha256').update('annotation:comment-a').digest('hex'),
              revisionId: 'published-revision',
              precision: 'unit',
              validationStatus: 'verified'
            }
          }
        ]
      })
    const same = make('same', 'note-a', 'Retain the original.', captured),
      edited = make('edited', 'note-a', 'Keep both originals.', captured),
      other = make('different-note', 'note-b', 'Retain the original.', captured),
      otherRequest = make('different-request', 'note-a', 'Retain the original.', { ...captured, requestId: 'different-request' })

    for (const candidates of [
      [same, published, edited, other, otherRequest],
      [published, same, edited, other, otherRequest]
    ]) {
      const folded = foldEvidenceCopies(candidates)
      expect(folded.eliminatedKeys).toEqual(['same'])
      expect(folded.representatives).toEqual([{ ...published, facetIds: ['fresh', 'original'] }, edited, other, otherRequest])
    }
  })
})

describe('T047 conservative evidence grouping', () => {
  const candidate = (key: string, text: string) => ({
    key,
    score: 1,
    value: {
      parentType: 'source',
      parentId: key,
      ownerId: key,
      title: key,
      text,
      locator: null,
      score: 1,
      learnedAt: null,
      updatedAt: null,
      status: null,
      origin: null
    } as SearchHit
  })

  it('does not identify two different short texts through their empty trigram sets', async () => {
    const result = await groupEvidence([candidate('yes', '是'), candidate('no', '否')], ['yes', 'no'], { assertCurrent() {} })
    expect(result.groups.map((group) => [group.kind, group.members.map((member) => member.parentId)])).toEqual([
      ['single', ['yes']],
      ['single', ['no']]
    ])
  })

  it('preflights grouping work before normalizing and materializing an over-budget body', async () => {
    const normalize = vi.spyOn(String.prototype, 'normalize')
    try {
      const result = await groupEvidence([candidate('large', '汉'.repeat(1_000_001))], ['large'], { assertCurrent() {} })
      expect(result.state).toBe('partial')
      expect(result.groups[0].members).toMatchObject([{ parentId: 'large', selected: true }])
      expect(normalize).not.toHaveBeenCalled()
    } finally {
      normalize.mockRestore()
    }
  })

  it('propagates cancellation at a grouping yield instead of returning previously read evidence', async () => {
    const controller = new AbortController()
    setImmediate(() => controller.abort(new Error('grouping canceled')))
    await expect(
      groupEvidence([candidate('body', '仍需核验实时权限的合成正文')], ['body'], {
        signal: controller.signal,
        assertCurrent() {}
      })
    ).rejects.toThrow('grouping canceled')
  })
  it('returns honest partial grouping at its deadline without dropping exact evidence members', async () => {
    const result = await groupEvidence(
      [candidate('a', '同一份可核对证据'), candidate('b', '同一份可核对证据'), candidate('c', '另一份不同证据')],
      ['a', 'b', 'c'],
      { assertCurrent() {}, deadline: performance.now() - 1 }
    )
    expect(result.state).toBe('partial')
    expect(result.reasonCode).toBe('NEAR_GROUP_TIME_LIMIT')
    expect(result.groups.map((group) => [group.kind, group.members.map((member) => member.parentId)])).toEqual([
      ['exact', ['a', 'b']],
      ['single', ['c']]
    ])
    expect(result.groups.flatMap((group) => group.members).every((member) => member.selected)).toBe(true)
  })
})
