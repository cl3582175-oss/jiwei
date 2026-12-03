import { useEffect, useRef, useState } from 'react'
import { useHealthText, type HealthText } from './useHealthText'
import type {
  ClaimContext,
  ClaimReviewAction,
  ClaimReviewEventView,
  ClaimReviewPreview,
  ClaimReviewView,
  ClaimSubject,
  ClaimConditionComparison,
  ClaimPageKind,
  ClaimReviewPage,
  ClaimReviewHistoryPage,
  ClaimModelJobsPage
} from '@shared/knowledgeClaims'
import type { ReexecutionJobStatus } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import {
  initialClaimReviewDraft,
  claimHumanDraftKey,
  claimEvidenceDraftKey,
  claimDraftWithinBudget,
  type ClaimReviewDraft,
  type ClaimHumanDraft
} from './claimReviewDraft'
export type { ClaimReviewDraft } from './claimReviewDraft'

export type ClaimSuggestionJob = ReexecutionJobStatus & { claimId: string; imported?: boolean }
type Props = {
  view: ClaimReviewView
  preview?: ClaimReviewPreview | null
  busy?: boolean
  /** Local draft editing may continue during an ordinary background read;
   * submissions and navigation still use the full busy state. */
  formBusy?: boolean
  readOnly?: boolean
  error?: string | null
  modelJobs?: ClaimSuggestionJob[]
  onPreview: (action: ClaimReviewAction) => void
  onConfirm: (input: { previewToken: string; idempotencyKey: string }) => void
  onDismissPreview: () => void
  onModelWork?: (claimId: string) => void
  histories?: ClaimReviewHistoryPage[]
  onPage?: (kind: ClaimPageKind, cursor: string | null) => void
  onHistoryPage?: (subject: ClaimSubject, cursor: string | null) => void
  initialDraft?: ClaimReviewDraft | null
  onDraftChange?: (draft: ClaimReviewDraft) => void
  onDirtyChange?: (dirty: boolean) => void
  resetKey?: string | number
  draftOwnerKey?: string
  modelJobPages?: ClaimModelJobsPage[]
  onModelJobsPage?: (claimId: string, cursor: string | null) => void
}
function Confirmation({
  preview,
  busy,
  onConfirm,
  onDismiss,
  t
}: {
  preview: ClaimReviewPreview
  busy?: boolean
  onConfirm: Props['onConfirm']
  onDismiss: () => void
  t: HealthText
}) {
  const [idempotencyKey] = useState(() => globalThis.crypto.randomUUID())
  return (
    <>
      <Button
        disabled={busy || Date.now() >= preview.expiresAt}
        onClick={() => onConfirm({ previewToken: preview.previewToken, idempotencyKey })}
      >
        {t('confirmAppendedRecord')}
      </Button>
      <Button variant="outline" disabled={busy} onClick={onDismiss}>
        {t('dismissPreview')}
      </Button>
    </>
  )
}
const verdictText = (value: ClaimReviewEventView['verdict'], t: HealthText) =>
  ({
    supported: t('supported'),
    contradicted: t('contradicted'),
    not_found: t('notFoundInInspectedScope'),
    pending: t('pending')
  })[value]
function Comparison({ value, t }: { value: ClaimConditionComparison; t: HealthText }) {
  const state = {
    potential_conflict: t('differentValuesUnderTheSame'),
    different_subjects: t('differentEntitiesOrFields'),
    conditions_differ: t('differentApplicationConditions'),
    versions_differ: t('differentVersions'),
    times_disjoint: t('disjointEffectivePeriods'),
    same_recorded_value: t('sameRecordedValueSemanticSupport'),
    pending: t('conditionsAreIncompletePending')
  }[value.state]
  const axes = {
      entity: t('entity'),
      field: t('field'),
      value: t('value'),
      condition: t('condition'),
      version: t('version'),
      effective_time: t('effectivePeriod')
    },
    relations = {
      same: t('same'),
      different: t('different'),
      overlap: t('overlapping'),
      disjoint: t('disjoint'),
      unknown: t('unknown')
    }
  return (
    <div data-testid="claim-condition-comparison">
      <p>{state}</p>
      <ul>
        {value.axes.map((axis) => (
          <li key={axis.axis}>
            {axes[axis.axis]}: {relations[axis.relation]}
          </li>
        ))}
      </ul>
      <p>{t('recordedAnnotationsOnlyNoAutomatic')}</p>
    </div>
  )
}
function History({ events, machine, t }: { events: ClaimReviewEventView[]; machine: boolean; t: HealthText }) {
  return (
    <section aria-label={machine ? t('latestModelSuggestion') : t('latestHumanConclusion')}>
      <h4>{machine ? t('latestModelSuggestionNotFactual') : t('latestHumanConclusion')}</h4>
      {!events.length && <p>{machine ? t('noReadableCurrentModelSuggestion') : t('noReadableCurrentHumanConclusion')}</p>}
      <ol>
        {events.map((event) => (
          <li key={event.id}>
            <p>
              {verdictText(event.verdict, t)} · {t('version')} {event.version} · {event.actor}
            </p>
            <pre className="whitespace-pre-wrap break-words">{event.note}</pre>
          </li>
        ))}
      </ol>
    </section>
  )
}
function HumanReview({
  subject,
  version,
  draft,
  disabled,
  busy,
  onPreview,
  onChange,
  t
}: {
  subject: ClaimSubject
  version: number
  draft?: ClaimHumanDraft
  disabled?: boolean
  busy?: boolean
  onPreview: Props['onPreview']
  onChange: (draft: ClaimHumanDraft) => void
  t: HealthText
}) {
  const value = draft ?? { subject, expectedVersion: version, verdict: 'pending' as const, note: '' }
  return (
    <fieldset disabled={disabled} className="space-y-2">
      <legend>{t('recordAHumanConclusion')}</legend>
      <label>
        {t('conclusion')}
        <select
          aria-label={t('humanConclusion')}
          value={value.verdict}
          onChange={(event) => onChange({ ...value, verdict: event.target.value as typeof value.verdict })}
        >
          {(['supported', 'contradicted', 'not_found', 'pending'] as const).map((item) => (
            <option key={item} value={item}>
              {verdictText(item, t)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('reviewRationaleAndRemainingConditions')}
        <textarea
          aria-label={t('humanReviewRationale')}
          maxLength={8000}
          value={value.note}
          onChange={(event) => onChange({ ...value, note: event.target.value })}
        />
      </label>
      {value.expectedVersion !== version && <p role="status">{t('theReviewVersionChangedYour')}</p>}
      <Button disabled={disabled || busy || !value.note.trim()} onClick={() => onPreview({ action: 'human_conclusion', ...value })}>
        {t('previewHumanConclusion')}
      </Button>
      {draft && (
        <Button variant="outline" onClick={() => onChange({ subject, expectedVersion: version, verdict: 'pending', note: '' })}>
          {t('clearThisDraftAndUse')}
        </Button>
      )}
    </fieldset>
  )
}
function PageNavigation({
  kind,
  page,
  busy,
  onPage,
  t
}: {
  kind: ClaimPageKind
  page: ClaimReviewPage
  busy?: boolean
  onPage?: Props['onPage']
  t: HealthText
}) {
  const name = {
    claims: t('claims'),
    conflicts: t('conflicts'),
    evidence: t('evidence'),
    answer: t('answer')
  }[kind]
  return (
    <nav aria-label={t('pagination', { name })}>
      {page.byteLimited && <p>{t('thisPageReachedItsByte')}</p>}
      <Button
        variant="outline"
        disabled={busy || !page.cursor || !onPage}
        onClick={() => onPage?.(kind, null)}
        data-testid={`claim-page-${kind}-first`}
      >
        {t('firstPage', { name })}
      </Button>
      <Button
        variant="outline"
        disabled={busy || !page.nextCursor || !onPage}
        onClick={() => onPage?.(kind, page.nextCursor)}
        data-testid={`claim-page-${kind}-next`}
      >
        {t('nextPage', { name })}
      </Button>
    </nav>
  )
}
function PagedHistory({
  messageId,
  subject,
  version,
  page,
  busy,
  onHistoryPage,
  t
}: {
  messageId: string
  subject: ClaimSubject
  version: number
  page?: ClaimReviewHistoryPage
  busy?: boolean
  onHistoryPage?: Props['onHistoryPage']
  t: HealthText
}) {
  const current =
    page?.messageId === messageId && page.subject.kind === subject.kind && page.subject.id === subject.id && page.currentVersion === version
      ? page
      : null
  return (
    <section aria-label={t('completeReviewHistory')} data-testid="claim-paged-history">
      <Button variant="outline" disabled={busy || !onHistoryPage} onClick={() => onHistoryPage?.(subject, null)}>
        {t('openCompleteHistory')}
      </Button>
      {current && (
        <>
          {current.state !== 'available' ? (
            <p>{t('historyRetentionIsUnavailable')}</p>
          ) : (
            <ol>
              {current.events.map((record) => (
                <li key={record.id}>
                  {record.state === 'available' && record.event ? (
                    <>
                      <p>
                        {record.kind === 'model_suggestion' ? t('modelSuggestion') : t('humanConclusion')} · {t('version')} {record.version}{' '}
                        · {verdictText(record.event.verdict, t)}
                      </p>
                      <pre className="whitespace-pre-wrap break-words">{record.event.note}</pre>
                    </>
                  ) : (
                    <p>
                      {t('retentionEndedOnlyThisVersion')} · {record.version}
                    </p>
                  )}
                </li>
              ))}
            </ol>
          )}
          <Button
            variant="outline"
            disabled={busy || !current.page.cursor || !onHistoryPage}
            onClick={() => onHistoryPage?.(subject, null)}
          >
            {t('firstHistoryPage')}
          </Button>
          <Button
            variant="outline"
            disabled={busy || !current.page.nextCursor || !onHistoryPage}
            onClick={() => onHistoryPage?.(subject, current.page.nextCursor)}
            data-testid="claim-history-next"
          >
            {t('earlierHistoryPage')}
          </Button>
        </>
      )}
    </section>
  )
}
function ContextView({ value, t }: { value: ClaimContext; t: HealthText }) {
  const labels = {
    entity: t('entity'),
    field: t('field'),
    value: t('value'),
    condition: t('condition'),
    version: t('version')
  }
  const time = value.effectiveTime
  return (
    <dl>
      {(Object.keys(labels) as (keyof typeof labels)[]).map((key) => (
        <div key={key}>
          <dt>{labels[key]}</dt>
          <dd>{value[key].state === 'known' ? value[key].text : t('unknown')}</dd>
        </div>
      ))}
      <dt>{t('effectivePeriod')}</dt>
      <dd>
        {time.state === 'unknown'
          ? t('unknown')
          : time.state === 'all_time'
            ? t('explicitlyAllTime')
            : `${time.from ?? '…'} — ${time.to ?? '…'}`}
      </dd>
    </dl>
  )
}
function Available({
  view,
  preview,
  busy,
  formBusy = busy,
  readOnly = false,
  error,
  modelJobs = [],
  onPreview,
  onConfirm,
  onDismissPreview,
  onModelWork,
  onPage,
  histories = [],
  onHistoryPage,
  initialDraft,
  onDraftChange,
  onDirtyChange,
  draftOwnerKey,
  modelJobPages = [],
  onModelJobsPage,
  t
}: Props & { t: HealthText }) {
  const [draft, setDraft] = useState(() => initialClaimReviewDraft(view, initialDraft, draftOwnerKey)),
    [draftError, setDraftError] = useState(false),
    draftRef = useRef(draft),
    callbacks = useRef({ onDraftChange, onDirtyChange })
  useEffect(() => {
    callbacks.current = { onDraftChange, onDirtyChange }
  }, [onDraftChange, onDirtyChange])
  useEffect(() => {
    callbacks.current.onDraftChange?.(draft)
    callbacks.current.onDirtyChange?.(draft.dirty)
  }, [draft])
  const edit = (change: (old: ClaimReviewDraft) => ClaimReviewDraft) => {
      if (readOnly) return
      const next = { ...change(draftRef.current), dirty: true }
      if (!claimDraftWithinBudget(next)) {
        setDraftError(true)
        return
      }
      draftRef.current = next
      setDraft(next)
      setDraftError(false)
      callbacks.current.onDraftChange?.(next)
      callbacks.current.onDirtyChange?.(true)
    },
    fields = draft.fields,
    evidence = draft.evidence,
    compare = draft.compare,
    range = draft.selection?.range ?? null,
    selected = draft.selection?.text ?? '',
    writeDisabled = busy || readOnly,
    currentPreview = !readOnly && preview?.messageIds.includes(view.messageId) ? preview : null,
    recordedField = (text: string): ClaimContext['entity'] =>
      text.trim()
        ? { state: 'known', text: text.trim(), origin: 'human' }
        : { state: 'unknown', reasonCode: 'CLAIM_CONDITION_NOT_RECORDED' },
    context = (): ClaimContext => ({
      entity: recordedField(fields.entity),
      field: recordedField(fields.field),
      value: recordedField(fields.value),
      condition: recordedField(fields.condition),
      version: recordedField(fields.version),
      effectiveTime: fields.allTime
        ? { state: 'all_time', origin: 'human' }
        : fields.from || fields.to
          ? { state: 'range', from: fields.from || null, to: fields.to || null, origin: 'human' }
          : { state: 'unknown', reasonCode: 'CLAIM_EFFECTIVE_TIME_UNKNOWN' }
    }),
    validDates = fields.allTime || !fields.from || !fields.to || fields.from <= fields.to,
    jobPageFor = (claimId: string, version: number) =>
      modelJobPages.find((page) => page.claimId === claimId && page.messageId === view.messageId && page.currentVersion === version),
    jobsFor = (claimId: string, version: number) => {
      const page = jobPageFor(claimId, version)
      if (page?.state === 'unavailable') return []
      return [
        ...new Map([...modelJobs.filter((job) => job.claimId === claimId), ...(page?.jobs ?? [])].map((job) => [job.jobId, job])).values()
      ]
    }
  return (
    <div className="space-y-4">
      {error && <p role="alert">{error}</p>}
      {draftError && <p role="alert">{t('theDraftReachedItsByte')}</p>}
      {view.partial && <p role="status">{t('thisPageIsBoundedMissing')}</p>}
      <fieldset disabled={formBusy} className="space-y-2">
        <legend>{t('selectAKeyClaimIn')}</legend>
        <textarea
          readOnly
          aria-label={t('originalAnswer')}
          value={view.answer ?? ''}
          rows={6}
          onSelect={(event) => {
            const input = event.currentTarget
            edit((old) => ({
              ...old,
              selection:
                input.selectionStart < input.selectionEnd && input.selectionEnd - input.selectionStart <= 8000
                  ? {
                      range: { start: input.selectionStart + view.answerRange!.start, end: input.selectionEnd + view.answerRange!.start },
                      text: input.value.slice(input.selectionStart, input.selectionEnd)
                    }
                  : null
            }))
          }}
        />
        {view.answerRange && (
          <p>
            {t('originalAnswerRange')}: {view.answerRange.start}–{view.answerRange.end} / {view.answerRange.total}
          </p>
        )}
        <PageNavigation kind="answer" page={view.pages.answer} busy={busy} onPage={onPage} t={t} />
        <p>
          {t('selectedClaim')}: {selected || t('selectAnExactAnswerRange')}
        </p>
        {(['entity', 'field', 'value', 'condition', 'version'] as const).map((key) => {
          const name = {
            entity: t('entity'),
            field: t('field'),
            value: t('value'),
            condition: t('condition'),
            version: t('version')
          }[key]
          return (
            <label key={key}>
              {name}
              <input
                aria-label={name}
                disabled={readOnly}
                value={fields[key]}
                maxLength={8000}
                onChange={(event) => edit((old) => ({ ...old, fields: { ...old.fields, [key]: event.target.value } }))}
              />
            </label>
          )
        })}
        <label>
          <input
            type="checkbox"
            disabled={readOnly}
            checked={fields.allTime}
            onChange={(event) => edit((old) => ({ ...old, fields: { ...old.fields, allTime: event.target.checked } }))}
          />
          {t('iExplicitlyRecordThisAs')}
        </label>
        <label>
          {t('effectiveFrom')}
          <input
            aria-label={t('effectiveFrom')}
            type="date"
            disabled={readOnly || fields.allTime}
            value={fields.from}
            onChange={(event) => edit((old) => ({ ...old, fields: { ...old.fields, from: event.target.value } }))}
          />
        </label>
        <label>
          {t('effectiveTo')}
          <input
            aria-label={t('effectiveTo')}
            type="date"
            disabled={readOnly || fields.allTime}
            value={fields.to}
            onChange={(event) => edit((old) => ({ ...old, fields: { ...old.fields, to: event.target.value } }))}
          />
        </label>
        <p>{t('blankConditionsAndDatesRemain')}</p>
        <fieldset>
          <legend>{t('retainedAcceptedEvidenceRanges')}</legend>
          {!view.evidenceOptions.length && <p>{t('noReadableEvidencePendingNot')}</p>}
          {view.evidenceOptions.map((option) => (
            <label key={claimEvidenceDraftKey(option)} className="block" data-testid="claim-evidence-option">
              <input
                type="checkbox"
                checked={evidence.some((item) => claimEvidenceDraftKey(item) === claimEvidenceDraftKey(option))}
                disabled={
                  readOnly ||
                  (!evidence.some((item) => claimEvidenceDraftKey(item) === claimEvidenceDraftKey(option)) && evidence.length >= 32)
                }
                onChange={(event) =>
                  edit((old) => ({
                    ...old,
                    evidence: event.target.checked
                      ? [...old.evidence, option]
                      : old.evidence.filter((item) => claimEvidenceDraftKey(item) !== claimEvidenceDraftKey(option))
                  }))
                }
              />
              [{option.citationNo}] {option.rootRef.entityId}
              <pre className="whitespace-pre-wrap break-words">{option.quote}</pre>
            </label>
          ))}
          <PageNavigation kind="evidence" page={view.pages.evidence} busy={busy} onPage={onPage} t={t} />
          <p>
            {t('selectedEvidenceRanges')}: {evidence.length} / 32
          </p>
          {evidence.map((item) => (
            <div key={claimEvidenceDraftKey(item)}>
              <span>
                [{item.citationNo}] {item.quoteRange.start}–{item.quoteRange.end}
              </span>
              <Button
                variant="outline"
                disabled={readOnly}
                onClick={() =>
                  edit((old) => ({
                    ...old,
                    evidence: old.evidence.filter((value) => claimEvidenceDraftKey(value) !== claimEvidenceDraftKey(item))
                  }))
                }
              >
                {t('removeSelectedRange')}
              </Button>
            </div>
          ))}
        </fieldset>
        <Button
          disabled={writeDisabled || !selected.trim() || selected.length > 8000 || !validDates || !view.answerHash}
          onClick={() =>
            onPreview({
              action: 'create_claim',
              messageId: view.messageId,
              answerHash: view.answerHash!,
              range: range!,
              context: context(),
              evidence: evidence.map(({ citationNo, quoteRange }) => ({ citationNo, quoteRange }))
            })
          }
        >
          {t('previewClaim')}
        </Button>
      </fieldset>
      <Button
        disabled={writeDisabled || compare.length !== 2}
        onClick={() => onPreview({ action: 'compare_claims', claimIds: [compare[0].id, compare[1].id] })}
      >
        {t('previewConditionAndTimeComparison')}
      </Button>
      {compare.map((item) => (
        <p key={item.id}>
          {item.label}
          <Button
            variant="outline"
            disabled={writeDisabled}
            onClick={() => edit((old) => ({ ...old, compare: old.compare.filter((value) => value.id !== item.id) }))}
          >
            {t('removeFromComparison')}
          </Button>
        </p>
      ))}
      <PageNavigation kind="claims" page={view.pages.claims} busy={busy} onPage={onPage} t={t} />
      {view.claims.map((claim) => (
        <article key={claim.id} data-testid="claim-review-item" className="space-y-2 border p-3">
          {claim.state !== 'available' || !claim.content ? (
            <p role="status">{t('claimRetentionEndedAuditIdentity')}</p>
          ) : (
            <>
              <label>
                <input
                  type="checkbox"
                  disabled={formBusy || readOnly || (!compare.some((item) => item.id === claim.id) && compare.length === 2)}
                  checked={compare.some((item) => item.id === claim.id)}
                  onChange={(event) =>
                    edit((old) => ({
                      ...old,
                      compare: event.target.checked
                        ? [...old.compare, { id: claim.id, label: claim.content!.text }]
                        : old.compare.filter((item) => item.id !== claim.id)
                    }))
                  }
                />
                {t('compareThisClaim')}
              </label>
              <blockquote>{claim.content.text}</blockquote>
              <ContextView value={claim.content.context} t={t} />
              <p>
                {t('currentHumanConclusion')}: {verdictText(claim.conclusion, t)}
              </p>
              {claim.content.evidence.map((item, index) => (
                <details key={index}>
                  <summary>
                    [{item.citationNo}] {item.rootRef.entityId} · {t('evidenceRangeSemanticsUnverified')}
                  </summary>
                  <pre className="whitespace-pre-wrap break-words">{item.quote}</pre>
                </details>
              ))}
              <History events={claim.modelSuggestions} machine t={t} />
              <History events={claim.humanConclusions} machine={false} t={t} />
              <PagedHistory
                messageId={view.messageId}
                subject={{ kind: 'claim', id: claim.id }}
                version={claim.version}
                page={histories.find((page) => page.subject.kind === 'claim' && page.subject.id === claim.id)}
                busy={busy}
                onHistoryPage={onHistoryPage}
                t={t}
              />
              <HumanReview
                key={claim.id}
                subject={{ kind: 'claim', id: claim.id }}
                version={claim.version}
                draft={draft.human[claimHumanDraftKey({ kind: 'claim', id: claim.id })]}
                onChange={(value) => edit((old) => ({ ...old, human: { ...old.human, [claimHumanDraftKey(value.subject)]: value } }))}
                disabled={formBusy || readOnly}
                busy={busy}
                onPreview={onPreview}
                t={t}
              />
              {onModelWork && (
                <Button
                  disabled={
                    writeDisabled ||
                    jobPageFor(claim.id, claim.version)?.state === 'unavailable' ||
                    jobsFor(claim.id, claim.version).some((job) => ['queued', 'running', 'paused'].includes(job.status))
                  }
                  onClick={() => onModelWork(claim.id)}
                >
                  {t('prepareModelReviewWork')}
                </Button>
              )}
              {onModelJobsPage && (
                <Button variant="outline" disabled={busy} onClick={() => onModelJobsPage(claim.id, null)}>
                  {t('viewExistingModelWork')}
                </Button>
              )}
              {jobPageFor(claim.id, claim.version)?.state === 'unavailable' && <p role="status">{t('existingModelWorkIsUnavailable')}</p>}
              {jobPageFor(claim.id, claim.version)?.state === 'available' && (
                <nav aria-label={t('existingModelWorkPagination')}>
                  {!jobPageFor(claim.id, claim.version)!.jobs.length && <p>{t('thisPageHasNoReadable')}</p>}
                  <Button
                    variant="outline"
                    disabled={busy || !onModelJobsPage || !jobPageFor(claim.id, claim.version)!.page.cursor}
                    onClick={() => onModelJobsPage?.(claim.id, null)}
                  >
                    {t('firstExistingWorkPage')}
                  </Button>
                  <Button
                    variant="outline"
                    disabled={busy || !onModelJobsPage || !jobPageFor(claim.id, claim.version)!.page.nextCursor}
                    onClick={() => onModelJobsPage?.(claim.id, jobPageFor(claim.id, claim.version)!.page.nextCursor)}
                  >
                    {t('nextExistingWorkPage')}
                  </Button>
                </nav>
              )}
              {jobsFor(claim.id, claim.version).map((job) => (
                <div key={job.jobId}>
                  <p>
                    {t('modelWorkStatus')}: {job.status}
                  </p>
                  {job.status === 'partial' && job.runId && (
                    <Button
                      disabled={writeDisabled || job.imported}
                      onClick={() =>
                        onPreview({ action: 'model_suggestion', claimId: claim.id, expectedVersion: claim.version, jobId: job.jobId })
                      }
                    >
                      {job.imported ? t('thisWorkSuggestionIsAlready') : t('previewImportingThisWorkSuggestion')}
                    </Button>
                  )}
                </div>
              ))}
            </>
          )}
        </article>
      ))}
      <PageNavigation kind="conflicts" page={view.pages.conflicts} busy={busy} onPage={onPage} t={t} />
      {view.conflicts.map((group) => (
        <article key={group.id} className="space-y-2 border p-3" data-testid="claim-conflict-item">
          {group.state !== 'available' || !group.comparison ? (
            <p role="status">{t('conflictReviewRetentionEnded')}</p>
          ) : (
            <>
              <p>
                {t('comparedClaims')}: {group.claimIds.join(' / ')}
              </p>
              <Comparison value={group.comparison} t={t} />
              <History events={group.humanConclusions} machine={false} t={t} />
              <PagedHistory
                messageId={view.messageId}
                subject={{ kind: 'conflict', id: group.id }}
                version={group.version}
                page={histories.find((page) => page.subject.kind === 'conflict' && page.subject.id === group.id)}
                busy={busy}
                onHistoryPage={onHistoryPage}
                t={t}
              />
              <HumanReview
                key={group.id}
                subject={{ kind: 'conflict', id: group.id }}
                version={group.version}
                draft={draft.human[claimHumanDraftKey({ kind: 'conflict', id: group.id })]}
                onChange={(value) => edit((old) => ({ ...old, human: { ...old.human, [claimHumanDraftKey(value.subject)]: value } }))}
                disabled={formBusy || readOnly}
                busy={busy}
                onPreview={onPreview}
                t={t}
              />
            </>
          )}
        </article>
      ))}
      {currentPreview && (
        <section aria-label={t('governanceChangePreview')} className="space-y-2 border p-3" data-testid="claim-review-preview">
          <p>{t('confirmationAppendsANewRecord')}</p>
          {currentPreview.content && (
            <>
              <blockquote>{currentPreview.content.text}</blockquote>
              <ContextView value={currentPreview.content.context} t={t} />
              {currentPreview.content.evidence.map((item, index) => (
                <pre key={index} className="whitespace-pre-wrap break-words">
                  [{item.citationNo}] {item.quote}
                </pre>
              ))}
            </>
          )}
          {currentPreview.comparison && <Comparison value={currentPreview.comparison} t={t} />}
          {currentPreview.conclusion && (
            <>
              <p>
                {currentPreview.conclusion.kind === 'model_suggestion' ? t('modelSuggestionSemanticsUnverified') : t('humanConclusion')}:{' '}
                {verdictText(currentPreview.conclusion.verdict, t)}
              </p>
              <pre className="whitespace-pre-wrap break-words">{currentPreview.conclusion.note}</pre>
            </>
          )}
          <Confirmation
            key={currentPreview.previewToken}
            preview={currentPreview}
            busy={busy}
            onConfirm={onConfirm}
            onDismiss={onDismissPreview}
            t={t}
          />
        </section>
      )}
    </div>
  )
}
/** Parent owns IPC and the current authorization barrier. Unavailable content
 * unmounts all form/preview state; returning authorization starts a fresh form. */
export function ClaimReview(props: Props) {
  const t = useHealthText('claimReview')
  return (
    <section aria-label={t('claimAndConditionReview')} data-testid="claim-review">
      <h3>{t('claimAndConditionReview')}</h3>
      <p>{t('modelJudgmentsAreSuggestionsHuman')}</p>
      {props.view.state !== 'available' || !props.view.answer || !props.view.answerHash ? (
        <p role="status">{t('theAnswerOrRetainedEvidence')}</p>
      ) : (
        <Available
          key={`${props.draftOwnerKey ?? 'unbound'}:${props.view.messageId}:${props.view.answerHash}:${props.resetKey ?? 0}`}
          {...props}
          t={t}
        />
      )}
    </section>
  )
}
