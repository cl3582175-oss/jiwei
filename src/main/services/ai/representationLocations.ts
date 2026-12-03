import { SourceLocationSchema, sameSource, type SourceLocation, type SourceSpanRef } from '@shared/ragCore'

type Rect = Extract<SourceLocation, { kind: 'slide' }>['bbox']
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const interval = (a: number, b: number, start: number, end: number): boolean => a <= start && start <= end && end <= b
function rectangle(owner: Rect, child: Rect): boolean {
  if (!owner || !child) return owner === child
  return (
    owner.coordinateSystem === child.coordinateSystem &&
    interval(owner.x, owner.x + owner.width, child.x, child.x + child.width) &&
    interval(owner.y, owner.y + owner.height, child.y, child.y + child.height)
  )
}
function locationContains(owner: SourceLocation, child: SourceLocation): boolean {
  if (owner.kind !== child.kind || owner.revisionId !== child.revisionId) return false
  // An unchanged coarse/unverified location is retained as such. It cannot justify finer coordinates.
  if (
    owner.precision !== 'exact' ||
    owner.validationStatus !== 'verified' ||
    child.precision !== 'exact' ||
    child.validationStatus !== 'verified'
  )
    return equal(owner, child)
  switch (owner.kind) {
    case 'text':
      return (
        child.kind === 'text' &&
        owner.unitId === child.unitId &&
        equal(owner.chapterPath, child.chapterPath) &&
        interval(owner.start, owner.end, child.start, child.end)
      )
    case 'block':
      return child.kind === 'block' && owner.blockId === child.blockId && interval(owner.start, owner.end, child.start, child.end)
    case 'field':
      return child.kind === 'field' && equal(owner.fieldPath, child.fieldPath) && interval(owner.start, owner.end, child.start, child.end)
    case 'code':
      return (
        child.kind === 'code' &&
        owner.fileIdentity === child.fileIdentity &&
        owner.symbol === child.symbol &&
        interval(owner.lineStart, owner.lineEnd, child.lineStart, child.lineEnd) &&
        interval(owner.byteStart, owner.byteEnd, child.byteStart, child.byteEnd)
      )
    case 'sheet':
      return (
        child.kind === 'sheet' &&
        owner.sheetId === child.sheetId &&
        owner.sheetName === child.sheetName &&
        owner.tableId === child.tableId &&
        interval(owner.rowStart, owner.rowEnd, child.rowStart, child.rowEnd) &&
        interval(owner.columnStart, owner.columnEnd, child.columnStart, child.columnEnd) &&
        sheetRegionMatches(owner) &&
        sheetRegionMatches(child)
      )
    case 'slide':
      return child.kind === 'slide' && owner.slide === child.slide && owner.shapeId === child.shapeId && rectangle(owner.bbox, child.bbox)
    case 'media':
      return (
        child.kind === 'media' &&
        owner.segmentId === child.segmentId &&
        owner.speakerRef === child.speakerRef &&
        owner.frame === child.frame &&
        interval(owner.startMs, owner.endMs, child.startMs, child.endMs) &&
        rectangle(owner.region, child.region)
      )
    case 'message':
      return child.kind === 'message' && owner.messageId === child.messageId && owner.threadId === child.threadId
    case 'native':
      return child.kind === 'native' && owner.recordId === child.recordId && owner.blockId === child.blockId
    case 'source':
      return child.kind === 'source'
    case 'page': {
      if (child.kind !== 'page' || !interval(owner.page, owner.pageEnd ?? owner.page, child.page, child.pageEnd ?? child.page)) return false
      if (!owner.rects || !child.rects) return owner.rects === child.rects
      if (child.rects.length === 0) return owner.rects.length === 0
      // Multi-page rect lists lack a rect→page association; only unchanged lists have proved scope.
      if ((owner.pageEnd ?? owner.page) !== owner.page || (child.pageEnd ?? child.page) !== child.page) return equal(owner, child)
      let cursor = 0
      return child.rects.every((rect) => {
        const index = owner.rects!.findIndex((candidate, i) => i >= cursor && rectangle(candidate, rect))
        if (index < 0) return false
        cursor = index
        return true
      })
    }
  }
}
function sheetRegionMatches(location: Extract<SourceLocation, { kind: 'sheet' }>): boolean {
  return SourceLocationSchema.safeParse(location).success
}

function position(location: SourceLocation): number[] | null {
  switch (location.kind) {
    case 'text':
    case 'block':
    case 'field':
      return [location.start, location.end]
    case 'code':
      return [location.byteStart, location.byteEnd]
    case 'page':
      return [location.page, location.pageEnd ?? location.page]
    case 'media':
      return [location.startMs, location.endMs]
    default:
      return null
  }
}
function nondecreasing(previous: SourceLocation, next: SourceLocation, owner: SourceLocation): boolean {
  if (
    owner.kind === 'page' &&
    previous.kind === 'page' &&
    next.kind === 'page' &&
    owner.precision === 'exact' &&
    owner.validationStatus === 'verified' &&
    owner.rects?.length &&
    previous.rects?.length &&
    next.rects?.length
  ) {
    const before = owner.rects.findIndex((r) => rectangle(r, previous.rects!.at(-1)))
    const after = owner.rects.findIndex((r) => rectangle(r, next.rects![0]))
    if (after < before) return false
  }
  const a = position(previous),
    b = position(next)
  if (!a || !b) return true // No linear order is invented for 2D shapes or opaque business identities.
  for (let i = 0; i < a.length; i++) {
    if (b[i] !== a[i]) return b[i] > a[i]
  }
  return true
}
function textRangeContains(owner: SourceSpanRef, child: SourceSpanRef): boolean {
  const a = owner.textRange,
    b = child.textRange
  if (!a) return true // A legacy native anchor still denotes its entire unit.
  if (!b || !interval(a.start, a.end, b.start, b.end)) return false
  return a.start !== b.start || a.end !== b.end || a.rangeHash === b.rangeHash
}
function textNondecreasing(previous: SourceSpanRef, next: SourceSpanRef): boolean {
  if (previous.unitId !== next.unitId || (!previous.textRange && !next.textRange)) return true
  return (
    !!previous.textRange &&
    !!next.textRange &&
    previous.textRange.start <= next.textRange.start &&
    previous.textRange.end <= next.textRange.end
  )
}
/** Exact typed native containment, in the logical owner's declared span order. No offset-space conversion. */
export function projectionWithinOwner(owner: readonly SourceSpanRef[], projection: readonly SourceSpanRef[]): boolean {
  let cursor = 0,
    previous: SourceSpanRef | undefined
  for (const span of projection) {
    const index = owner.findIndex(
      (source, i) =>
        i >= cursor &&
        sameSource(source.rootRef, span.rootRef) &&
        source.sourceSnapshotHash === span.sourceSnapshotHash &&
        source.revisionId === span.revisionId &&
        source.unitId === span.unitId &&
        source.view === span.view &&
        textRangeContains(source, span) &&
        locationContains(source.location, span.location) &&
        (i !== cursor ||
          !previous ||
          (nondecreasing(previous.location, span.location, source.location) && textNondecreasing(previous, span)))
    )
    if (index < 0) return false
    cursor = index
    previous = span
  }
  return true
}
