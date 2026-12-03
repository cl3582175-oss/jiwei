import type { ManualFormBucket, ManualFormSelector } from '@shared/knowledgeManualForms'
import { healthLocation, type HealthSession } from './location'
/** Called by the actual form's record path. The selector retains original
 * version identities; the complete draft is validated when the user retains. */
export function updateManualFormDraft(bucket: ManualFormBucket, key: string, value: unknown | null, selector: ManualFormSelector): void {
  const state = healthLocation.getSnapshot()
  if (!state.vaultId || state.vaultId !== selector.vaultId) throw new Error('MANUAL_DRAFT_WRONG_VAULT')
  const records: Record<string, unknown> = { ...state.session[bucket] },
    selectors: Record<string, ManualFormSelector> = { ...state.session.manualFormSelectors?.[bucket] }
  if (value === null) {
    delete records[key]
    delete selectors[key]
  } else {
    Object.assign(records, { [key]: value })
    selectors[key] = structuredClone(selector)
  }
  healthLocation.updateSession({
    [bucket]: records,
    manualFormSelectors: { ...state.session.manualFormSelectors, [bucket]: selectors }
  } as Partial<HealthSession>)
}
