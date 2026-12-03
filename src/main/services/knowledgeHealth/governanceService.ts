import { z, ZodError } from 'zod'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { HealthOutputs } from '@shared/knowledgeHealth'
import { readCurrentUserId, userId } from '../device'
import { healthContext, healthOperation } from './healthContext'
import { DuplicateGroupsService } from './duplicates'
import { isRegisteredDomainOperation } from './registeredDomainProtocol'
import { activeHealthRegistryId, registeredDomain, registeredGovernance } from './vaultReader'
import { GovernanceReader } from './governance'
import { GovernanceTargetReader } from './governanceTargets'
import { previewGapGovernance, confirmGapGovernance } from './gaps'
import {
  previewDuplicateGovernance,
  confirmDuplicateGovernance,
  previewHistoryGovernance,
  confirmHistoryGovernance
} from './governanceFacade'
import { previewConflictGovernanceIn, confirmConflictGovernanceIn } from './claims'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { readManualDraftsIn, saveManualDraftsIn } from './manualDrafts'

type DuplicateOperation =
  | 'readDuplicateUnits'
  | 'readDuplicateUnitText'
  | 'readDuplicateGroups'
  | 'readDuplicateGroupMembers'
  | 'readDuplicateReviewHistory'
  | 'previewDuplicateReview'
  | 'confirmDuplicateReview'

function duplicateOperation<K extends DuplicateOperation>(
  name: K,
  raw: HealthInput<K>,
  run: (owner: DuplicateGroupsService, input: HealthInput<K>) => HealthOutputs[K] | Promise<HealthOutputs[K]>
) {
  return healthOperation(name, raw, async (input) => {
    if (isRegisteredDomainOperation(name) && input.vaultId !== activeHealthRegistryId()) {
      const actor = readCurrentUserId()
      if (!actor) throw new Error('PERMISSION_CHANGED')
      return registeredDomain(name, input, actor) as Promise<HealthOutputs[K]>
    }
    const context = healthContext(),
      actor = userId()
    if (context.vaultId !== input.vaultId) throw new Error('WRONG_VAULT')
    try {
      const data = await run(new DuplicateGroupsService({ connection: context.connection, vaultId: context.vaultId }, actor), input),
        after = healthContext()
      if (after.vaultId !== context.vaultId || after.connection !== context.connection) throw new Error('WRONG_VAULT')
      if (userId() !== actor) throw new Error('PERMISSION_CHANGED')
      return data
    } catch (cause) {
      if (cause instanceof z.ZodError || cause instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause })
      const code = cause instanceof Error ? cause.message : ''
      if (['DUPLICATE_GROUP_UNAVAILABLE', 'SELECTED_CHUNKS_UNAVAILABLE'].includes(code)) throw new Error('RESTRICTED', { cause })
      if (['DUPLICATE_SELECTION', 'INVALID_DUPLICATE_REVIEW'].includes(code)) throw new Error('INVALID_INPUT', { cause })
      if (['UNDO_NOT_CURRENT', 'IDEMPOTENCY_CONFLICT'].includes(code)) throw new Error('DRAFT_CONFLICT', { cause })
      if (code === 'RETENTION_CHANGED') throw new Error('PERMISSION_CHANGED', { cause })
      throw cause
    }
  })
}

export function readDuplicateUnits(raw: HealthInput<'readDuplicateUnits'>) {
  return duplicateOperation('readDuplicateUnits', raw, (owner, { vaultId: _vaultId, ...selector }) => owner.units(selector))
}

export function readDuplicateUnitText(raw: HealthInput<'readDuplicateUnitText'>) {
  return duplicateOperation('readDuplicateUnitText', raw, (owner, { vaultId: _vaultId, ...selector }) => owner.unitText(selector))
}

export function readDuplicateGroups(raw: HealthInput<'readDuplicateGroups'>) {
  return duplicateOperation('readDuplicateGroups', raw, (owner, { vaultId: _vaultId, ...selector }) => owner.groups(selector))
}

export function readDuplicateGroupMembers(raw: HealthInput<'readDuplicateGroupMembers'>) {
  return duplicateOperation('readDuplicateGroupMembers', raw, (owner, { vaultId: _vaultId, ...selector }) => owner.members(selector))
}

export function readDuplicateReviewHistory(raw: HealthInput<'readDuplicateReviewHistory'>) {
  return duplicateOperation('readDuplicateReviewHistory', raw, (owner, { vaultId: _vaultId, ...selector }) => owner.history(selector))
}

export function previewDuplicateReview(raw: HealthInput<'previewDuplicateReview'>) {
  return duplicateOperation('previewDuplicateReview', raw, (owner, { action }) => owner.preview(action))
}

export function confirmDuplicateReview(raw: HealthInput<'confirmDuplicateReview'>) {
  return duplicateOperation('confirmDuplicateReview', raw, (owner, { previewToken, idempotencyKey }) =>
    owner.confirm({ previewToken, idempotencyKey })
  )
}

async function governanceResult<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (cause) {
    if (cause instanceof ZodError) throw new Error('INVALID_INPUT', { cause })
    const code = cause instanceof Error ? cause.message : ''
    if (code === 'IDEMPOTENCY_CONFLICT') throw new Error('STALE_PREVIEW', { cause })
    if (code === 'DUPLICATE_GROUP_UNAVAILABLE') throw new Error('RESTRICTED', { cause })
    if (/^(?:CLAIM_|CONFLICT_).*(?:UNAVAILABLE|CHANGED)$/.test(code)) throw new Error('RESTRICTED', { cause })
    if (['ROLLBACK_BLOCKED', 'ROLLBACK_CONFLICTING_WORK', 'ROLLBACK_INTEGRITY_FAILED', 'QUALITY_GATE_BLOCKED'].includes(code))
      throw new Error('GATE_BLOCKED', { cause })
    if (code === 'GATE_POLICY_UNCONFIGURED') throw new Error('GATE_UNCONFIGURED', { cause })
    if (
      ['ROLLBACK_TARGET_UNAVAILABLE', 'ROLLBACK_PUBLICATION_MISMATCH', 'PUBLICATION_CONFIRMATION_RACED', 'PREVIEW_UNAVAILABLE'].includes(
        code
      )
    )
      throw new Error('STALE_PREVIEW', { cause })
    throw cause
  }
}

export function lineage(raw: HealthInput<'lineage'>) {
  return healthOperation('lineage', raw, (input) => {
    if (input.ref.vaultId !== activeHealthRegistryId()) {
      const actor = readCurrentUserId()
      if (!actor) throw new Error('PERMISSION_CHANGED')
      return registeredGovernance('lineage', input, actor)
    }
    const { connection, vaultId } = healthContext()
    if (input.ref.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    return new GovernanceReader(connection, vaultId, userId()).lineage(input)
  })
}

export function history(raw: HealthInput<'history'>) {
  return healthOperation('history', raw, (input) => {
    if (input.ref.vaultId !== activeHealthRegistryId()) {
      const actor = readCurrentUserId()
      if (!actor) throw new Error('PERMISSION_CHANGED')
      return registeredGovernance('history', input, actor)
    }
    const { connection, vaultId } = healthContext()
    if (input.ref.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    return new GovernanceReader(connection, vaultId, userId()).history(input)
  })
}

export function governanceDetail(raw: HealthInput<'governanceDetail'>) {
  return healthOperation('governanceDetail', raw, (input) => {
    const { connection, vaultId } = healthContext()
    return new GovernanceTargetReader({ connection, vaultId }, userId()).detail(input)
  })
}

export function previewGovernance(raw: HealthInput<'previewGovernance'>) {
  return healthOperation('previewGovernance', raw, async (input) => {
    if (input.type === 'similarity_mark' || input.type === 'preferred_source') {
      const { connection, vaultId } = healthContext()
      return governanceResult(() => previewDuplicateGovernance({ connection, vaultId }, userId(), input))
    }
    if (input.type === 'conflict_review') {
      const { connection, vaultId } = healthContext()
      return governanceResult(() => previewConflictGovernanceIn({ connection, vaultId }, userId(), input))
    }
    if (input.type === 'history_restore') {
      const { connection, vaultId } = healthContext()
      return governanceResult(() => previewHistoryGovernance({ connection, vaultId }, userId(), input))
    }
    if (input.type !== 'gap_status') throw new Error('UNSUPPORTED')
    const result = await previewGapGovernance(input)
    if (!result.ok) throw new Error(result.error.code)
    return result.data
  })
}

export function confirmGovernance(raw: HealthInput<'confirmGovernance'>) {
  return healthOperation('confirmGovernance', raw, async (input) => {
    const context = healthContext(),
      row = context.connection.prepare('SELECT action FROM change_previews WHERE id=?').get(input.previewToken) as
        { action: string } | undefined
    if (!row) throw new Error('STALE_PREVIEW')
    if (row.action === 'similarity_review') return governanceResult(() => confirmDuplicateGovernance(context, userId(), input))
    if (row.action === 'conflict_review') return governanceResult(() => confirmConflictGovernanceIn(context, userId(), input))
    if (row.action === 'rollback') return governanceResult(() => confirmHistoryGovernance(context, userId(), input))
    if (row.action !== 'gap_status') throw new Error('UNSUPPORTED')
    const result = await confirmGapGovernance(input)
    if (!result.ok) throw new Error(result.error.code)
    return result.data
  })
}

type ManualDraftOperation = 'readManualDrafts' | 'saveManualDrafts'

function manualDraftOperation<K extends ManualDraftOperation>(
  name: K,
  raw: HealthInput<K>,
  run: (opened: OpenedRepresentationVault, actor: string, input: HealthInput<K>) => HealthOutputs[K] | Promise<HealthOutputs[K]>
) {
  return healthOperation(name, raw, async (input) => {
    const context = healthContext(),
      actor = readCurrentUserId()
    if (!actor) throw new Error('PERMISSION_CHANGED')
    if (context.vaultId !== input.vaultId) throw new Error('WRONG_VAULT')
    try {
      const data = await run({ connection: context.connection, vaultId: context.vaultId }, actor, input),
        after = healthContext()
      if (after.vaultId !== context.vaultId || after.connection !== context.connection) throw new Error('WRONG_VAULT')
      if (readCurrentUserId() !== actor) throw new Error('PERMISSION_CHANGED')
      return data
    } catch (cause) {
      if (cause instanceof z.ZodError || cause instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause })
      const code = cause instanceof Error ? cause.message : ''
      if (
        /^(?:CLAIM|CONFLICT)_[A-Z_]+_CHANGED$/.test(code) ||
        ['MANUAL_DRAFT_AUTHORITY_CHANGED', 'MANUAL_DRAFT_SNAPSHOT_CHANGED'].includes(code)
      )
        throw new Error('STALE_INPUT', { cause })
      if (['DUPLICATE_SELECTION', 'INVALID_DUPLICATE_REVIEW', 'CLAIM_RANGE_UNAVAILABLE'].includes(code))
        throw new Error('INVALID_INPUT', { cause })
      if (
        /^(?:CLAIM|CONFLICT|MANUAL_DRAFT)_[A-Z_]*(?:UNAVAILABLE|RESTRICTED)$/.test(code) ||
        ['DUPLICATE_GROUP_UNAVAILABLE', 'SELECTED_CHUNKS_UNAVAILABLE', 'MANUAL_DRAFT_OWNER_CHANGED'].includes(code)
      )
        throw new Error('RESTRICTED', { cause })
      if (code === 'RETENTION_CHANGED' || code === 'ACTOR_REQUIRED') throw new Error('PERMISSION_CHANGED', { cause })
      throw cause
    }
  })
}

export function readManualDrafts(raw: HealthInput<'readManualDrafts'>) {
  return manualDraftOperation('readManualDrafts', raw, readManualDraftsIn)
}

export function saveManualDrafts(raw: HealthInput<'saveManualDrafts'>) {
  return manualDraftOperation('saveManualDrafts', raw, saveManualDraftsIn)
}
