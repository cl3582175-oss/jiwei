import { z } from 'zod'
import { AnswerReadingInspectionSchema } from '@shared/answerEvidence'
import type { Q0JudgeReference } from './judgeProtocol'

export const JUDGE_ANSWER_READING_CONTRACT = 'accepted-answer-reading-v1'

const count = z.number().int().nonnegative().safe()
const recordedSource = z
  .object({
    root: z.object({ type: z.enum(['source', 'note']), id: z.string().min(1) }),
    versionId: z.string().min(1),
    scope: z.literal('selected_input'),
    unit: z.literal('text_unit'),
    state: z.enum(['full', 'partial', 'unread', 'unknown']),
    availableTextUnits: count.nullable(),
    readTextUnits: count,
    partiallyReadTextUnits: count,
    knownContentComplete: z.boolean(),
    reasonCodes: z.unknown().optional()
  })
  .refine(({ state, availableTextUnits, readTextUnits, partiallyReadTextUnits, knownContentComplete }) => {
    const available = availableTextUnits ?? 0
    return (
      readTextUnits <= available &&
      partiallyReadTextUnits <= available - readTextUnits &&
      (state !== 'unread' || readTextUnits + partiallyReadTextUnits === 0) &&
      knownContentComplete === (state === 'full') &&
      (state !== 'full' || (available > 0 && readTextUnits === available))
    )
  })

const recordedAnswer = z.object({
  modelTransport: z.object({
    evaluationEvidenceCoverage: z.object({
      version: z.literal('evidence-coverage-v1'),
      inputBasis: z.literal('accepted_transport'),
      sources: z.array(z.unknown()),
      readingInspection: AnswerReadingInspectionSchema
    })
  })
})

/** The scoring lease owns the frozen answer context. Disclose only counts for
 * selected versions with an accepted receipt and a matching judge reference. */
export function projectJudgeAnswerReading(context: string | null, references: readonly Q0JudgeReference[], includeSourceLimits = false) {
  let recorded: z.infer<typeof recordedAnswer>
  try {
    recorded = recordedAnswer.parse(JSON.parse(context ?? 'null'))
  } catch {
    return null
  }
  const { sources, readingInspection } = recorded.modelTransport.evaluationEvidenceCoverage
  const parsed = sources.flatMap((source) => {
    const value = recordedSource.safeParse(source)
    return value.success ? [value.data] : []
  })
  const observed = readingInspection.inputs.flatMap(({ rootRef, versionId, state, reading }) => {
    if (!versionId || state !== 'selected' || !['read', 'unread'].includes(reading.state)) return []
    const matching = parsed.filter(
      ({ root, versionId: version }) => root.type === rootRef.entityType && root.id === rootRef.entityId && version === versionId
    )
    if (matching.length !== 1) return []
    const { state: scope, availableTextUnits, readTextUnits, partiallyReadTextUnits, knownContentComplete } = matching[0]
    if ((scope === 'unread') !== (reading.state === 'unread')) return []
    const referenceIds = references.flatMap(({ id, original }) => {
      const root = original?.rootRef
      return root?.vaultId === rootRef.vaultId && root.entityType === rootRef.entityType && root.entityId === rootRef.entityId ? [id] : []
    })
    // An original can be unavailable to the answerer and still be available
    // to the independently authorized judge.
    const reasons = matching[0].reasonCodes
    const originalUnavailable =
      includeSourceLimits &&
      !knownContentComplete &&
      Array.isArray(reasons) &&
      reasons.every((reason) => typeof reason === 'string') &&
      reasons.includes('ORIGINAL_CONTENT_UNAVAILABLE')
    return referenceIds.length
      ? [
          {
            referenceIds,
            state: scope,
            availableTextUnits,
            readTextUnits,
            partiallyReadTextUnits,
            knownContentComplete,
            ...(originalUnavailable ? { originalAccess: 'unavailable_to_answerer' as const } : {})
          }
        ]
      : []
  })
  // A reference must resolve to one observation or remain unknown.
  const claims = new Map<string, number>()
  for (const row of observed) for (const id of row.referenceIds) claims.set(id, (claims.get(id) ?? 0) + 1)
  const bound = observed.filter(({ referenceIds }) => referenceIds.every((id) => claims.get(id) === 1))
  return bound.length ? { basis: 'accepted_transport' as const, sources: bound } : null
}
