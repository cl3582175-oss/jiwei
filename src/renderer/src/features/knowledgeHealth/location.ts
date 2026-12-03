import { settingsTransition, type createSettingsTransition, type SettingsField } from '../../lib/settingsTransition'
import {
  defaultHealthLocationPrefs,
  type HealthFilters,
  type HealthScope,
  type SourceRef,
  type HealthLocationPrefs,
  type HealthLocationResult,
  type HealthResult
} from '@shared/knowledgeHealth'
import type { DatasetCaseDraft } from '@shared/knowledgeHealth'
import type { FEEDBACK_TYPES } from '@shared/knowledgeHealth'
import { HealthLocationPrefsSchema } from '@shared/knowledgeHealthSchemas'
import type { EvaluationDefinitionFormDraft, EvaluationRunFormDraft, EvaluationRunJob } from './evaluationForms'
import type { JudgeStudyFormDraft, JudgeHumanReviewFormDraft } from './judgeCalibrationForms'
import type { EvaluationAttributionFormDraft } from './evaluationAttributionForms'
import type { ClaimReviewSessionDraft } from './claimReviewForms'
import type { GovernanceTarget } from '@shared/knowledgeGovernance'
import type { DuplicateDraftSnapshot } from './duplicateDraft'
import {
  ManualDraftReceiptSchema,
  ManualDraftsViewSchema,
  type ManualDraftEntry,
  type ManualDraftReceipt,
  type ManualDraftsView
} from '@shared/knowledgeManualDrafts'
import type { ManualFormBucket, ManualFormSelector } from '@shared/knowledgeManualForms'
import type { SaveIndependentMediaReferenceInput } from '@shared/knowledgeIndependentMediaReference'
import {
  collectSessionManualDrafts,
  manualDraftSnapshotHash,
  restoreSessionManualDrafts,
  sessionHasManualDrafts,
  sessionManualDraftsCanPersist
} from './manualDraftSession'

export type AnswerTarget = { vaultId: string; messageId: string; conversationId: string; citationNo: number | null }
/** Existing chat callers resolve their omitted vault against the actual active
 * owner. A registered lineage target may resolve its conversation by reading
 * the explicitly named vault; session state always stores the complete owner. */
export type AnswerTargetRequest = { vaultId?: string; messageId: string; conversationId?: string; citationNo: number | null }
export type FeedbackDraft = { type: (typeof FEEDBACK_TYPES)[number]; note: string; evidenceRefs: string[]; retained: boolean }
export type FeedbackCaseDraft = { question: string; expectedAnswer: string; evidenceRefs: string[]; retained: boolean }
export type DatasetFormDraft = {
  name: string
  cases: { value: DatasetCaseDraft; scope: string; gold: string; rubric: string; pending: string }[]
  selected: number
  retained: boolean
}
export type GateCaseRuleForm = {
  caseId: string
  metric: string
  direction: 'at_least' | 'at_most'
  threshold: string
  minimumSamples: string
}
export type GateScenarioRuleForm = {
  scenario: string
  metric: string
  definitionVersion: string
  direction: 'at_least' | 'at_most'
  threshold: string
  minimumSamples: string
  unit: string
}
export type GatePolicyFormDraft = {
  basePolicyVersion: string | null
  mandatoryChecks: ('integrity' | 'authorization' | 'citations' | 'coverage' | 'budget')[]
  caseRules: GateCaseRuleForm[]
  scenarioRules: GateScenarioRuleForm[]
  retained: boolean
}
export type HealthSettingsTarget = { tab: 'knowledge-health'; location?: Partial<HealthLocationPrefs>; answerTarget?: AnswerTargetRequest }
/** Transient controls share the location lifetime, never its durable preferences. */
export type HealthSession = {
  independentMediaReferenceDrafts?: Record<
    string,
    {
      originalHash: string
      referenceId: string
      transcript: string
      basis: string
      confirmedIndependentListening: boolean
      retained: boolean
      pendingSubmission?: SaveIndependentMediaReferenceInput
    }
  >
  issueResolutionDrafts: Record<
    string,
    {
      evalRunId?: string
      caseId?: string
      verificationRunId?: string
      note: string
      originalsCompared: boolean
      newAnswerCompared: boolean
      retained: boolean
    }
  >
  scope: HealthScope
  search: string
  overviewFiltersOpen?: boolean
  sourceCursors: (string | undefined)[]
  issueCursors: (string | undefined)[]
  selected: SourceRef | null | undefined
  scroll: { key: string; top: number } | null
  traceTarget: { messageId: string; conversationId: string } | null
  answerTarget: AnswerTarget | null
  governanceTarget: { ref: SourceRef; revisionId?: string } | null
  governanceInspection: GovernanceTarget | null
  gateTarget: { ref: SourceRef | null; manifestId: string; evalRunId?: string } | null
  gatePolicyDrafts: Record<string, GatePolicyFormDraft>
  evaluationDefinitionDrafts: Record<string, EvaluationDefinitionFormDraft>
  evaluationRunDrafts: Record<string, EvaluationRunFormDraft>
  evaluationRunJobs: Record<string, EvaluationRunJob>
  judgeStudyDrafts?: Record<string, JudgeStudyFormDraft>
  judgeHumanReviewDrafts?: Record<string, JudgeHumanReviewFormDraft>
  evaluationAttributionDrafts?: Record<string, EvaluationAttributionFormDraft>
  claimReviewDrafts?: Record<string, ClaimReviewSessionDraft>
  duplicateReviewDrafts?: Record<string, { value: DuplicateDraftSnapshot; retained: boolean }>
  manualFormSelectors?: Partial<Record<ManualFormBucket, Record<string, ManualFormSelector>>>
  pendingManualDrafts?: ManualDraftEntry[]
  manualDraftNotice?: { restored: number; unavailable: number } | null
  manualDraftLoadState?: 'pending' | 'ready' | 'failed'
  feedbackDrafts: Record<string, FeedbackDraft>
  feedbackCaseDrafts: Record<string, FeedbackCaseDraft>
  datasetFormDrafts: Record<string, DatasetFormDraft>
}
type SessionLocationPatch = Partial<Pick<HealthSession, 'scope' | 'traceTarget' | 'answerTarget' | 'governanceTarget' | 'gateTarget'>>
const emptySession = (): HealthSession => ({
  scope: { type: 'current' },
  search: '',
  sourceCursors: [undefined],
  issueCursors: [undefined],
  selected: undefined,
  scroll: null,
  traceTarget: null,
  answerTarget: null,
  governanceTarget: null,
  governanceInspection: null,
  gateTarget: null,
  gatePolicyDrafts: {},
  evaluationDefinitionDrafts: {},
  evaluationRunDrafts: {},
  evaluationRunJobs: {},
  judgeStudyDrafts: {},
  judgeHumanReviewDrafts: {},
  evaluationAttributionDrafts: {},
  claimReviewDrafts: {},
  duplicateReviewDrafts: {},
  manualFormSelectors: {},
  pendingManualDrafts: [],
  manualDraftNotice: null,
  manualDraftLoadState: 'pending',
  feedbackDrafts: {},
  feedbackCaseDrafts: {},
  issueResolutionDrafts: {},
  independentMediaReferenceDrafts: {},
  datasetFormDrafts: {}
})
function patchedSession(current: HealthSession, patch: Partial<HealthSession>): HealthSession {
  const session = { ...current, ...patch, scope: patch.scope ?? current.scope }
  if (
    session.scope.type !== current.scope.type ||
    (session.scope.type === 'vault' && current.scope.type === 'vault' && session.scope.vaultId !== current.scope.vaultId)
  ) {
    session.answerTarget = patch.answerTarget ?? null
    session.judgeStudyDrafts = {}
    session.judgeHumanReviewDrafts = {}
    session.evaluationAttributionDrafts = {}
    session.independentMediaReferenceDrafts = {}
  }
  return session
}
type Dependencies = {
  activeVault: () => Promise<string>
  get: (input: { vaultId: string; restore?: HealthLocationPrefs['restore'] }) => Promise<HealthResult<HealthLocationResult>>
  save: (input: { vaultId: string; prefs: HealthLocationPrefs }) => Promise<HealthResult<HealthLocationResult>>
  readManual?: (input: { vaultId: string }) => Promise<HealthResult<ManualDraftsView>>
  saveManual?: (input: { vaultId: string; entries: ManualDraftEntry[] }) => Promise<HealthResult<ManualDraftReceipt>>
}
/** One metadata owner; transition ordering belongs exclusively to settingsTransition. */
export function createHealthLocationOwner(api: Dependencies) {
  let state = {
    vaultId: null as string | null,
    generation: 0,
    // Page refreshes invalidate queries without revoking an in-flight navigation.
    authorityGeneration: 0,
    prefs: defaultHealthLocationPrefs(),
    notice: null as HealthLocationResult['notice'] | 'load_failed',
    session: emptySession()
  }
  let saved = state.prefs
  let ownerVersion = 0
  let readOwnerVersion = 0
  let pendingSession: { before: SessionLocationPatch; applied: SessionLocationPatch } | null = null
  const listeners = new Set<() => void>()
  const readOwnerKey = (snapshot: typeof state) => JSON.stringify([snapshot.vaultId, snapshot.authorityGeneration, snapshot.session.scope])
  const publish = (next: typeof state) => {
    if (readOwnerKey(next) !== readOwnerKey(state)) readOwnerVersion++
    state = next
    const committedOwner = captureReadOwner()
    listeners.forEach((listener) => listener())
    return committedOwner
  }
  // The private versions retire an old reader even if a scope changes away
  // and back. Page refreshes and manual-draft reads preserve this owner.
  const captureReadOwner = () => {
    const version = ownerVersion,
      readVersion = readOwnerVersion
    return { snapshot: state, isCurrent: () => ownerVersion === version && readOwnerVersion === readVersion }
  }
  const scrollKey = (snapshot = state) =>
    JSON.stringify([
      snapshot.vaultId,
      snapshot.generation,
      snapshot.prefs.filters,
      snapshot.session.scope,
      snapshot.session.search,
      snapshot.session.sourceCursors,
      snapshot.session.issueCursors
    ])
  const dirty = () => state.vaultId !== null && state.prefs !== saved
  const manualState = (session: HealthSession) =>
    JSON.stringify([sessionDraftKeys.map((key) => session[key]), session.manualFormSelectors, session.pendingManualDrafts])
  async function loadManualDrafts(): Promise<void> {
    if (!api.readManual || !state.vaultId || state.session.manualDraftLoadState === 'ready') return
    const snapshot = state,
      vaultId = snapshot.vaultId!,
      version = ownerVersion,
      before = manualState(snapshot.session),
      response = await api.readManual({ vaultId })
    if ((await api.activeVault()) !== vaultId || state.vaultId !== vaultId || ownerVersion !== version)
      throw new Error('MANUAL_DRAFT_OWNER_CHANGED')
    if (!response.ok) {
      publish({ ...state, session: { ...state.session, manualDraftLoadState: 'failed' } })
      throw new Error('MANUAL_DRAFT_RESTORE_FAILED')
    }
    const view = ManualDraftsViewSchema.parse(response.data)
    if (view.vaultId !== vaultId) throw new Error('MANUAL_DRAFT_OWNER_CHANGED')
    if (manualState(state.session) !== before) throw new Error('MANUAL_DRAFT_CHANGED_DURING_RESTORE')
    const session = restoreSessionManualDrafts(state.session, view.entries, vaultId, state.authorityGeneration)
    publish({
      ...state,
      session: {
        ...session,
        manualDraftLoadState: 'ready',
        manualDraftNotice: { restored: view.entries.length, unavailable: view.unavailableCount }
      }
    })
  }
  async function flushManualDrafts(): Promise<void> {
    if (!state.vaultId) return
    await loadManualDrafts()
    const snapshot = state,
      vaultId = snapshot.vaultId!,
      version = ownerVersion,
      entries = collectSessionManualDrafts(snapshot.session),
      serialized = JSON.stringify(entries)
    if (!api.saveManual) {
      if (entries.length) throw new Error('SESSION_DRAFT_RETENTION_UNAVAILABLE')
      return
    }
    if ((await api.activeVault()) !== vaultId) throw new Error('MANUAL_DRAFT_OWNER_CHANGED')
    const response = await api.saveManual({ vaultId, entries })
    if (!response.ok) throw new Error('MANUAL_DRAFT_SAVE_FAILED')
    const receipt = ManualDraftReceiptSchema.parse(response.data),
      snapshotHash = await manualDraftSnapshotHash(entries)
    if ((await api.activeVault()) !== vaultId || state.vaultId !== vaultId || ownerVersion !== version)
      throw new Error('MANUAL_DRAFT_OWNER_CHANGED')
    if (serialized !== JSON.stringify(collectSessionManualDrafts(state.session))) throw new Error('MANUAL_DRAFT_CHANGED_DURING_SAVE')
    if (receipt.vaultId !== vaultId || receipt.snapshotHash !== snapshotHash || receipt.saved.length !== entries.length)
      throw new Error('MANUAL_DRAFT_RECEIPT_INVALID')
  }
  return {
    getSnapshot: () => state,
    captureReadOwner,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dirty,
    loadManualDrafts,
    flushManualDrafts,
    async discardManualDrafts(): Promise<void> {
      const snapshot = state,
        vaultId = snapshot.vaultId,
        version = ownerVersion
      if (!vaultId) return
      if (api.saveManual) {
        if ((await api.activeVault()) !== vaultId) throw new Error('MANUAL_DRAFT_OWNER_CHANGED')
        const response = await api.saveManual({ vaultId, entries: [] })
        if (!response.ok) throw new Error('MANUAL_DRAFT_DISCARD_FAILED')
        const receipt = ManualDraftReceiptSchema.parse(response.data)
        if (receipt.vaultId !== vaultId || receipt.saved.length || receipt.snapshotHash !== (await manualDraftSnapshotHash([])))
          throw new Error('MANUAL_DRAFT_DISCARD_FAILED')
        if ((await api.activeVault()) !== vaultId || state.vaultId !== vaultId || ownerVersion !== version)
          throw new Error('MANUAL_DRAFT_OWNER_CHANGED')
      }
      const patch: Partial<HealthSession> = {
        pendingManualDrafts: [],
        manualFormSelectors: {},
        manualDraftLoadState: 'ready',
        manualDraftNotice: null
      }
      for (const key of sessionDraftKeys) Object.assign(patch, { [key]: {} })
      publish({ ...state, session: { ...state.session, ...patch } })
    },
    scrollKey: () => scrollKey(),
    captureScroll(key: string, top: number): void {
      if (!state.vaultId || key !== scrollKey() || !Number.isFinite(top) || top < 0) return
      if (state.session.scroll?.key === key && state.session.scroll.top === top) return
      publish({ ...state, session: { ...state.session, scroll: { key, top } } })
    },
    updateSession(patch: Partial<HealthSession>): void {
      const next = { ...state, session: patchedSession(state.session, patch) }
      if (scrollKey(next) !== scrollKey()) next.session.scroll = null
      publish(next)
    },
    resetPages(): void {
      publish({
        ...state,
        generation: state.generation + 1,
        session: { ...state.session, sourceCursors: [undefined], issueCursors: [undefined], scroll: null }
      })
    },
    invalidateSession(): void {
      ownerVersion++
      pendingSession = null
      publish({
        ...state,
        generation: state.generation + 1,
        authorityGeneration: state.authorityGeneration + 1,
        session: { ...emptySession(), selected: null }
      })
    },
    async hydrate(
      target: Partial<HealthLocationPrefs> | undefined,
      current: () => boolean
    ): Promise<ReturnType<typeof captureReadOwner> | null> {
      const loadingOwner = captureReadOwner(),
        canCommit = () => current() && loadingOwner.isCurrent()
      try {
        const vaultId = await api.activeVault()
        if (!canCommit()) return null
        const baseline = await api.get({ vaultId })
        if (!canCommit()) return null
        if (!baseline.ok) throw new Error('LOAD')
        // A read-only requested destination is not the persisted discard baseline.
        // Keep them distinct even when the subsequent save fails.
        const selected = target?.restore ? await api.get({ vaultId, restore: target.restore }) : baseline
        if (!canCommit()) return null
        if (!selected.ok) throw new Error('LOAD')
        const data = selected.data
        const prefs = HealthLocationPrefsSchema.parse({ ...baseline.data.prefs, ...target, restore: data.prefs.restore })
        if ((await api.activeVault()) !== vaultId) throw new Error('OWNER_CHANGED')
        if (!canCommit()) return null
        let session = state.vaultId === vaultId ? state.session : emptySession()
        const incompatiblePages =
          JSON.stringify(state.prefs.filters) !== JSON.stringify(prefs.filters) || (!!target?.restore && session.scope.type !== 'current')
        if (incompatiblePages) session = { ...session, sourceCursors: [undefined], issueCursors: [undefined], scroll: null }
        if (target?.restore) session = patchedSession(session, { scope: { type: 'current' }, selected: undefined })
        if (data.notice)
          session = {
            ...session,
            selected: null,
            scroll: null,
            judgeStudyDrafts: {},
            judgeHumanReviewDrafts: {},
            evaluationAttributionDrafts: {}
          }
        ownerVersion++
        pendingSession = null
        saved = baseline.data.prefs
        const committedOwner = publish({
          vaultId,
          generation: state.generation + Number(state.vaultId !== vaultId || !!data.notice),
          authorityGeneration: state.authorityGeneration + Number(state.vaultId !== vaultId || !!data.notice),
          prefs: target ? prefs : saved,
          notice: data.notice,
          session
        })
        if (api.readManual && state.session.manualDraftLoadState !== 'ready') {
          try {
            await loadManualDrafts()
          } catch {
            if (current() && committedOwner.isCurrent())
              publish({ ...state, session: { ...state.session, manualDraftLoadState: 'failed' } })
          }
        }
        return committedOwner
      } catch {
        if (canCommit()) {
          ownerVersion++
          pendingSession = null
          saved = defaultHealthLocationPrefs()
          publish({
            vaultId: null,
            generation: state.generation + 1,
            authorityGeneration: state.authorityGeneration + 1,
            prefs: saved,
            notice: 'load_failed',
            session: emptySession()
          })
        }
        return null
      }
    },
    update(patch: Omit<Partial<HealthLocationPrefs>, 'filters'> & { filters?: HealthFilters }, sessionPatch?: SessionLocationPatch): void {
      if (!state.vaultId) return
      // Free text is never part of the persistent owner. Future query controls own it in session state.
      const prefs = HealthLocationPrefsSchema.parse({ ...state.prefs, ...patch })
      if (sessionPatch) {
        const before = Object.fromEntries(
          Object.keys(sessionPatch).map((key) => [key, state.session[key as keyof SessionLocationPatch]])
        ) as SessionLocationPatch
        pendingSession = { before: { ...before, ...pendingSession?.before }, applied: { ...pendingSession?.applied, ...sessionPatch } }
      }
      const next = { ...state, prefs, session: sessionPatch ? patchedSession(state.session, sessionPatch) : state.session }
      if (scrollKey(next) !== scrollKey()) next.session = { ...next.session, scroll: null }
      publish(next)
    },
    async flush(): Promise<void> {
      if (!dirty()) return
      const snapshot = state,
        version = ownerVersion,
        transient = pendingSession
      if ((await api.activeVault()) !== snapshot.vaultId) throw new Error('HEALTH_PREFERENCES_OWNER_CHANGED')
      let result: HealthResult<HealthLocationResult>
      try {
        result = await api.save({ vaultId: snapshot.vaultId!, prefs: HealthLocationPrefsSchema.parse(snapshot.prefs) })
      } catch {
        throw new Error('HEALTH_PREFERENCES_SAVE_FAILED')
      }
      if (!result.ok) throw new Error('HEALTH_PREFERENCES_SAVE_FAILED')
      if ((await api.activeVault()) !== snapshot.vaultId || state.vaultId !== snapshot.vaultId || ownerVersion !== version)
        throw new Error('HEALTH_PREFERENCES_OWNER_CHANGED')
      saved = result.data.prefs
      if (pendingSession === transient) pendingSession = null
      publish({ ...state, prefs: state.prefs === snapshot.prefs ? saved : state.prefs, notice: result.data.notice })
    },
    discard(): void {
      const restore = pendingSession
        ? (Object.fromEntries(
            Object.entries(pendingSession.applied)
              .filter(([key, value]) => state.session[key as keyof SessionLocationPatch] === value)
              .map(([key]) => [key, pendingSession!.before[key as keyof SessionLocationPatch]])
          ) as SessionLocationPatch)
        : null
      pendingSession = null
      const next = { ...state, prefs: saved, session: restore ? patchedSession(state.session, restore) : state.session }
      if (scrollKey(next) !== scrollKey()) next.session = { ...next.session, scroll: null }
      publish(next)
    }
  }
}
export const healthLocation = createHealthLocationOwner({
  activeVault: async () => {
    const active = (await window.jiwei.vaults.list()).filter((vault) => vault.active)
    if (active.length !== 1) throw new Error('VAULT_UNAVAILABLE')
    return active[0].id
  },
  get: (input) => window.jiwei.knowledgeHealth.getLocationPrefs(input),
  save: (input) => window.jiwei.knowledgeHealth.saveLocationPrefs(input),
  readManual: (input) => window.jiwei.knowledgeHealth.readManualDrafts(input),
  saveManual: (input) => window.jiwei.knowledgeHealth.saveManualDrafts(input)
})
const sessionDraftKeys = [
  'independentMediaReferenceDrafts',
  'gatePolicyDrafts',
  'evaluationDefinitionDrafts',
  'evaluationRunDrafts',
  'judgeStudyDrafts',
  'judgeHumanReviewDrafts',
  'evaluationAttributionDrafts',
  'claimReviewDrafts',
  'duplicateReviewDrafts',
  'feedbackDrafts',
  'feedbackCaseDrafts',
  'issueResolutionDrafts',
  'datasetFormDrafts'
] as const satisfies readonly (keyof HealthSession)[]
/** Keep retained forms protected even while their page controller is unmounted.
 * Ending this renderer session still needs an explicit discard or durable save. */
export const healthSessionDraftField: SettingsField = {
  kind: 'manual-draft',
  get retentionScope() {
    return sessionManualDraftsCanPersist(healthLocation.getSnapshot().session) ? 'durable' : 'session'
  },
  flushAfterManualDrafts: true,
  dirty: () =>
    sessionHasManualDrafts(healthLocation.getSnapshot().session) || healthLocation.getSnapshot().session.manualDraftLoadState === 'failed',
  needsLeaveDecision: () => healthLocation.getSnapshot().session.manualDraftLoadState === 'failed',
  flush: () => healthLocation.flushManualDrafts(),
  discard: () => healthLocation.discardManualDrafts()
}

/** Apply once so retry saves the draft and explicit discard never reapplies it. */
export function persistHealthLocationChange(
  owner: ReturnType<typeof createHealthLocationOwner>,
  transition: ReturnType<typeof createSettingsTransition>,
  patch: Parameters<typeof owner.update>[0],
  sessionPatch?: SessionLocationPatch
): Promise<boolean> {
  let applied = false
  const { vaultId: ownerVault, authorityGeneration: ownerAuthority } = owner.getSnapshot()
  return transition.request(
    `health-preferences:${JSON.stringify([patch, sessionPatch ?? null])}`,
    async (current) => {
      const state = owner.getSnapshot()
      if (sessionPatch && (!current() || state.vaultId !== ownerVault || state.authorityGeneration !== ownerAuthority))
        throw new Error('HEALTH_PREFERENCES_OWNER_CHANGED')
      if (!applied) {
        owner.update(patch, sessionPatch)
        applied = true
      }
      await owner.flush()
    },
    { preservesManualDraft: !('restore' in patch) && (!patch.tab || patch.tab === owner.getSnapshot().prefs.tab) }
  )
}
export const changeHealthLocation = (
  patch: Parameters<typeof healthLocation.update>[0],
  sessionPatch?: SessionLocationPatch
): Promise<boolean> => persistHealthLocationChange(healthLocation, settingsTransition, patch, sessionPatch)
