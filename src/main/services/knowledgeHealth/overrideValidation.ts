import { isDeepStrictEqual } from 'node:util'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { ManualBoundaryConstraint } from '@shared/ragCore'
import type { RebaseSource, RebaseRevision } from './drafts'
import { prepareConstraintReplay, type ReplayedPatch } from './overridePatches'
import type { PlanRow, RebaseSnapshot } from './overrideSnapshots'
import type { ValidatedDraftPatch } from './draftValidation'

export type RebaseReplayDecisions = { replays: readonly ReplayedPatch[]; remappedOperations: ReadonlySet<string> }
export type ResolvedRebaseValue = { plan: PlanRow; source: RebaseSource; target: RebaseRevision; snapshot: RebaseSnapshot }

/** Pure validation data only. The caller owns the real stored plan, source
 * records and live grants; this result is not a queued/renderer receipt. */
export function validateResolvedSnapshot(
  value: ResolvedRebaseValue,
  validate: (patches: HealthPatch[], decisions: RebaseReplayDecisions) => ValidatedDraftPatch[]
) {
  const automatic = prepareConstraintReplay(value.source.groups, value.target),
    operations = new Map<string, { patch: HealthPatch; boundaries: ManualBoundaryConstraint[] }>(),
    remappedOperations = new Set<string>()
  for (const [index, entry] of value.snapshot.entries.entries()) {
    const source = value.source.constraints[index]
    if (entry.state !== 'mapped') continue
    if (!entry.patch || entry.patch.operationId !== source.patch.operationId || entry.patch.type !== source.patch.type)
      throw new Error('NO_PAYLOAD')
    const prior = operations.get(entry.patch.operationId),
      boundaries =
        entry.boundaries ??
        automatic.mappings.get(entry.patch.operationId)?.boundaries.filter((boundary) => boundary.id === entry.constraintId) ??
        []
    if (prior && !isDeepStrictEqual(prior.patch, entry.patch)) throw new Error('DRAFT_CONFLICT')
    operations.set(entry.patch.operationId, { patch: entry.patch, boundaries: [...(prior?.boundaries ?? []), ...boundaries] })
    if (entry.remapped) remappedOperations.add(entry.patch.operationId)
  }
  const replays = [...operations.values()],
    parsed = healthInputs.saveDraft.safeParse({
      ref: value.target.ref,
      baseRevisionId: value.plan.new_revision_id,
      expectedEditSequence: 0,
      patches: replays.map((item) => item.patch)
    })
  // Main-generated remaps must pass the same complete contract as requests;
  // never append a state which the durable reader cannot decode again.
  if (!parsed.success) throw new Error('INVALID_INPUT')
  const patches = parsed.data.patches,
    validated = validate(patches, { replays, remappedOperations })
  return { patches, validated }
}
