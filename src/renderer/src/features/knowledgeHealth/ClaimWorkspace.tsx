import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useHealthText } from './useHealthText'
import type { ClaimModelWork, ClaimPageKind, ClaimReviewAction, ClaimReviewPreview, ClaimSubject } from '@shared/knowledgeClaims'
import type { HealthResult, JobHandle, ReexecutionContext, ReexecutionJobStatus } from '@shared/knowledgeHealth'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/shadcn-button'
import { healthLocation, changeHealthLocation } from './location'
import { healthRequest, HealthRequestError } from './queries'
import { useParsingAction } from './parsingQueries'
import { ClaimReview, type ClaimSuggestionJob } from './ClaimReview'
import { ReexecutionPanel } from './ReexecutionPanel'
import { settingsTransition } from '@/lib/settingsTransition'
import { ClaimReviewDraftSchema, claimDraftWithinBudget, type ClaimReviewDraft } from './claimReviewDraft'
import { claimReviewFormKey } from './claimReviewForms'
import { pendingClaimDraft } from './manualDraftSession'

type Input = { vaultId: string; messageId: string }
function claimAuthorityOwner(location: ReturnType<typeof healthLocation.getSnapshot>, vaultId: string, messageId: string) {
  return JSON.stringify([
    location.vaultId,
    location.authorityGeneration,
    location.session.scope,
    messageId,
    ...(location.vaultId === vaultId ? [] : [vaultId])
  ])
}
export function ClaimWorkspace(input: Input) {
  const location = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    [epoch, setEpoch] = useState(0),
    authorityOwner = claimAuthorityOwner(location, input.vaultId, input.messageId),
    owner = JSON.stringify([authorityOwner, epoch]),
    writable =
      location.vaultId === input.vaultId &&
      (location.session.scope.type === 'current' ||
        (location.session.scope.type === 'vault' && location.session.scope.vaultId === input.vaultId)),
    readable =
      location.session.scope.type === 'all-accessible' ||
      (location.session.scope.type === 'current' ? location.vaultId === input.vaultId : location.session.scope.vaultId === input.vaultId)
  useEffect(() => window.jiweiEvents.on('knowledge:invalidated', () => setEpoch((value) => value + 1)), [])
  if (!location.vaultId || !readable) return null
  return <ClaimReader key={owner} {...input} owner={owner} authorityOwner={authorityOwner} writable={writable} />
}
function ClaimReader({
  vaultId,
  messageId,
  owner,
  authorityOwner,
  writable
}: Input & { owner: string; authorityOwner: string; writable: boolean }) {
  const text = useHealthText('claimWorkspace'),
    action = useParsingAction(),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    [cursors, setCursors] = useState<Partial<Record<ClaimPageKind, string>>>({}),
    [history, setHistory] = useState<{ subject: ClaimSubject; cursor?: string } | null>(null),
    [modelJobsSelection, setModelJobsSelection] = useState<{ claimId: string; cursor?: string } | null>(null),
    [resetKey, setResetKey] = useState(0),
    flight = useRef<Promise<unknown> | null>(null),
    [proposal, setProposal] = useState<{ body: string; value: ClaimReviewPreview } | null>(null),
    [model, setModel] = useState<{ body: string; claimId: string; work: ClaimModelWork } | null>(null),
    [jobs, setJobs] = useState<{ body: string; items: ClaimSuggestionJob[] } | null>(null),
    [localError, setLocalError] = useState<string | null>(null),
    query = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'claims', messageId, owner, cursors],
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          window.jiwei.knowledgeHealth.readClaimReview({
            vaultId,
            messageId,
            pageSize: 50,
            ...(cursors.claims ? { claimsCursor: cursors.claims } : {}),
            ...(cursors.conflicts ? { conflictsCursor: cursors.conflicts } : {}),
            ...(cursors.evidence ? { evidenceCursor: cursors.evidence } : {}),
            ...(cursors.answer ? { answerCursor: cursors.answer } : {})
          })
        ),
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    view = !query.error && query.data?.messageId === messageId ? query.data : undefined,
    body = view?.state === 'available' && view.answer && view.answerHash ? `${messageId}:${view.answerHash}` : null,
    lifetime = useRef({ body, generation: 0, live: true }),
    draftKey = view?.answerHash && body ? claimReviewFormKey(owner, messageId, view.answerHash) : null,
    initialDraft =
      writable && draftKey
        ? (health.session.claimReviewDrafts?.[draftKey]?.value ?? pendingClaimDraft(health.session, messageId, view!.answerHash!, owner))
        : undefined,
    historyQuery = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'claims', messageId, 'history', owner, body, history],
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          window.jiwei.knowledgeHealth.readClaimReviewHistory({
            vaultId,
            messageId,
            subject: history!.subject,
            pageSize: 50,
            ...(history?.cursor ? { cursor: history.cursor } : {})
          })
        ),
      enabled: !!body && !!history,
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    historyView =
      !historyQuery.error &&
      historyQuery.data?.messageId === messageId &&
      JSON.stringify(historyQuery.data.subject) === JSON.stringify(history?.subject)
        ? historyQuery.data
        : undefined,
    modelJobsQuery = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'claims', messageId, 'modelJobs', owner, body, modelJobsSelection],
      queryFn: ({ signal }) =>
        healthRequest(signal, () => {
          const state = healthLocation.getSnapshot()
          // Cache reset can refetch the old observer before React unmounts it.
          // Only the current authority may start another read.
          if (claimAuthorityOwner(state, vaultId, messageId) !== authorityOwner) throw new HealthRequestError('RESTRICTED')
          return window.jiwei.knowledgeHealth.readClaimModelJobs({
            vaultId,
            messageId,
            claimId: modelJobsSelection!.claimId,
            pageSize: 50,
            ...(modelJobsSelection?.cursor ? { cursor: modelJobsSelection.cursor } : {})
          })
        }),
      enabled: !!body && !!modelJobsSelection,
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    modelJobsView =
      !modelJobsQuery.error &&
      modelJobsQuery.data?.messageId === messageId &&
      modelJobsQuery.data.claimId === modelJobsSelection?.claimId &&
      modelJobsQuery.data.page.cursor === (modelJobsSelection?.cursor ?? null)
        ? modelJobsQuery.data
        : undefined,
    modelReadDenied = !!modelJobsQuery.error || modelJobsView?.state === 'unavailable',
    modelAuthority = useRef({ denied: modelReadDenied, generation: 0 }),
    preview = writable && body && proposal?.body === body && !modelReadDenied ? proposal.value : null,
    plan = writable && body && model?.body === body && !modelReadDenied ? model : null,
    modelJobs = body && jobs?.body === body && !modelReadDenied ? jobs.items : []
  if (modelAuthority.current.denied !== modelReadDenied) {
    modelAuthority.current.denied = modelReadDenied
    modelAuthority.current.generation++
  }
  if (lifetime.current.body !== body) {
    lifetime.current.body = body
    lifetime.current.generation++
  }
  const generation = lifetime.current.generation
  useEffect(() => {
    const active = lifetime.current
    active.live = true
    return () => {
      active.live = false
    }
  }, [])
  useEffect(() => {
    setProposal(null)
    setModel(null)
    setJobs(null)
    setLocalError(null)
    setHistory(null)
    setModelJobsSelection(null)
  }, [body])
  useEffect(() => {
    if (!modelJobsQuery.error || !modelJobsSelection) return
    const deniedClaim = modelJobsSelection.claimId
    setModelJobsSelection(null)
    setProposal(null)
    setModel((old) => (old?.claimId === deniedClaim ? null : old))
    setJobs((old) => (old ? { ...old, items: old.items.filter((job) => job.claimId !== deniedClaim) } : null))
    setLocalError(text('error'))
  }, [modelJobsQuery.error, modelJobsSelection, text])
  useEffect(() => {
    if (modelJobsView?.state !== 'unavailable') return
    const deniedClaim = modelJobsView.claimId
    setProposal(null)
    setModel((old) => (old?.claimId === deniedClaim ? null : old))
    setJobs((old) => (old ? { ...old, items: old.items.filter((job) => job.claimId !== deniedClaim) } : null))
  }, [modelJobsView])
  const ownerCurrent = useCallback(() => {
    const state = healthLocation.getSnapshot()
    return lifetime.current.live && claimAuthorityOwner(state, vaultId, messageId) === authorityOwner
  }, [authorityOwner, messageId, vaultId])
  useEffect(() => {
    const matching = () =>
        Object.entries(healthLocation.getSnapshot().session.claimReviewDrafts ?? {}).filter(
          ([, draft]) => draft.value.ownerKey === owner && draft.value.messageId === messageId
        ),
      change = (discard: boolean) => {
        if (!ownerCurrent()) return
        const next = { ...healthLocation.getSnapshot().session.claimReviewDrafts }
        for (const [key, draft] of matching()) {
          if (discard) delete next[key]
          else next[key] = { ...draft, retained: true }
        }
        healthLocation.updateSession({ claimReviewDrafts: next })
        if (discard) {
          setResetKey((value) => value + 1)
          setProposal(null)
        }
      }
    return settingsTransition.register(`claim-review:${owner}:${messageId}`, {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => matching().some(([, draft]) => draft.value.dirty) || !!flight.current,
      needsLeaveDecision: () => matching().some(([, draft]) => draft.value.dirty && !draft.retained),
      flush: async () => {
        await flight.current
        change(false)
      },
      discard: async () => {
        await flight.current
        change(true)
      }
    })
  }, [owner, messageId, ownerCurrent])
  const current = useCallback(
    (captured: number) => lifetime.current.live && lifetime.current.generation === captured && !!lifetime.current.body,
    []
  )
  const recordDraft = useCallback(
    (raw: ClaimReviewDraft) => {
      if (!writable || !ownerCurrent() || !current(generation) || !draftKey) return
      const parsed = ClaimReviewDraftSchema.safeParse(raw)
      if (
        !parsed.success ||
        !claimDraftWithinBudget(parsed.data) ||
        parsed.data.ownerKey !== owner ||
        parsed.data.messageId !== messageId ||
        `${messageId}:${parsed.data.answerHash}` !== body
      )
        return
      const drafts = healthLocation.getSnapshot().session.claimReviewDrafts ?? {},
        previous = drafts[draftKey]
      if (!parsed.data.dirty && !previous) return
      if (previous && JSON.stringify(previous.value) === JSON.stringify(parsed.data)) return
      const next = { ...drafts }
      if (!parsed.data.dirty) delete next[draftKey]
      else next[draftKey] = { value: structuredClone(parsed.data), retained: false }
      healthLocation.updateSession({
        claimReviewDrafts: next,
        pendingManualDrafts: healthLocation
          .getSnapshot()
          .session.pendingManualDrafts?.filter(
            (entry) => !(entry.kind === 'claim' && entry.value.messageId === messageId && entry.value.answerHash === parsed.data.answerHash)
          )
      })
    },
    [writable, ownerCurrent, current, generation, draftKey, owner, messageId, body]
  )
  const run = <T,>(work: () => Promise<HealthResult<T>>) => {
    const pending = action.run(work)
    flight.current = pending
    void pending.finally(() => {
      if (flight.current === pending) flight.current = null
    })
    return pending
  }
  const prepare = async (input: ClaimReviewAction) => {
    if (!writable || !body || !current(generation) || (input.action === 'model_suggestion' && modelAuthority.current.denied)) return
    const modelGeneration = modelAuthority.current.generation
    setProposal(null)
    setLocalError(null)
    const result = await run(() => window.jiwei.knowledgeHealth.previewClaimReview({ vaultId, action: input }))
    if (
      !result ||
      !current(generation) ||
      (input.action === 'model_suggestion' && (modelAuthority.current.denied || modelAuthority.current.generation !== modelGeneration))
    )
      return
    if (!result.messageIds.includes(messageId)) {
      setLocalError(text('stale'))
      return
    }
    setProposal({ body, value: result })
  }
  const confirm = async (input: { previewToken: string; idempotencyKey: string }) => {
    if (
      !writable ||
      !body ||
      !preview ||
      input.previewToken !== preview.previewToken ||
      !preview.messageIds.includes(messageId) ||
      !current(generation)
    )
      return
    if (preview.expiresAt <= Date.now()) {
      setProposal(null)
      setLocalError(text('stale'))
      return
    }
    const result = await run(() => window.jiwei.knowledgeHealth.confirmClaimReview({ vaultId, ...input }))
    // A real commit notification may invalidate an old page cursor before its
    // receipt arrives. The receipt authorizes only a fresh read, never old body.
    if (!result || !ownerCurrent()) return
    setProposal(null)
    setHistory(null)
    setModelJobsSelection(null)
    if (preview.action === 'model_suggestion' && preview.conclusion?.jobId)
      setJobs((old) =>
        old ? { ...old, items: old.items.map((job) => (job.jobId === preview.conclusion!.jobId ? { ...job, imported: true } : job)) } : null
      )
    if (Object.values(cursors).some(Boolean)) setCursors({})
    else await query.refetch()
  }
  const prepareModel = async (claimId: string) => {
    if (!writable || !body || !current(generation) || modelAuthority.current.denied) return
    const modelGeneration = modelAuthority.current.generation
    setModel(null)
    setLocalError(null)
    const result = await run(() => window.jiwei.knowledgeHealth.prepareClaimModelWork({ vaultId, claimId }))
    if (!result || !current(generation) || modelAuthority.current.denied || modelAuthority.current.generation !== modelGeneration) return
    if (
      result.state === 'ready' &&
      (result.request.scope.vaultId !== vaultId || !result.request.includeAnswer || !result.request.configuration.modelTarget)
    ) {
      setLocalError(text('stale'))
      return
    }
    setModel({ body, claimId, work: result })
  }
  const readModelJobsPage = (claimId: string, cursor: string | null) => {
    if (!body || !current(generation) || !view?.claims.some((claim) => claim.id === claimId && claim.state === 'available')) return
    setLocalError(null)
    const selection = { claimId, ...(cursor ? { cursor } : {}) }
    if (JSON.stringify(selection) === JSON.stringify(modelJobsSelection)) void modelJobsQuery.refetch()
    else setModelJobsSelection(selection)
  }
  const modelContext: ReexecutionContext | undefined =
    plan?.work.state === 'ready' && plan.work.request.configuration.modelTarget
      ? {
          state: 'ready',
          request: plan.work.request,
          reasonCodes: plan.work.reasonCodes,
          answer: { state: 'available', modelTarget: plan.work.request.configuration.modelTarget, reasonCodes: [] },
          externalStateReproduced: false
        }
      : undefined
  const observeJob = useCallback(
    (job: JobHandle) => {
      if (!body || !plan || job.vaultId !== vaultId || !current(generation)) return
      setJobs((old) => ({
        body,
        items: [
          ...(old?.body === body ? old.items.filter((item) => item.jobId !== job.jobId) : []),
          { claimId: plan.claimId, jobId: job.jobId, status: job.status, runId: null, parentRunId: null, reasonCodes: [] }
        ]
      }))
    },
    [body, plan, vaultId, current, generation]
  )
  const observeStatus = useCallback(
    (status: ReexecutionJobStatus) => {
      if (!body || !plan || !current(generation)) return
      setJobs((old) =>
        old?.body === body
          ? {
              body,
              items: old.items.map((item) =>
                item.jobId === status.jobId && item.claimId === plan.claimId ? { ...status, claimId: item.claimId } : item
              )
            }
          : old
      )
    },
    [body, plan, current, generation]
  )
  return (
    <section className="flex min-w-0 flex-col gap-4" data-testid="claim-workspace">
      <Button
        className="self-start"
        variant="secondary"
        disabled={query.isFetching || action.busy}
        onClick={() => {
          setHistory(null)
          if (Object.values(cursors).some(Boolean)) setCursors({})
          else void query.refetch()
        }}
      >
        {text('refresh')}
      </Button>
      {query.isFetching && <p role="status">{text('loading')}</p>}
      {(query.error || (query.data && query.data.messageId !== messageId)) && (
        <Alert variant="destructive">
          <AlertDescription>{text('error')}</AlertDescription>
        </Alert>
      )}
      {historyQuery.error && (
        <Alert variant="destructive">
          <AlertDescription>{text('error')}</AlertDescription>
        </Alert>
      )}
      {!writable && <p role="status">{text('readOnly')}</p>}
      {view && (
        <ClaimReview
          view={view}
          preview={preview}
          busy={action.busy || query.isFetching || modelJobsQuery.isFetching}
          formBusy={action.busy}
          readOnly={!writable}
          error={localError ?? action.error}
          modelJobs={modelJobs}
          modelJobPages={modelJobsView ? [modelJobsView] : []}
          onModelJobsPage={readModelJobsPage}
          onPreview={(input) => void prepare(input)}
          onConfirm={(input) => void confirm(input)}
          onDismissPreview={() => setProposal(null)}
          onModelWork={(id) => void prepareModel(id)}
          initialDraft={initialDraft}
          draftOwnerKey={owner}
          onDraftChange={recordDraft}
          resetKey={resetKey}
          histories={historyView ? [historyView] : []}
          onPage={(kind, cursor) =>
            void settingsTransition.request(
              `claim-page:${owner}:${kind}:${cursor ?? 'first'}`,
              () => {
                if (ownerCurrent()) {
                  setHistory(null)
                  setCursors((old) => ({ ...old, [kind]: cursor ?? undefined }))
                }
              },
              { preservesManualDraft: true }
            )
          }
          onHistoryPage={(subject, cursor) => setHistory({ subject, ...(cursor ? { cursor } : {}) })}
        />
      )}
      {body && plan && (
        <section className="space-y-3" data-testid="claim-model-work">
          <h3 className="font-medium">{text('model')}</h3>
          <p>{text('modelHelp')}</p>
          {plan.work.state === 'blocked' && (
            <p role="status">
              {text('blocked')} {plan.work.reasonCodes.join(' · ')}
            </p>
          )}
          {modelContext && (
            <ReexecutionPanel
              key={`${body}:${plan.claimId}`}
              context={modelContext}
              disabled={!writable || query.isFetching || modelJobsQuery.isFetching || action.busy}
              onJobCreated={observeJob}
              onJobStatus={observeStatus}
              onOpenRun={(runId) => void changeHealthLocation({ tab: 'retrieval', restore: { type: 'run', runId } })}
            />
          )}
        </section>
      )}
    </section>
  )
}
