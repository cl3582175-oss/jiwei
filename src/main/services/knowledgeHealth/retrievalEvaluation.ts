import type { OriginalAnchor } from '@shared/ragCore'
import { matchGoldEvidence } from '@shared/ragEvidenceGold'
import { originalRetrievalAnchor, RETRIEVAL_EVALUATION_METRIC, RETRIEVAL_EVALUATION_TOP_K } from '@shared/ragRetrievalEvaluation'
import { createDurableRequestReader } from '../ai/requestReader'
import type { EvaluationDefinition } from './evaluation'
import { assertEvaluationScoringLease, captureEvaluationRetrievalSelection, type EvaluationScoringLease } from './evaluationScoring'
import { createRetrievalCoordinateAliases, retrievalAnchorsForGold, RETRIEVAL_COORDINATE_ALIAS_POLICY } from './retrievalCoordinateAliases'

import { protocol, retrievalEvaluationMetadata } from './retrievalEvaluationMetadata'

const rootKey = (root: { vaultId: string; entityType: string; entityId: string }) =>
  JSON.stringify([root.vaultId, root.entityType, root.entityId])

/** Main-owned deterministic protocol, separate from answer quality. It measures
 * evidence availability only and never calls an evaluator supplied by IPC. */
export function retrievalEvaluationDefinition(): EvaluationDefinition & { evaluationMode: 'retrieval'; resultKind: 'retrieval_only' } {
  return {
    ...retrievalEvaluationMetadata(),
    evaluate(raw) {
      const lease = raw as EvaluationScoringLease,
        input = assertEvaluationScoringLease(lease)
      if (input.metricVersion !== RETRIEVAL_EVALUATION_METRIC || input.resultKind !== 'retrieval_only' || input.answer !== null)
        throw new Error('EVALUATION_RETRIEVAL_PROTOCOL_MISMATCH')
      const selected = captureEvaluationRetrievalSelection(lease),
        reader = createDurableRequestReader({ connection: input.connection, vaultId: input.vaultId }, selected.readInput, {
          fixedScoring: lease
        }),
        originals = new Map(selected.originals.map((original) => [rootKey(original.rootRef), original.snapshotHash])),
        anchors: OriginalAnchor[] = [],
        redundantNative = new Set<OriginalAnchor>(),
        uncertain = new Set<string>()
      let reasonCode: string | null = input.goldAtoms.length ? null : 'ZERO_GOLD_DENOMINATOR'
      try {
        const groups = new Map<string, { rootRef: (typeof reader.scope.members)[number]['rootRef']; chunks: string[] }>()
        for (const chunkId of selected.chunkIds) {
          const member = reader.scope.members.find((member) => member.chunkRevisionId === chunkId)
          if (!member) throw new Error('EVALUATION_RETRIEVAL_SELECTION_UNAVAILABLE')
          const key = rootKey(member.rootRef),
            group = groups.get(key) ?? { rootRef: member.rootRef, chunks: [] }
          group.chunks.push(chunkId)
          groups.set(key, group)
        }
        for (const group of groups.values()) {
          const read = reader.readChunks(group.rootRef, group.chunks),
            ir = read.revision.sourceIR,
            originalHash = originals.get(rootKey(group.rootRef))
          if (!ir || !originalHash || ir.snapshotHash !== originalHash) {
            reasonCode = 'RETRIEVAL_ORIGINAL_BINDING_INVALID'
            break
          }
          const aliases = createRetrievalCoordinateAliases(ir)
          for (const item of read.revision.units) {
            if (item.text === null || !item.unit.enabled || item.unit.projectionRole === 'navigation')
              throw new Error('EVALUATION_RETRIEVAL_SELECTION_UNAVAILABLE')
            const wholeAliases = aliases.forUnit(item.unit)
            for (const span of item.unit.orderedSpans) {
              if (span.sourceSnapshotHash !== originalHash) {
                reasonCode = 'RETRIEVAL_ORIGINAL_BINDING_INVALID'
                break
              }
              const map = ir.sourceMaps.find((map) => map.nativeSpan.unitId === span.unitId),
                whole = !span.textRange || (map && span.textRange.start === map.canonicalStart && span.textRange.end === map.canonicalEnd),
                anchor =
                  whole && span.location.validationStatus === 'verified' ? originalRetrievalAnchor({ ...span, textRange: undefined }) : null
              if (anchor) {
                anchors.push(anchor)
                if (wholeAliases.has(span)) redundantNative.add(anchor)
              } else uncertain.add(rootKey(span.rootRef))
            }
          }
        }
        const matches = input.goldAtoms.map((atom) => matchGoldEvidence(atom, retrievalAnchorsForGold(atom, anchors, redundantNative))),
          coveredN = matches.filter((match) => match.state === 'covered').length
        if (
          matches.some(
            (match, index) =>
              match.state === 'incomparable' || (match.state !== 'covered' && uncertain.has(rootKey(input.goldAtoms[index].rootRef)))
          )
        )
          reasonCode ??= 'RETRIEVAL_NATIVE_COORDINATES_INCOMPARABLE'
        reader.assertCurrent()
        assertEvaluationScoringLease(lease)
        const score = reasonCode ? null : coveredN / input.goldAtoms.length
        return {
          verdict:
            score === null
              ? { status: 'unscored', rawScore: null, effectiveScore: null, caseVerdict: 'unscored', reasonCode }
              : {
                  status: 'complete',
                  rawScore: score,
                  effectiveScore: score,
                  caseVerdict: score === 1 ? 'pass' : 'fail',
                  reasonCode: null
                },
          rawJudgment: {
            schemaVersion: protocol,
            k: RETRIEVAL_EVALUATION_TOP_K,
            metricVersion: RETRIEVAL_EVALUATION_METRIC,
            coordinateProjectionPolicy: RETRIEVAL_COORDINATE_ALIAS_POLICY,
            semanticJudgment: 'not_performed',
            selectedUnitN: selected.chunkIds.length,
            selectedChunkIds: selected.chunkIds,
            goldAtomN: input.goldAtoms.length,
            coveredAtomN: coveredN,
            matches,
            reasonCode
          }
        }
      } finally {
        reader.release()
      }
    }
  }
}
