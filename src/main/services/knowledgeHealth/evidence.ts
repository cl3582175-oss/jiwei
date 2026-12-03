import { v7 as uuidv7 } from 'uuid'
import type { Citation, SearchHit } from '@shared/types'
import {
  EvidenceBundleSchema,
  EvidenceEnvelopeSchema,
  DurableEvidenceEnvelopeSchema,
  NativeEvidenceBindingSchema,
  type EvidenceBundle,
  type EvidenceEnvelope,
  type EvidenceRef,
  type SourceRef,
  type AuthorizationContext
} from '@shared/ragCore'
import { neutralizeExternalData } from '@shared/ui/sanitize'
import { nativeSourceSelector, readSourceSelector } from '@shared/sourceTarget'
import { payloadHash } from '../../db/derivedPayloads'
import { nativeCellRefKey, renderNativeCellEvidence, renderStoredCellEvidence } from '../../lib/nativeCellFields'
import { assertOwnedReadSession, type RequestReadSession } from '../ai/requestReadSession'
import { readEvidenceText, readAnnotationEvidence, type EvidenceTextUnit, type EvidenceTextView } from '../ai/evidenceReader'
import { freeze } from '../ai/representationEncoding'
import { assertAggregateEvidence, evidenceReadState, type AggregateEvidence } from '../ai/structuredRead'
import { selectedContextHits } from '../ai/selectedContext'
import { markDataInput } from '../agent/context'
import { exactNormalizedLexicalMatch, normalizeLexical } from '../../lib/lexical'
import type { RetrievalResult } from '../ai/retrieve'
import type { AnswerReadingInspection } from '@shared/knowledgeHealth'
import { assertCapturedWebInput, authorizeWebInputLocally, webInputForHit, type WebInputCapture } from '../ai/webInputEvidence'

/** The bytes actually registered for one message. Native captures deliberately
 * retain their real snapshot identity, without inventing a durable revision.
 * Persistence/retention is a separate owner; this type grants neither. */
export interface CitationEvidenceSnapshot {
  ref: EvidenceRef
  /** Registered text before data-boundary escaping. Original file identity, when
   * available, is separately held by the selected native span/snapshot. */
  originalTextHash: string
  transportText: string
  hit: SearchHit
  sourceState: 'selected' | 'captured_web' | 'legacy'
  selector: Citation['selector'] | null
  /** A selected source's owned data representation, never a new read grant. */
  envelope?: EvidenceEnvelope
  webInput?: WebInputCapture
  bundle?: EvidenceBundle
  bundleMembers?: readonly CitationEvidenceSnapshot[]
}
const snapshotReaders = new WeakMap<CitationEvidenceSnapshot, RequestReadSession>()
function assertSnapshotOwner(snapshot: CitationEvidenceSnapshot, reader: RequestReadSession): void {
  if (snapshotReaders.get(snapshot) !== reader || snapshot.sourceState !== 'selected') throw new Error('UNOWNED_EVIDENCE_SNAPSHOT')
}
export function assertCitationSnapshot(snapshot: CitationEvidenceSnapshot, reader: RequestReadSession): void {
  assertOwnedReadSession(reader)
  assertSnapshotOwner(snapshot, reader)
}

export function webCitationInput(snapshot: CitationEvidenceSnapshot, reader: RequestReadSession): WebInputCapture | null {
  if (!snapshot.webInput) return null
  if (snapshotReaders.get(snapshot) !== reader || snapshot.sourceState !== 'captured_web') throw new Error('UNOWNED_EVIDENCE_SNAPSHOT')
  return assertCapturedWebInput(reader, snapshot.webInput)
}

/** One synchronous collection of immutable snapshots; every identity must still
 * be issued by this actual reader. Persistence separately rechecks live grants
 * per row and the full reader again before its transaction may commit. */
export function assertCitationSnapshots(snapshots: readonly CitationEvidenceSnapshot[], reader: RequestReadSession): void {
  assertOwnedReadSession(reader)
  for (const snapshot of snapshots) assertSnapshotOwner(snapshot, reader)
}

/** Deterministic checks on real owned ranges. The caller separately supplies
 * transport-accepted snapshots; lookup success is not source comprehension. */
export function inspectReadingEvidence(
  reader: RequestReadSession,
  snapshots: readonly CitationEvidenceSnapshot[],
  retrieval: RetrievalResult | null
): AnswerReadingInspection {
  assertOwnedReadSession(reader)
  const rootKey = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId]),
    bindings = new Map(reader.bindings.map((binding) => [rootKey(binding.rootRef), binding])),
    unavailable = new Map(reader.unavailable.map((input) => [rootKey(input.rootRef), input.reasonCode])),
    requested = [...new Set(reader.queryPlan?.identifiers.map((identifier) => identifier.normalized) ?? [])],
    identifiers = requested.slice(0, 64),
    checkBudget = { maxRanges: 256, maxIdentifiers: 64, skippedRanges: 0, skippedIdentifiers: requested.length - identifiers.length },
    checkReasonCodes: string[] = [],
    checks: AnswerReadingInspection['checks'] = [],
    supplied = new Map<string, EvidenceRef[]>(),
    returned = new Map<string, number>()
  const lookupState = (count: number): AnswerReadingInspection['lookup']['state'] =>
    count
      ? 'hit'
      : retrieval?.availability === 'ready' && retrieval.method !== 'none'
        ? 'not_hit'
        : retrieval?.availability === 'not_ready'
          ? 'not_ready'
          : !retrieval || retrieval.availability === 'skipped' || retrieval.availability === 'empty_domain'
            ? 'not_searched'
            : 'unknown'
  for (const hit of retrieval?.hits ?? []) {
    const key = rootKey({ vaultId: reader.vaultId, entityType: hit.parentType, entityId: hit.parentId })
    returned.set(key, (returned.get(key) ?? 0) + 1)
  }
  if (!reader.queryPlan) checkReasonCodes.push('QUERY_PLAN_UNAVAILABLE')
  else if (!requested.length) checkReasonCodes.push('NO_REQUESTED_IDENTIFIERS')
  if (checkBudget.skippedIdentifiers) checkReasonCodes.push('IDENTIFIER_CHECK_LIMIT')
  for (const snapshot of snapshots) {
    // Aggregation inputs are not verbatim text delivered to the model. Web and
    // legacy inputs have no selected source attestation; none get fabricated one.
    if (snapshot.bundle || snapshot.sourceState !== 'selected' || snapshot.hit.parentType === 'web') {
      if (!checkReasonCodes.includes('INPUT_NOT_SELECTED_SOURCE_TEXT')) checkReasonCodes.push('INPUT_NOT_SELECTED_SOURCE_TEXT')
      continue
    }
    assertSnapshotOwner(snapshot, reader)
    const key = rootKey({ vaultId: reader.vaultId, entityType: snapshot.hit.parentType, entityId: snapshot.hit.parentId }),
      refs = supplied.get(key) ?? []
    refs.push(snapshot.ref)
    supplied.set(key, refs)
    const selected = snapshot.hit.evidence
    if (!selected) continue
    if (checks.length >= checkBudget.maxRanges) {
      checkBudget.skippedRanges++
      continue
    }
    if (snapshot.envelope?.fieldSelection) {
      if (!checkReasonCodes.includes('NATIVE_FIELDS_ARE_NOT_SOURCE_TEXT_RANGES'))
        checkReasonCodes.push('NATIVE_FIELDS_ARE_NOT_SOURCE_TEXT_RANGES')
      continue
    }
    if (!snapshot.envelope?.selection) throw new Error('EVIDENCE_SELECTION_UNAVAILABLE')
    // Normalize the actual range once. Quoted source prose still contains its
    // identifiers; extracting quoted query facets from source prose would hide them.
    const normalizedText = normalizeLexical(snapshot.hit.text)
    checks.push({
      evidenceRef: snapshot.ref,
      rootRef: { vaultId: reader.vaultId, entityType: snapshot.hit.parentType, entityId: snapshot.hit.parentId },
      versionId: selected.versionId,
      unitId: selected.unitId,
      textView: selected.textView ?? 'plain_text',
      textRange: snapshot.envelope.selection.textRange,
      originalTextHash: snapshot.originalTextHash,
      scope: 'checked_text_range',
      method: 'normalized_identifier_match_v1',
      identifiers: identifiers.map((normalized) => ({
        normalized,
        state: exactNormalizedLexicalMatch(normalizedText, normalized) ? 'present' : 'not_contained'
      })),
      sourceAbsence: 'unverified'
    })
  }
  if (checkBudget.skippedRanges) checkReasonCodes.push('RANGE_CHECK_LIMIT')
  if (!checks.length && identifiers.length) checkReasonCodes.push('NO_ACCEPTED_SELECTED_RANGE_CHECKED')
  assertOwnedReadSession(reader)
  return freeze({
    version: 'answer-reading-inspection-v2',
    scope: { requestId: reader.requestId, scopeHash: reader.scopeHash, queryPlanId: reader.queryPlan?.id ?? null },
    inputs: reader.domainRoots.map((rootRef) => {
      const key = rootKey(rootRef),
        binding = bindings.get(key),
        reasonCode = unavailable.get(key) ?? null,
        notReady = reasonCode === 'RETRIEVAL_NOT_READY' || reasonCode === 'SELECTED_REPRESENTATION_UNAVAILABLE',
        refs = supplied.get(key) ?? [],
        count = returned.get(key) ?? 0,
        state = lookupState(count)
      return {
        rootRef,
        versionId: binding ? (binding.kind === 'durable_manifest' ? binding.revisionId : binding.snapshotId) : null,
        state: notReady ? 'not_ready' : binding ? 'selected' : 'unknown',
        reasonCode,
        reading: {
          state: refs.length ? 'read' : notReady ? 'not_ready' : binding ? 'unread' : 'unknown',
          basis: 'accepted_transport',
          evidenceRefs: refs
        },
        lookup: {
          state: notReady && !count && state !== 'not_searched' ? 'not_ready' : state,
          returnedEvidenceCount: retrieval ? count : null
        }
      }
    }),
    lookup: {
      phase: 'initial_retrieval',
      state: lookupState(retrieval?.hits.length ?? 0),
      availability: retrieval?.availability ?? null,
      method: retrieval?.method ?? 'none',
      returnedEvidenceCount: retrieval?.hits.length ?? null,
      reasonCodes: retrieval ? [...retrieval.reasonCodes] : ['RETRIEVAL_NOT_EXECUTED'],
      sourceAbsence: 'unverified'
    },
    checkState: !checks.length ? 'not_checked' : checkReasonCodes.length ? 'partial' : 'checked',
    checkReasonCodes,
    checkBudget,
    checks
  })
}

export function citationEvidenceKey(hit: SearchHit): string {
  return payloadHash(
    JSON.stringify([
      hit.parentType,
      hit.parentId,
      hit.ownerId,
      hit.evidence
        ? {
            bindingKind: hit.evidence.bindingKind,
            requestId: hit.evidence.requestId,
            versionId: hit.evidence.versionId,
            unitKind: hit.evidence.unitKind,
            unitId: hit.evidence.unitId,
            textView: hit.evidence.textView ?? 'plain_text',
            nativeRefs: hit.evidence.nativeRefs,
            ...(hit.evidence.fieldSelection
              ? { fieldSelection: hit.evidence.fieldSelection }
              : { textRange: hit.evidence.textRange ?? { start: 0, end: hit.text.length } })
          }
        : null,
      hit.webOrigin ?? null,
      hit.locator,
      hit.url ?? null,
      hit.snippetOnly ?? null,
      payloadHash(hit.text)
    ])
  )
}

/** Only the owned, fixed reader can attest selected text. A copied DTO, native
 * navigation ID, or current mutable segment is insufficient evidence. */
export function createCitationSnapshotter(reader?: RequestReadSession) {
  const views = new Map<string, { view: EvidenceTextView; units: Map<string, EvidenceTextUnit | null> }>(),
    snapshots = new Map<string, CitationEvidenceSnapshot>()
  const capture = (input: SearchHit, authorizations?: Map<string, AuthorizationContext>): CitationEvidenceSnapshot => {
    const key = citationEvidenceKey(input),
      known = snapshots.get(key)
    if (known) {
      if (reader && known.webInput) assertCapturedWebInput(reader, known.webInput)
      markDataInput()
      return known
    }
    const webInput = reader && input.parentType === 'web' ? webInputForHit(reader, input) : null,
      hit = structuredClone(input),
      selected = hit.evidence,
      evidenceId = uuidv7(),
      transportText = neutralizeExternalData(hit.text),
      contentHash = payloadHash(transportText)
    if (webInput && (!hit.url || !webInput.urls.includes(hit.url))) throw new Error('WEB_INPUT_RANGE_MISMATCH')
    let sourceState: CitationEvidenceSnapshot['sourceState'] = hit.parentType === 'web' ? 'captured_web' : 'legacy'
    let selector: Citation['selector'] | null = null
    let envelope: EvidenceEnvelope | undefined
    if (webInput && reader) {
      const authorization = authorizeWebInputLocally(reader, webInput, evidenceId)
      if (authorization)
        envelope = EvidenceEnvelopeSchema.parse({
          evidenceId,
          identity: {
            rootRef: authorization.rootRef,
            webBinding: {
              kind: 'captured_web_input',
              requestId: reader.requestId,
              view: webInput.view,
              capturedInputHash: webInput.capturedInputHash
            },
            contentHash
          },
          originalTextHash: payloadHash(hit.text),
          text: transportText,
          metadata: { title: hit.title, sourceKind: webInput.view },
          trust: 'data',
          provenance: hit.webOrigin ? 'model' : 'unknown',
          authorization,
          coverage: 'preview',
          auxiliary: []
        })
    }
    if (selected && hit.parentType !== 'web' && reader) {
      if (selected.requestId !== reader.requestId) throw new Error('EVIDENCE_REQUEST_MISMATCH')
      const root: SourceRef = { vaultId: reader.vaultId, entityType: hit.parentType, entityId: hit.parentId },
        annotation = selected.unitKind === 'native_annotation',
        key = JSON.stringify([root, annotation]),
        textView = selected.textView ?? 'plain_text'
      if (annotation && textView !== 'plain_text') throw new Error('EVIDENCE_VIEW_UNAVAILABLE')
      let indexed = textView === 'plain_text' ? views.get(key) : undefined
      if (!indexed) {
        const view = annotation
            ? readAnnotationEvidence(reader, root)
            : readEvidenceText(reader, root, textView === 'plain_text' ? undefined : { textView, unitId: selected.unitId }),
          units = new Map<string, EvidenceTextUnit | null>()
        for (const unit of view.units) {
          const id = JSON.stringify(unit.identity)
          units.set(id, units.has(id) ? null : unit)
        }
        indexed = { view, units }
        // Derived native formats can overlap a large captured document. Keep
        // only the registered range, rather than caching every expanded view.
        if (textView === 'plain_text') views.set(key, indexed)
      }
      const binding = indexed.view.binding,
        version = binding.kind === 'durable_manifest' ? binding.revisionId : binding.snapshotId,
        unit = indexed.units.get(JSON.stringify({ kind: selected.unitKind, id: selected.unitId }))
      if (selected.bindingKind !== binding.kind || selected.versionId !== version || !unit || unit.text === null)
        throw new Error('EVIDENCE_VERSION_MISMATCH')
      const start = selected.textRange?.start ?? 0,
        end = selected.textRange?.end ?? unit.text.length
      const nativeFields = selected.fieldSelection
      const representation = nativeFields?.representation
      const storedCell = representation === 'native_cell_value_v1' || representation === 'native_cell_formula_v1'
      let expectedSpans = unit.nativeRefs
      if (nativeFields) {
        if (
          binding.kind !== 'durable_manifest' ||
          selected.textRange ||
          selected.textView ||
          !unit.nativeCellFields?.length ||
          unit.identity.kind !== 'semantic_unit'
        )
          throw new Error('EVIDENCE_NATIVE_FIELD_MISMATCH')
        const { representation } = nativeFields
        let expected
        if (representation === 'native_cell_fields_v1' || representation === 'native_cell_fields_v2') {
          expected = renderNativeCellEvidence(unit.text, unit.nativeCellFields, representation)
        } else {
          const requested = nativeFields.fields[0]?.nativeRef
          const cell = requested && unit.nativeCellFields.find((item) => nativeCellRefKey(item.nativeRef) === nativeCellRefKey(requested))
          if (cell) {
            expected = renderStoredCellEvidence(cell, representation === 'native_cell_value_v1' ? 'stored_value' : 'formula_and_cache')
            expectedSpans = [cell.nativeRef]
          }
        }
        if (!expected || hit.text !== expected.text || JSON.stringify(nativeFields) !== JSON.stringify(expected.selection))
          throw new Error('EVIDENCE_NATIVE_FIELD_MISMATCH')
      } else if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end <= start ||
        end > unit.text.length ||
        unit.text.slice(start, end) !== hit.text
      )
        throw new Error('EVIDENCE_RANGE_MISMATCH')
      if (JSON.stringify(selected.nativeRefs) !== JSON.stringify(expectedSpans) || hit.ownerId !== (unit.nativeId ?? ''))
        throw new Error('EVIDENCE_RANGE_MISMATCH')
      sourceState = 'selected'
      const authorizationKey = JSON.stringify(root),
        authorization = authorizations?.get(authorizationKey) ?? reader.authorize(root, 'semantic_judgment', { type: 'local' })
      if (authorization.decision !== 'allowed') throw new Error('EVIDENCE_RESTRICTED')
      authorizations?.set(authorizationKey, authorization)
      const state = evidenceReadState(indexed.view, [unit], {
          complete: start === 0 && end === unit.text.length,
          full: !annotation && textView === 'plain_text' && indexed.view.units.length === 1 && start === 0 && end === unit.text.length
        }),
        spans = selected.nativeRefs,
        first = spans[0],
        spanViews = new Set(spans.map((span) => span.view)),
        identity =
          binding.kind === 'durable_manifest'
            ? {
                rootRef: root,
                snapshotHash: first?.sourceSnapshotHash,
                revisionId: binding.revisionId,
                view: spanViews.size > 1 ? 'mixed' : first?.view,
                spans,
                contentHash
              }
            : {
                rootRef: root,
                nativeBinding: NativeEvidenceBindingSchema.parse({
                  kind: 'transient_snapshot',
                  requestId: reader.requestId,
                  snapshotId: binding.snapshotId,
                  textSnapshotHash: binding.textSnapshotHash,
                  originalHash: binding.originalHash,
                  nativeStateHash: binding.nativeStateHash,
                  provenance: binding.provenance
                }),
                contentHash
              }
      envelope = EvidenceEnvelopeSchema.parse({
        evidenceId,
        identity,
        originalTextHash: payloadHash(hit.text),
        text: transportText,
        metadata: { title: hit.title, sourceKind: null },
        trust: 'data',
        provenance: annotation
          ? 'human'
          : binding.kind === 'durable_manifest' || textView !== 'plain_text'
            ? 'parser'
            : binding.provenance === 'captured_native_state'
              ? 'original'
              : 'unknown',
        authorization,
        coverage:
          storedCell || start !== 0 || end !== unit.text.length ? 'preview' : state.mode === 'full' ? state.completeness : 'partial',
        ...(nativeFields
          ? { fieldSelection: { ...nativeFields, unit: unit.identity } }
          : { selection: { unit: unit.identity, textView, textRange: { start, end } } }),
        auxiliary: []
      })
      if (hit.parentType === 'source' && !annotation) {
        const locations = selected.nativeRefs.map((span) => nativeSourceSelector(span.location, version))
        if (locations.length && locations.every((item) => item.status === 'available')) {
          const first = locations[0]
          if (
            first.status === 'available' &&
            locations.every((item) => item.status === 'available' && JSON.stringify(item.selector) === JSON.stringify(first.selector))
          )
            selector = first.selector
        }
        // Native snapshots have real captured coordinates but no durable native
        // SourceIR attestation. Keep their original precision as a local target.
        if (binding.kind === 'transient_snapshot')
          selector =
            readSourceSelector({ ownerId: hit.ownerId, ...(hit.locator ? { value: hit.locator } : {}), quote: hit.text.slice(0, 280) }) ??
            null
      }
    }
    const snapshot: CitationEvidenceSnapshot = freeze({
      ref: { type: 'evidence' as const, evidenceId, contentHash },
      originalTextHash: envelope?.originalTextHash ?? payloadHash(hit.text),
      transportText: envelope?.text ?? transportText,
      ...(envelope ? { envelope } : {}),
      ...(webInput ? { webInput } : {}),
      hit,
      sourceState,
      selector
    })
    if ((sourceState === 'selected' || webInput) && reader) snapshotReaders.set(snapshot, reader)
    snapshots.set(key, snapshot)
    markDataInput()
    return snapshot
  }
  return Object.assign(
    (input: SearchHit) => {
      if (reader) assertOwnedReadSession(reader)
      return capture(input)
    },
    {
      many(inputs: readonly SearchHit[]): CitationEvidenceSnapshot[] {
        if (reader) assertOwnedReadSession(reader)
        const authorizations = new Map<string, AuthorizationContext>(),
          snapshots = inputs.map((input) => capture(input, authorizations))
        if (reader) assertOwnedReadSession(reader)
        return snapshots
      }
    }
  )
}

export function aggregateEvidenceKey(reader: RequestReadSession, actual: AggregateEvidence): string {
  assertAggregateEvidence(actual, reader)
  return payloadHash(
    JSON.stringify([
      'native_aggregate',
      actual.result,
      actual.selectionKey,
      selectedContextHits(reader, { ...actual.view, units: actual.units }).map(citationEvidenceKey)
    ])
  )
}

/** The arithmetic producer, selected source snapshots and this reader jointly
 * own the derivation. A result-shaped DTO cannot certify a new computation. */
export function createAggregateSnapshot(
  reader: RequestReadSession,
  actual: AggregateEvidence,
  capture = createCitationSnapshotter(reader)
): CitationEvidenceSnapshot {
  assertAggregateEvidence(actual, reader)
  if (!actual.result.complete) throw new Error('AGGREGATE_INPUT_UNVERIFIABLE')
  if (actual.view.binding.kind !== 'durable_manifest') throw new Error('AGGREGATE_BUNDLE_UNAVAILABLE')
  const hits = selectedContextHits(reader, { ...actual.view, units: actual.units }),
    members = capture.many(hits).map((member, index) => {
      const hit = hits[index]
      assertSnapshotOwner(member, reader)
      if (citationEvidenceKey(member.hit) !== citationEvidenceKey(hit)) throw new Error('EVIDENCE_RANGE_MISMATCH')
      return member
    }),
    authorization = reader.authorize(actual.view.rootRef, 'semantic_judgment', { type: 'local' })
  if (authorization.decision !== 'allowed') throw new Error('EVIDENCE_RESTRICTED')
  if (
    !members.length ||
    members.some(
      (member) => !member.hit.evidence?.nativeRefs.length || new Set(member.hit.evidence.nativeRefs.map((span) => span.view)).size !== 1
    )
  )
    throw new Error('AGGREGATE_BUNDLE_UNAVAILABLE')
  const orderedInputsHash = payloadHash(JSON.stringify(members.map((member) => member.ref))),
    originalText = JSON.stringify({
      kind: 'derived_native_aggregate',
      aggregate: actual.result,
      orderedInputsHash,
      inputMembers: members.length,
      selectionKey: actual.selectionKey,
      note: 'Computed from typed native caches, not a verbatim source quotation.'
    }),
    transportText = neutralizeExternalData(originalText),
    contentHash = payloadHash(transportText),
    bundleId = uuidv7(),
    spanIds = new Set(members.flatMap((member) => member.hit.evidence!.nativeRefs.map((span) => span.unitId))),
    relations = [
      ...new Map(
        actual.units
          .flatMap((unit) => unit.relations ?? [])
          .filter((relation) => spanIds.has(relation.from.unitId) && spanIds.has(relation.to.unitId))
          .map((relation) => [relation.id, relation])
      ).values()
    ],
    bundle = EvidenceBundleSchema.parse({
      bundleId,
      revisionId: actual.view.binding.revisionId,
      contentHash,
      relations,
      members: members.map((member) => DurableEvidenceEnvelopeSchema.parse(member.envelope))
    }),
    snapshot: CitationEvidenceSnapshot = freeze({
      ref: { type: 'bundle', bundleId, contentHash },
      originalTextHash: payloadHash(originalText),
      transportText,
      hit: {
        parentType: actual.view.rootRef.entityType as 'note' | 'source',
        parentId: actual.view.rootRef.entityId,
        ownerId: '',
        title: actual.view.title,
        text: originalText,
        locator: null,
        score: 1,
        learnedAt: null,
        updatedAt: null,
        status: null,
        origin: null,
        via: 'context'
      },
      sourceState: 'selected',
      selector: null,
      bundle,
      bundleMembers: members
    })
  snapshotReaders.set(snapshot, reader)
  return snapshot
}

export function legacyCitations(citations: Citation[]): Citation[] {
  return citations.map((citation) => (citation.binding ? citation : { ...citation, binding: { state: 'legacy' as const } }))
}
