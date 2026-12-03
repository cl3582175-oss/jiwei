import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useHealthText, type HealthText } from './useHealthText'
import type { GovernancePreview, GovernanceResult, Measured, RagRunSummary } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import {
  KnowledgeGapStatusSchema,
  type CollectKnowledgeGapsResult,
  type KnowledgeGapCandidate,
  type KnowledgeGapsView,
  type KnowledgeGapStatus
} from '@shared/knowledgeGaps'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { healthLocation } from './location'
import { currentGovernanceOwner } from './governanceOwner'
import { healthRequest, HealthRequestError } from './queries'
import { useParsingAction } from './parsingQueries'
import { TechnicalDetails } from './TechnicalDetails'

type GapAction = Extract<HealthInput<'previewGovernance'>, { type: 'gap_status' }>
type Props = { vaultId: string; runs: RagRunSummary[]; advanced: boolean; onOpenRun(runId: string): void }
type Pending = { value: GovernancePreview; action: GapAction; from: KnowledgeGapStatus; idempotencyKey: string }

const reasons: Record<GapAction['status'], string> = {
  confirmed: 'HUMAN_CANDIDATE_CONFIRMED',
  dismissed: 'HUMAN_CANDIDATE_DISMISSED',
  resolved: 'HUMAN_MATERIAL_SUPPLIED',
  deferred: 'HUMAN_REVIEW_DEFERRED'
}
function measurement(value: Measured<number>, t: HealthText) {
  return value.state === 'known' ? String(value.value) : t('unknown')
}

/** The active local vault owns both the actual trace picker and every pending
 * outcome. Permission invalidation retires the reader, its cursors and tokens. */
export function KnowledgeGaps(props: Props) {
  const health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    [epoch, setEpoch] = useState(0),
    t = useHealthText('knowledgeGaps'),
    owner = JSON.stringify([health.vaultId, health.authorityGeneration, health.session.scope])
  useEffect(() => window.jiweiEvents.on('knowledge:invalidated', () => setEpoch((value) => value + 1)), [])
  if (!currentGovernanceOwner(owner, props.vaultId))
    return (
      <Alert>
        <AlertDescription>{t('switchVault')}</AlertDescription>
      </Alert>
    )
  return <OwnedKnowledgeGaps key={JSON.stringify([owner, epoch])} {...props} owner={owner} />
}
function OwnedKnowledgeGaps({ vaultId, runs, advanced, onOpenRun, owner }: Props & { owner: string }) {
  const t = useHealthText('knowledgeGaps'),
    errorText = useHealthText('knowledgeGaps', 'errors.general'),
    action = useParsingAction(),
    [selected, setSelected] = useState<string[]>([]),
    [status, setStatus] = useState<KnowledgeGapStatus | ''>(''),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [epoch, setEpoch] = useState(0),
    [pending, setPending] = useState<Pending | null>(null),
    [collection, setCollection] = useState<CollectKnowledgeGapsResult | null>(null),
    [receipt, setReceipt] = useState<GovernanceResult | null>(null),
    [fault, setFault] = useState<string | null>(null),
    [now, setNow] = useState(Date.now),
    live = useRef({ current: true, previewRevision: 0 }),
    current = useCallback(() => live.current.current && currentGovernanceOwner(owner, vaultId), [owner, vaultId]),
    options = runs.filter((run) => run.vaultId === vaultId && run.retentionState === 'available' && run.query !== null),
    selectedIds = selected.filter((id) => options.some((run) => run.id === id)),
    optionIdentity = JSON.stringify(options.map((run) => run.id)),
    input = { vaultId, pageSize: 20, ...(status ? { status } : {}), ...(pages.at(-1) ? { cursor: pages.at(-1) } : {}) },
    query = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'knowledge-gaps', owner, epoch, input],
      queryFn: ({ signal }) =>
        healthRequest(signal, () => {
          if (!current()) throw new HealthRequestError('RESTRICTED')
          return window.jiwei.knowledgeHealth.readKnowledgeGaps(input)
        }),
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    view = !query.error && query.data?.vaultId === vaultId ? query.data : null,
    viewRef = useRef<KnowledgeGapsView | null>(view),
    readFault = query.error?.message ?? (query.data && query.data.vaultId !== vaultId ? 'WRONG_VAULT' : null)
  viewRef.current = view
  const retirePreview = useCallback(() => {
    live.current.previewRevision++
    setPending(null)
  }, [])
  const refresh = useCallback(() => {
    retirePreview()
    setPages([undefined])
    setEpoch((value) => value + 1)
  }, [retirePreview])
  useEffect(() => {
    const lifetime = live.current
    lifetime.current = true
    const stop = window.jiweiEvents.on('knowledgeHealth:changed', refresh)
    return () => {
      lifetime.current = false
      lifetime.previewRevision++
      stop()
    }
  }, [refresh])
  useEffect(() => {
    const ids = JSON.parse(optionIdentity) as string[]
    setSelected((old) => old.filter((id) => ids.includes(id)))
  }, [optionIdentity])
  useEffect(() => {
    if (readFault) {
      retirePreview()
      setSelected([])
    }
  }, [readFault, retirePreview])
  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pending])
  const actualCandidate = (id: string, version: number) =>
    viewRef.current?.items.items.find((item) => item.id === id && item.version === version && item.availability === 'available')
  const collect = async () => {
    if (!current() || action.busy || !selectedIds.length || selectedIds.length > 50) return
    retirePreview()
    setFault(null)
    setReceipt(null)
    setCollection(null)
    const runIds = [...selectedIds],
      result = await action.run(() => window.jiwei.knowledgeHealth.collectKnowledgeGaps({ vaultId, runIds }))
    if (!result || !current()) return
    if (
      result.vaultId !== vaultId ||
      result.traces.length !== runIds.length ||
      new Set(result.traces.map((item) => item.runId)).size !== runIds.length ||
      result.traces.some((item) => !runIds.includes(item.runId))
    ) {
      setFault('STALE_INPUT')
      return
    }
    setCollection(result)
    setSelected([])
    refresh()
  }
  const prepare = async (gap: KnowledgeGapCandidate, next: GapAction['status']) => {
    if (!current() || action.busy || query.isFetching || readFault || !actualCandidate(gap.id, gap.version)) return
    retirePreview()
    setFault(null)
    setReceipt(null)
    const revision = live.current.previewRevision,
      request: GapAction = {
        type: 'gap_status',
        vaultId,
        gapId: gap.id,
        status: next,
        expectedVersion: gap.version,
        reason: reasons[next]
      },
      result = await action.run(() => window.jiwei.knowledgeHealth.previewGovernance(request))
    if (!result || !current() || revision !== live.current.previewRevision || !actualCandidate(gap.id, gap.version)) return
    const returned = result.action
    if (
      result.vaultId !== vaultId ||
      returned.type !== 'gap_status' ||
      returned.vaultId !== vaultId ||
      returned.gapId !== request.gapId ||
      returned.status !== request.status ||
      returned.expectedVersion !== request.expectedVersion ||
      returned.reason !== request.reason
    ) {
      setFault('STALE_PREVIEW')
      return
    }
    setNow(Date.now())
    setPending({ value: result, action: request, from: gap.status, idempotencyKey: crypto.randomUUID() })
  }
  const previewCandidate = pending && !readFault ? actualCandidate(pending.action.gapId, pending.action.expectedVersion) : undefined,
    visible = previewCandidate ? pending : null,
    failure = readFault ?? fault ?? action.error
  const confirm = async () => {
    if (!visible || !current() || action.busy || query.isFetching || Date.now() >= visible.value.expiresAt) return
    const result = await action.run(() =>
      window.jiwei.knowledgeHealth.confirmGovernance({
        previewToken: visible.value.previewToken,
        idempotencyKey: visible.idempotencyKey
      })
    )
    if (!result || !current()) return
    retirePreview()
    if (result.changedIds.length !== 1 || result.changedIds[0] !== visible.action.gapId) {
      setFault('STALE_INPUT')
      return
    }
    setReceipt(result)
    refresh()
  }
  return (
    <Card data-testid="knowledge-gaps-workspace">
      <CardHeader>
        <CardTitle>{t('knowledgeFollowUpCandidates')}</CardTitle>
        <CardDescription>{t('candidatesComeFromExplicitlySelected')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        <fieldset className="flex min-w-0 flex-col gap-2" disabled={action.busy}>
          <legend className="text-sm font-medium">{t('selectActualRecordsOnThis')}</legend>
          {!options.length && <p>{t('thisPageHasNoSelectable')}</p>}
          {options.map((run) => (
            <label key={run.id} data-testid="knowledge-gap-run" className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={selectedIds.includes(run.id)}
                onChange={(event) => {
                  setCollection(null)
                  setSelected((old) =>
                    event.target.checked ? [...new Set([...old, run.id])].slice(0, 50) : old.filter((id) => id !== run.id)
                  )
                }}
              />
              <span className="min-w-0 whitespace-pre-wrap break-words">{run.query}</span>
            </label>
          ))}
          <Button
            data-testid="knowledge-gaps-collect"
            className="self-start"
            onClick={() => void collect()}
            disabled={!selectedIds.length || action.busy}
          >
            {t('collectFromSelectedRecords')} ({selectedIds.length})
          </Button>
        </fieldset>
        {collection && (
          <section data-testid="knowledge-gaps-collection" className="space-y-1 text-sm" aria-live="polite">
            <p>
              {t('newInThisBatch')}: {collection.createdIds.length} · {t('existingCandidates')}: {collection.existingIds.length}
            </p>
            {collection.traces.map((trace) => (
              <div className="break-words" key={trace.runId}>
                <p>
                  {options.find((run) => run.id === trace.runId)?.query ?? t('originatingRecord')} · {t(`collectionStates.${trace.state}`)}{' '}
                  · {t('signals')}: {measurement(trace.signalCount, t)}
                </p>
                {advanced && (
                  <TechnicalDetails>
                    <p>{trace.runId}</p>
                    {trace.reasonCode && <p>{trace.reasonCode}</p>}
                    {trace.signalCount.state !== 'known' && <p>{trace.signalCount.reasonCode}</p>}
                  </TechnicalDetails>
                )}
              </div>
            ))}
          </section>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm">
            {t('candidateStatus')}
            <NativeSelect
              data-testid="knowledge-gaps-status"
              value={status}
              disabled={action.busy}
              onChange={(event) => {
                retirePreview()
                setStatus(event.target.value as KnowledgeGapStatus | '')
                setPages([undefined])
              }}
            >
              <NativeSelectOption value="">{t('allStatuses')}</NativeSelectOption>
              {KnowledgeGapStatusSchema.options.map((value) => (
                <NativeSelectOption value={value} key={value}>
                  {t(`statuses.${value}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <Button
            variant="secondary"
            data-testid="knowledge-gaps-refresh"
            disabled={action.busy}
            onClick={() => {
              setSelected([])
              setFault(null)
              refresh()
            }}
          >
            {t('refreshCandidates')}
          </Button>
          <Button
            variant="secondary"
            data-testid="knowledge-gaps-previous"
            disabled={pages.length < 2 || action.busy || query.isFetching}
            onClick={() => {
              retirePreview()
              setPages((old) => old.slice(0, -1))
            }}
          >
            {t('previousCandidatePage')}
          </Button>
          <Button
            variant="secondary"
            data-testid="knowledge-gaps-next"
            disabled={!view?.items.nextCursor || action.busy || query.isFetching}
            onClick={() => {
              if (view?.items.nextCursor) {
                retirePreview()
                setPages((old) => [...old, view.items.nextCursor!])
              }
            }}
          >
            {t('nextCandidatePage')}
          </Button>
        </div>
        {(query.isFetching || action.busy) && <p role="status">{t('checkingActualRetainedRecords')}</p>}
        {failure && (
          <Alert variant="destructive">
            <AlertDescription>{errorText(`errors.${failure}`)}</AlertDescription>
            {advanced && <TechnicalDetails>{failure}</TechnicalDetails>}
          </Alert>
        )}
        {view && (
          <p className="text-sm">
            {t('totalCandidates')}: {measurement(view.items.total, t)}
          </p>
        )}
        {advanced && view && view.items.total.state !== 'known' && <TechnicalDetails>{view.items.total.reasonCode}</TechnicalDetails>}
        {view && !view.items.items.length && <p>{t('noCandidatesOnThisPage')}</p>}
        {view?.items.items.map((gap) => (
          <Candidate
            key={gap.id}
            gap={gap}
            t={t}
            advanced={advanced}
            disabled={action.busy || query.isFetching}
            onPrepare={(next) => void prepare(gap, next)}
            onOpenRun={(id) => {
              if (
                current() &&
                !query.isFetching &&
                actualCandidate(gap.id, gap.version)?.observations.some((observation) => observation.runId === id)
              )
                onOpenRun(id)
            }}
          />
        ))}
        {visible && (
          <section data-testid="knowledge-gap-preview" className="space-y-2 rounded-lg border p-3">
            <h4 className="font-medium">{t('humanStatusChangePreview')}</h4>
            <p>
              {t(`statuses.${visible.from}`)} → {t(`statuses.${visible.action.status}`)}
            </p>
            {previewCandidate?.question && <p className="break-words">{previewCandidate.question}</p>}
            <p>{t('basisTheUserExplicitlySelected')}</p>
            {advanced && (
              <TechnicalDetails>
                <p>
                  {visible.action.gapId} · v{visible.action.expectedVersion}
                </p>
                <p>
                  {t('originalRecordManifest')}: {visible.value.baseManifestId ?? t('notRecorded')}
                </p>
              </TechnicalDetails>
            )}
            <p>
              {t('expires')}: {new Date(visible.value.expiresAt).toLocaleString()}
            </p>
            {now >= visible.value.expiresAt && <p role="alert">{t('thePreviewExpiredPrepareA')}</p>}
            <Button
              data-testid="knowledge-gap-confirm"
              disabled={action.busy || query.isFetching || now >= visible.value.expiresAt}
              onClick={() => void confirm()}
            >
              {t('confirmHumanStatus')}
            </Button>
            <Button variant="secondary" data-testid="knowledge-gap-cancel" disabled={action.busy} onClick={retirePreview}>
              {t('cancelPreview')}
            </Button>
          </section>
        )}
        {receipt && (
          <div data-testid="knowledge-gap-receipt" role="status">
            <p>{t('humanStatusRecorded')}</p>
            {advanced && (
              <TechnicalDetails>
                {receipt.auditId} · #{receipt.sequence}
              </TechnicalDetails>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
function Candidate({
  gap,
  t,
  advanced,
  disabled,
  onPrepare,
  onOpenRun
}: {
  gap: KnowledgeGapCandidate
  t: HealthText
  advanced: boolean
  disabled: boolean
  onPrepare(status: GapAction['status']): void
  onOpenRun(id: string): void
}) {
  const available = gap.availability === 'available'
  return (
    <section data-gap-id={gap.id} className="min-w-0 space-y-2 rounded-lg border p-3">
      <div className="flex flex-wrap gap-2">
        <Badge variant="outline">{t('unverifiedCandidate')}</Badge>
        <Badge variant="secondary">{t(`statuses.${gap.status}`)}</Badge>
      </div>
      <p className="whitespace-pre-wrap break-words">
        {available && gap.question !== null ? gap.question : t('theParentRecordIsCurrently')}
      </p>
      <p className="text-sm">
        {t('observedRuns')}: {measurement(gap.observedRuns, t)}
      </p>
      {advanced && (gap.reasonCode || gap.observedRuns.state !== 'known') && (
        <TechnicalDetails>
          {gap.reasonCode && <p>{gap.reasonCode}</p>}
          {gap.observedRuns.state !== 'known' && <p>{gap.observedRuns.reasonCode}</p>}
        </TechnicalDetails>
      )}
      {available &&
        gap.observations.map((observation, index) => {
          const measurements = [
              observation.fieldCoverage,
              observation.candidateCount,
              observation.selectedCount,
              observation.returnedCount
            ],
            reasons = new Set([
              ...observation.retrievalReasonCodes,
              ...measurements.flatMap((value) => (value.state === 'known' ? [] : [value.reasonCode]))
            ])
          return (
            <div
              key={JSON.stringify([observation.runId, observation.retrievalRunId, observation.eventSequence, observation.facetId, index])}
              className="space-y-1 border-t pt-2 text-sm"
            >
              <p>{t(`basis.${observation.basis}`)}</p>
              <p className="whitespace-pre-wrap break-words">{observation.facetQuestion ?? t('facetQuestionNotRecorded')}</p>
              <p>
                {t('requiredFields')}: {observation.requiredFields.length ? observation.requiredFields.join(' · ') : t('notRecorded')}
              </p>
              <p>
                {t('fieldCoverage')}: {measurement(observation.fieldCoverage, t)}
              </p>
              <p data-testid="knowledge-gap-candidates">
                {t('candidates')}: {measurement(observation.candidateCount, t)}
              </p>
              <p data-testid="knowledge-gap-selected">
                {t('selected')}: {measurement(observation.selectedCount, t)}
              </p>
              <p>
                {t('returned')}: {measurement(observation.returnedCount, t)}
              </p>
              <p>
                {t('retrievalState')}:{' '}
                {observation.retrievalAvailability ? t(`retrievalStates.${observation.retrievalAvailability}`) : t('unknown')}
              </p>
              {advanced && (
                <TechnicalDetails>
                  <p>
                    {observation.runId} · {observation.queryPlanId} · {observation.retrievalRunId} · #{observation.eventSequence}
                  </p>
                  <p>
                    {observation.facetId} · {observation.sourceQuery}
                  </p>
                  {reasons.size > 0 && <p>{[...reasons].join(' · ')}</p>}
                </TechnicalDetails>
              )}
              <Button
                variant="secondary"
                data-testid="knowledge-gap-open-run"
                disabled={disabled}
                onClick={() => onOpenRun(observation.runId)}
              >
                {t('openTheOriginatingRun')}
              </Button>
            </div>
          )
        })}
      <div className="flex flex-wrap gap-2">
        {(Object.keys(reasons) as GapAction['status'][]).map((next) => (
          <Button
            key={next}
            variant="outline"
            data-gap-status={next}
            disabled={!available || disabled || gap.status === next}
            onClick={() => onPrepare(next)}
          >
            {t('preview')}: {t(`statuses.${next}`)}
          </Button>
        ))}
      </div>
    </section>
  )
}
