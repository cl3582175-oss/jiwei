export interface SettingsField {
  kind?: 'manual-draft'
  /** Manual drafts default to session-only until their owner proves durable storage. */
  retentionScope?: 'session' | 'durable'
  /** The protected Main snapshot is captured after every active editor's
   * in-flight save/retain has settled, including explicit discard and exit. */
  flushAfterManualDrafts?: boolean
  needsLeaveDecision?: () => boolean
  dirty: () => boolean
  validate?: () => string | null | undefined
  flush: () => Promise<unknown>
  discard?: () => void | Promise<void>
}
export type SettingsIntentOptions = {
  preservesManualDraft?: boolean
  sessionRetention?: 'preserve' | 'end'
}

export function createSettingsTransition() {
  const fields = new Map<string, SettingsField>()
  const listeners = new Set<() => void>()
  let state = { pending: false, error: null as unknown, manualDecision: false }
  let intent: {
    key: string
    commit: (current: () => boolean) => void | Promise<void>
    preservesManualDraft: boolean
    sessionRetention: 'preserve' | 'end'
  } | null = null
  let running: Promise<boolean> | null = null
  const publish = (pending: boolean, error: unknown = null, manualDecision = false): void => {
    state = { pending, error, manualDecision }
    listeners.forEach((listener) => listener())
  }
  const sessionDraftAtRisk = (field: SettingsField) =>
    field.kind === 'manual-draft' && field.retentionScope !== 'durable' && (field.dirty() || !!field.needsLeaveDecision?.())
  const endingWithSessionDraft = () => intent?.sessionRetention === 'end' && [...fields.values()].some(sessionDraftAtRisk)
  const needsDecision = (field: SettingsField) =>
    field.kind === 'manual-draft' &&
    ((field.needsLeaveDecision?.() ?? field.dirty()) || (intent?.sessionRetention === 'end' && sessionDraftAtRisk(field)))
  const run = (choice: 'automatic' | 'retain' | 'discard' = 'automatic'): Promise<boolean> => {
    const manualDiscard = choice === 'discard' && state.manualDecision,
      explicitManual = choice === 'retain' || manualDiscard,
      needsManualChoice = choice === 'automatic' || (choice === 'discard' && !manualDiscard)
    publish(true, null, explicitManual)
    running = Promise.resolve().then(async () => {
      try {
        const active = [...fields.values()]
        if (choice === 'automatic' && (endingWithSessionDraft() || (!intent?.preservesManualDraft && active.some(needsDecision)))) {
          publish(false, null, true)
          return false
        }
        if (choice === 'retain' && endingWithSessionDraft()) throw new Error('SESSION_DRAFT_RETENTION_UNAVAILABLE')
        if (choice === 'discard' && !manualDiscard) {
          // Discarding a failed setting (such as panel proportions) grants no
          // authority to abandon the independent manual draft it preserves.
          await Promise.all(active.filter((field) => field.kind !== 'manual-draft' && field.dirty()).map((field) => field.discard?.()))
        } else {
          if (manualDiscard) {
            const results = await Promise.allSettled(
              active.filter(needsDecision).map(async (field) => {
                if (!field.discard) throw new Error('MANUAL_DRAFT_DISCARD_UNAVAILABLE')
                await field.discard()
              })
            )
            const failed = results.find((result) => result.status === 'rejected')
            if (failed?.status === 'rejected') throw failed.reason
          }
          const saving = active.filter(
            (field) =>
              field.kind !== 'manual-draft' ||
              choice === 'retain' ||
              (field.flushAfterManualDrafts && (manualDiscard || intent?.sessionRetention === 'end'))
          )
          for (const field of saving) {
            const error = field.dirty() && field.validate?.()
            if (error) throw new Error(error)
          }
          // All saves settle before editing is unlocked, even if one fails.
          const results = await Promise.allSettled(
            saving.filter((field) => !field.flushAfterManualDrafts).map((field) => Promise.resolve().then(() => field.flush()))
          )
          const failed = results.find((result) => result.status === 'rejected')
          if (failed?.status === 'rejected') throw failed.reason
          for (const field of saving.filter((field) => field.flushAfterManualDrafts)) await field.flush()
        }
        // A destination may hydrate metadata. A newer intent invalidates it immediately,
        // then runs through this same owner after the pending response settles.
        while (intent) {
          const destination = intent
          // An ordinary retain may be in flight when a newer vault/quit intent
          // arrives. Its session cache is not durable permission to end it.
          if (endingWithSessionDraft()) {
            if (choice === 'retain') throw new Error('SESSION_DRAFT_RETENTION_UNAVAILABLE')
            publish(false, null, true)
            return false
          }
          if (needsManualChoice && !destination.preservesManualDraft && [...fields.values()].some(needsDecision)) {
            publish(false, null, true)
            return false
          }
          await destination.commit(() => intent === destination)
          if (intent === destination) intent = null
        }
        publish(false)
        return true
      } catch (error) {
        publish(false, error, explicitManual || (intent?.sessionRetention === 'end' && [...fields.values()].some(needsDecision)))
        return false
      } finally {
        running = null
      }
    })
    return running
  }
  return {
    register(key: string, field: SettingsField) {
      fields.set(key, field)
      return () => {
        if (fields.get(key) === field) fields.delete(key)
      }
    },
    // A closed legacy Settings entry can preserve its synchronous menu handoff
    // only when there is no draft, failed intent or asynchronous work to preserve.
    isClean: (): boolean =>
      !running && !intent && !state.error && [...fields.values()].every((field) => !field.dirty() && !needsDecision(field)),
    getSnapshot: () => state,
    isCurrentIntent: (key: string): boolean => intent?.key === key,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    request(key: string, commit: (current: () => boolean) => void | Promise<void>, options?: SettingsIntentOptions): Promise<boolean> {
      // Keep one flush in flight and honor the latest distinct destination.
      const preservesManualDraft = options?.preservesManualDraft ?? false,
        sessionRetention = options?.sessionRetention ?? 'preserve'
      if (
        !running ||
        intent?.key !== key ||
        intent.preservesManualDraft !== preservesManualDraft ||
        intent.sessionRetention !== sessionRetention
      )
        intent = { key, commit, preservesManualDraft, sessionRetention }
      return running ?? run()
    },
    retry: (): Promise<boolean> => running ?? (intent ? run() : Promise.resolve(false)),
    retainManualDraft: (): Promise<boolean> => (!running && intent && state.manualDecision ? run('retain') : Promise.resolve(false)),
    continueEditing: (): void => {
      if (running) return
      intent = null
      publish(false)
    },
    discard: (): Promise<boolean> => (!running && intent && (state.error || state.manualDecision) ? run('discard') : Promise.resolve(false))
  }
}

export const settingsTransition = createSettingsTransition()
