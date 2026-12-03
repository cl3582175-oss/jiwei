import { expect, it } from 'vitest'
import {
  cacheDuplicateMemberPage,
  initialDuplicateDraft,
  DuplicateDraftSnapshotSchema,
  duplicateDraftWithinBudget,
  mergeDuplicateMemberLabels
} from './duplicateDraft'
import type { DuplicateMembersPage, DuplicateReviewState } from '@shared/knowledgeDuplicates'
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`
const label = (n: number): DuplicateReviewState['labels'][number] => ({
  memberId: id(n),
  role: 'unassigned',
  version: { state: 'unknown', reasonCode: 'NOT_REVIEWED' },
  condition: { state: 'unknown', reasonCode: 'NOT_REVIEWED' },
  effectiveTime: { state: 'unknown', reasonCode: 'NOT_REVIEWED' }
})
const member = (n: number): DuplicateMembersPage['members'][number] => ({
  memberId: id(n),
  unit: {
    selection: { ref: { vaultId: 'vault', entityType: 'source', entityId: 'actual' }, revisionId: id(10), chunkId: id(n + 20) },
    unitId: id(n + 30),
    ordinal: n,
    sourceTitle: 'Actual source',
    kind: 'paragraph',
    origin: 'machine',
    textLength: 5,
    preview: 'Body.',
    previewComplete: true,
    comparisonExtent: 'selected_unit_text_only'
  },
  label: label(n),
  preferred: false,
  nativeRefCount: 1,
  primaryNativeRef: null,
  contextRelationCount: 0
})
const page = (n: number): DuplicateMembersPage => ({
  groupId: id(40),
  state: 'available',
  version: 1,
  members: [member(n)],
  page: { cursor: null, nextCursor: null, pageSize: 1, returned: 1, byteLimited: false },
  reasonCodes: []
})
it('retains the full off-page human labels, dates, preferred member and note while adding another member page', () => {
  const first = mergeDuplicateMemberLabels(undefined, page(1))
  first.labels[0] = {
    ...first.labels[0],
    role: 'template',
    version: { state: 'known', text: 'Contract v3', origin: 'human' },
    condition: { state: 'known', text: 'Country A only', origin: 'human' },
    effectiveTime: { state: 'range', from: '2026-01-01', to: '2026-12-31', origin: 'human' }
  }
  first.preferredMemberId = id(1)
  first.note = 'Preserve this exact human explanation'
  first.decision = 'duplicate'
  const next = mergeDuplicateMemberLabels(first, page(2))
  expect(next.labels).toHaveLength(2)
  expect(next.labels[0]).toEqual(first.labels[0])
  expect(next.preferredMemberId).toBe(id(1))
  expect(next.note).toBe(first.note)
  expect(mergeDuplicateMemberLabels(next, page(1)).labels).toEqual(next.labels)
})
it('uses every label from the latest full annotation before applying a visible page', () => {
  const base = mergeDuplicateMemberLabels(mergeDuplicateMemberLabels(undefined, page(1)), page(2))
  base.preferredMemberId = id(2)
  expect(mergeDuplicateMemberLabels(undefined, page(1), base)).toEqual(base)
})
it('restores a serializable full snapshot only for the exact authority and vault, with no body or grant fields', () => {
  const draft = initialDuplicateDraft('vault', 'actor/scope')
  draft.dirty = true
  draft.selections = [member(1).unit.selection]
  draft.reviews = [{ groupId: id(40), expectedVersion: 1, review: mergeDuplicateMemberLabels(undefined, page(1)) }]
  expect(initialDuplicateDraft('vault', 'actor/scope', JSON.parse(JSON.stringify(draft)))).toEqual(draft)
  expect(initialDuplicateDraft('vault', 'different-actor/scope', draft).reviews).toEqual([])
  expect(initialDuplicateDraft('other', 'actor/scope', draft).selections).toEqual([])
  expect(DuplicateDraftSnapshotSchema.safeParse({ ...draft, body: 'DO NOT RETAIN' }).success).toBe(false)
  expect(
    DuplicateDraftSnapshotSchema.safeParse({
      ...draft,
      selections: [{ ...draft.selections[0], ref: { ...draft.selections[0].ref, vaultId: 'other' } }]
    }).success
  ).toBe(false)
})
it('rejects duplicate identities and bounds total UTF-8 draft bytes rather than just array lengths', () => {
  const draft = initialDuplicateDraft('vault', 'owner')
  draft.selections = [member(1).unit.selection, member(1).unit.selection]
  expect(DuplicateDraftSnapshotSchema.safeParse(draft).success).toBe(false)
  draft.selections = []
  draft.reviews = Array.from({ length: 32 }, (_, i) => ({
    groupId: id(100 + i),
    expectedVersion: 1,
    review: {
      ...mergeDuplicateMemberLabels(undefined, page(1)),
      note: '注'.repeat(8000),
      labels: Array.from({ length: 100 }, (_, j) => ({
        ...label(200 + j),
        version: { state: 'known' as const, text: '字'.repeat(8000), origin: 'human' as const }
      }))
    }
  }))
  expect(DuplicateDraftSnapshotSchema.safeParse(draft).success).toBe(true)
  expect(duplicateDraftWithinBudget(draft)).toBe(false)
})

it('opening a thirty-third group evicts only an unedited read cache entry, preserving every edited annotation', () => {
  const snapshot = initialDuplicateDraft('vault', 'owner')
  snapshot.reviews = Array.from({ length: 32 }, (_, n) => ({
    groupId: id(100 + n),
    expectedVersion: 1,
    review: { ...mergeDuplicateMemberLabels(undefined, page(1)), note: 'Actual annotation ' + n }
  }))
  snapshot.dirty = true
  const edited = new Set(snapshot.reviews.slice(0, 31).map((r) => r.groupId)),
    incoming = page(2)
  const next = cacheDuplicateMemberPage(snapshot, incoming, undefined, edited)
  expect(next.capacityBlocked).toBe(false)
  expect(next.snapshot.reviews).toHaveLength(32)
  expect(next.snapshot.reviews.slice(0, 31)).toEqual(snapshot.reviews.slice(0, 31))
  expect(next.snapshot.reviews.some((r) => r.groupId === id(131))).toBe(false)
  expect(next.snapshot.reviews.at(-1)?.groupId).toBe(incoming.groupId)
})
it('reports full draft capacity without silently discarding any edited or restored snapshot', () => {
  const snapshot = initialDuplicateDraft('vault', 'owner')
  snapshot.reviews = Array.from({ length: 32 }, (_, n) => ({
    groupId: id(100 + n),
    expectedVersion: 1,
    review: { ...mergeDuplicateMemberLabels(undefined, page(1)), note: 'Human ' + n }
  }))
  snapshot.dirty = true
  const result = cacheDuplicateMemberPage(snapshot, page(2), undefined, new Set(snapshot.reviews.map((r) => r.groupId)))
  expect(result.capacityBlocked).toBe(true)
  expect(result.snapshot).toBe(snapshot)
  expect(result.snapshot.reviews).toHaveLength(32)
})
