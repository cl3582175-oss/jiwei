import type { SourceRef, SourceSpanRef, CoverageInventory, SourceIR, SemanticUnit, NativeCellFields } from '@shared/ragCore'
import type { Segment, SelectedTextView } from '@shared/types'
import type { CapturedNoteText, NativeSnapshotCoverage } from '../nativeReadSnapshot'
import { knowledgeConnectionIdentity } from '../../db/knowledgeConnection'
import { canRetryRetrievalRead, readRetrievalDataStamp } from '../../db/representationMetadata'
import { withRegisteredKnowledgeRead } from '../knowledgeHealth/vault'
import type { EvidenceChunkRequest, EvidenceChunkReply } from '../../../worker/evidenceChunks'
import { buildRevisionEvidence } from './revisionEvidence'
import { imageAssetId, imagesIn } from '../../lib/noteImageText'
import {
  assertOwnedReadSession,
  type RequestReadSession,
  type RootReadBinding,
  type RequestRootRead,
  type RequestChunkRead
} from './requestReadSession'
import { nativeNoteViewUnit, type NativeNoteViewSelection } from './nativeNoteViews'
import type { SelectedChunkGroup } from './requestReader'
import { preparedLookupManifestReceipt } from './representationStore'

/** Main-only view over an actual selected input. Native snapshots do not acquire
 * fabricated SourceIR/revision/semantic-unit identities through this adapter. */
export interface EvidenceTextUnit {
  identity: { kind: 'native_segment' | 'native_block' | 'native_annotation' | 'semantic_unit'; id: string }
  sourceFormatFamily?: SourceIR['formatFamily']
  textView?: SelectedTextView
  ordinal: number
  text: string | null
  heading: string
  nativeRefs: readonly SourceSpanRef[]
  nativeId: string | null
  locator: Record<string, unknown>
  kind?: SemanticUnit['kind']
  projectionRole?: SemanticUnit['projectionRole']
  parentId?: string | null
  childrenIds?: readonly string[]
  relations?: SemanticUnit['relations']
  fullNativeRefs?: readonly SourceSpanRef[]
  nativeCellFields?: readonly NativeCellFields[]
  cells?: readonly (NonNullable<SourceIR['nodes'][number]['cell']> & {
    nodeId: string
    nativeRefs: readonly SourceSpanRef[]
    header: boolean
    valueReadable: boolean
    metadataReadable?: boolean
  })[]
  fields?: readonly (NonNullable<SourceIR['nodes'][number]['field']> & {
    nodeId: string
    nativeRefs: readonly SourceSpanRef[]
    valueReadable: boolean
  })[]
  codeParts?: readonly { fileIdentity: string; fromLine: number; start: number; end: number }[]
}
export interface EvidenceTextView {
  rootRef: SourceRef
  title: string
  binding: RootReadBinding
  units: readonly EvidenceTextUnit[]
  coverage: { kind: 'durable_manifest'; inventory: CoverageInventory } | { kind: 'transient_snapshot'; native: NativeSnapshotCoverage }
  nativeNote: CapturedNoteText | null
  excludedUnitCount: number
}
export type EvidenceCandidateView = Omit<EvidenceTextView, 'coverage' | 'excludedUnitCount'>
function nativeUnit(segment: Segment): EvidenceTextUnit {
  return {
    identity: { kind: 'native_segment', id: segment.id },
    ordinal: segment.ordinal,
    text: segment.text,
    heading: segment.heading ?? '',
    nativeRefs: [],
    nativeId: segment.id,
    locator: segment.locator
  }
}

export { selectedHeading } from './revisionEvidence'

export function readEvidenceText(session: RequestReadSession, rootRef: SourceRef, selection?: NativeNoteViewSelection): EvidenceTextView {
  assertOwnedReadSession(session)
  const read = session.readRoot(rootRef)
  if (selection) {
    if (read.kind !== 'transient_snapshot' || read.snapshot.kind !== 'note') throw new Error('EVIDENCE_VIEW_UNAVAILABLE')
    const unit = nativeNoteViewUnit(read.snapshot, selection)
    assertOwnedReadSession(session)
    return {
      rootRef: read.binding.rootRef,
      title: read.metadata.title,
      binding: read.binding,
      units: [unit],
      nativeNote: read.snapshot,
      excludedUnitCount: 0,
      coverage: { kind: 'transient_snapshot', native: read.snapshot.coverage }
    }
  }
  return evidenceTextView(session, read)
}
/** An independent view of captured user comments. Never extend original-text
 * spans, quote verification or whole-source completeness with annotation text. */
export function readAnnotationEvidence(session: RequestReadSession, rootRef: SourceRef): EvidenceTextView {
  assertOwnedReadSession(session)
  const read = session.readAnnotations(rootRef)
  const units = read.annotations.map((annotation, ordinal): EvidenceTextUnit => ({
    identity: { kind: 'native_annotation', id: annotation.id },
    ordinal,
    text: annotation.body,
    heading: annotation.motivation === 'questioning' ? 'User annotation question / 用户批注提问' : 'User annotation / 用户批注',
    nativeRefs: [],
    nativeId: annotation.id,
    locator: {
      annotationId: annotation.id,
      motivation: annotation.motivation,
      originalAnchor: 'not_verified',
      value: `annotation=${annotation.id};view=annotation_body`
    }
  }))
  assertOwnedReadSession(session)
  return {
    rootRef: read.binding.rootRef,
    title: read.metadata.title,
    binding: read.binding,
    units,
    nativeNote: null,
    excludedUnitCount: 0,
    coverage: { kind: 'transient_snapshot', native: read.binding.coverage }
  }
}
/** Candidate hydration is a selected subset, not a claim to read the source. */
export function readEvidenceChunks(session: RequestReadSession, rootRef: SourceRef, chunkIds: readonly string[]): EvidenceTextView {
  assertOwnedReadSession(session)
  return evidenceTextView(session, session.readChunks(rootRef, chunkIds))
}

/** Candidate groups share the selected reader's SQLite snapshot. */
export function readEvidenceChunkGroups(session: RequestReadSession, groups: readonly SelectedChunkGroup[]): EvidenceTextView[] {
  assertOwnedReadSession(session)
  return session.readChunkGroups(groups).map((read) => evidenceTextView(session, read))
}

/** The worker returns only the selected units. The request stays bound to
 * its Main-owned authorization, retention and pin until the whole reply passes. */
export async function readEvidenceChunksInWorker(
  session: RequestReadSession,
  groups: readonly SelectedChunkGroup[],
  signal = session.signal,
  retryDeadline?: number
): Promise<EvidenceCandidateView[]> {
  assertOwnedReadSession(session)
  if (!groups.length) return []
  const { durable, connection, vaultId } = session
  const stamp = connection.inTransaction ? null : readRetrievalDataStamp(connection)
  if (!durable || stamp === null) return readEvidenceChunkGroups(session, groups)
  try {
    signal?.throwIfAborted()
    const { runInWorker } = await import('../jobs')
    const assertUnchanged = () => {
      if (readRetrievalDataStamp(connection) !== stamp) throw new Error('KNOWLEDGE_READ_CHANGED')
    }
    const { request, selected } = withRegisteredKnowledgeRead(connection, vaultId, () => {
      const bindings = new Map(
        session.bindings.flatMap((binding) => (binding.kind === 'durable_manifest' ? [[binding.revisionId, binding] as const] : []))
      )
      const context = durable.context
      const inputs = durable.selectChunkGroups(groups)
      const selected = inputs.map(({ revision, metadata, scope }) => {
        const binding = bindings.get(revision.id)
        if (
          !binding ||
          binding.manifestId !== context.manifestId ||
          binding.rootRef.entityType !== metadata.rootRef.entityType ||
          binding.rootRef.entityId !== metadata.rootRef.entityId
        )
          throw new Error('ROOT_OUTSIDE_REQUEST_SCOPE')
        return { binding, title: metadata.title, expiresAt: JSON.parse(scope.lifecycle)[2] as number | null }
      })
      const request: EvidenceChunkRequest = {
        file: knowledgeConnectionIdentity(connection),
        context,
        lookupManifestReceipt: preparedLookupManifestReceipt(connection, { vaultId, id: context.manifestId }),
        groups: inputs.map(({ revision, scope, chunkIds }) => ({ revision, scope, chunkIds }))
      }
      return { request, selected }
    })
    assertUnchanged()
    const reply = await runInWorker<EvidenceChunkReply>('evidenceChunks', request, undefined, signal)
    signal?.throwIfAborted()
    assertOwnedReadSession(session)
    const current = readRetrievalDataStamp(connection)
    if (current !== stamp) {
      if (canRetryRetrievalRead(stamp, current, retryDeadline)) return await readEvidenceChunksInWorker(session, groups, signal)
      throw new Error('KNOWLEDGE_READ_CHANGED')
    }
    if (reply.length !== selected.length) throw new Error('EVIDENCE_WORKER_SELECTION_MISMATCH')
    return selected.map(({ binding, title, expiresAt }, i) => {
      if (reply[i].revisionId !== binding.revisionId) throw new Error('EVIDENCE_WORKER_SELECTION_MISMATCH')
      if (expiresAt !== null && expiresAt <= Date.now()) throw new Error('STORED_INPUT_UNAUTHORIZED')
      return { rootRef: binding.rootRef, binding, title, units: reply[i].units, nativeNote: null }
    })
  } catch (error) {
    try {
      session.release()
    } catch {
      // Preserve the read denial. The request owner can retry cleanup.
    }
    throw error
  }
}
function evidenceTextView(session: RequestReadSession, read: RequestRootRead | RequestChunkRead): EvidenceTextView {
  if (read.kind === 'transient_snapshot') {
    const nativeNote = read.snapshot.kind === 'note' ? read.snapshot : null
    const units: EvidenceTextUnit[] =
      read.snapshot.kind === 'source'
        ? read.snapshot.segments.map(nativeUnit)
        : read.snapshot.blocks
            .filter((b) => b.section !== 'row')
            .map((b, ordinal) => ({
              identity: { kind: 'native_block', id: b.id },
              ordinal,
              text: b.text,
              heading: b.section,
              nativeRefs: [],
              nativeId: b.id,
              locator: { blockId: b.id, rowId: b.rowId, section: b.section }
            }))
    if (nativeNote) {
      const recognized = new Map(nativeNote.recognizedTexts.map((item) => [item.assetId, item.text.trim()])),
        identities = new Set(units.map((unit) => unit.identity.id))
      for (const image of imagesIn(nativeNote.doc)) {
        const id = image.attrs?.id,
          assetId = imageAssetId(image),
          text = assetId && recognized.get(assetId)
        if (!text) continue
        if (typeof id !== 'string' || !id || identities.has(id)) throw new Error('EVIDENCE_VERSION_MISMATCH')
        identities.add(id)
        units.push({
          identity: { kind: 'native_block', id },
          ordinal: units.length,
          text,
          heading: 'recognized_image_text',
          nativeRefs: [],
          nativeId: id,
          locator: { imageId: id, assetId, view: 'recognized_text', value: `image=${id};view=recognized_text` }
        })
      }
    }
    return {
      rootRef: read.binding.rootRef,
      title: read.metadata.title,
      binding: read.binding,
      units,
      nativeNote,
      excludedUnitCount: 0,
      coverage: { kind: 'transient_snapshot', native: read.snapshot.coverage }
    }
  }
  const eligible = new Set(
    session.durable?.scope.members
      .filter((member) => member.revisionId === read.binding.revisionId)
      .map((member) => member.chunkRevisionId) ?? []
  )
  const { units, inventory, excludedUnitCount } = buildRevisionEvidence(read.revision, eligible)
  return {
    rootRef: read.binding.rootRef,
    title: read.metadata.title,
    binding: read.binding,
    units,
    nativeNote: null,
    excludedUnitCount,
    coverage: { kind: 'durable_manifest', inventory }
  }
}

export interface EvidenceCursor {
  unit: number
  char: number
}
export function sliceEvidenceText(text: string, start: number, maxChars: number): { text: string; end: number; next: number | null } {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(maxChars) || start < 0 || start > text.length || maxChars < 1)
    throw new Error('INVALID_READ_RANGE')
  const splitsPair = (at: number) => at > 0 && at < text.length && /[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at])
  if (splitsPair(start)) throw new Error('INVALID_READ_RANGE')
  let end = Math.min(text.length, start + maxChars)
  if (splitsPair(end)) end = end - start === 1 ? end + 1 : end - 1
  return { text: text.slice(start, end), end, next: end < text.length ? end : null }
}
export interface EvidenceTextRange {
  view: Omit<EvidenceTextView, 'units' | 'nativeNote'> & { totalUnits: number }
  parts: { unit: Omit<EvidenceTextUnit, 'text'>; text: string | null; start: number; end: number }[]
  next: EvidenceCursor | null
}
/** Explicit continuation makes large native/table units reachable without treating
 * a preview cap as a full-source restriction or silently clipping the tool result. */
export function readEvidenceRange(
  session: RequestReadSession,
  rootRef: SourceRef,
  cursor: EvidenceCursor,
  count: number,
  maxChars: number
): EvidenceTextRange {
  if (
    ![cursor.unit, cursor.char, count, maxChars].every(Number.isSafeInteger) ||
    cursor.unit < 0 ||
    cursor.char < 0 ||
    count < 1 ||
    count > 1000 ||
    maxChars < 1 ||
    maxChars > 64_000
  )
    throw new Error('INVALID_READ_RANGE')
  const view = readEvidenceText(session, rootRef),
    parts: EvidenceTextRange['parts'] = []
  const metadata = {
    rootRef: view.rootRef,
    title: view.title,
    binding: view.binding,
    coverage: view.coverage,
    totalUnits: view.units.length,
    excludedUnitCount: view.excludedUnitCount
  }
  if (cursor.unit >= view.units.length) return { view: metadata, parts, next: null }
  let available = maxChars,
    next: EvidenceCursor | null = null
  for (let index = cursor.unit; index < Math.min(view.units.length, cursor.unit + count); index++) {
    const unit = view.units[index],
      start = index === cursor.unit ? cursor.char : 0
    if (start > (unit.text?.length ?? 0)) throw new Error('INVALID_READ_RANGE')
    const end = unit.text === null ? 0 : sliceEvidenceText(unit.text, start, available).end
    parts.push({
      unit: {
        identity: unit.identity,
        ordinal: unit.ordinal,
        heading: unit.heading,
        nativeRefs: unit.nativeRefs,
        nativeId: unit.nativeId,
        locator: unit.locator
      },
      text: unit.text === null ? null : unit.text.slice(start, end),
      start,
      end
    })
    available -= end - start
    next =
      unit.text !== null && end < unit.text.length
        ? { unit: index, char: end }
        : index + 1 < view.units.length
          ? { unit: index + 1, char: 0 }
          : null
    if (next?.char || available <= 0) break
  }
  return { view: metadata, parts, next }
}

/** Bounded disclosure of actual coverage, without serializing source quotes/spans
 * or interpreting a complete directory as proof that every body was read. */
export function evidenceCoverage(view: EvidenceTextView | EvidenceTextRange['view']): Record<string, unknown> {
  if (view.coverage.kind === 'transient_snapshot') return { ...view.coverage.native, excludedByEffectiveScope: view.excludedUnitCount }
  const inventory = view.coverage.inventory
  return {
    unit: inventory.unit,
    denominatorState: inventory.expected.state,
    basis: inventory.basis,
    representedSpans: inventory.represented.spans.length,
    explicitlyExcludedSpans: inventory.explicitlyExcluded.spans.length,
    unavailableSpans: inventory.unavailable.spans.length,
    unknownSpans: inventory.unknown.spans.length,
    excludedByEffectiveScope: view.excludedUnitCount
  }
}

export const TRANSCRIPT_EVIDENCE_VIEW = { contentView: 'transcript', originalMediaRead: false } as const

/** The media reader supplies a transcript. Its inventory counts can include
 * extraction capabilities as well as text, so they do not count audio gaps. */
export function evidenceCoverageForModel(view: EvidenceTextView): Record<string, unknown> {
  const coverage = evidenceCoverage(view)
  return view.units.some((unit) => unit.sourceFormatFamily === 'media')
    ? { ...TRANSCRIPT_EVIDENCE_VIEW, representationInventory: coverage }
    : coverage
}
