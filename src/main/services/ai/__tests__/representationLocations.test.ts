import { describe, expect, it } from 'vitest'
import { SourceSpanRefSchema, type SourceLocation, type SourceSpanRef } from '@shared/ragCore'
import { projectionWithinOwner } from '../representationLocations'
const id = '019a0000-0000-7000-8000-000000000001'
const common = { revisionId: id, precision: 'exact', validationStatus: 'verified' } as const
function span(location: Record<string, unknown>): SourceSpanRef {
  return SourceSpanRefSchema.parse({
    rootRef: { vaultId: 'fixture', entityType: 'note', entityId: 'note' },
    sourceSnapshotHash: 'a'.repeat(64),
    revisionId: id,
    unitId: id,
    view: 'machine',
    location: { ...common, ...location }
  })
}
const box = { x: 0, y: 0, width: 1, height: 1, coordinateSystem: 'normalized' }
const cases: [string, Record<string, unknown>, Record<string, unknown>, boolean][] = [
  ['text range', { kind: 'text', start: 0, end: 10 }, { kind: 'text', start: 2, end: 5 }, true],
  [
    'text chapter identity',
    { kind: 'text', start: 0, end: 10, chapterPath: ['a'] },
    { kind: 'text', start: 2, end: 5, chapterPath: ['b'] },
    false
  ],
  ['block identity', { kind: 'block', blockId: 'a', start: 0, end: 10 }, { kind: 'block', blockId: 'b', start: 2, end: 5 }, false],
  ['field path', { kind: 'field', fieldPath: ['a'], start: 0, end: 10 }, { kind: 'field', fieldPath: ['b'], start: 2, end: 5 }, false],
  ['field subrange', { kind: 'field', fieldPath: ['a'], start: 0, end: 10 }, { kind: 'field', fieldPath: ['a'], start: 2, end: 5 }, true],
  [
    'code file',
    { kind: 'code', fileIdentity: 'a', lineStart: 1, lineEnd: 10, byteStart: 0, byteEnd: 100 },
    { kind: 'code', fileIdentity: 'b', lineStart: 2, lineEnd: 3, byteStart: 10, byteEnd: 20 },
    false
  ],
  [
    'code independent byte bounds',
    { kind: 'code', fileIdentity: 'a', lineStart: 1, lineEnd: 10, byteStart: 0, byteEnd: 100 },
    { kind: 'code', fileIdentity: 'a', lineStart: 2, lineEnd: 3, byteStart: 101, byteEnd: 120 },
    false
  ],
  [
    'code subrange',
    { kind: 'code', fileIdentity: 'a', lineStart: 1, lineEnd: 10, byteStart: 0, byteEnd: 100 },
    { kind: 'code', fileIdentity: 'a', lineStart: 2, lineEnd: 3, byteStart: 10, byteEnd: 20 },
    true
  ],
  [
    'sheet subrange',
    { kind: 'sheet', sheetId: 's', sheetName: 's', region: 'A1:D10', rowStart: 1, rowEnd: 10, columnStart: 1, columnEnd: 4 },
    { kind: 'sheet', sheetId: 's', sheetName: 's', region: 'B2:C3', rowStart: 2, rowEnd: 3, columnStart: 2, columnEnd: 3 },
    true
  ],
  [
    'sheet identity',
    { kind: 'sheet', sheetId: 's', sheetName: 's', region: 'A1:D10', rowStart: 1, rowEnd: 10, columnStart: 1, columnEnd: 4 },
    { kind: 'sheet', sheetId: 'other', sheetName: 'other', region: 'B2:C3', rowStart: 2, rowEnd: 3, columnStart: 2, columnEnd: 3 },
    false
  ],
  ['page subrange', { kind: 'page', page: 1, pageEnd: 5 }, { kind: 'page', page: 2, pageEnd: 3 }, true],
  ['page disjoint', { kind: 'page', page: 1, pageEnd: 5 }, { kind: 'page', page: 6 }, false],
  [
    'page rectangle',
    { kind: 'page', page: 1, rects: [box] },
    { kind: 'page', page: 1, rects: [{ ...box, x: 0.2, y: 0.2, width: 0.2, height: 0.2 }] },
    true
  ],
  [
    'page coordinate space',
    { kind: 'page', page: 1, rects: [box] },
    { kind: 'page', page: 1, rects: [{ ...box, coordinateSystem: 'original' }] },
    false
  ],
  ['ambiguous multipage rectangles', { kind: 'page', page: 1, pageEnd: 3, rects: [box] }, { kind: 'page', page: 2, rects: [box] }, false],
  ['slide shape', { kind: 'slide', slide: 1, shapeId: 'a', bbox: box }, { kind: 'slide', slide: 1, shapeId: 'b', bbox: box }, false],
  [
    'slide coordinate containment',
    { kind: 'slide', slide: 1, shapeId: 'a', bbox: { ...box, width: 0.5 } },
    { kind: 'slide', slide: 1, shapeId: 'a', bbox: { ...box, x: 0.6, width: 0.2 } },
    false
  ],
  [
    'slide subrectangle',
    { kind: 'slide', slide: 1, shapeId: 'a', bbox: box },
    { kind: 'slide', slide: 1, shapeId: 'a', bbox: { ...box, width: 0.5 } },
    true
  ],
  [
    'media segment',
    { kind: 'media', startMs: 0, endMs: 100, segmentId: 'a' },
    { kind: 'media', startMs: 10, endMs: 20, segmentId: 'b' },
    false
  ],
  [
    'media subrange',
    { kind: 'media', startMs: 0, endMs: 100, segmentId: 'a' },
    { kind: 'media', startMs: 10, endMs: 20, segmentId: 'a' },
    true
  ],
  ['message thread', { kind: 'message', messageId: 'm', threadId: 'a' }, { kind: 'message', messageId: 'm', threadId: 'b' }, false],
  ['native record', { kind: 'native', recordId: 'a', blockId: 'b' }, { kind: 'native', recordId: 'other', blockId: 'b' }, false],
  ['source unchanged', { kind: 'source' }, { kind: 'source' }, true],
  [
    'unknown precision unchanged',
    { kind: 'text', start: 0, end: 10, precision: 'unknown', validationStatus: 'unverified' },
    { kind: 'text', start: 0, end: 10, precision: 'unknown', validationStatus: 'unverified' },
    true
  ],
  [
    'unknown precision refinement',
    { kind: 'text', start: 0, end: 10, precision: 'unknown', validationStatus: 'unverified' },
    { kind: 'text', start: 2, end: 5 },
    false
  ],
  [
    'unverified coordinate refinement',
    { kind: 'text', start: 0, end: 10, validationStatus: 'unverified' },
    { kind: 'text', start: 2, end: 5, validationStatus: 'unverified' },
    false
  ]
]
cases.push([
  'page rectangle erased into whole-page claim',
  { kind: 'page', page: 1, rects: [box] },
  { kind: 'page', page: 1, rects: [] },
  false
])
describe('typed projection location containment', () => {
  it('contains canonical slices independently of unchanged native anchors and rejects range expansion or reversal', () => {
    const native = span({ kind: 'native', recordId: 'record', precision: 'unit' }),
      owner = { ...native, textRange: { start: 5, end: 15, rangeHash: 'b'.repeat(64) } },
      first = { ...native, textRange: { start: 6, end: 10, rangeHash: 'c'.repeat(64) } },
      second = { ...native, textRange: { start: 10, end: 13, rangeHash: 'd'.repeat(64) } }
    expect(projectionWithinOwner([owner], [first, second])).toBe(true)
    expect(projectionWithinOwner([owner], [{ ...first, textRange: { ...first.textRange, start: 4 } }])).toBe(false)
    expect(projectionWithinOwner([owner], [native])).toBe(false)
    expect(projectionWithinOwner([owner], [second, first])).toBe(false)
    expect(projectionWithinOwner([owner], [{ ...owner, textRange: { ...owner.textRange, rangeHash: 'e'.repeat(64) } }])).toBe(false)
  })
  it.each(cases)('%s', (name, owner, child, result) => {
    expect(projectionWithinOwner([span(owner)], [span(child)]), name).toBe(result)
  })
  it('rejects inconsistent A1 at the schema boundary and in legacy unchecked containment inputs', () => {
    const owner = span({
      kind: 'sheet',
      sheetId: 's',
      sheetName: 's',
      region: 'A1:D10',
      rowStart: 1,
      rowEnd: 10,
      columnStart: 1,
      columnEnd: 4
    })
    const child = span({
      kind: 'sheet',
      sheetId: 's',
      sheetName: 's',
      region: 'B2:C3',
      rowStart: 2,
      rowEnd: 3,
      columnStart: 2,
      columnEnd: 3
    })
    const inconsistent = { ...child, location: { ...child.location, region: 'Z99:Z100' } } as SourceSpanRef
    expect(SourceSpanRefSchema.safeParse(inconsistent).success).toBe(false)
    expect(projectionWithinOwner([owner], [inconsistent])).toBe(false)
  })
  it('preserves explicit rectangle-list ordering without converting coordinates', () => {
    const top = { ...box, height: 0.4 },
      bottom = { ...box, y: 0.6, height: 0.4 }
    const owner = span({ kind: 'page', page: 1, rects: [top, bottom] })
    const first = span({ kind: 'page', page: 1, rects: [top] }),
      second = span({ kind: 'page', page: 1, rects: [bottom] })
    expect(projectionWithinOwner([owner], [first, second])).toBe(true)
    expect(projectionWithinOwner([owner], [second, first])).toBe(false)
  })
  it('respects explicit owner order and rejects reversed physical subranges', () => {
    const a = span({ kind: 'block', blockId: 'a', start: 0, end: 10 }),
      b = span({ kind: 'block', blockId: 'b', start: 0, end: 10 })
    expect(projectionWithinOwner([a, b], [a, b])).toBe(true)
    expect(projectionWithinOwner([a, b], [b, a])).toBe(false)
    const earlier = { ...a, location: { ...a.location, start: 1, end: 3 } as SourceLocation },
      later = { ...a, location: { ...a.location, start: 5, end: 7 } as SourceLocation }
    expect(projectionWithinOwner([a], [earlier, later])).toBe(true)
    expect(projectionWithinOwner([a], [later, earlier])).toBe(false)
  })
})
