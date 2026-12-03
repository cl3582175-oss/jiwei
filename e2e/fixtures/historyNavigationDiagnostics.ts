import type { Page } from '@playwright/test'
import type { SourceRef } from '../../src/shared/knowledgeHealth'

/** Generated-input diagnosis only. Reads the already running UI, never changes
 * React state, source content, permissions, model behavior or test assertions. */
export async function installHistoryNavigationDiagnostics(page: Page) {
  return page.evaluate(() => {
    type RecordValue = Record<string, unknown>
    type Hook = { memoizedState: unknown; next?: Hook | null }
    type Fiber = { memoizedState?: Hook | null; return?: Fiber | null; alternate?: Fiber | null }
    const key = Symbol.for('jiwei.history-navigation-diagnostics'),
      host = window as unknown as Record<symbol, unknown>,
      events: unknown[] = [],
      samples: unknown[] = [],
      ownerIds = new WeakMap<object, number>(),
      leases = new Map<string, number>()
    let last = '',
      ownerSequence = 0,
      droppedSamples = 0,
      droppedEvents = 0,
      stopped = false
    const record = (value: unknown): RecordValue | null => (value && typeof value === 'object' ? (value as RecordValue) : null)
    const source = (value: unknown) => {
      const ref = record(value)
      return ref ? { vaultId: ref.vaultId ?? null, entityType: ref.entityType ?? null, entityId: ref.entityId ?? null } : null
    }
    const preview = (value: unknown) => {
      const view = record(value),
        identity = record(view?.identity)
      if (!view || !identity || !('revisionId' in view) || !('view' in view) || !view.ref) return null
      const lease = typeof view.previewId === 'string' && view.previewId.length > 0 ? view.previewId : null
      if (lease && !leases.has(lease)) leases.set(lease, leases.size + 1)
      return {
        ref: source(view.ref),
        revisionId: view.revisionId ?? null,
        identity: {
          kind: identity.kind ?? null,
          snapshotHash: identity.snapshotHash ?? null,
          revisionId: identity.revisionId ?? null
        },
        view: view.view ?? null,
        state: view.state ?? null,
        hasPreviewLease: 'previewId' in view ? lease !== null : null,
        localLeaseIdentity: lease ? leases.get(lease) : null
      }
    }
    const capture = (reason: string) => {
      if (stopped) return
      const editor = document.querySelector('[data-testid="health-parsing-editor"]'),
        owners: unknown[] = [],
        views: unknown[] = [],
        queryJobs: unknown[] = [],
        workspaceProofs: unknown[] = [],
        selectedRevisions: unknown[] = [],
        seenOwners = new Set<object>()
      const inspectValue = (value: unknown, branch: string) => {
        const object = record(value)
        if (!object) return
        if (typeof object.getSnapshot === 'function' && typeof object.confirm === 'function' && !seenOwners.has(object)) {
          seenOwners.add(object)
          if (!ownerIds.has(object)) ownerIds.set(object, ++ownerSequence)
          try {
            const state = record(Reflect.apply(object.getSnapshot, object, [])),
              draft = record(state?.draft),
              candidate = record(state?.candidate),
              job = record(candidate?.job)
            owners.push({
              branch,
              localOwnerIdentity: ownerIds.get(object),
              pending: state?.pending ?? null,
              invalidated: state?.invalidated ?? null,
              error: state?.error ?? null,
              draft: draft ? { draftId: draft.draftId ?? null, editSequence: draft.editSequence ?? null } : null,
              patchCount: Array.isArray(state?.patches) ? state.patches.length : null,
              hasPreview: state && 'preview' in state ? state.preview !== null : null,
              candidate: candidate
                ? {
                    candidateManifestId: candidate.candidateManifestId ?? null,
                    state: candidate.state ?? null,
                    purpose: candidate.purpose ?? null,
                    jobId: job?.jobId ?? null,
                    receiptStatus: job?.status ?? null
                  }
                : null
            })
          } catch {
            owners.push({ branch, localOwnerIdentity: ownerIds.get(object), state: 'unknown' })
          }
        }
        const view = preview(object)
        if (view) views.push({ branch, storage: 'hook-value', ...view })
        const referenced = preview(object.current)
        if (referenced) views.push({ branch, storage: 'hook-ref', ...referenced })
        if (typeof object.revisionId === 'string' && typeof object.current === 'boolean')
          selectedRevisions.push({
            branch,
            revisionId: object.revisionId,
            current: object.current,
            sourceEpoch: object.sourceEpoch ?? null
          })
        if (typeof object.getCurrentResult !== 'function') return
        try {
          const result = record(Reflect.apply(object.getCurrentResult, object, [])),
            data = record(result?.data),
            revisions = record(data?.revisions)
          if (Array.isArray(result?.data))
            for (const item of result.data) {
              const job = record(item)
              if (job && typeof job.id === 'string' && typeof job.kind === 'string' && typeof job.status === 'string')
                queryJobs.push({ branch, id: job.id, kind: job.kind, status: job.status, error: job.error ?? null })
            }
          if (data?.ref && Array.isArray(revisions?.items))
            workspaceProofs.push({
              branch,
              ref: source(data.ref),
              activeRevisionId: data.activeRevisionId ?? null,
              revisions: revisions.items.map((item) => {
                const revision = record(item)
                return {
                  revisionId: revision?.revisionId ?? null,
                  current: revision?.current ?? null,
                  sourceEpoch: revision?.sourceEpoch ?? null
                }
              })
            })
        } catch {
          // Missing private React/query internals remain unknown diagnostic data.
        }
      }
      const fiberKey = editor
          ? Reflect.ownKeys(editor).find((value) => typeof value === 'string' && value.startsWith('__reactFiber'))
          : null,
        attached = editor && fiberKey ? ((editor as unknown as Record<PropertyKey, unknown>)[fiberKey] as Fiber) : null
      for (const [branch, start] of [
        ['attached', attached],
        ['alternate', attached?.alternate]
      ] as const) {
        let fiber = start
        for (let depth = 0; fiber && depth < 48; depth++, fiber = fiber.return) {
          let hook = fiber.memoizedState
          for (let index = 0; hook && index < 160; index++, hook = hook.next) {
            inspectValue(hook.memoizedState, branch)
            if (Array.isArray(hook.memoizedState)) inspectValue(hook.memoizedState[0], branch)
          }
        }
      }
      const unique = (values: unknown[]) => [...new Map(values.map((value) => [JSON.stringify(value), value])).values()],
        value = {
          editorPresent: editor !== null,
          internalOwnerState: owners.length ? owners : 'unknown',
          actualUiPreviewViews: views.length ? unique(views) : 'unknown',
          actualUiWorkspaceProofs: workspaceProofs.length ? unique(workspaceProofs) : 'unknown',
          actualUiSelectedRevisions: selectedRevisions.length ? unique(selectedRevisions) : 'unknown',
          actualUiJobQueryRows: queryJobs.length ? unique(queryJobs) : 'unknown',
          candidateDom: [...document.querySelectorAll('[data-testid="health-candidate-state"]')].map((element) => ({
            state: element.getAttribute('data-state'),
            text: element.textContent?.slice(0, 160) ?? null
          })),
          previewDialogPresent: document.querySelector('[data-testid="health-change-preview"]') !== null,
          source: (document.querySelector('#health-parsing-source') as HTMLSelectElement | null)?.value ?? null,
          revisionId: (document.querySelector('#health-revision') as HTMLSelectElement | null)?.value ?? null,
          alertCodes: [...document.querySelectorAll('[role="alert"]')].map(
            (element) => element.textContent?.match(/\b[A-Z][A-Z_]{3,}\b/g) ?? ['non_code_alert_present']
          )
        },
        signature = JSON.stringify(value)
      if (signature === last) return
      last = signature
      if (samples.length < 128) samples.push({ at: Date.now(), reason, value })
      else droppedSamples++
    }
    const observer = new MutationObserver(() => capture('dom-change'))
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true })
    const stops = (['knowledge:invalidated', 'knowledgeHealth:changed', 'sources:changed', 'jobs:changed'] as const).map((event) =>
      window.jiweiEvents.on(event, (payload) => {
        if (events.length < 256) events.push({ at: Date.now(), event, reason: record(payload)?.reason ?? null })
        else droppedEvents++
        queueMicrotask(() => capture('event:' + event))
      })
    )
    capture('installed')
    host[key] = {
      take: () => {
        capture('final-read')
        return { events, samples, droppedEvents, droppedSamples, privateInternalsAreDiagnosticOnly: true }
      },
      dispose: () => {
        stopped = true
        observer.disconnect()
        stops.forEach((stop) => stop())
      }
    }
    return { installed: true, writesProductState: false, recordsBodiesOrPreviewTokens: false }
  })
}

export async function takeHistoryNavigationDiagnostics(page: Page) {
  try {
    return await page.evaluate(() => {
      const key = Symbol.for('jiwei.history-navigation-diagnostics'),
        host = window as unknown as Record<symbol, { take: () => unknown; dispose: () => void } | undefined>,
        diagnostics = host[key]
      if (!diagnostics) return { state: 'unknown', reason: 'DIAGNOSTICS_NOT_INSTALLED' }
      const result = diagnostics.take()
      diagnostics.dispose()
      return result
    })
  } catch {
    return { state: 'unknown', reason: 'PAGE_DIAGNOSTICS_UNAVAILABLE' }
  }
}

/** Extra grants are requested only after an original assertion has failed.
 * These are labeled separately and never substituted for the UI's old state. */
export async function inspectHistoryNavigationFreshProof(page: Page, ref: SourceRef, revisionId: string) {
  try {
    return await page.evaluate(
      async ({ ref, revisionId }) => {
        const workspace = await window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref, pageSize: 100 }),
          fresh = await window.jiwei.knowledgeHealth.loadRepresentation({ ref, revisionId, view: 'original' })
        let freshLeaseReleased: boolean | null = null
        if (fresh.ok && fresh.data.previewId) {
          const released = await window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId: fresh.data.previewId })
          freshLeaseReleased = released.ok
        }
        return {
          extraReadonlyFreshRequestAfterFailure: true,
          isActualOldUiState: false,
          workspace: workspace.ok
            ? {
                ref: workspace.data.ref,
                activeRevisionId: workspace.data.activeRevisionId,
                revisions: workspace.data.revisions.items.map(({ revisionId, current, sourceEpoch }) => ({
                  revisionId,
                  current,
                  sourceEpoch
                }))
              }
            : { error: workspace.error.code },
          fresh: fresh.ok
            ? {
                ref: fresh.data.ref,
                revisionId: fresh.data.revisionId,
                identity: {
                  kind: fresh.data.identity.kind,
                  snapshotHash: 'snapshotHash' in fresh.data.identity ? fresh.data.identity.snapshotHash : null,
                  revisionId: 'revisionId' in fresh.data.identity ? fresh.data.identity.revisionId : null
                },
                newLeaseCreated: Object.prototype.hasOwnProperty.call(fresh.data, 'previewId')
                  ? typeof fresh.data.previewId === 'string' && fresh.data.previewId.length > 0
                  : null,
                freshLeaseReleased
              }
            : { error: fresh.error.code }
        }
      },
      { ref, revisionId }
    )
  } catch {
    return { state: 'unknown', reason: 'FRESH_READ_PROOF_UNAVAILABLE', isActualOldUiState: false }
  }
}
