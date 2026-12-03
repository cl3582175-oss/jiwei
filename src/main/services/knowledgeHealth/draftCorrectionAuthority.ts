import type Database from 'better-sqlite3'
import { z } from 'zod'
import { DomainIdSchema, type SourceIR, type SemanticUnit } from '@shared/ragCore'
import { payloadHash, payloadScopeKey } from '../../db/derivedPayloads'
import { createLogicalContentLayout } from '../../lib/logicalContent'
import { assertParserJobInput, type JobInputGuard } from './jobInput'
import { assertJobExecution, type JobContext, type JobExecutionLease } from '../jobs'
import type { RevisionBundle, OpenedRepresentationVault } from '../ai/representationStore'
import { projectionCoverage } from '../ai/projectionCoverage'
import { freeze } from '../ai/representationEncoding'
import type { ProjectionPlan } from '../ai/projections'
import type { FrozenDraftChange } from './draftChanges'

export const DraftCorrectionJobSchema = z.strictObject({ vaultId: z.string().min(1), previewId: DomainIdSchema, actor: z.string().min(1) })
export type DraftCorrectionJob = z.infer<typeof DraftCorrectionJobSchema>
/** Main-owned, attempt-bound capability. A preview/receipt is not this lease. */
export interface CorrectionBuildLease {
  readonly previewId: string
  readonly revisionId: string
}
type Binding = {
  connection: Database.Database
  vaultId: string
  execution: JobExecutionLease
  primary: JobInputGuard
  frozen: FrozenDraftChange
  build?: FrozenDraftChange
  parentRevisionId: string
  scope: string
  check(): void
  persistCheck(): void
}
const leases = new WeakMap<CorrectionBuildLease, Binding>()

export async function captureConfirmedCorrection(opened: OpenedRepresentationVault, ctx: JobContext, raw: DraftCorrectionJob) {
  const input = DraftCorrectionJobSchema.parse(raw),
    primary = ctx.inputGuard,
    execution = ctx.executionLease
  if (!primary || !execution || !ctx.jobId || !ctx.commit || input.vaultId !== opened.vaultId)
    throw new Error('CORRECTION_JOB_AUTHORITY_REQUIRED')
  assertParserJobInput(primary, opened.connection, opened.vaultId, execution)
  const row = opened.connection.prepare('SELECT kind,payload,status FROM jobs WHERE id=?').get(ctx.jobId) as
    { kind: string; payload: string; status: string } | undefined
  if (
    !row ||
    row.kind !== 'health.correction' ||
    row.status !== 'running' ||
    JSON.stringify(DraftCorrectionJobSchema.parse(JSON.parse(row.payload))) !== JSON.stringify(input)
  )
    throw new Error('CORRECTION_JOB_AUTHORITY_REQUIRED')
  // Dynamic imports keep the low-level write guard free of a store/draft cycle.
  const { RepresentationDrafts } = await import('./drafts'),
    { canBuildDraftChange, createFrozenCorrectionBindingCheck } = await import('./draftChanges'),
    owner = new RepresentationDrafts(opened.connection, opened.vaultId, input.actor),
    { base, frozen } = owner.readConfirmedChange(input.previewId, ctx.jobId)
  if (!canBuildDraftChange(frozen)) throw new Error('CORRECTION_PLAN_INCOMPLETE')
  const assertBindings = createFrozenCorrectionBindingCheck(opened, frozen)
  const check = () => {
    assertParserJobInput(primary, opened.connection, opened.vaultId, execution)
    if (
      ctx.jobId !== execution.jobId ||
      JSON.stringify(primary.proof.original) !== JSON.stringify(frozen.original) ||
      JSON.stringify(primary.proof.recipe) !== JSON.stringify(frozen.recipe) ||
      primary.proof.configurationHash !== frozen.configurationHash ||
      primary.proof.policyEpoch !== frozen.policyEpoch ||
      (primary.proof.embedding?.id ?? null) !== (frozen.profile?.id ?? null) ||
      (primary.proof.embedding?.epoch ?? null) !== frozen.compatibilityEpoch ||
      !primary.proof.persistenceScope ||
      payloadScopeKey(primary.proof.persistenceScope) !== payloadScopeKey(base.scope)
    )
      throw new Error('STALE_INPUT')
    assertBindings()
  }
  check()
  const lease = Object.freeze({ previewId: input.previewId, revisionId: frozen.materialization.revisionId })
  const persistCheck = () => {
    check()
    owner.readConfirmedChange(input.previewId, ctx.jobId!)
  }
  leases.set(lease, {
    connection: opened.connection,
    vaultId: opened.vaultId,
    execution,
    primary,
    frozen,
    parentRevisionId: base.revision.revision.id,
    scope: payloadScopeKey(base.scope),
    check,
    persistCheck
  })
  return {
    lease,
    frozen,
    base,
    readBuild: () => assertCorrectionCurrent(lease, opened, execution),
    assertCurrent: check,
    assertPersist: persistCheck,
    dispose: () => leases.delete(lease)
  }
}

export function assertCorrectionPlan(
  lease: CorrectionBuildLease,
  opened: OpenedRepresentationVault,
  execution: JobExecutionLease,
  sourceIR: SourceIR,
  units: readonly SemanticUnit[],
  revisionId: string
) {
  const binding = leases.get(lease)
  if (!binding || binding.connection !== opened.connection || binding.vaultId !== opened.vaultId || binding.execution !== execution)
    throw new Error('CORRECTION_JOB_AUTHORITY_REQUIRED')
  assertJobExecution(execution, opened.connection, opened.vaultId)
  binding.check()
  const frozen = binding.build ?? binding.frozen,
    expected = frozen.materialization
  if (
    revisionId !== lease.revisionId ||
    JSON.stringify(sourceIR) !== JSON.stringify(expected.sourceIR) ||
    JSON.stringify(units) !== JSON.stringify(expected.units)
  )
    throw new Error('CORRECTION_PLAN_BINDING_MISMATCH')
  return frozen
}

export function assertCorrectionCurrent(lease: CorrectionBuildLease, opened: OpenedRepresentationVault, execution: JobExecutionLease) {
  const binding = leases.get(lease)
  if (!binding || binding.connection !== opened.connection || binding.vaultId !== opened.vaultId || binding.execution !== execution)
    throw new Error('CORRECTION_JOB_AUTHORITY_REQUIRED')
  binding.check()
  return binding.build ?? binding.frozen
}

/** Attach the exact projections measured during this confirmed attempt.
 * The saved preview remains a local, immutable logical draft. */
export async function bindCloudCorrectionProjection(
  lease: CorrectionBuildLease,
  opened: OpenedRepresentationVault,
  execution: JobExecutionLease,
  projectionPlan: ProjectionPlan
) {
  assertCorrectionCurrent(lease, opened, execution)
  const binding = leases.get(lease)!,
    frozen = binding.frozen,
    { projectionMatchesDraft } = await import('./draftChanges')
  assertCorrectionCurrent(lease, opened, execution)
  if (
    binding.build ||
    frozen.preview.projectionChanges.state !== 'pending_cloud' ||
    frozen.profile?.model.mode !== 'remote' ||
    !projectionMatchesDraft(frozen, projectionPlan)
  )
    throw new Error('CORRECTION_PLAN_BINDING_MISMATCH')
  const { sourceIR, units } = frozen.materialization
  binding.build = freeze({
    ...frozen,
    projectionPlan,
    materialization: {
      ...frozen.materialization,
      sourceIR: { ...sourceIR, contentInventory: projectionCoverage(sourceIR, units, projectionPlan) }
    }
  })
  return binding.build
}

export function assertCorrectionRevision(
  lease: CorrectionBuildLease | undefined,
  opened: OpenedRepresentationVault,
  execution: JobExecutionLease,
  bundle: RevisionBundle
) {
  if (!lease) throw new Error('CORRECTION_JOB_AUTHORITY_REQUIRED')
  const frozen = assertCorrectionPlan(
      lease,
      opened,
      execution,
      bundle.sourceIR,
      bundle.units.map((item) => item.unit),
      bundle.revision.id
    ),
    binding = leases.get(lease)!,
    layout = createLogicalContentLayout(
      bundle.sourceIR,
      bundle.units.map((item) => item.unit),
      bundle.revision.id
    )
  binding.persistCheck()
  if (
    bundle.origin !== 'human' ||
    bundle.revision.vaultId !== opened.vaultId ||
    bundle.parentRevision?.id !== binding.parentRevisionId ||
    bundle.parentRevision.vaultId !== opened.vaultId ||
    bundle.author !== frozen.actor ||
    bundle.recipeId !== frozen.recipe?.id ||
    bundle.sourceEpoch !== frozen.original.sourceEpoch ||
    payloadScopeKey(bundle.scope) !== binding.scope ||
    payloadHash(bundle.artifactBytes) !== bundle.sourceIR.artifactHash ||
    bundle.reasonCode !== 'HUMAN_CORRECTION'
  )
    throw new Error('CORRECTION_PLAN_BINDING_MISMATCH')
  for (const item of bundle.units) {
    const body = layout.content(layout.bodies.get(item.unit.unitId)!)
    if (
      item.stableOwner.type !== 'semantic_unit' ||
      item.stableOwner.id !== item.unit.unitId ||
      item.text !== body ||
      item.contentHash !== payloadHash(body)
    )
      throw new Error('CORRECTION_PLAN_BINDING_MISMATCH')
  }
  const projections = frozen.projectionPlan!.result.data!,
    inputs = new Map(frozen.projectionPlan!.inputs.map((item) => [item.projectionId, item.input]))
  if (bundle.projections.length !== projections.length) throw new Error('CORRECTION_PLAN_BINDING_MISMATCH')
  for (let i = 0; i < bundle.projections.length; i++) {
    const item = bundle.projections[i],
      expected = projections[i],
      input = inputs.get(expected.projectionId)!
    if (
      JSON.stringify(item.projection) !== JSON.stringify(expected) ||
      Buffer.from(item.actualInput).toString() !== input.text ||
      item.representationContextHash !== input.representationContextHash
    )
      throw new Error('CORRECTION_PLAN_BINDING_MISMATCH')
  }
}
