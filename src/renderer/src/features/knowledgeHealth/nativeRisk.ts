import { classifySourceCapabilities, isCapabilityUnknown } from '@shared/formats'
import {
  sameSource,
  SourceLocationSchema,
  SourceSpanRefSchema,
  type SourceLocation,
  type SourceSpanRef,
  type CoverageInventory
} from '@shared/ragCore'
import type { HealthIssue, SourceRef, SourceCapabilities } from '@shared/knowledgeHealth'

/** Coordinates contain no quotation/body data and never imply supported original navigation. */
export function nativeLocation(location: SourceLocation | null, revealIdentifiers = true): string | null {
  if (!location || location.precision === 'unknown' || location.kind === 'source') return null
  switch (location.kind) {
    case 'page':
      return `page ${location.page}${location.pageEnd ? `–${location.pageEnd}` : ''}`
    case 'sheet':
      return `${location.sheetName} · ${location.region}`
    case 'media':
      return `${location.startMs}–${location.endMs} ms`
    case 'slide':
      return `slide ${location.slide}`
    case 'code':
      return `line ${location.lineStart}–${location.lineEnd}`
    case 'text':
      return `char ${location.start}–${location.end}`
    case 'block':
      return revealIdentifiers ? `block ${location.blockId} · ${location.start}–${location.end}` : `${location.start}–${location.end}`
    case 'field':
      return revealIdentifiers ? `${location.fieldPath.join('.')} · ${location.start}–${location.end}` : `${location.start}–${location.end}`
    case 'message':
      return revealIdentifiers ? `message ${location.messageId}` : null
    case 'native':
      return revealIdentifiers ? `record ${location.recordId}${location.blockId ? ` · ${location.blockId}` : ''}` : null
  }
}
const flags = ['expected', 'represented', 'lexicalIndexed', 'vectorIndexed', 'unknown', 'unavailable', 'explicitlyExcluded'] as const
type Flag = (typeof flags)[number]
export type NativeRiskUnit = {
  key: string
  span: SourceSpanRef
  spans: SourceSpanRef[]
  flags: Flag[]
  issues: HealthIssue[]
  checkCompleteness: 'unknown'
}
const reliable = (location: SourceLocation) =>
  location.kind !== 'source' &&
  (location.precision === 'exact' || location.precision === 'unit') &&
  location.validationStatus === 'verified'
/** Native object identity ignores sub-fragment rectangles, never snapshot/revision/view identity. */
function coordinateKey(l: SourceLocation): unknown[] {
  switch (l.kind) {
    case 'page':
      return [l.kind, l.page, l.pageEnd ?? l.page]
    case 'slide':
      return [l.kind, l.slide]
    case 'sheet':
      return [l.kind, l.sheetId, l.rowStart, l.rowEnd, l.columnStart, l.columnEnd]
    case 'media':
      return [l.kind, l.startMs, l.endMs, l.segmentId ?? null]
    case 'code':
      return [l.kind, l.fileIdentity, l.lineStart, l.lineEnd, l.byteStart, l.byteEnd]
    case 'text':
      return [l.kind, l.unitId ?? null, l.start, l.end]
    case 'block':
      return [l.kind, l.blockId, l.start, l.end]
    case 'field':
      return [l.kind, l.fieldPath, l.start, l.end]
    case 'message':
      return [l.kind, l.threadId ?? null, l.messageId]
    case 'native':
      return [l.kind, l.recordId, l.blockId ?? null]
    case 'source':
      return [l.kind]
  }
}
const contains = (start: number, end: number, from: number, to: number) => start <= from && end >= to
/** Only a whole issue location contained in a declared unit can be attributed to that unit. */
function containsLocation(unit: SourceLocation, issue: SourceLocation): boolean {
  switch (unit.kind) {
    case 'page':
      return issue.kind === 'page' && contains(unit.page, unit.pageEnd ?? unit.page, issue.page, issue.pageEnd ?? issue.page)
    case 'slide':
      return issue.kind === 'slide' && unit.slide === issue.slide
    case 'sheet':
      return (
        issue.kind === 'sheet' &&
        unit.sheetId === issue.sheetId &&
        contains(unit.rowStart, unit.rowEnd, issue.rowStart, issue.rowEnd) &&
        contains(unit.columnStart, unit.columnEnd, issue.columnStart, issue.columnEnd)
      )
    case 'media':
      return (
        issue.kind === 'media' &&
        (!unit.segmentId || unit.segmentId === issue.segmentId) &&
        contains(unit.startMs, unit.endMs, issue.startMs, issue.endMs)
      )
    case 'code':
      return (
        issue.kind === 'code' &&
        unit.fileIdentity === issue.fileIdentity &&
        contains(unit.lineStart, unit.lineEnd, issue.lineStart, issue.lineEnd) &&
        contains(unit.byteStart, unit.byteEnd, issue.byteStart, issue.byteEnd)
      )
    case 'text':
      return (
        issue.kind === 'text' && (!unit.unitId || unit.unitId === issue.unitId) && contains(unit.start, unit.end, issue.start, issue.end)
      )
    case 'block':
      return issue.kind === 'block' && unit.blockId === issue.blockId && contains(unit.start, unit.end, issue.start, issue.end)
    case 'field':
      return (
        issue.kind === 'field' &&
        JSON.stringify(unit.fieldPath) === JSON.stringify(issue.fieldPath) &&
        contains(unit.start, unit.end, issue.start, issue.end)
      )
    case 'message':
      return issue.kind === 'message' && unit.messageId === issue.messageId && unit.threadId === issue.threadId
    case 'native':
      return issue.kind === 'native' && unit.recordId === issue.recordId && unit.blockId === issue.blockId
    case 'source':
      return false
  }
}
export function projectNativeRisk(ref: SourceRef, revisionId: string | null, inventory: CoverageInventory[], issues: HealthIssue[]) {
  const grouped = new Map<string, NativeRiskUnit>()
  let rejectedSpans = 0
  for (const item of inventory)
    for (const flag of flags) {
      const spans = flag === 'expected' ? (item.expected.state === 'known' ? item.expected.value : []) : item[flag].spans
      for (const span of spans) {
        if (
          !SourceSpanRefSchema.safeParse(span).success ||
          !sameSource(span.rootRef, ref) ||
          span.revisionId !== revisionId ||
          !reliable(span.location)
        ) {
          rejectedSpans++
          continue
        }
        const key = JSON.stringify([span.rootRef, span.sourceSnapshotHash, span.revisionId, span.view, coordinateKey(span.location)])
        let unit = grouped.get(key)
        if (!unit) {
          unit = { key, span, spans: [], flags: [], issues: [], checkCompleteness: 'unknown' }
          grouped.set(key, unit)
        }
        if (!unit.flags.includes(flag)) unit.flags.push(flag)
        if (!unit.spans.some((s) => s.unitId === span.unitId && JSON.stringify(s.location) === JSON.stringify(span.location)))
          unit.spans.push(span)
      }
    }
  const units = [...grouped.values()]
  const unlocated: HealthIssue[] = []
  for (const issue of issues) {
    const location = issue.location
    const matches =
      location &&
      SourceLocationSchema.safeParse(location).success &&
      reliable(location) &&
      sameSource(issue.ref, ref) &&
      location.revisionId === revisionId &&
      (!issue.locationAvailability || issue.locationAvailability.state === 'known')
        ? units.filter((unit) => containsLocation(unit.span.location, location))
        : []
    // HealthIssue has no view/snapshot attestation. An ambiguous cross-representation match stays unlocated.
    if (!matches.length || new Set(matches.map((unit) => `${unit.span.sourceSnapshotHash}:${unit.span.view}`)).size > 1)
      unlocated.push(issue)
    else for (const unit of matches) unit.issues.push(issue)
  }
  return { units, unlocated, rejectedSpans }
}
export function capabilityStatus(capability: SourceCapabilities[keyof SourceCapabilities]) {
  return isCapabilityUnknown(capability)
    ? 'capUnknown'
    : capability.status === 'supported'
      ? 'capSupported'
      : capability.status === 'partial'
        ? 'capPartial'
        : 'capUnavailable'
}
export function capabilitySummary(capabilities: SourceCapabilities) {
  const labels = {
    supported: 'capParseable',
    partial: 'capPartial',
    preview_only: 'capPreviewOnly',
    unprocessable: 'capUnavailable',
    unknown: 'capUnknown'
  } as const
  return labels[classifySourceCapabilities(capabilities)]
}
