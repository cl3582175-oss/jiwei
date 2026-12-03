import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { useQuery } from '@tanstack/react-query'
import type { DatasetDetail, EvaluationDefinitionConfiguration } from '@shared/knowledgeHealth'
import type { JudgeHumanReviewInput, JudgeHumanReviewTarget, JudgeStudySummary, JudgeStudyReport } from '@shared/knowledgeJudgeCalibration'
import { JudgeStudyCreateSchema, JudgeHumanReviewSchema } from '@shared/knowledgeJudgeCalibration'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { settingsTransition } from '@/lib/settingsTransition'
import { healthLocation } from './location'
import { gateOwnerKey, currentGateOwner } from './gateOwner'
import { healthRequest } from './queries'
import {
  emptyJudgeStudyForm,
  emptyJudgeHumanReviewForm,
  judgeReviewNumber,
  judgeStudyFormKey,
  judgeHumanReviewFormKey,
  type JudgeStudyFormDraft,
  type JudgeHumanReviewFormDraft
} from './judgeCalibrationForms'
import { useHealthText } from './useHealthText'
import type { ManualFormSelector } from '@shared/knowledgeManualForms'
import { updateManualFormDraft } from './manualFormSession'

type Draft = JudgeStudyFormDraft | JudgeHumanReviewFormDraft
/** Both forms use the existing authority-owned session and Settings barrier.
 * No form input, original or confirmation is stored in location preferences. */
function useJudgeDraft<T extends Draft>(
  vaultId: string,
  owner: string,
  bucket: 'judgeStudyDrafts' | 'judgeHumanReviewDrafts',
  draftKey: string,
  empty: () => T,
  selector: (next: T | null) => ManualFormSelector | null
) {
  const health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    lifetime = useRef(true),
    flight = useRef<Promise<void> | null>(null),
    [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null)
  const current = () => lifetime.current && currentGateOwner(owner, vaultId),
    read = () => healthLocation.getSnapshot().session[bucket]?.[draftKey] as T | undefined,
    value = (health.session[bucket]?.[draftKey] as T | undefined) ?? empty()
  const record = (next: T | null) => {
    if (!current()) return
    const actual = selector(next)
    if (!actual) {
      if (next) setError('MANUAL_DRAFT_TARGET_UNAVAILABLE')
      return
    }
    updateManualFormDraft(bucket, draftKey, next, actual)
  }
  useEffect(() => {
    lifetime.current = true
    const stop = settingsTransition.register(`judge-form:${bucket}:${draftKey}`, {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => !!read() || !!flight.current,
      needsLeaveDecision: () => !!read() && !read()!.retained,
      flush: async () => {
        await flight.current
        if (current() && read()) record({ ...read()!, retained: true })
      },
      discard: async () => {
        await flight.current
        record(null)
      }
    })
    const stopFlight = settingsTransition.register(`judge-flight:${bucket}:${draftKey}`, {
      dirty: () => !!flight.current,
      flush: async () => {
        await flight.current
      }
    })
    return () => {
      lifetime.current = false
      stop()
      stopFlight()
    }
    // Session state is read at the actual transition, including late receipts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, vaultId, bucket, draftKey])
  const run = (work: () => Promise<void>) => {
    if (!current() || flight.current) return
    setPending(true)
    setError(null)
    const task = Promise.resolve()
      .then(work)
      .catch(() => {
        if (current()) setError('INTERNAL')
      })
      .finally(() => {
        if (flight.current === task) {
          flight.current = null
          if (current()) setPending(false)
        }
      })
    flight.current = task
  }
  return {
    value,
    pending,
    error,
    current,
    record,
    run,
    setError,
    update: (patch: Partial<T>) => {
      if (!flight.current) {
        record({ ...(read() ?? empty()), ...patch, retained: false })
        setError(null)
      }
    }
  }
}

export function JudgeCalibrationPanel({
  vaultId,
  dataset,
  definition
}: {
  vaultId: string
  dataset: DatasetDetail
  definition: EvaluationDefinitionConfiguration
}) {
  const text = useHealthText('judgeCalibration'),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    [opened, setOpened] = useState(false),
    owner = gateOwnerKey(),
    allowed = health.vaultId === vaultId && health.session.scope.type === 'current'
  return (
    <Card data-testid="judge-calibration-panel">
      <CardHeader>
        <CardTitle>{text('title')}</CardTitle>
        <CardDescription>{text('help')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        <Button
          className="self-start"
          variant="outline"
          data-testid="judge-calibration-open"
          disabled={!allowed}
          onClick={() => setOpened((value) => !value)}
        >
          {text('open')}
        </Button>
        {opened && allowed && (
          <CalibrationWorkspace
            key={JSON.stringify([owner, dataset.versionId, definition.metricVersion])}
            vaultId={vaultId}
            owner={owner}
            dataset={dataset}
            definition={definition}
          />
        )}
      </CardContent>
    </Card>
  )
}
function CalibrationWorkspace({
  vaultId,
  owner,
  dataset,
  definition
}: {
  vaultId: string
  owner: string
  dataset: DatasetDetail
  definition: EvaluationDefinitionConfiguration
}) {
  const text = useHealthText('judgeCalibration'),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [revision, setRevision] = useState(0),
    [editing, setEditing] = useState(false),
    [selected, setSelected] = useState<string | null>(null),
    [saved, setSaved] = useState(false)
  const query = useQuery({
    queryKey: ['knowledgeHealth', vaultId, 'judge-studies', owner, dataset.versionId, definition.metricVersion, pages.at(-1), revision],
    queryFn: ({ signal }) =>
      healthRequest(signal, () =>
        window.jiwei.knowledgeHealth.listJudgeStudies({
          vaultId,
          input: {
            datasetVersionId: dataset.versionId,
            metricVersion: definition.metricVersion,
            pageSize: 20,
            ...(pages.at(-1) ? { cursor: pages.at(-1) } : {})
          }
        })
      ),
    retry: false,
    staleTime: 0,
    gcTime: 0
  })
  const choose = (id: string) => {
    void settingsTransition.request(`judge-study:${id}`, (live) => {
      if (live() && currentGateOwner(owner, vaultId)) {
        setSelected(id)
        setEditing(false)
      }
    })
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {query.isFetching && <Spinner aria-label={text('loading')} />}
      {query.error && (
        <Alert variant="destructive">
          <AlertDescription>{text(query.error.message)}</AlertDescription>
        </Alert>
      )}
      {saved && <p role="status">{text('saved')}</p>}
      {query.data?.items.map((row) => (
        <section key={row.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3">
          <span className="break-all font-mono text-xs">{row.id}</span>
          <Badge variant="secondary">{text(row.availability)}</Badge>
          <span>
            {text('calibration')}: {row.calibrationCaseIds.length} · {text('holdout')}: {row.holdoutCaseIds.length}
          </span>
          <Button
            data-testid="judge-study-select"
            variant="outline"
            disabled={row.availability !== 'available' || query.isFetching}
            onClick={() => choose(row.id)}
          >
            {text('open')}
          </Button>
        </section>
      ))}
      {query.data && !query.data.items.length && <p>{text('empty')}</p>}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={pages.length < 2 || query.isFetching} onClick={() => setPages((value) => value.slice(0, -1))}>
          {text('previous')}
        </Button>
        <Button
          variant="secondary"
          disabled={!query.data?.nextCursor || query.isFetching}
          onClick={() => {
            if (query.data?.nextCursor) setPages((value) => [...value, query.data!.nextCursor!])
          }}
        >
          {text('next')}
        </Button>
        <Button variant="outline" data-testid="judge-study-new" onClick={() => setEditing(true)}>
          {text('newStudy')}
        </Button>
      </div>
      {editing && (
        <StudyEditor
          vaultId={vaultId}
          owner={owner}
          dataset={dataset}
          definition={definition}
          onSaved={(row) => {
            if (currentGateOwner(owner, vaultId)) {
              setSaved(true)
              setEditing(false)
              setSelected(row.id)
              setPages([undefined])
              setRevision((value) => value + 1)
            }
          }}
        />
      )}
      {selected && <StudyReport key={selected} vaultId={vaultId} owner={owner} studyId={selected} dataset={dataset} />}
    </div>
  )
}
function StudyEditor({
  vaultId,
  owner,
  dataset,
  definition,
  onSaved
}: {
  vaultId: string
  owner: string
  dataset: DatasetDetail
  definition: EvaluationDefinitionConfiguration
  onSaved(row: JudgeStudySummary): void
}) {
  const text = useHealthText('judgeCalibration'),
    draft = useJudgeDraft(
      vaultId,
      owner,
      'judgeStudyDrafts',
      judgeStudyFormKey(owner, dataset.versionId, definition.metricVersion),
      emptyJudgeStudyForm,
      () => ({ kind: 'judgeStudy', vaultId, datasetVersionId: dataset.versionId, metricVersion: definition.metricVersion })
    ),
    [page, setPage] = useState(0)
  const complete =
    dataset.state === 'frozen' &&
    dataset.frozenAt !== null &&
    dataset.annotationProvenance === 'human_confirmed' &&
    dataset.caseCount === dataset.cases.items.length &&
    dataset.cases.nextCursor === null &&
    dataset.cases.items.every((item) => item.availability === 'available' && !!item.value)
  const parsed = JudgeStudyCreateSchema.safeParse({
    datasetVersionId: dataset.versionId,
    metricVersion: definition.metricVersion,
    calibrationCaseIds: dataset.cases.items.filter((item) => draft.value.groups[item.caseId] === 'calibration').map((item) => item.caseId),
    holdoutCaseIds: dataset.cases.items.filter((item) => draft.value.groups[item.caseId] === 'holdout').map((item) => item.caseId),
    minimumCalibrationCases: judgeReviewNumber(draft.value.minimumCalibrationCases),
    minimumHoldoutCases: judgeReviewNumber(draft.value.minimumHoldoutCases),
    scoreTolerance: judgeReviewNumber(draft.value.scoreTolerance),
    basis: draft.value.basis,
    confirmedUntunedHoldout: draft.value.confirmed
  })
  const save = () => {
    if (!complete || !parsed.success) return
    const input = parsed.data
    draft.run(async () => {
      const result = await window.jiwei.knowledgeHealth.createJudgeStudy({ vaultId, input })
      if (!draft.current()) return
      if (!result.ok) {
        draft.setError(result.error.code)
        return
      }
      draft.record(null)
      onSaved(result.data)
    })
  }
  return (
    <section data-testid="judge-study-editor" className="flex min-w-0 flex-col gap-3 rounded-md border p-3">
      {!complete && (
        <Alert>
          <AlertDescription>{text('complete')}</AlertDescription>
        </Alert>
      )}
      {draft.error && (
        <Alert variant="destructive">
          <AlertDescription>{text(draft.error)}</AlertDescription>
        </Alert>
      )}
      <fieldset disabled={draft.pending} className="flex min-w-0 flex-col gap-3">
        {dataset.cases.items.slice(page * 50, (page + 1) * 50).map((item) => (
          <Field key={item.caseId}>
            <FieldLabel htmlFor={`judge-group-${item.caseId}`}>{item.value?.question ?? item.caseId}</FieldLabel>
            <NativeSelect
              id={`judge-group-${item.caseId}`}
              value={draft.value.groups[item.caseId] ?? ''}
              onChange={(event) =>
                draft.update({ groups: { ...draft.value.groups, [item.caseId]: event.target.value as 'calibration' | 'holdout' | '' } })
              }
            >
              <NativeSelectOption value="">{text('unassigned')}</NativeSelectOption>
              <NativeSelectOption value="calibration">{text('calibration')}</NativeSelectOption>
              <NativeSelectOption value="holdout">{text('holdout')}</NativeSelectOption>
            </NativeSelect>
          </Field>
        ))}
        {dataset.caseCount > 50 && (
          <div className="flex gap-2">
            <Button variant="secondary" disabled={page === 0} onClick={() => setPage((value) => value - 1)}>
              {text('previous')}
            </Button>
            <Button
              variant="secondary"
              disabled={(page + 1) * 50 >= dataset.cases.items.length}
              onClick={() => setPage((value) => value + 1)}
            >
              {text('next')}
            </Button>
          </div>
        )}
        <div className="grid gap-3 md:grid-cols-3">
          {(['minimumCalibrationCases', 'minimumHoldoutCases', 'scoreTolerance'] as const).map((field) => (
            <Field key={field}>
              <FieldLabel htmlFor={`judge-${field}`}>
                {text(
                  field === 'minimumCalibrationCases'
                    ? 'minimumCalibration'
                    : field === 'minimumHoldoutCases'
                      ? 'minimumHoldout'
                      : 'tolerance'
                )}
              </FieldLabel>
              <Input
                id={`judge-${field}`}
                type="number"
                min={field === 'scoreTolerance' ? 0 : 1}
                max={field === 'scoreTolerance' ? 1 : 10000}
                step={field === 'scoreTolerance' ? 'any' : 1}
                value={draft.value[field]}
                onChange={(event) => draft.update({ [field]: event.target.value })}
              />
            </Field>
          ))}
        </div>
        <Field>
          <FieldLabel htmlFor="judge-study-basis">{text('basis')}</FieldLabel>
          <Textarea
            id="judge-study-basis"
            maxLength={8000}
            value={draft.value.basis}
            onChange={(event) => draft.update({ basis: event.target.value })}
          />
        </Field>
        <label className="flex items-start gap-2">
          <input type="checkbox" checked={draft.value.confirmed} onChange={(event) => draft.update({ confirmed: event.target.checked })} />
          <span>{text('untuned')}</span>
        </label>
        <div className="flex flex-wrap gap-2">
          <Button
            data-testid="judge-study-save"
            disabled={!complete || !parsed.success || definition.registration.state !== 'registered'}
            onClick={save}
          >
            {text('freeze')}
          </Button>
          <Button variant="outline" onClick={() => draft.record(null)}>
            {text('discard')}
          </Button>
        </div>
      </fieldset>
    </section>
  )
}
function StudyReport({ vaultId, owner, studyId, dataset }: { vaultId: string; owner: string; studyId: string; dataset: DatasetDetail }) {
  const text = useHealthText('judgeCalibration'),
    [revision, setRevision] = useState(0),
    [executionId, setExecutionId] = useState<string | null>(null)
  const query = useQuery({
    queryKey: ['knowledgeHealth', vaultId, 'judge-study', owner, studyId, revision],
    queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.readJudgeStudy({ vaultId, studyId })),
    retry: false,
    staleTime: 0,
    gcTime: 0
  })
  const report = query.error ? undefined : query.data
  return (
    <section className="flex min-w-0 flex-col gap-3" data-testid="judge-study-report">
      <Button
        variant="outline"
        className="self-start"
        data-testid="judge-study-refresh"
        disabled={query.isFetching}
        onClick={() => setRevision((value) => value + 1)}
      >
        {text('refreshStudy')}
      </Button>
      {query.isFetching && <Spinner aria-label={text('loading')} />}
      {query.error && (
        <Alert variant="destructive">
          <AlertDescription>{text(query.error.message)}</AlertDescription>
        </Alert>
      )}
      {report && (
        <>
          <Badge className="self-start" variant="secondary">
            {text(report.assessment.state)}
          </Badge>
          <p className="text-xs text-muted-foreground">{text('statusHelp')}</p>
          <p className="text-xs">{text('counts')}</p>
          {(['calibration', 'holdout'] as const).map((group) => {
            const value = report.assessment[group]
            return (
              <p key={group}>
                {text(group)}: {value.assigned} / {value.reviewed} / {value.scored} / {value.disagreements} / {value.unknown}
              </p>
            )
          })}
          <details>
            <summary>{text('basis')}</summary>
            <p className="whitespace-pre-wrap break-words">{report.attestation.basis}</p>
          </details>
          <div className="flex max-h-80 flex-col gap-2 overflow-auto">
            {report.samples.map((sample) => (
              <section key={sample.caseId} className="flex flex-wrap items-center gap-2 rounded border p-2">
                <span className="min-w-0 flex-1 break-words">
                  {dataset.cases.items.find((item) => item.caseId === sample.caseId)?.value?.question ?? sample.caseId}
                </span>
                {sample.review && (
                  <Badge variant="secondary">
                    {text(sample.review.humanVerdict)} · v{sample.review.version}
                  </Badge>
                )}
                <Button
                  data-testid="judge-human-select"
                  variant="outline"
                  disabled={!sample.executionAttemptId || query.isFetching}
                  onClick={() => {
                    const id = sample.executionAttemptId
                    if (id)
                      void settingsTransition.request(`judge-review:${id}`, (live) => {
                        if (live() && currentGateOwner(owner, vaultId)) setExecutionId(id)
                      })
                  }}
                >
                  {text(sample.executionAttemptId ? 'review' : 'noAnswer')}
                </Button>
              </section>
            ))}
          </div>
          {executionId && (
            <HumanReview
              key={executionId}
              vaultId={vaultId}
              owner={owner}
              report={report}
              executionId={executionId}
              onSaved={() => setRevision((value) => value + 1)}
            />
          )}
        </>
      )}
    </section>
  )
}
function HumanReview({
  vaultId,
  owner,
  report,
  executionId,
  onSaved
}: {
  vaultId: string
  owner: string
  report: JudgeStudyReport
  executionId: string
  onSaved(): void
}) {
  const text = useHealthText('judgeCalibration'),
    studyId = report.study.id,
    draftKey = judgeHumanReviewFormKey(owner, studyId, executionId),
    [target, setTarget] = useState<JudgeHumanReviewTarget | null>(null),
    [receipt, setReceipt] = useState<string | null>(null),
    [historyOpened, setHistoryOpened] = useState(false),
    draft = useJudgeDraft(vaultId, owner, 'judgeHumanReviewDrafts', draftKey, emptyJudgeHumanReviewForm, (next) => {
      const previous = healthLocation.getSnapshot().session.manualFormSelectors?.judgeHumanReviewDrafts?.[draftKey],
        expectedVersion =
          next?.pendingSubmission?.expectedVersion ??
          (previous?.kind === 'judgeHumanReview' ? previous.expectedVersion : target?.expectedVersion)
      return expectedVersion === undefined
        ? null
        : {
            kind: 'judgeHumanReview',
            vaultId,
            studyId,
            executionAttemptId: executionId,
            expectedVersion
          }
    })
  const prepare = () =>
    draft.run(async () => {
      const result = await window.jiwei.knowledgeHealth.prepareJudgeHumanReview({
        vaultId,
        input: { studyId, executionAttemptId: executionId }
      })
      if (!draft.current()) return
      if (!result.ok) {
        draft.setError(result.error.code)
        setTarget(null)
        return
      }
      setTarget(result.data)
    })
  const input = target
    ? JudgeHumanReviewSchema.safeParse({
        reviewToken: target.reviewToken,
        idempotencyKey: target.reviewToken,
        expectedVersion: target.expectedVersion,
        humanScore: draft.value.humanVerdict === 'unscored' ? null : judgeReviewNumber(draft.value.humanScore),
        humanVerdict: draft.value.humanVerdict,
        basis: draft.value.basis,
        confirmedIndependentReview: draft.value.confirmed
      })
    : null
  const submit = (submitted: JudgeHumanReviewInput) => {
    draft.run(async () => {
      // Preserve the exact envelope in the existing authority-owned session.
      // A lost IPC receipt must retry the same record, including after remount.
      draft.record({ ...draft.value, pendingSubmission: submitted })
      const result = await window.jiwei.knowledgeHealth.submitJudgeHumanReview({ vaultId, input: submitted })
      if (!draft.current()) return
      if (!result.ok) {
        draft.setError(result.error.code)
        if (result.error.code !== 'INTERNAL') {
          draft.record({ ...draft.value, pendingSubmission: undefined })
          setTarget(null)
        }
        return
      }
      draft.record(null)
      setReceipt(result.data.id)
      setTarget(null)
      onSaved()
    })
  }
  const save = () => {
    if (draft.value.pendingSubmission) return
    if (!target || !input?.success) return
    if (Date.now() >= target.expiresAt) {
      draft.setError('STALE_PREVIEW')
      setTarget(null)
      return
    }
    submit({ ...input.data, idempotencyKey: uuidv7() })
  }
  return (
    <section data-testid="judge-human-review" className="flex min-w-0 flex-col gap-3 rounded-md border p-3">
      <p>{text('blindHelp')}</p>
      <Button
        variant="outline"
        className="self-start"
        data-testid="judge-human-history-open"
        onClick={() => setHistoryOpened((value) => !value)}
      >
        {text('reviewHistory')}
      </Button>
      {historyOpened && (
        <HumanReviewHistory
          vaultId={vaultId}
          owner={owner}
          studyId={studyId}
          executionId={executionId}
          version={report.samples.find((sample) => sample.executionAttemptId === executionId)?.review?.version ?? 0}
        />
      )}
      {draft.error && (
        <Alert variant="destructive">
          <AlertDescription>{text(draft.error)}</AlertDescription>
        </Alert>
      )}
      {receipt && (
        <p role="status">
          {text('saved')} <span className="break-all font-mono text-xs">{receipt}</span>
        </p>
      )}
      {draft.value.pendingSubmission && (
        <Alert>
          <AlertDescription>{text('receiptPending')}</AlertDescription>
          <Button
            variant="outline"
            data-testid="judge-human-retry-receipt"
            disabled={draft.pending}
            onClick={() => {
              if (draft.value.pendingSubmission) submit(draft.value.pendingSubmission)
            }}
          >
            {text('retryReceipt')}
          </Button>
        </Alert>
      )}
      <Button
        className="self-start"
        variant="outline"
        data-testid="judge-human-prepare"
        disabled={draft.pending || !!draft.value.pendingSubmission}
        onClick={prepare}
      >
        {text(target ? 'refresh' : 'review')}
      </Button>
      {target && (
        <>
          <p className="text-xs">
            {text('expires')}: {new Date(target.expiresAt).toLocaleString()} · {text('version')}: {target.expectedVersion}
          </p>
          <ReadText label={text('question')} text={target.question} />
          <ReadText label={text('answer')} text={target.answer} />
          <details>
            <summary>{text('expected')}</summary>
            <p className="whitespace-pre-wrap break-words">{target.expectedAnswer}</p>
          </details>
          <details>
            <summary>{text('rubric')}</summary>
            {target.rubric.criteria.map((criterion) => (
              <p key={criterion.id}>
                {criterion.required ? '* ' : ''}
                {criterion.description}
              </p>
            ))}
          </details>
          <details>
            <summary>{text('gold')}</summary>
            {target.gold.map((atom) => (
              <div key={atom.id} className="my-2">
                <ReadText label={atom.id} text={[atom.quote, ...atom.requiredFragments].join('\n')} />
              </div>
            ))}
          </details>
          <p>{text('referenceHelp')}</p>
          {target.references.map((reference) => (
            <ReadText key={reference.id} label={`${text('references')} · ${reference.id} · ${reference.coverage}`} text={reference.text} />
          ))}
          <fieldset disabled={draft.pending || !!draft.value.pendingSubmission} className="flex flex-col gap-3">
            <Field>
              <FieldLabel htmlFor="judge-human-verdict">{text('verdict')}</FieldLabel>
              <NativeSelect
                id="judge-human-verdict"
                value={draft.value.humanVerdict}
                onChange={(event) => {
                  draft.update({ humanVerdict: event.target.value as JudgeHumanReviewFormDraft['humanVerdict'] })
                }}
              >
                <NativeSelectOption value="">{text('chooseVerdict')}</NativeSelectOption>
                {(['pass', 'fail', 'unscored'] as const).map((value) => (
                  <NativeSelectOption key={value} value={value}>
                    {text(value)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            <Field>
              <FieldLabel htmlFor="judge-human-score">{text('score')}</FieldLabel>
              <Input
                id="judge-human-score"
                type="number"
                min={0}
                max={1}
                step="any"
                disabled={draft.value.humanVerdict === 'unscored'}
                value={draft.value.humanScore}
                onChange={(event) => {
                  draft.update({ humanScore: event.target.value })
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="judge-human-basis">{text('basis')}</FieldLabel>
              <Textarea
                id="judge-human-basis"
                maxLength={8000}
                value={draft.value.basis}
                onChange={(event) => {
                  draft.update({ basis: event.target.value })
                }}
              />
            </Field>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={draft.value.confirmed}
                onChange={(event) => {
                  draft.update({ confirmed: event.target.checked })
                }}
              />
              <span>{text('independent')}</span>
            </label>
            <div className="flex flex-wrap gap-2">
              <Button data-testid="judge-human-save" disabled={!input?.success} onClick={save}>
                {text('saveReview')}
              </Button>
              <Button variant="outline" onClick={() => draft.record(null)}>
                {text('discard')}
              </Button>
            </div>
          </fieldset>
        </>
      )}
    </section>
  )
}
function HumanReviewHistory({
  vaultId,
  owner,
  studyId,
  executionId,
  version
}: {
  vaultId: string
  owner: string
  studyId: string
  executionId: string
  version: number
}) {
  const text = useHealthText('judgeCalibration'),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [revision, setRevision] = useState(0),
    query = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'judge-review-history', owner, studyId, executionId, version, revision, pages.at(-1)],
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          window.jiwei.knowledgeHealth.listJudgeHumanReviews({
            vaultId,
            input: { studyId, executionAttemptId: executionId, pageSize: 20, ...(pages.at(-1) ? { cursor: pages.at(-1) } : {}) }
          })
        ),
      retry: false,
      staleTime: 0,
      gcTime: 0
    })
  const readable = query.error ? undefined : query.data
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded border p-3" data-testid="judge-human-history">
      <h4 className="text-sm font-medium">{text('reviewHistory')}</h4>
      <p className="text-sm text-muted-foreground">{text('historyHelp')}</p>
      {query.isFetching && <Spinner aria-label={text('loading')} />}
      {query.error && (
        <Alert variant="destructive">
          <AlertDescription>{text(query.error.message)}</AlertDescription>
        </Alert>
      )}
      {readable?.items.map((item) => (
        <section key={item.id} data-testid="judge-human-history-item" className="flex min-w-0 flex-col gap-2 rounded border p-2">
          <p className="break-words text-xs">
            v{item.version} · {new Date(item.createdAt).toLocaleString()} · {item.authorRef}
          </p>
          {item.availability === 'available' && item.value ? (
            <>
              <p>
                {text(item.value.humanVerdict)} · {text('score')}: {item.value.humanScore ?? text('unknown')}
              </p>
              <ReadText label={text('basis')} text={item.value.basis} />
            </>
          ) : (
            <p>{text('restricted')}</p>
          )}
        </section>
      ))}
      {readable && !readable.items.length && <p>{text('emptyReviews')}</p>}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={pages.length < 2 || query.isFetching} onClick={() => setPages((value) => value.slice(0, -1))}>
          {text('previous')}
        </Button>
        <Button
          variant="secondary"
          data-testid="judge-human-history-next"
          disabled={!readable?.nextCursor || query.isFetching}
          onClick={() => {
            if (readable?.nextCursor) setPages((value) => [...value, readable.nextCursor!])
          }}
        >
          {text('next')}
        </Button>
        <Button
          variant="outline"
          disabled={query.isFetching}
          onClick={() => {
            setPages([undefined])
            setRevision((value) => value + 1)
          }}
        >
          {text('refreshHistory')}
        </Button>
      </div>
    </section>
  )
}
function ReadText({ label, text }: { label: string; text: string }) {
  const words = useHealthText('judgeCalibration'),
    [page, setPage] = useState(0),
    size = 20000,
    index = useMemo(() => {
      const offsets = [0]
      let points = 0,
        offset = 0
      for (const point of text) {
        points++
        offset += point.length
        if (points % size === 0) offsets.push(offset)
      }
      if (offsets.at(-1) !== text.length) offsets.push(text.length)
      return { offsets, points }
    }, [text]),
    currentPage = Math.min(page, Math.max(0, Math.ceil(index.points / size) - 1)),
    start = currentPage * size
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h4 className="break-words text-sm font-medium">{label}</h4>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded border p-2 text-xs">
        {text.slice(index.offsets[currentPage], index.offsets[currentPage + 1])}
      </pre>
      {index.points > size && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs">
            {words('referenceRange')}: {start + 1}–{Math.min(start + size, index.points)} / {index.points}
          </span>
          <Button variant="secondary" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            {words('previous')}
          </Button>
          <Button variant="secondary" disabled={start + size >= index.points} onClick={() => setPage(currentPage + 1)}>
            {words('next')}
          </Button>
        </div>
      )}
    </section>
  )
}
