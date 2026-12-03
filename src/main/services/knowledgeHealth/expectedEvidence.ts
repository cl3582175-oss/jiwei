import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { DomainIdSchema, SourceSpanRefSchema, type SourceSpanRef } from '@shared/ragCore'
import type { ExpectedEvidenceDiagnosis } from '@shared/knowledgeHealth'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { RepresentationStore } from '../ai/representationStore'
import { createSourceTextMap } from '../../lib/sourceSpans'
import { createKnowledgeAccess } from './access'
import { authorizePreviewRevision } from './previewPolicy'
import { readChatTrace } from './traces'

export type { ExpectedEvidenceDiagnosis } from '@shared/knowledgeHealth'
const sameRoot = (
  a: { vaultId: string; entityType: string; entityId: string },
  b: { vaultId: string; entityType: string; entityId: string }
) => a.vaultId === b.vaultId && a.entityType === b.entityType && a.entityId === b.entityId
const nativeIdentity = (span: SourceSpanRef) => {
  const { textRange: _range, ...identity } = span
  return identity
}

/** Read-only diagnosis of actual observations. Selected spans are narrowing
 * inputs from the real unit map, never source-read or repair-write authority. */
export function diagnoseExpectedEvidence(opened: OpenedRepresentationVault, runId: string, raw: unknown): ExpectedEvidenceDiagnosis {
  DomainIdSchema.parse(runId)
  const spans = z.array(SourceSpanRefSchema).max(200).parse(raw)
  return opened.connection.transaction((): ExpectedEvidenceDiagnosis => {
    const access = createKnowledgeAccess(opened.connection, opened.vaultId),
      trace = readChatTrace(opened.connection, opened.vaultId, runId)
    if (trace.state !== 'available') return { state: trace.state, items: [], retrievalCalls: 0, modelCalls: 0 }
    const store = new RepresentationStore(opened)
    const items = spans.map((expected): ExpectedEvidenceDiagnosis['items'][number] => {
      const item: ExpectedEvidenceDiagnosis['items'][number] = {
        span: null,
        state: 'unknown',
        reasonCodes: [],
        observations: [],
        sendStatus: 'not_collected',
        answerSupport: 'unknown',
        repairTarget: null
      }
      if (expected.rootRef.entityType === 'web') return { ...item, reasonCodes: ['EXPECTED_WEB_DIAGNOSIS_NOT_COLLECTED'] }
      if (expected.rootRef.vaultId !== opened.vaultId) return { ...item, state: 'restricted', reasonCodes: ['EXPECTED_SOURCE_RESTRICTED'] }
      const authorization = access.authorize({
        rootRef: expected.rootRef,
        purpose: 'local_preview',
        sink: { type: 'local' },
        conversationId: null
      })
      if (
        authorization.decision !== 'allowed' ||
        !['knowledge', 'excluded'].includes(authorization.sourceClass) ||
        authorization.retention.class !== 'source'
      )
        return { ...item, state: 'restricted', reasonCodes: ['EXPECTED_SOURCE_RESTRICTED'] }
      try {
        const authority = authorizePreviewRevision(opened.connection, opened.vaultId, expected.rootRef, expected.revisionId, { access }),
          revision = store.readSnapshotRevision({ vaultId: opened.vaultId, id: expected.revisionId }, authority),
          ir = revision.sourceIR
        if (
          !ir ||
          !revision.artifactBytes ||
          revision.legacy ||
          revision.availability !== 'available' ||
          !sameRoot(ir.rootRef, expected.rootRef) ||
          ir.snapshotHash !== expected.sourceSnapshotHash
        )
          throw new Error('EXPECTED_SPAN_UNAVAILABLE')
        const node = ir.nodes.find((value) => value.id === expected.unitId)
        if (!node) throw new Error('EXPECTED_SPAN_UNAVAILABLE')
        const textMap = createSourceTextMap(ir)
        const normalize = (span: SourceSpanRef): SourceSpanRef => {
          const owner = ir.nodes.find((value) => value.id === span.unitId)
          if (!owner) throw new Error('EXPECTED_SPAN_UNAVAILABLE')
          if (owner.text !== null && owner.text !== '') return textMap.resolve(span).span
          if (span.textRange || !owner.nativeRefs.some((native) => isDeepStrictEqual(native, span)))
            throw new Error('EXPECTED_SPAN_UNAVAILABLE')
          return span
        }
        const normalized = normalize(expected)
        const covers = (observed: readonly SourceSpanRef[]) => {
          const matching = observed.filter((span) => isDeepStrictEqual(nativeIdentity(span), nativeIdentity(normalized))).map(normalize)
          if (!normalized.textRange) return matching.some((span) => isDeepStrictEqual(span, normalized))
          const ranges = matching.flatMap((span) => (span.textRange ? [span.textRange] : [])).sort((a, b) => a.start - b.start)
          let end = normalized.textRange.start
          for (const range of ranges) {
            if (range.start > end) break
            if (range.end > end) end = range.end
            if (end >= normalized.textRange.end) return true
          }
          return false
        }
        const overlaps = (span: SourceSpanRef) => {
          if (!isDeepStrictEqual(nativeIdentity(span), nativeIdentity(normalized))) return false
          const observed = normalize(span)
          return (
            !normalized.textRange ||
            !observed.textRange ||
            (observed.textRange.start < normalized.textRange.end && observed.textRange.end > normalized.textRange.start)
          )
        }
        item.span = normalized
        item.repairTarget = expected.rootRef
        const requested = trace.payload.requestedScope
        if (requested?.hardScope && !requested.hardScope.some((root) => sameRoot(root, expected.rootRef)))
          return { ...item, state: 'not_in_scope', reasonCodes: ['OUTSIDE_RECORDED_REQUESTED_SCOPE'] }
        const binding = trace.payload.bindings.find((value) => sameRoot(value.rootRef, expected.rootRef))
        if (!binding) return { ...item, reasonCodes: ['EXPECTED_ROOT_NOT_RECORDED'] }
        if (binding.kind !== 'durable_manifest') return { ...item, reasonCodes: ['EXPECTED_NATIVE_SNAPSHOT_MAPPING_NOT_COLLECTED'] }
        if (binding.revisionId !== expected.revisionId)
          return { ...item, state: 'different_revision', reasonCodes: ['RECORDED_REVISION_DIFFERS'] }
        const units = revision.units.filter(({ unit }) => [...unit.orderedSpans, ...unit.nativeRefs].some(overlaps)),
          unitSpans = (keys: ReadonlySet<string>) =>
            units.filter((unit) => keys.has(`chunk:${unit.chunkId}`)).flatMap(({ unit }) => unit.orderedSpans),
          keys = new Set(units.map((unit) => `chunk:${unit.chunkId}`)),
          events = trace.payload.retrieval,
          candidateKeys = new Set<string>(),
          readKeys = new Set<string>(),
          selectedKeys = new Set<string>(),
          omittedKeys = new Set<string>()
        if (!units.length || !covers(units.flatMap(({ unit }) => unit.orderedSpans)))
          return { ...item, state: 'not_represented', reasonCodes: ['EXPECTED_SPAN_NOT_REPRESENTED_BY_RECORDED_REVISION'] }
        const relevant = (values: readonly string[] | null) => values?.some((value) => keys.has(value)) ?? false
        for (const event of events) {
          let related = false
          if (event.stage === 'channel') {
            for (const candidate of event.data.candidates ?? [])
              if (keys.has(candidate.key)) {
                candidateKeys.add(candidate.key)
                related = true
              }
            for (const omitted of event.data.omitted)
              if (keys.has(omitted.key)) {
                omittedKeys.add(omitted.key)
                related = true
              }
          } else if (event.stage === 'selection') {
            for (const selected of event.data.selected)
              if (keys.has(selected.key)) {
                selectedKeys.add(selected.key)
                related = true
              }
            for (const omitted of event.data.omitted)
              if (keys.has(omitted.key)) {
                omittedKeys.add(omitted.key)
                related = true
              }
          } else if (event.stage === 'read') {
            related = relevant(event.data.requestedKeys) || relevant(event.data.returnedKeys) || relevant(event.data.unavailableKeys)
            for (const value of event.data.returnedKeys ?? []) if (keys.has(value)) readKeys.add(value)
          } else if (event.stage === 'dedup')
            related =
              relevant(event.data.eliminatedKeys) ||
              relevant(event.data.groups.flatMap((group) => group.members.map((member) => member.key)))
          if (related) item.observations.push({ stage: event.stage, retrievalRunId: event.runId, eventSequence: event.sequence })
        }
        const sentSpans: SourceSpanRef[] = []
        for (const context of trace.payload.contexts) {
          for (const evidence of context.evidence) {
            if (!evidence.included || !evidence.sourceSpans.some(overlaps)) continue
            // The immutable plan/key/version/unit bind the prepared evidence to the
            // observed wire member. Planner hashes encode JSON; transport hashes
            // encode bytes, so those two distinct hash domains are not equated.
            const attempts = trace.payload.attempts.filter(
              (attempt) =>
                attempt.contextPlanId === context.planId &&
                attempt.evidence.some(
                  (member) =>
                    member.keyHash === evidence.keyHash &&
                    member.versionId === evidence.versionId &&
                    member.unitId === evidence.unitId &&
                    member.occurrences > 0
                )
            )
            const sent =
              attempts.find((attempt) => attempt.sendStatus === 'accepted') ??
              attempts.find((attempt) => attempt.sendStatus === 'attempted')
            if (sent) {
              sentSpans.push(...evidence.sourceSpans)
              item.sendStatus = sent.sendStatus
            } else if (attempts.length && item.sendStatus === 'not_collected') item.sendStatus = attempts.at(-1)!.sendStatus
          }
        }
        if (covers(sentSpans))
          return { ...item, state: 'sent', reasonCodes: ['EXPECTED_SPAN_OBSERVED_IN_ACTUAL_SEND', 'ANSWER_SUPPORT_NOT_VERIFIED'] }
        if (sentSpans.length) return { ...item, state: 'partial', reasonCodes: ['EXPECTED_SPAN_PARTIALLY_OBSERVED_IN_ACTUAL_SEND'] }
        if (covers(unitSpans(readKeys))) return { ...item, state: 'read', reasonCodes: ['EXPECTED_SPAN_READ', 'MODEL_SEND_NOT_COLLECTED'] }
        if (readKeys.size) return { ...item, state: 'partial', reasonCodes: ['EXPECTED_SPAN_PARTIALLY_READ'] }
        if (omittedKeys.size && !selectedKeys.size) return { ...item, state: 'omitted', reasonCodes: ['EXPECTED_CANDIDATE_OMITTED'] }
        if (candidateKeys.size || selectedKeys.size)
          return { ...item, state: 'candidate', reasonCodes: ['EXPECTED_CANDIDATE_OBSERVED', 'EXPECTED_READ_NOT_COLLECTED'] }
        const channels = events.filter((event) => event.stage === 'channel' && event.data.candidates !== null)
        if (
          channels.length &&
          channels.every((event) => event.stage === 'channel' && event.status === 'completed' && !event.data.truncated)
        )
          return { ...item, state: 'not_recalled', reasonCodes: ['NOT_PRESENT_IN_RECORDED_CANDIDATES'] }
        return { ...item, reasonCodes: ['EXPECTED_CANDIDATE_COVERAGE_UNKNOWN'] }
      } catch {
        return { ...item, span: null, state: 'unavailable', reasonCodes: ['EXPECTED_SPAN_UNAVAILABLE'], repairTarget: null }
      }
    })
    access.policyStamp()
    return { state: 'available', items, retrievalCalls: 0, modelCalls: 0 }
  })()
}
