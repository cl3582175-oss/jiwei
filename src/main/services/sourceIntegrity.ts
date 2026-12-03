import type { SearchHit } from '@shared/types'
import type { EvidenceTextView } from './ai/evidenceReader'
import { readEvidenceText } from './ai/evidenceReader'
import type { RootReadBinding, RequestReadSession } from './ai/requestReadSession'

export interface SourceIntegrity {
  root: { type: string; id: string }
  versionId: string | null
  scope: 'selected_input'
  state: 'full' | 'partial' | 'unread' | 'unknown'
  textComplete: boolean
  knownContentComplete: boolean
  unit: 'text_unit'
  availableTextUnits: number | null
  readTextUnits: number
  partiallyReadTextUnits: number
  expectedNativeSpans: number | null
  nativeUnit: string | null
  reasonCodes: string[]
}
export function unreadSourceIntegrity(binding: RootReadBinding): SourceIntegrity {
  return {
    root: { type: binding.rootRef.entityType, id: binding.rootRef.entityId },
    versionId: binding.kind === 'durable_manifest' ? binding.revisionId : binding.snapshotId,
    scope: 'selected_input',
    state: 'unread',
    textComplete: false,
    knownContentComplete: false,
    unit: 'text_unit',
    availableTextUnits: null,
    readTextUnits: 0,
    partiallyReadTextUnits: 0,
    expectedNativeSpans: null,
    nativeUnit: null,
    reasonCodes: ['SELECTED_INPUT_NOT_READ']
  }
}

/** Per-request cache of the owner's immutable selected views. Only supplied
 * roots are hydrated; other authorized members stay explicitly unread. Never
 * reuse a cached view without the actual owner's live lifetime/policy check. */
export function createSourceIntegrityTracker(session: RequestReadSession) {
  const views = new Map<string, EvidenceTextView>()
  return (hits: readonly SearchHit[]): SourceIntegrity[] => {
    session.assertCurrent()
    const supplied = new Set(hits.map((hit) => JSON.stringify([hit.parentType, hit.parentId])))
    const states = session.bindings.map((binding) => {
      const key = JSON.stringify([binding.rootRef.entityType, binding.rootRef.entityId])
      if (!supplied.has(key)) return unreadSourceIntegrity(binding)
      let view = views.get(key)
      if (!view) {
        view = readEvidenceText(session, binding.rootRef)
        views.set(key, view)
      }
      return sourceIntegrity(view, hits)
    })
    for (const unavailable of session.unavailable)
      states.push({
        root: { type: unavailable.rootRef.entityType, id: unavailable.rootRef.entityId },
        versionId: null,
        scope: 'selected_input',
        state: 'unknown',
        textComplete: false,
        knownContentComplete: false,
        unit: 'text_unit',
        availableTextUnits: null,
        readTextUnits: 0,
        partiallyReadTextUnits: 0,
        expectedNativeSpans: null,
        nativeUnit: null,
        reasonCodes: [unavailable.reasonCode]
      })
    session.assertCurrent()
    return states
  }
}

/** Original inventory facts are shared by read feedback and answer coverage.
 * Having read every extracted text unit cannot prove omitted/visual content. */
export function originalContentCoverage(view: EvidenceTextView) {
  const reasonCodes: string[] = []
  if (view.excludedUnitCount) reasonCodes.push('CONTENT_OUTSIDE_SELECTED_SCOPE')
  const visualUnread = view.units.some((unit) => ['figure', 'image', 'chart', 'formula'].includes(unit.kind ?? ''))
  if (visualUnread) reasonCodes.push('VISUAL_CONTENT_UNREAD')
  let expectedNativeSpans: number | null = null,
    nativeUnit: string | null = null,
    knownInventory = false
  if (view.coverage.kind === 'durable_manifest') {
    const inventory = view.coverage.inventory
    nativeUnit = inventory.unit
    expectedNativeSpans = inventory.expected.state === 'known' ? inventory.expected.value.length : null
    if (expectedNativeSpans === null) reasonCodes.push('ORIGINAL_INVENTORY_UNKNOWN')
    if (expectedNativeSpans === 0) reasonCodes.push('ORIGINAL_INVENTORY_EMPTY')
    if (inventory.unknown.spans.length) reasonCodes.push('ORIGINAL_CONTENT_UNKNOWN')
    if (inventory.unavailable.spans.length) reasonCodes.push('ORIGINAL_CONTENT_UNAVAILABLE')
    if (inventory.explicitlyExcluded.spans.length) reasonCodes.push('ORIGINAL_CONTENT_EXCLUDED')
    const represented = new Set(inventory.represented.spans.map((span) => JSON.stringify(span)))
    const inventoryGap =
      inventory.expected.state === 'known' && inventory.expected.value.some((span) => !represented.has(JSON.stringify(span)))
    if (inventoryGap) reasonCodes.push('ORIGINAL_INVENTORY_GAP')
    knownInventory =
      expectedNativeSpans !== null &&
      expectedNativeSpans > 0 &&
      !inventory.unknown.spans.length &&
      !inventory.unavailable.spans.length &&
      !inventory.explicitlyExcluded.spans.length &&
      !inventoryGap &&
      !visualUnread
  } else {
    reasonCodes.push('ORIGINAL_COVERAGE_UNKNOWN')
    if (view.coverage.native.pending) reasonCodes.push('RECOGNITION_PENDING')
  }
  return { complete: knownInventory && !view.excludedUnitCount, expectedNativeSpans, nativeUnit, reasonCodes }
}

/** Reading admission is owned elsewhere. This only compares supplied evidence
 * with the selected immutable view; parser/index readiness is not full reading.
 * Ranges are the reader's UTF-16 coordinates, never guessed from ordinal order. */
export function sourceIntegrity(view: EvidenceTextView, supplied: readonly SearchHit[]): SourceIntegrity {
  const versionId = view.binding.kind === 'durable_manifest' ? view.binding.revisionId : view.binding.snapshotId
  const hits = supplied.filter(
    (hit) =>
      hit.parentType === view.rootRef.entityType &&
      hit.parentId === view.rootRef.entityId &&
      hit.evidence?.versionId === versionId &&
      hit.evidence.bindingKind === view.binding.kind
  )
  type Range = { start: number; end: number }
  // The same original span and bytes may be projected as a record, a
  // paragraph and a native block. Reading one supplies that original text
  // once, while identical text at a different location remains independent.
  const byLocation = new Map<string, Map<string, Range[]>>()
  let unavailableText = false
  for (const unit of view.units) {
    const body = unit.text
    if (body === null) {
      unavailableText = true
      continue
    }
    if (!body.trim()) continue
    const location = JSON.stringify(unit.nativeRefs.length ? unit.nativeRefs : unit.identity)
    const byText = byLocation.get(location) ?? new Map<string, Range[]>()
    const ranges = byText.get(body) ?? []
    for (const { evidence, text } of hits) {
      if (evidence!.unitId !== unit.identity.id || evidence!.unitKind !== unit.identity.kind) continue
      const range = evidence!.textRange ?? { start: 0, end: body.length }
      if (range.start < 0 || range.end > body.length || range.end < range.start || body.slice(range.start, range.end) !== text) continue
      ranges.push(range)
    }
    byText.set(body, ranges)
    byLocation.set(location, byText)
  }

  let available = 0,
    read = 0,
    partiallyRead = 0
  for (const byText of byLocation.values()) {
    available += byText.size
    for (const [body, ranges] of byText) {
      ranges.sort((a, b) => a.start - b.start || a.end - b.end)
      let end = 0
      for (const range of ranges) {
        if (range.start > end) break
        end = Math.max(end, range.end)
      }
      if (end === body.length) read++
      else if (ranges.some((range) => range.end > range.start)) partiallyRead++
    }
  }
  const reasonCodes: string[] = []
  const textComplete = available > 0 && !unavailableText && read === available
  if (!available) reasonCodes.push('NO_READABLE_TEXT')
  if (unavailableText) reasonCodes.push('SELECTED_TEXT_UNAVAILABLE')
  if (read < available) reasonCodes.push('SELECTED_TEXT_UNREAD')
  const original = originalContentCoverage(view)
  reasonCodes.push(...original.reasonCodes)
  const knownContentComplete = textComplete && original.complete
  return {
    root: { type: view.rootRef.entityType, id: view.rootRef.entityId },
    versionId,
    scope: 'selected_input',
    state: knownContentComplete
      ? 'full'
      : !read && !partiallyRead
        ? 'unread'
        : reasonCodes.some((code) => /UNREAD|UNAVAILABLE|PENDING|EXCLUDED|CONTENT_UNKNOWN/.test(code))
          ? 'partial'
          : 'unknown',
    textComplete,
    knownContentComplete,
    unit: 'text_unit',
    availableTextUnits: available,
    readTextUnits: read,
    partiallyReadTextUnits: partiallyRead,
    expectedNativeSpans: original.expectedNativeSpans,
    nativeUnit: original.nativeUnit,
    reasonCodes
  }
}
