import {
  ClaimContextSchema,
  ClaimConditionComparisonSchema,
  type ClaimContext,
  type ClaimConditionComparison
} from '@shared/knowledgeClaims'

type Relation = ClaimConditionComparison['axes'][number]['relation']
const equal = (left: string, right: string) => left.normalize('NFKC').trim() === right.normalize('NFKC').trim()
function fieldRelation(left: ClaimContext['entity'], right: ClaimContext['entity']): Relation {
  return left.state === 'unknown' || right.state === 'unknown' ? 'unknown' : equal(left.text, right.text) ? 'same' : 'different'
}
function timeRelation(left: ClaimContext['effectiveTime'], right: ClaimContext['effectiveTime']): Relation {
  if (left.state === 'unknown' || right.state === 'unknown') return 'unknown'
  if (left.state === 'all_time' && right.state === 'all_time') return 'same'
  if (left.state === 'all_time' || right.state === 'all_time') return 'overlap'
  if ((left.to && right.from && left.to < right.from) || (right.to && left.from && right.to < left.from)) return 'disjoint'
  return left.from === right.from && left.to === right.to ? 'same' : 'overlap'
}

/** A conservative annotation comparison, never semantic verification. Values
 * stay untouched; dates and versions neither choose a winner nor authorize edits. */
export function compareClaimContexts(rawLeft: unknown, rawRight: unknown): ClaimConditionComparison {
  const left = ClaimContextSchema.parse(rawLeft),
    right = ClaimContextSchema.parse(rawRight),
    axes: ClaimConditionComparison['axes'] = [
      ...(['entity', 'field', 'value', 'condition', 'version'] as const).map((axis) => ({
        axis,
        relation: fieldRelation(left[axis], right[axis])
      })),
      { axis: 'effective_time', relation: timeRelation(left.effectiveTime, right.effectiveTime) }
    ],
    relation = (axis: ClaimConditionComparison['axes'][number]['axis']) => axes.find((value) => value.axis === axis)!.relation,
    state: ClaimConditionComparison['state'] =
      relation('entity') === 'different' || relation('field') === 'different'
        ? 'different_subjects'
        : axes.some((axis) => axis.relation === 'unknown')
          ? 'pending'
          : relation('condition') === 'different'
            ? 'conditions_differ'
            : relation('version') === 'different'
              ? 'versions_differ'
              : relation('effective_time') === 'disjoint'
                ? 'times_disjoint'
                : relation('value') === 'same'
                  ? 'same_recorded_value'
                  : 'potential_conflict'
  return ClaimConditionComparisonSchema.parse({
    state,
    axes,
    basis: 'recorded_annotations',
    semanticSupport: 'unverified',
    requiresHumanReview: true,
    automaticResolution: null,
    reasonCodes: [
      'ANNOTATIONS_NOT_FACTUAL_SUPPORT',
      ...(state === 'pending' ? ['COMPARISON_CONDITIONS_UNKNOWN'] : []),
      ...(state === 'potential_conflict' ? ['DIFFERENT_VALUES_REQUIRE_HUMAN_REVIEW'] : [])
    ]
  })
}
