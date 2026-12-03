import type { KnowledgeHit } from './retrieve'
import type { SearchHit } from '@shared/types'
import type { SourceRef } from '@shared/ragCore'
import { assertOwnedReadSession, type RequestReadSession } from './requestReadSession'
import {
  readEvidenceText,
  sliceEvidenceText,
  type EvidenceCandidateView,
  type EvidenceTextUnit,
  type EvidenceTextView
} from './evidenceReader'
import { decodeSourceText } from '@shared/sourceText'
import { continuedRecordRows, namedRecordRows } from './recordAnswer'
import { textRecordHeadings } from '../../lib/textRecordHeadings'
import { estimateTokens } from '../../lib/sourceContext'
import { neutralizeExternalData } from '@shared/ui/sanitize'
import { renderEvidenceWitness } from './evidenceWitness'
import {
  nativeCellRefKey,
  renderNativeCellEvidence,
  renderStoredCellEvidence,
  type StoredCellQuestionKind
} from '../../lib/nativeCellFields'
import { exactNormalizedLexicalMatch, normalizeLexical, type ExactFacet } from '../../lib/lexical'

export function compactEvidenceHeader(hit: SearchHit): string {
  return (
    `${hit.parentType}《${hit.title}》 (${hit.parentType}Id=${hit.parentId})` +
    (hit.evidence ? `; selectedVersion=${hit.evidence.versionId}; binding=${hit.evidence.bindingKind}` : '') +
    (hit.status ? `; status=${hit.status}` : '') +
    (hit.origin ? `; origin=${hit.origin}` : '') +
    (hit.heading ? `\n${hit.heading}` : '')
  )
}
/** Structured fields are readable data. Document field paths address the
 * original package and belong in an explicit field read or native navigation. */
export function modelNativeRefs(hit: SearchHit, includeDocumentFieldPaths = false) {
  const refs = hit.evidence?.nativeRefs ?? []
  if (includeDocumentFieldPaths || (hit.sourceFormatFamily !== 'document' && hit.sourceFormatFamily !== 'presentation')) return refs
  return refs.filter(({ location }) => location.kind !== 'field')
}

/** Keep retrieval ranks and citation IDs intact. For display alone, order consecutive
 * excerpts of one verified text snapshot by their position in the original. */
export function excerptsInSourceOrder(items: readonly { hit: SearchHit; n: number }[]) {
  const ordered: (typeof items)[number][] = []
  const run: { item: (typeof items)[number]; start: number }[] = []
  let group = ''
  function flush() {
    for (const entry of run.sort((a, b) => a.start - b.start)) ordered.push(entry.item)
    run.length = 0
  }
  for (const item of items) {
    const { hit } = item
    const evidence = hit.evidence
    const ranges = evidence?.nativeRefs.filter(({ location }) => location.kind === 'text' && !location.unitId)
    const span = ranges?.length === 1 ? ranges[0] : undefined
    const loc = span?.location
    if (
      hit.parentType !== 'source' ||
      (hit.sourceFormatFamily !== 'text' && hit.sourceFormatFamily !== 'document') ||
      !evidence ||
      evidence.fieldSelection ||
      !span ||
      span.revisionId !== evidence.versionId ||
      span.rootRef.entityType !== 'source' ||
      span.rootRef.entityId !== hit.parentId ||
      loc?.kind !== 'text' ||
      loc.precision !== 'exact' ||
      loc.validationStatus !== 'verified' ||
      loc.end <= loc.start
    ) {
      flush()
      ordered.push(item)
      continue
    }
    const current = JSON.stringify([
      span.rootRef.vaultId,
      hit.parentId,
      evidence.requestId,
      evidence.versionId,
      span.sourceSnapshotHash,
      span.view,
      evidence.textView
    ])
    if (current !== group) flush()
    group = current
    run.push({ item, start: loc.start })
  }
  flush()
  return ordered
}

function exactRecordSpan(hit: SearchHit, nativeRefs = modelNativeRefs(hit)) {
  const textSpans = nativeRefs.filter((ref) => ref.location.kind === 'text')
  const span = textSpans.length === 1 ? textSpans[0] : undefined
  const exact =
    hit.parentType === 'source' &&
    !hit.evidence?.fieldSelection &&
    (hit.sourceFormatFamily === 'text' || hit.sourceFormatFamily === 'document') &&
    span?.location.kind === 'text' &&
    !span.location.unitId &&
    span.location.precision === 'exact' &&
    span.location.validationStatus === 'verified' &&
    span.location.end > span.location.start &&
    span?.rootRef.entityType === 'source' &&
    span.rootRef.entityId === hit.parentId &&
    span.revisionId === hit.evidence?.versionId &&
    nativeRefs.every(
      (ref) =>
        ref.revisionId === span.revisionId &&
        ref.sourceSnapshotHash === span.sourceSnapshotHash &&
        ref.rootRef.vaultId === span.rootRef.vaultId &&
        ref.rootRef.entityType === span.rootRef.entityType &&
        ref.rootRef.entityId === span.rootRef.entityId
    )
  return exact && span.location.kind === 'text' ? { ...span, location: span.location } : null
}

export function verifiedRecordHeadings(hit: SearchHit, nativeRefs = modelNativeRefs(hit)) {
  return hit.text.includes('\t') && exactRecordSpan(hit, nativeRefs) ? textRecordHeadings(hit.text) : []
}

type RecordOriginal = { snapshotHash: string; characters: readonly string[] }

/** A short whitespace gap in the parser's coordinates is not proof of continuity.
 * Look at the local original only to verify boundaries between delivered passages. */
export async function captureRecordOriginal(reader: RequestReadSession, sourceId: string): Promise<RecordOriginal | null> {
  assertOwnedReadSession(reader)
  const binding = reader.bindings.find((b) => b.rootRef.entityType === 'source' && b.rootRef.entityId === sourceId)
  if (binding?.kind !== 'durable_manifest') return null
  const selected = reader.readRoot(binding.rootRef)
  if (
    selected.kind !== 'durable_manifest' ||
    !selected.revision.sourceIR ||
    !['text', 'document'].includes(selected.revision.sourceIR.formatFamily)
  )
    return null
  const snapshotHash = selected.revision.sourceIR.snapshotHash
  const asset = reader.connection.prepare('SELECT size,ext FROM assets WHERE id=?').get(snapshotHash) as
    { size: number; ext: string } | undefined
  const limit = 1024 * 1024
  if (!asset || asset.size > limit || asset.ext.toLowerCase() !== 'txt') return null
  try {
    const { captureOriginal, captureOriginalAssetBytes } = await import('../knowledgeHealth/sourceInput')
    const original = await captureOriginal(reader, binding.rootRef, reader.signal)
    if (original.proof.snapshotHash !== snapshotHash) return null
    const { bytes } = await captureOriginalAssetBytes(reader, original.proof, reader.signal, limit)
    return { snapshotHash, characters: [...decodeSourceText(bytes, { allowUtf16: true }).text] }
  } catch {
    return null
  } finally {
    reader.signal?.throwIfAborted()
    reader.assertCurrent()
  }
}

export function verifiedNamedRecordRows(
  question: string,
  items: readonly { n: number; hit: SearchHit }[],
  original: RecordOriginal | null
) {
  const passages = items.flatMap(({ n, hit }) => {
    const span = exactRecordSpan(hit)
    return span ? [{ n, hit, span, rows: namedRecordRows(question, hit.text, textRecordHeadings(hit.text), n) }] : []
  })
  const rows = passages.flatMap((p) => p.rows)
  if (!original) return rows
  const ordered = passages
    .filter(
      ({ hit, span }) =>
        (hit.sourceFormatFamily === 'text' || hit.sourceFormatFamily === 'document') &&
        hit.evidence?.bindingKind === 'durable_manifest' &&
        span.sourceSnapshotHash === original.snapshotHash &&
        (hit.evidence.textView ?? 'plain_text') === 'plain_text'
    )
    .sort((a, b) => a.span.location.start - b.span.location.start)
  const chars = original.characters
  for (let i = 1; i < ordered.length; i++) {
    const left = ordered[i - 1],
      right = ordered[i],
      a = left.span,
      b = right.span
    if (
      left.rows.length ||
      right.rows.length ||
      a.rootRef.vaultId !== b.rootRef.vaultId ||
      a.rootRef.entityId !== b.rootRef.entityId ||
      a.revisionId !== b.revisionId ||
      a.view !== b.view ||
      left.hit.evidence!.requestId !== right.hit.evidence!.requestId
    )
      continue
    const gap = b.location.start - a.location.end
    if (
      gap < 1 ||
      gap > 128 ||
      b.location.end > chars.length ||
      !/^[ \t\r\n]*[\r\n][ \t\r\n]*$/u.test(chars.slice(a.location.end, b.location.start).join(''))
    )
      continue
    if (
      (a.location.start > 0 && !/[\r\n]/u.test(chars[a.location.start - 1])) ||
      (b.location.end < chars.length && !/[\r\n]/u.test(chars[b.location.end])) ||
      chars.slice(a.location.start, a.location.end).join('') !== left.hit.text ||
      chars.slice(b.location.start, b.location.end).join('') !== right.hit.text
    )
      continue
    rows.push(...continuedRecordRows(question, { n: left.n, text: left.hit.text }, { n: right.n, text: right.hit.text }))
  }
  return rows
}

export function compactEvidenceMember(
  hit: SearchHit,
  n: number | null,
  zh: boolean,
  includeDocumentFieldPaths = false,
  wireBody = hit.text
): string {
  const page = /^page=(\d+)$/.exec(hit.locator ?? '')?.[1]
  const location = page
    ? `${zh ? '第 ' : 'p.'}${page}${hit.pageEnd && hit.pageEnd > Number(page) ? '–' + hit.pageEnd : ''}${zh ? ' 页' : ''}`
    : hit.locator
  const nativeRefs = modelNativeRefs(hit, includeDocumentFieldPaths),
    spans = nativeRefs.length,
    label = [n === null ? '' : `[${n}]`, location].filter(Boolean).join(' '),
    // These are the source unit's native coordinates, including for a partial read.
    // A local unit offset or an uncertain location cannot order excerpts in the file.
    textRanges =
      hit.sourceFormatFamily === 'text' || hit.sourceFormatFamily === 'document'
        ? nativeRefs.flatMap(({ location }) =>
            location.kind === 'text' &&
            !location.unitId &&
            location.precision === 'exact' &&
            location.validationStatus === 'verified' &&
            location.end > location.start
              ? [`[${location.start},${location.end})`]
              : []
          )
        : [],
    header = [
      label,
      spans > 1 ? `nativeSpans=${spans}` : '',
      textRanges.length ? `unitSourceChars=${[...new Set(textRanges)].join(',')}` : ''
    ]
      .filter(Boolean)
      .join('; '),
    fields = nativeRefs.filter((span) => span.location.kind === 'field').map(({ unitId, location }) => ({ unitId, location })),
    coordinates = fields.length
      ? [
          zh
            ? '所选原生字段坐标（仅元数据，不代表原文、推断关系或整份原件覆盖）：'
            : 'Selected native field coordinates (metadata only; not source text, inferred relationships or whole-source coverage):',
          // Preserve the exact selected coordinates, including duplicate paths
          // and unverified bounds. Escape markers and line separators before
          // the outer transport sanitizer can rewrite any source key.
          'selectedNativeFieldCoordinates=' +
            JSON.stringify(fields)
              .replace(/</g, '\\u003c')
              .replace(/>/g, '\\u003e')
              .replace(/\u2028/g, '\\u2028')
              .replace(/\u2029/g, '\\u2029')
        ].join('\n')
      : ''
  const sameText =
    wireBody === hit.text ||
    (hit.text.includes('\t') && wireBody.includes('\n' + neutralizeExternalData(hit.text) + '\n</jiwei-evidence id="'))
  const headings = sameText ? verifiedRecordHeadings(hit, nativeRefs) : []
  const index = headings.length ? 'recordHeadings=' + JSON.stringify(headings).replace(/</g, '\\u003c').replace(/>/g, '\\u003e') : ''
  return [header, coordinates, index, wireBody].filter(Boolean).join('\n')
}

const MAX_TABLE_MATCH_TEXT_CHARS = 512

/** Pair each exact match in a supplied, verified row with its existing citation.
 * Repeat short excerpts here so their values can be read beside the citation. */
export function matchingTableCitations(
  supplied: readonly { hit: SearchHit; n: number }[],
  terms: readonly Pick<ExactFacet, 'original' | 'normalized'>[]
) {
  const matches = new Map<number, { citation: string; sheet: string; row: number; matches: string[]; text?: string }>()
  if (!terms.length) return []
  for (const { hit, n } of supplied) {
    const evidence = hit.evidence
    if (!evidence || evidence.fieldSelection || matches.has(n)) continue
    const location = evidence.nativeRefs[0]?.location
    if (location?.kind !== 'sheet') continue
    const row = location.rowStart
    if (
      !evidence.nativeRefs.every(
        ({ location: ref }) =>
          ref.kind === 'sheet' &&
          ref.sheetId === location.sheetId &&
          ref.rowStart === row &&
          ref.rowEnd === row &&
          ref.validationStatus === 'verified' &&
          (ref.precision === 'exact' || ref.precision === 'unit')
      )
    )
      continue
    const body = normalizeLexical(hit.text)
    const matched = terms.filter(({ normalized }) => exactNormalizedLexicalMatch(body, normalized)).map(({ original }) => original)
    if (!matched.length) continue
    matches.set(n, {
      citation: `[${n}]`,
      sheet: location.sheetName,
      row,
      matches: matched,
      ...(hit.text.length <= MAX_TABLE_MATCH_TEXT_CHARS ? { text: hit.text } : {})
    })
    if (matches.size > 8) return []
  }
  return [...matches.values()]
}

/** Include the same escaped wire witness as compact chat/tool evidence. This
 * remains a selection estimate; the complete ContextPlan still admits sends. */
export function selectedContextCost(hits: readonly SearchHit[], zh = false): number {
  let previous = ''
  return hits.reduce((total, hit) => {
    const group = JSON.stringify([hit.parentType, hit.parentId, hit.evidence?.versionId, hit.heading])
    const header = previous === group ? '' : compactEvidenceHeader(hit) + '\n'
    previous = group
    // Reserve identity/hash/number widths without registering or sending a
    // sizing placeholder. Every actual UUID/hash has the same fixed width.
    const n = Number.MAX_SAFE_INTEGER,
      witness = renderEvidenceWitness('0'.repeat(36), n, '0'.repeat(64), neutralizeExternalData(hit.text))
    return total + estimateTokens(neutralizeExternalData(header + compactEvidenceMember(hit, n, zh, false, witness) + '\n\n'))
  }, 0)
}

/** The request's immutable membership is the only body/roster selection. */
export function contextView(reader: RequestReadSession, type: 'source' | 'note', id: string): EvidenceTextView | null {
  assertOwnedReadSession(reader)
  const root: SourceRef = { vaultId: reader.vaultId, entityType: type, entityId: id }
  if (!reader.bindings.some((binding) => binding.rootRef.entityType === type && binding.rootRef.entityId === id)) return null
  return readEvidenceText(reader, root)
}
export function contextRootInDomain(reader: RequestReadSession, type: 'source' | 'note', id: string): boolean {
  assertOwnedReadSession(reader)
  return reader.domainRoots.some((root) => root.entityType === type && root.entityId === id)
}
export function selectedContextHit(
  reader: RequestReadSession,
  view: EvidenceCandidateView,
  unit: EvidenceTextUnit,
  maxChars?: number
): KnowledgeHit {
  assertOwnedReadSession(reader)
  return contextHit(reader, view, unit, maxChars)
}
export function selectedContextRangeHit(
  reader: RequestReadSession,
  view: EvidenceTextView,
  unit: EvidenceTextUnit,
  start: number,
  end: number
): KnowledgeHit {
  assertOwnedReadSession(reader)
  return contextRangeHit(reader, view, unit, start, end)
}
function contextRangeHit(reader: RequestReadSession, view: EvidenceTextView, unit: EvidenceTextUnit, start: number, end: number) {
  if (!Number.isSafeInteger(end) || end <= start || end > (unit.text?.length ?? 0)) throw new Error('INVALID_READ_RANGE')
  return contextHit(reader, view, unit, end - start, start)
}
/** The complete synchronous range selection has one disclosure boundary. No
 * consumer callback or await can use a partial result between these proofs. */
export function selectedContextRangeHits(
  reader: RequestReadSession,
  view: EvidenceTextView,
  parts: readonly { unit: EvidenceTextUnit; start: number; end: number }[]
): KnowledgeHit[] {
  assertOwnedReadSession(reader)
  const hits = parts.map((part) => contextRangeHit(reader, view, part.unit, part.start, part.end))
  assertOwnedReadSession(reader)
  return hits
}
/** A structured read can contain whole non-textual native cells. Keep their
 * explicit field view atomic and budget it independently of an empty body. */
export function selectedContextReadHits(
  reader: RequestReadSession,
  view: EvidenceTextView,
  parts: readonly { unit: EvidenceTextUnit; text: string | null; start: number; end: number }[],
  maxChars = 12000
): {
  hits: KnowledgeHit[]
  omittedNativeFields: number
  notDeliveredUnits: number
  continuation: { partIndex: number; consumedChars: number } | null
} {
  assertOwnedReadSession(reader)
  const hits: KnowledgeHit[] = []
  const wholeFields = (part: (typeof parts)[number]) =>
    part.unit.projectionRole !== 'navigation' &&
    part.text !== null &&
    part.start === 0 &&
    part.end === part.unit.text?.length &&
    !!part.unit.nativeCellFields?.length
  let remaining = maxChars,
    continuation: { partIndex: number; consumedChars: number } | null = null
  for (const [partIndex, part] of parts.entries()) {
    const native = wholeFields(part)
    if (part.text === null || (!part.text && !native)) continue
    if (native) {
      const hit = contextHit(reader, view, part.unit)
      if (hit.text.length > remaining) {
        continuation = { partIndex, consumedChars: 0 }
        break
      }
      remaining -= hit.text.length
      hits.push(hit)
      continue
    }
    if (remaining <= 0) {
      continuation = { partIndex, consumedChars: 0 }
      break
    }
    const range = sliceEvidenceText(part.unit.text!, part.start, Math.min(remaining, part.end - part.start))
    // A one-character budget cannot split or silently overrun a surrogate pair.
    if (range.end - part.start > remaining) {
      continuation = { partIndex, consumedChars: 0 }
      break
    }
    const hit = contextRangeHit(reader, view, part.unit, part.start, range.end)
    remaining -= hit.text.length
    hits.push(hit)
    if (range.end < part.end) {
      continuation = { partIndex, consumedChars: range.end - part.start }
      break
    }
  }
  const pending = continuation ? parts.slice(continuation.partIndex) : [],
    omittedNativeFields = pending.filter(wholeFields).length,
    notDeliveredUnits = new Set(pending.map((part) => part.unit.identity.id)).size
  assertOwnedReadSession(reader)
  return { hits, omittedNativeFields, notDeliveredUnits, continuation }
}
/** No await or caller callback runs between these proofs. Recheck the live
 * owner before disclosure without replanning the corpus for every text unit. */
export function selectedContextHits(reader: RequestReadSession, view: EvidenceTextView): KnowledgeHit[] {
  assertOwnedReadSession(reader)
  const hits = view.units
    .filter((unit) => unit.projectionRole !== 'navigation' && (unit.text?.trim() || unit.nativeCellFields?.length))
    .map((unit) => contextHit(reader, view, unit))
  assertOwnedReadSession(reader)
  return hits
}
const cellAddress = String.raw`\$?[a-z]{1,3}\$?[1-9]\d{0,6}`
const englishCellReference = String.raw`(?<sheet>'(?:[^']|'')+'|[\p{L}\p{N}_.-]+)!(?<address>${cellAddress})`
const storedValueZh = new RegExp(
  String.raw`^(?<sheet>[^!?;\r\n]{1,256}?)\s*工作表\s*(?:中(?:的)?|的)?\s*(?<address>${cellAddress})\s*(?:单元格|格)\s*(?:中)?(?:所)?(?:保存|存储)的\s*(?:原件|原始)?(?:数值|值)\s*是(?:什么|多少)$`,
  'iu'
)
const storedValueEn = new RegExp(
  String.raw`^what (?:value is stored in|is the (?:stored|raw|cached) (?:value|number) (?:in|of)) ${englishCellReference}$`,
  'iu'
)
const storedFormulaEn = new RegExp(String.raw`^what formula and cached value are stored in ${englishCellReference}$`, 'iu')
const supportedCellQualifier =
  /^(?:(?:请)?只(?:报告|给出|给|返回)(?:原件|原始|该|保存的)?(?:数值|值)(?:和引用|并引用原件)?|(?:请)?(?:不要|不)(?:执行公式|重新计算|重算)|cite (?:the (?:source|cell)|it)|do not (?:recalculate|calculate|evaluate(?: the formula)?))$/iu

/** Use exact cell facts for a single addressed field in a complete, explicit
 * question. Other questions retain the ordinary scope and context assembly. */
export function focusedTableCell(reader: RequestReadSession, view: EvidenceTextView, question: string) {
  if (view.binding.kind !== 'durable_manifest') return null
  const [ask, ...qualifiers] = question.normalize('NFKC').split('?')
  if (
    qualifiers.length !== 1 ||
    qualifiers[0].split(/[,.。]/u).some((clause) => clause.trim() && !supportedCellQualifier.test(clause.trim()))
  )
    return null
  const stored = storedValueZh.exec(ask.trim()) ?? storedValueEn.exec(ask.trim())
  const target = (stored ?? storedFormulaEn.exec(ask.trim()))?.groups
  if (!target) return null
  const name = target.sheet
    .trim()
    .replace(/^'(.*)'$/u, '$1')
    .replaceAll("''", "'")
    .toLowerCase()
  const address = target.address.replaceAll('$', '').toUpperCase()
  const kind: StoredCellQuestionKind = stored ? 'stored_value' : 'formula_and_cache'
  const matches = new Map<string, { hit: KnowledgeHit; unit: EvidenceTextUnit }>()
  for (const unit of view.units) {
    if (unit.identity.kind !== 'semantic_unit' || unit.text === null || unit.projectionRole === 'navigation') continue
    for (const item of unit.nativeCellFields ?? []) {
      const location = item.nativeRef.location
      if (location.kind !== 'sheet' || location.sheetName.toLowerCase() !== name || location.region !== address) continue
      const key = nativeCellRefKey(item.nativeRef)
      if (matches.has(key)) continue
      const evidence = renderStoredCellEvidence(item, kind)
      if (!evidence) return null
      const hit = contextHit(reader, view, unit)
      matches.set(key, {
        unit,
        hit: {
          ...hit,
          locator: evidence.location.sheetName + '!' + evidence.location.region,
          text: evidence.text,
          evidence: { ...hit.evidence!, nativeRefs: [item.nativeRef], fieldSelection: evidence.selection }
        }
      })
    }
  }
  assertOwnedReadSession(reader)
  if (matches.size !== 1) return null
  return { ...matches.values().next().value!, kind }
}

function contextHit(
  reader: RequestReadSession,
  view: EvidenceCandidateView,
  unit: EvidenceTextUnit,
  maxChars?: number,
  start = 0
): KnowledgeHit {
  if (unit.text === null) throw new Error('SELECTED_TEXT_UNAVAILABLE')
  const native =
    unit.projectionRole !== 'navigation' &&
    start === 0 &&
    (maxChars === undefined || maxChars >= unit.text.length) &&
    unit.nativeCellFields?.length
      ? unit.nativeCellFields
      : null
  const range = sliceEvidenceText(unit.text, start, maxChars ?? Math.max(1, unit.text.length))
  const nativeEvidence = native ? renderNativeCellEvidence(unit.text, native) : null
  return {
    parentType: view.rootRef.entityType as 'source' | 'note',
    parentId: view.rootRef.entityId,
    ...(unit.sourceFormatFamily ? { sourceFormatFamily: unit.sourceFormatFamily } : {}),
    ownerId: unit.nativeId ?? '',
    title: view.title,
    // Field atoms are kept whole. ContextPlan admits or omits the complete
    // representation; maxChars cannot turn a formula prefix into evidence.
    text: nativeEvidence?.text ?? range.text,
    heading: unit.heading,
    locator: typeof unit.locator.value === 'string' ? unit.locator.value : null,
    ...(typeof unit.locator.pageEnd === 'number' ? { pageEnd: unit.locator.pageEnd } : {}),
    evidence: {
      bindingKind: view.binding.kind,
      requestId: reader.requestId,
      versionId: view.binding.kind === 'durable_manifest' ? view.binding.revisionId : view.binding.snapshotId,
      unitKind: unit.identity.kind,
      unitId: unit.identity.id,
      ...(unit.textView && unit.textView !== 'plain_text' ? { textView: unit.textView } : {}),
      nativeRefs: unit.nativeRefs,
      ...(nativeEvidence ? { fieldSelection: nativeEvidence.selection } : { textRange: { start, end: range.end } })
    },
    score: 1,
    learnedAt: null,
    updatedAt: null,
    status: null,
    origin: null,
    via: 'context'
  }
}
/** This describes available selected text, never original-document completeness. */
export function selectedTextReady(view: EvidenceTextView): boolean {
  return (
    view.units.length > 0 &&
    view.units.every((unit) => unit.text !== null) &&
    (view.coverage.kind === 'transient_snapshot'
      ? !view.coverage.native.pending
      : !view.coverage.inventory.unavailable.spans.length && !view.coverage.inventory.unknown.spans.length)
  )
}
/** Equality must never collapse separate semantic units with empty native IDs. */
export function sameSelectedEvidence(a: SearchHit, b: SearchHit): boolean {
  if (a.parentType !== b.parentType || a.parentId !== b.parentId) return false
  if (!a.evidence || !b.evidence) return false
  return (
    a.evidence.bindingKind === b.evidence.bindingKind &&
    a.evidence.versionId === b.evidence.versionId &&
    a.evidence.unitKind === b.evidence.unitKind &&
    a.evidence.unitId === b.evidence.unitId &&
    (a.evidence.textView ?? 'plain_text') === (b.evidence.textView ?? 'plain_text') &&
    JSON.stringify(a.evidence.fieldSelection) === JSON.stringify(b.evidence.fieldSelection) &&
    (a.evidence.textRange?.start ?? 0) === (b.evidence.textRange?.start ?? 0) &&
    (a.evidence.textRange?.end ?? a.text.length) === (b.evidence.textRange?.end ?? b.text.length) &&
    a.text === b.text
  )
}
export function matchesNative(unit: EvidenceTextUnit, id: string): boolean {
  return (
    unit.nativeId === id ||
    unit.nativeRefs.some((span) => {
      const location = span.location
      return (
        ('segmentId' in location && location.segmentId === id) ||
        ('blockId' in location && location.blockId === id) ||
        (location.kind === 'native' && location.recordId === id)
      )
    })
  )
}
