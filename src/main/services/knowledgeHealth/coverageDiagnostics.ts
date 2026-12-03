import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import {
  CoverageReadInputSchema,
  CoverageSupplementInputSchema,
  CoverageMatrixSchema,
  ResourceWaterfallSchema,
  CoverageWitnessInputSchema,
  CoverageWitnessViewSchema,
  type CoverageReadInput,
  type CoverageSupplementInput,
  type CoverageSupplement,
  type CoverageMatrixView,
  type CoverageCell,
  type CoverageWitness,
  type ResourceWaterfallView,
  type ResourceObservation,
  type CoverageWitnessInput,
  type CoverageWitnessView
} from '@shared/knowledgeCoverage'
import { ReexecutionRequestSchema } from '@shared/knowledgeHealthSchemas'
import { sameSource, type SourceRef } from '@shared/ragCore'
import type { RetrievalTraceEvent } from '@shared/retrievalDiagnostics'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { inspectFacetFieldWitnesses, type FieldEvidenceInput } from '../ai/evidenceCoverage'
import { coverageRequirements } from '../ai/queryPlan'
import { createKnowledgeAccess } from './access'
import { readChatTrace } from './traces'
import { readRetainedRegisteredEvidence } from './evidenceStore'
import { readReexecutionContext } from './workService'
import { healthPageStart, nextHealthCursor } from './healthPages'
import { coverageCellKey, coverageCellObjects } from './coverage'
import {
  inspectionFor,
  readCoverageObservation,
  recordedCoverageSources,
  type CoverageObservation as Observed,
  type UnavailableCoverage as Unavailable
} from './coverageContext'

const unknown = (reasonCode: string) => ({ state: 'unknown' as const, value: null, reasonCode })
const count = (value: number) => ({ state: 'known' as const, value })
const rootKey = (ref: SourceRef) => JSON.stringify([ref.vaultId, ref.entityType, ref.entityId])
type AvailableTrace = Extract<ReturnType<typeof readChatTrace>, { state: 'available' }>
type AcceptedRange = FieldEvidenceInput & { witness: CoverageWitness }
function acceptedRanges(observed: Observed, connection: Database.Database): AcceptedRange[] {
  const { answer, trace } = observed,
    inspection = inspectionFor(observed)
  if (!answer || !inspection) return []
  let rangeReads = 0,
    retainedBytes = 0
  return (answer.ledger?.entries ?? []).flatMap((entry): AcceptedRange[] => {
    if (entry.retired || entry.target.type !== 'evidence') return []
    const sent = trace.payload.attempts.some(
      (attempt) =>
        attempt.sendStatus === 'accepted' &&
        attempt.citationScopeId === answer.messageId &&
        attempt.evidence.some(
          (evidence) => evidence.citationNo === entry.citationNo && isDeepStrictEqual(evidence.evidenceRef, entry.target)
        )
    )
    if (!sent) return []
    if (++rangeReads > 256) throw new Error('RESOURCE_LIMIT')
    let snapshot: ReturnType<typeof readRetainedRegisteredEvidence>
    try {
      snapshot = readRetainedRegisteredEvidence(connection, answer.messageId, entry.citationNo)
    } catch {
      return []
    }
    retainedBytes += Buffer.byteLength(snapshot.originalText)
    if (retainedBytes > 8 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
    const { rootRef, selected } = snapshot,
      input = inspection.inputs.find((input) => sameSource(input.rootRef, rootRef) && input.versionId === selected.versionId)
    if (
      selected.fieldSelection ||
      selected.nativeRefs.length > 200 ||
      input?.reading.state !== 'read' ||
      !input.reading.evidenceRefs.some((ref) => isDeepStrictEqual(ref, entry.target))
    )
      return []
    const range = selected.textRange
    if (!range || range.end <= range.start) return []
    return [
      {
        parentType: rootRef.entityType,
        parentId: rootRef.entityId,
        ownerId: snapshot.ownerId,
        evidence: selected,
        text: snapshot.originalText,
        witness: {
          evidenceRef: entry.target,
          rootRef,
          versionId: selected.versionId,
          unitId: selected.unitId,
          textView: selected.textView ?? 'plain_text',
          textRange: range,
          originalTextHash: snapshot.originalTextHash,
          nativeRefs: [...selected.nativeRefs]
        }
      }
    ]
  })
}

function facetLookup(events: RetrievalTraceEvent[], facetId: string): CoverageCell['lookup'] {
  const channels = events.filter((event) => event.stage === 'channel' && event.data.facetIds.includes(facetId)),
    selections = events.flatMap((event) =>
      event.stage === 'selection' || event.stage === 'selection_summary' ? event.data.facets.filter((facet) => facet.id === facetId) : []
    )
  if (
    channels.some((event) => event.stage === 'channel' && (event.data.candidates?.length || (event.data.candidateTotal ?? 0) > 0)) ||
    selections.some((facet) => facet.candidateCount > 0)
  )
    return 'hit'
  if (
    selections.some((facet) => facet.state === 'unmatched') &&
    channels.some(
      (event) =>
        event.stage === 'channel' &&
        event.status === 'completed' &&
        event.data.candidateTotal === 0 &&
        event.data.candidates?.length === 0 &&
        event.data.truncated === false &&
        (event.data.budget ?? 0) > 0
    )
  )
    return 'not_hit'
  if (
    events.some((event) => event.stage === 'execution' && event.status === 'not_executed' && event.data.facetIds.includes(facetId)) ||
    selections.some((facet) => facet.state === 'budget_exhausted')
  )
    return 'not_searched'
  if (channels.length && channels.every((event) => event.status === 'unavailable')) return 'not_ready'
  return 'unknown'
}

function matrixCells(observed: Observed, ranges: AcceptedRange[]): CoverageCell[] {
  if (!observed.plan) return []
  const { plan, trace } = observed,
    inputs = inspectionFor(observed)?.inputs ?? [],
    cells: CoverageCell[] = []
  for (const requirement of coverageRequirements(plan)) {
    const inspected = inspectFacetFieldWitnesses(plan, requirement, ranges),
      lookup = facetLookup(trace.payload.retrieval, requirement.id)
    for (const { objectIndex, identifier, objectLabel, objectBasis } of coverageCellObjects(requirement)) {
      const objectKey = payloadHash(JSON.stringify([requirement.id, objectBasis, objectLabel])),
        candidates = identifier
          ? inspected.candidates.filter(
              (input) =>
                inspectFacetFieldWitnesses(
                  plan,
                  { ...requirement, identifiers: requirement.identifiers.filter((value) => value.normalized === identifier) },
                  [input]
                ).candidates.length
            )
          : inspected.candidates,
        reading: CoverageCell['reading'] = candidates.length
          ? 'read'
          : !inputs.length
            ? 'unknown'
            : !ranges.length && inputs.some((input) => input.reading.state === 'read')
              ? 'unknown'
              : inputs.every((input) => input.reading.state === 'not_ready')
                ? 'not_ready'
                : inputs.some((input) => input.state === 'selected')
                  ? 'unread'
                  : 'unknown'
      for (const field of requirement.fields.length ? requirement.fields : [null]) {
        const witnessSet = inspected.fieldWitnesses.find((value) => value.field === field)?.witnesses[objectIndex],
          witnesses = [
            ...new Map([...(witnessSet?.values() ?? [])].flat().map((input) => [JSON.stringify(input.witness), input.witness])).values()
          ],
          semantic = !requirement.literalFieldWitness || requirement.semanticConditions.length > 0,
          state: CoverageCell['fieldState'] =
            !field || !ranges.length
              ? 'unknown'
              : semantic
                ? 'unverified'
                : (witnessSet?.size ?? 0) > 1
                  ? 'conflict'
                  : witnesses.length
                    ? 'literal_witness'
                    : ranges.length
                      ? 'not_supplied'
                      : 'unknown'
        cells.push({
          key: coverageCellKey(plan.id, requirement.id, objectLabel, field),
          facetId: requirement.id,
          objectKey,
          objectLabel,
          objectBasis,
          field,
          fieldState: state,
          reading: witnesses.length ? 'read' : reading,
          readingBasis: 'accepted_transport_ranges',
          lookup,
          lookupBasis: 'recorded_facet_queries',
          witnesses,
          sourceAbsence: 'unverified',
          reasonCodes: [
            'BOUNDED_RANGES_NOT_SOURCE_ABSENCE',
            ...(semantic ? ['SEMANTIC_FIELD_SUPPORT_UNVERIFIED'] : []),
            ...(!field ? ['REQUESTED_FIELDS_NOT_STRUCTURED'] : []),
            ...(!ranges.length ? ['ACCEPTED_FIELD_RANGES_NOT_RETAINED'] : []),
            ...(state === 'not_supplied' ? ['FIELD_VALUE_NOT_SUPPLIED_IN_ACCEPTED_RANGES'] : []),
            ...(state === 'conflict' ? ['POTENTIAL_FIELD_VALUE_CONFLICT'] : [])
          ]
        })
        if (cells.length > 10000) throw new Error('RESOURCE_LIMIT')
      }
    }
  }
  return cells
}

function resources(trace: AvailableTrace): ResourceObservation[] {
  const missingInput = { state: 'unknown' as const, reasonCode: 'SERIALIZED_INPUT_COUNT_NOT_COLLECTED' },
    common = {
      startMs: unknown('UNIFIED_START_TIME_NOT_COLLECTED'),
      actualUsage: unknown('PROVIDER_USAGE_NOT_BOUND_TO_TRACE'),
      cost: unknown('COST_NOT_BOUND_TO_TRACE'),
      reasonCodes: ['OBSERVATIONS_NOT_ADDITIVE', 'INPUT_COUNTS_ARE_NOT_PROVIDER_USAGE']
    },
    rows: ResourceObservation[] = trace.payload.retrieval.map((event) => {
      const timing = event.stage === 'channel' ? event.data.timingBasis : undefined,
        measured = event.durationMs !== null && !['started', 'not_executed'].includes(event.status) && (event.durationMs > 0 || !!timing)
      return {
        ...common,
        key: payloadHash(JSON.stringify(['retrieval', event.runId, event.sequence])),
        kind: 'retrieval',
        ownerRef: event.runId,
        sequence: event.sequence,
        stage: event.stage,
        status: event.status,
        durationMs: measured ? { state: 'known', value: event.durationMs!, unit: 'ms' } : unknown('STAGE_DURATION_NOT_ATTESTED'),
        timingBasis: !measured ? 'not_collected' : timing === 'shared_lexical_batch' ? 'shared_lexical_batch' : 'recorded_duration',
        inputCount: missingInput,
        inputBasis: 'not_collected',
        tokenLedger: []
      }
    })
  for (const [sequence, context] of trace.payload.contexts.entries())
    rows.push({
      ...common,
      key: payloadHash(JSON.stringify(['context', context.planId])),
      kind: 'context',
      ownerRef: context.planId,
      sequence,
      stage: 'context',
      status: context.budgetState,
      durationMs: unknown('CONTEXT_DURATION_NOT_COLLECTED'),
      timingBasis: 'not_collected',
      inputCount: context.inputTotal ?? missingInput,
      inputBasis: context.inputTotal ? 'serialized_input_count' : 'not_collected',
      tokenLedger: Object.entries(context.tokenLedger).map(([component, measurement]) => ({ component, measurement }))
    })
  for (const attempt of trace.payload.attempts)
    rows.push({
      ...common,
      key: payloadHash(JSON.stringify(['transport', attempt.id])),
      kind: 'transport',
      ownerRef: attempt.id,
      sequence: attempt.sequence,
      stage: 'transport',
      status: attempt.sendStatus,
      durationMs:
        attempt.durationMs === null
          ? unknown('TRANSPORT_DURATION_NOT_COLLECTED')
          : { state: 'known', value: attempt.durationMs, unit: 'ms' },
      timingBasis: attempt.durationMs === null ? 'not_collected' : 'recorded_duration',
      inputCount: attempt.inputTotal ?? missingInput,
      inputBasis: attempt.inputTotal ? 'serialized_input_count' : 'not_collected',
      tokenLedger: attempt.budget ? Object.entries(attempt.budget).map(([component, measurement]) => ({ component, measurement })) : []
    })
  return rows
}

/** Readonly composition of existing trace/accepted-evidence owners. It issues
 * no read session, retrieval, model call, pin, preview or configuration write. */
export class CoverageDiagnosticsReader {
  constructor(private readonly opened: OpenedRepresentationVault) {}
  private observe(input: { vaultId: string; runId: string; conversationId?: string }) {
    return readCoverageObservation(this.opened, input)
  }
  private guard(input: { runId: string }, epoch: number) {
    const { connection, vaultId } = this.opened
    if (createKnowledgeAccess(connection, vaultId).policyStamp().epoch !== epoch) throw new Error('PERMISSION_CHANGED')
    if (readChatTrace(connection, vaultId, input.runId).state !== 'available') throw new Error('TRACE_UNAVAILABLE')
  }
  private page<T>(input: ParsedCoverageReadInput, kind: string, items: T[]) {
    const { connection, vaultId } = this.opened,
      digest = payloadHash(JSON.stringify({ kind, vaultId, input: { ...input, cursor: undefined }, items })),
      page = healthPageStart(connection, digest, input.cursor),
      end = page.offset + input.pageSize
    return {
      items: items.slice(page.offset, end),
      total: count(items.length),
      nextCursor: end < items.length ? nextHealthCursor(connection, digest, { ...page, offset: end }) : null
    }
  }
  read(raw: CoverageReadInput): CoverageMatrixView {
    const input = CoverageReadInputSchema.parse(raw),
      { connection, vaultId } = this.opened
    return connection.transaction(() => {
      const observed = this.observe(input),
        empty = (state: Unavailable['state'], reasonCode: string) =>
          CoverageMatrixSchema.parse({
            state,
            vaultId,
            runId: input.runId,
            queryPlanId: null,
            scopeHash: null,
            cells: [],
            total: unknown(reasonCode),
            nextCursor: null,
            sources: [],
            sourceTotal: unknown(reasonCode),
            sourceCompleteness: 'unknown',
            answerSupport: 'unverified',
            sourceAbsence: 'unverified',
            reasonCodes: [reasonCode]
          })
      if (observed.state !== 'available') return empty(observed.state, observed.reasonCode)
      if (!observed.plan) return empty('not_collected', 'QUERY_PLAN_NOT_COLLECTED')
      const access = createKnowledgeAccess(connection, vaultId),
        epoch = access.policyStamp().epoch,
        ranges = acceptedRanges(observed, connection),
        cells = matrixCells(observed, ranges),
        page = this.page(input, 'coverage-matrix', cells),
        inputs = inspectionFor(observed)?.inputs ?? [],
        refs = [
          ...new Map(
            [...observed.trace.payload.bindings.map((binding) => binding.rootRef), ...inputs.map((input) => input.rootRef)].map((ref) => [
              rootKey(ref),
              ref
            ])
          ).values()
        ],
        sources = refs.slice(0, 200).map((ref) => ({
          ref,
          title: access.visibleMetadata(ref, input.conversationId)?.title ?? null,
          reading: inputs.find((input) => sameSource(input.rootRef, ref))?.reading.state ?? 'unknown',
          lookup: inputs.find((input) => sameSource(input.rootRef, ref))?.lookup.state ?? 'unknown'
        })),
        result = CoverageMatrixSchema.parse({
          state: 'available',
          vaultId,
          runId: input.runId,
          queryPlanId: observed.plan.id,
          scopeHash: observed.trace.payload.scopeHash,
          cells: page.items,
          total: page.total,
          nextCursor: page.nextCursor,
          sources,
          sourceTotal: count(refs.length),
          sourceCompleteness: inspectionFor(observed) ? (observed.answer?.assessment?.sourceCompleteness ?? 'unknown') : 'unknown',
          answerSupport: 'unverified',
          sourceAbsence: 'unverified',
          reasonCodes: [
            'BOUNDED_EVIDENCE_NOT_ANSWER_ACCURACY',
            ...(refs.length > 200 ? ['SOURCE_CHOICES_BOUNDED_TO_200'] : []),
            ...(!ranges.length ? ['ACCEPTED_FIELD_RANGES_NOT_RETAINED'] : [])
          ]
        })
      if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
      this.guard(input, epoch)
      return result
    })()
  }
  resources(raw: CoverageReadInput): ResourceWaterfallView {
    const input = CoverageReadInputSchema.parse(raw),
      { connection, vaultId } = this.opened
    return connection.transaction(() => {
      const observed = this.observe(input),
        epoch = createKnowledgeAccess(connection, vaultId).policyStamp().epoch,
        common = {
          vaultId,
          runId: input.runId,
          elapsedMs: unknown('UNIFIED_CLOCK_NOT_COLLECTED'),
          cost: unknown('COST_NOT_BOUND_TO_TRACE'),
          cpu: unknown('CPU_NOT_COLLECTED'),
          memoryBytes: unknown('MEMORY_NOT_COLLECTED')
        }
      if (observed.state !== 'available')
        return ResourceWaterfallSchema.parse({
          ...common,
          state: observed.state,
          rows: [],
          total: unknown(observed.reasonCode),
          nextCursor: null,
          reasonCodes: [observed.reasonCode]
        })
      const page = this.page(input, 'resource-waterfall', resources(observed.trace)),
        result = ResourceWaterfallSchema.parse({
          ...common,
          state: 'available',
          rows: page.items,
          total: page.total,
          nextCursor: page.nextCursor,
          reasonCodes: ['NO_UNIFIED_START_TIMES', 'SHARED_OR_NESTED_DURATIONS_ARE_NOT_ADDITIVE', 'INPUT_COUNTS_ARE_NOT_PROVIDER_USAGE']
        })
      this.guard(input, epoch)
      return result
    })()
  }
  witness(raw: CoverageWitnessInput): CoverageWitnessView {
    const input = CoverageWitnessInputSchema.parse(raw),
      { connection, vaultId } = this.opened
    return connection.transaction(() => {
      const observed = this.observe(input),
        empty = (state: Unavailable['state'], reasonCode: string) =>
          CoverageWitnessViewSchema.parse({
            state,
            vaultId,
            runId: input.runId,
            cellKey: input.cellKey,
            witness: null,
            text: null,
            textBasis: 'retained_registered_range',
            sourceCompleteness: 'unknown',
            reasonCodes: [reasonCode]
          })
      if (observed.state !== 'available') return empty(observed.state, observed.reasonCode)
      const epoch = createKnowledgeAccess(connection, vaultId).policyStamp().epoch,
        ranges = acceptedRanges(observed, connection),
        cell = matrixCells(observed, ranges).find((cell) => cell.key === input.cellKey),
        range = ranges.find((range) => isDeepStrictEqual(range.witness, input.witness))
      if (!cell || !range || !cell.witnesses.some((witness) => isDeepStrictEqual(witness, range.witness)))
        return empty('not_collected', 'COVERAGE_WITNESS_NOT_IN_ACTUAL_CELL')
      if (payloadHash(range.text) !== range.witness.originalTextHash) throw new Error('EVIDENCE_HASH_MISMATCH')
      this.guard(input, epoch)
      return CoverageWitnessViewSchema.parse({
        state: 'available',
        vaultId,
        runId: input.runId,
        cellKey: cell.key,
        witness: range.witness,
        text: range.text,
        textBasis: 'retained_registered_range',
        sourceCompleteness: 'unknown',
        reasonCodes: ['EXACT_RETAINED_RANGE_NOT_COMPLETE_SOURCE', 'ACCEPTED_RANGE_IS_NOT_ANSWER_SUPPORT']
      })
    })()
  }
  supplement(raw: CoverageSupplementInput): CoverageSupplement {
    const input = CoverageSupplementInputSchema.parse(raw),
      { connection } = this.opened,
      blocked = (reasonCode: string): CoverageSupplement => ({
        state: 'blocked',
        cellKey: input.cellKey,
        request: null,
        reasonCodes: [reasonCode]
      })
    return connection.transaction((): CoverageSupplement => {
      const observed = this.observe(input)
      if (observed.state !== 'available') return blocked(observed.reasonCode)
      if (connection.readonly || getSqlite() !== connection) return blocked('CURRENT_WRITABLE_OWNER_REQUIRED')
      const cell = matrixCells(observed, acceptedRanges(observed, connection)).find((cell) => cell.key === input.cellKey)
      if (!cell) return blocked('COVERAGE_CELL_NOT_IN_RECORDED_PLAN')
      const epoch = createKnowledgeAccess(connection, this.opened.vaultId).policyStamp().epoch,
        known = recordedCoverageSources(observed),
        selected = [...new Map(input.sourceRefs.map((ref) => [rootKey(ref), ref])).values()]
      if (selected.some((ref) => !known.some((bound) => sameSource(bound, ref)))) return blocked('SUPPLEMENT_OUTSIDE_RECORDED_SCOPE')
      const context = readReexecutionContext(this.opened, input.runId)
      if (context.state !== 'ready' || !context.request) return blocked(context.reasonCodes[0] ?? 'REEXECUTION_CONTEXT_UNAVAILABLE')
      const request = ReexecutionRequestSchema.parse({
        ...context.request,
        origin: { type: 'coverage', originRunId: input.runId, cellKey: cell.key },
        scope: { ...context.request.scope, hardScope: selected },
        includeAnswer: false
      })
      this.guard(input, epoch)
      return {
        state: 'ready',
        cellKey: input.cellKey,
        request,
        reasonCodes: ['REQUIRES_EXISTING_WORK_PREVIEW_AND_CONFIRMATION', 'QUERY_EMBEDDING_REQUIRES_EXISTING_AUTHORIZATION']
      }
    })()
  }
}
type ParsedCoverageReadInput = ReturnType<typeof CoverageReadInputSchema.parse>
