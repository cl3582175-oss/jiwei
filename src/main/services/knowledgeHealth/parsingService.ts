import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import { RepresentationDrafts } from './drafts'
import { healthContext, healthOperation } from './healthContext'
import { userId } from '../device'
import { notifyHealthCommit } from './notifications'
import { RepresentationOverrides } from './overrides'
import { RepresentationUnitMaps } from './unitMap'
import { z } from 'zod'
import type { HealthOutputs, HealthErrorCode } from '@shared/knowledgeHealth'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { workResult } from './evaluationService'
import { listStrategyVersions, readStrategyComparison, readAuxiliaryMetadata } from './strategies'
import { readStrategyBuildContext } from './strategyWork'
import { MultimodalReader } from './multimodal'
import * as references from './independentMediaReferences'

function currentDrafts() {
  const { connection, vaultId } = healthContext()
  return { owner: new RepresentationDrafts(connection, vaultId, userId()), vaultId }
}

export function saveDraft(raw: HealthInput<'saveDraft'>) {
  return healthOperation('saveDraft', raw, () => {
    const { owner, vaultId } = currentDrafts(),
      result = owner.save(raw)
    notifyHealthCommit('draft', vaultId)
    return result
  })
}

export function loadDraft(raw: HealthInput<'loadDraft'>) {
  return healthOperation('loadDraft', raw, () => currentDrafts().owner.load(raw))
}

export function loadParsingWorkspace(raw: HealthInput<'loadParsingWorkspace'>) {
  return healthOperation('loadParsingWorkspace', raw, (input) => currentDrafts().owner.workspace(input))
}

export function editDraft(raw: HealthInput<'editDraft'>) {
  return healthOperation('editDraft', raw, () => {
    const { owner, vaultId } = currentDrafts(),
      result = owner.edit(raw)
    notifyHealthCommit('draft', vaultId)
    return result
  })
}

export function discardDraft(raw: HealthInput<'discardDraft'>) {
  return healthOperation('discardDraft', raw, () => {
    const { owner, vaultId } = currentDrafts(),
      result = owner.discard(raw)
    notifyHealthCommit('draft', vaultId)
    return result
  })
}

export function previewChange(raw: HealthInput<'previewChange'>) {
  return healthOperation('previewChange', raw, (input) => currentDrafts().owner.previewChange(input))
}

export function confirmChange(raw: HealthInput<'confirmChange'>) {
  return healthOperation('confirmChange', raw, async (input) => {
    const { owner, vaultId } = currentDrafts(),
      result = await owner.confirmChange(input)
    notifyHealthCommit('candidate', vaultId, [result.candidateManifestId])
    return result
  })
}

function currentOverrides() {
  const { connection, vaultId } = healthContext()
  return { owner: new RepresentationOverrides(connection, vaultId, userId()), vaultId }
}

export function overrideConflicts(raw: HealthInput<'overrideConflicts'>) {
  return healthOperation('overrideConflicts', raw, (input) => currentOverrides().owner.conflicts(input))
}

export function prepareOverrideRebase(raw: HealthInput<'prepareOverrideRebase'>) {
  return healthOperation('prepareOverrideRebase', raw, (input) => {
    const { owner, vaultId } = currentOverrides(),
      result = owner.prepareAndAdopt(input)
    notifyHealthCommit('draft', vaultId)
    return result
  })
}

export function cancelOverrideRebase(raw: HealthInput<'cancelOverrideRebase'>) {
  return healthOperation('cancelOverrideRebase', raw, (input) => {
    const { owner, vaultId } = currentOverrides(),
      result = owner.cancel(input)
    notifyHealthCommit('draft', vaultId)
    return result
  })
}

export function resolveOverrideConflict(raw: HealthInput<'resolveOverrideConflict'>) {
  return healthOperation('resolveOverrideConflict', raw, (input) => {
    const { owner, vaultId } = currentOverrides(),
      result = owner.resolveAndAdopt(input)
    notifyHealthCommit('draft', vaultId)
    return result
  })
}

export function unitMap(raw: HealthInput<'unitMap'>) {
  return healthOperation('unitMap', raw, (input) => {
    const { connection, vaultId } = healthContext()
    return new RepresentationUnitMaps(connection, vaultId, userId()).read(input)
  })
}

type StrategyOperation = 'strategyVersions' | 'strategyComparison' | 'auxiliaryMetadata' | 'strategyBuildContext'

function readStrategy<K extends StrategyOperation>(
  name: K,
  raw: HealthInput<K>,
  run: (opened: OpenedRepresentationVault, actor: string, input: HealthInput<K>) => Promise<HealthOutputs[K]>
) {
  return healthOperation(name, raw, async (input) => {
    const owner = healthContext()
    if (owner.vaultId !== input.ref.vaultId) throw new Error('WRONG_VAULT')
    let result: HealthOutputs[K]
    try {
      result = await workResult(() => run({ connection: owner.connection, vaultId: owner.vaultId }, userId(), input))
    } catch (cause) {
      if (cause instanceof z.ZodError || cause instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause })
      throw cause
    }
    const current = healthContext()
    if (current.connection !== owner.connection || current.vaultId !== owner.vaultId) throw new Error('WRONG_VAULT')
    return result
  })
}

export function strategyVersions(raw: HealthInput<'strategyVersions'>) {
  return readStrategy('strategyVersions', raw, listStrategyVersions)
}

export function strategyComparison(raw: HealthInput<'strategyComparison'>) {
  return readStrategy('strategyComparison', raw, readStrategyComparison)
}

export function auxiliaryMetadata(raw: HealthInput<'auxiliaryMetadata'>) {
  return readStrategy('auxiliaryMetadata', raw, readAuxiliaryMetadata)
}

export function strategyBuildContext(raw: HealthInput<'strategyBuildContext'>) {
  return readStrategy('strategyBuildContext', raw, readStrategyBuildContext)
}

type MultimodalOperation = 'readMultimodalVerification' | 'listSpeakerReferenceChoices'

function readMultimodal<K extends MultimodalOperation>(
  name: K,
  raw: HealthInput<K>,
  run: (reader: MultimodalReader, input: HealthInput<K>) => HealthOutputs[K]
) {
  return healthOperation(name, raw, (input) => {
    const owner = healthContext()
    if (owner.vaultId !== input.ref.vaultId) throw new Error('WRONG_VAULT')
    try {
      // Both owners complete within a read transaction; no job, profile
      // initialization, grant or draft writer is created by this adapter.
      return run(new MultimodalReader({ connection: owner.connection, vaultId: owner.vaultId }, userId()), input)
    } catch (cause) {
      if (cause instanceof z.ZodError || cause instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause })
      throw cause
    }
  })
}

export function readMultimodalVerification(raw: HealthInput<'readMultimodalVerification'>) {
  return readMultimodal('readMultimodalVerification', raw, (reader, input) => reader.read(input))
}

export function listSpeakerReferenceChoices(raw: HealthInput<'listSpeakerReferenceChoices'>) {
  return readMultimodal('listSpeakerReferenceChoices', raw, (reader, input) => reader.listSpeakerReferenceChoices(input))
}

type MediaReferenceOperation = 'prepareIndependentMediaReference' | 'saveIndependentMediaReference' | 'readIndependentMediaReference'

const errors: Record<string, HealthErrorCode> = {
  UNSUPPORTED: 'UNSUPPORTED',
  INVALID_RANGE: 'INVALID_INPUT',
  ORIGINAL_CHANGED: 'STALE_INPUT',
  RESTRICTED: 'RESTRICTED',
  UNAVAILABLE: 'NOT_FOUND',
  CONFLICT: 'STALE_INPUT',
  REQUEST_CHANGED: 'STALE_INPUT',
  RESOURCE_LIMIT: 'RESOURCE_LIMIT',
  ACTOR_REQUIRED: 'INVALID_INPUT'
}

function operation<K extends MediaReferenceOperation>(
  name: K,
  raw: HealthInput<K>,
  run: (opened: OpenedRepresentationVault, input: HealthInput<K>) => Promise<HealthOutputs[K]> | HealthOutputs[K]
) {
  return healthOperation(name, raw, async (input) => {
    const owner = healthContext()
    if (owner.vaultId !== input.ref.vaultId) throw new Error('WRONG_VAULT')
    try {
      const result = await run({ connection: owner.connection, vaultId: owner.vaultId }, input),
        current = healthContext()
      if (current.connection !== owner.connection || current.vaultId !== owner.vaultId) throw new Error('WRONG_VAULT')
      return result
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : '',
        mapped = cause instanceof z.ZodError ? 'INVALID_INPUT' : errors[code.replace(/^INDEPENDENT_MEDIA_REFERENCE_/, '')]
      if (mapped) throw new Error(mapped, { cause })
      throw cause
    }
  })
}

export function prepareIndependentMediaReference(raw: HealthInput<'prepareIndependentMediaReference'>) {
  return operation('prepareIndependentMediaReference', raw, (opened, input) => references.prepareIndependentMediaReference(opened, input))
}

export function saveIndependentMediaReference(raw: HealthInput<'saveIndependentMediaReference'>) {
  return operation('saveIndependentMediaReference', raw, (opened, input) =>
    references.saveIndependentMediaReference(opened, userId(), input)
  )
}

export function readIndependentMediaReference(raw: HealthInput<'readIndependentMediaReference'>) {
  return operation('readIndependentMediaReference', raw, async (opened, input) => {
    const lease = await references.readIndependentMediaReference(opened, input)
    lease.assertCurrent()
    return lease.reference
  })
}
