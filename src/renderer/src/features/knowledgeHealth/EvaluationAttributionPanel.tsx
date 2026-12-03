import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { EvaluationReportCell } from '@shared/knowledgeHealth'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { Button } from '@/components/ui/shadcn-button'
import { Field, FieldLabel } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { settingsTransition } from '@/lib/settingsTransition'
import { healthLocation } from './location'
import { gateOwnerKey, currentGateOwner } from './gateOwner'
import { evaluationAttributionFormKey, type EvaluationAttributionFormDraft } from './evaluationAttributionForms'
import { useHealthText } from './useHealthText'
import { updateManualFormDraft } from './manualFormSession'
import { TechnicalDetails } from './TechnicalDetails'

/** The report retains ownership of even temporarily hidden result drafts, so
 * paging, refreshes and changed result selection cannot bypass the leave choice. */
export function useEvaluationAttributionDrafts(vaultId: string, evalRunId: string) {
  const owner = gateOwnerKey()
  useEffect(() => {
    const current = () => currentGateOwner(owner, vaultId),
      drafts = () => healthLocation.getSnapshot().session.evaluationAttributionDrafts ?? {},
      matching = () => Object.values(drafts()).filter((value) => value.evalRunId === evalRunId),
      change = (discard: boolean) => {
        if (!current()) return
        for (const [key, value] of Object.entries(drafts())) {
          if (value.evalRunId !== evalRunId) continue
          updateManualFormDraft('evaluationAttributionDrafts', key, discard ? null : { ...value, retained: true }, {
            kind: 'evaluationAttribution',
            vaultId,
            evalRunId: value.evalRunId,
            resultId: value.resultId,
            expectedVersion: value.expectedVersion
          })
        }
      },
      stop = settingsTransition.register(`evaluation-attribution-drafts:${owner}:${evalRunId}`, {
        kind: 'manual-draft',
        retentionScope: 'durable',
        dirty: () => matching().length > 0,
        needsLeaveDecision: () => matching().some((value) => !value.retained),
        flush: async () => change(false),
        discard: async () => change(true)
      }),
      revoked = window.jiweiEvents.on('knowledge:invalidated', () => change(true))
    return () => {
      stop()
      revoked()
    }
  }, [owner, vaultId, evalRunId])
}

export function EvaluationAttributionPanel({
  vaultId,
  evalRunId,
  row,
  advanced,
  onRefresh
}: {
  vaultId: string
  evalRunId: string
  row: EvaluationReportCell
  advanced: boolean
  onRefresh?(): void
}) {
  const text = useHealthText('evaluationReport'),
    reasonText = useHealthText('evaluationReasons', 'needsReview'),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    owner = useRef(gateOwnerKey()).current,
    resultId = row.outcome?.resultId ?? null,
    allowed = !!resultId && row.outcome?.status !== 'invalidated' && currentGateOwner(owner, vaultId),
    human = row.attribution.human,
    key = evaluationAttributionFormKey(vaultId, evalRunId, resultId ?? row.matrixCellId),
    stored = health.session.evaluationAttributionDrafts?.[key],
    initial = (): EvaluationAttributionFormDraft => ({
      evalRunId,
      resultId: resultId ?? '',
      category: human.review?.category ?? '',
      note: human.review?.note ?? '',
      expectedVersion: human.version,
      retained: false
    }),
    value = stored ?? initial(),
    [opened, setOpened] = useState(false),
    [error, setError] = useState<string | null>(null),
    [revoked, setRevoked] = useState(false),
    [pending, setPending] = useState(false),
    flight = useRef<Promise<void> | null>(null),
    lifetime = useRef({ owner, resultId, mounted: true })
  lifetime.current.owner = owner
  lifetime.current.resultId = resultId
  const current = () =>
      lifetime.current.mounted &&
      lifetime.current.owner === owner &&
      lifetime.current.resultId === resultId &&
      currentGateOwner(owner, vaultId),
    record = (draft: EvaluationAttributionFormDraft | null) => {
      if (!current()) return
      const value = draft ?? healthLocation.getSnapshot().session.evaluationAttributionDrafts?.[key]
      if (!value) return
      updateManualFormDraft('evaluationAttributionDrafts', key, draft, {
        kind: 'evaluationAttribution',
        vaultId,
        evalRunId: value.evalRunId,
        resultId: value.resultId,
        expectedVersion: value.expectedVersion
      })
    },
    update = (patch: Partial<EvaluationAttributionFormDraft>) => {
      if (!flight.current && allowed) {
        record({ ...value, ...patch, retained: false })
        setError(null)
      }
    },
    parsed = healthInputs.reviewAttribution.safeParse({
      vaultId,
      resultId,
      category: value.category,
      note: value.note,
      expectedVersion: value.expectedVersion
    })
  useEffect(() => {
    const live = lifetime.current
    live.mounted = true
    const stop = settingsTransition.register(`evaluation-attribution-flight:${owner}:${key}`, {
      dirty: () => !!flight.current,
      flush: async () => {
        await flight.current
      }
    })
    return () => {
      live.mounted = false
      stop()
    }
  }, [owner, key])
  useEffect(() => {
    if (!allowed && currentGateOwner(owner, vaultId)) {
      const value = healthLocation.getSnapshot().session.evaluationAttributionDrafts?.[key]
      if (value)
        updateManualFormDraft('evaluationAttributionDrafts', key, null, {
          kind: 'evaluationAttribution',
          vaultId,
          evalRunId: value.evalRunId,
          resultId: value.resultId,
          expectedVersion: value.expectedVersion
        })
    }
  }, [allowed, owner, vaultId, key])
  const save = () => {
    if (!allowed || !parsed.success || flight.current || !current()) return
    setPending(true)
    setError(null)
    const task = Promise.resolve().then(async () => {
      try {
        const result = await window.jiwei.knowledgeHealth.reviewAttribution(parsed.data)
        if (!current()) return
        if (!result.ok) {
          setError(result.error.code)
          if (['RESTRICTED', 'WRONG_VAULT', 'PERMISSION_CHANGED', 'STALE_INPUT'].includes(result.error.code)) {
            record(null)
            setOpened(false)
            setRevoked(true)
            onRefresh?.()
          }
          return
        }
        if (
          result.data.resultId !== resultId ||
          result.data.version !== parsed.data.expectedVersion + 1 ||
          result.data.category !== parsed.data.category ||
          result.data.note !== parsed.data.note ||
          result.data.author !== 'human'
        ) {
          setError('STALE_INPUT')
          return
        }
        record(null)
        setOpened(false)
        onRefresh?.()
      } catch {
        if (current()) setError('INTERNAL')
      } finally {
        if (flight.current === task) {
          flight.current = null
          if (current()) setPending(false)
        }
      }
    })
    flight.current = task
  }
  if (!currentGateOwner(owner, vaultId)) return null
  const failure = error && (
    <Alert variant="destructive">
      <AlertDescription>{error === 'DRAFT_CONFLICT' ? text('attributionConflict') : reasonText(error)}</AlertDescription>
      {advanced && <TechnicalDetails>{error}</TechnicalDetails>}
    </Alert>
  )
  if (revoked) return failure
  return (
    <section data-testid="evaluation-attribution" className="mt-3 flex flex-col gap-2 border-t pt-3">
      <h4 className="font-medium">{text('attribution')}</h4>
      <p className="text-xs text-muted-foreground">{text('attributionHelp')}</p>
      {!row.attribution.candidates.length ? (
        <p>{text('noCandidates')}</p>
      ) : (
        <ul className="flex flex-col gap-2 text-xs" data-testid="evaluation-attribution-candidates">
          {row.attribution.candidates.map((candidate, index) => (
            <li key={index} className="break-all">
              <p>
                {text(`cause_${candidate.category}`)} · {text(candidate.basis)}
              </p>
              <p>{reasonText(candidate.reasonCode)}</p>
              {advanced && (
                <TechnicalDetails>
                  <p>{candidate.reasonCode}</p>
                  {candidate.evidenceRef && (
                    <p>
                      {text('basisRef')}: {candidate.evidenceRef.kind} · {candidate.evidenceRef.id}
                      {candidate.evidenceRef.stage && ` · ${candidate.evidenceRef.stage}`}
                    </p>
                  )}
                </TechnicalDetails>
              )}
            </li>
          ))}
        </ul>
      )}
      <p>
        {text('humanConclusion')} · {text('version')}: {human.version}
      </p>
      {human.state === 'available' && human.review ? (
        <div className="whitespace-pre-wrap break-words text-xs" data-testid="evaluation-human-attribution">
          <p>{text(`cause_${human.review.category}`)}</p>
          <p>{human.review.note}</p>
        </div>
      ) : (
        <p>{text(human.state === 'unavailable' ? 'humanUnavailable' : 'noHumanAttribution')}</p>
      )}
      {failure}
      {allowed && !opened && !stored && (
        <Button size="sm" variant="outline" data-testid="evaluation-attribution-edit" onClick={() => setOpened(true)}>
          {text('editHumanAttribution')}
        </Button>
      )}
      {allowed && (opened || stored) && (
        <div className="flex flex-col gap-2" data-testid="evaluation-attribution-form">
          <Field>
            <FieldLabel htmlFor={`attribution-category-${row.matrixCellId}`}>{text('humanCategory')}</FieldLabel>
            <NativeSelect
              id={`attribution-category-${row.matrixCellId}`}
              data-testid="evaluation-attribution-category"
              value={value.category}
              disabled={pending}
              onChange={(event) => {
                const category = healthInputs.reviewAttribution.shape.category.safeParse(event.target.value)
                if (category.success) update({ category: category.data })
              }}
            >
              <NativeSelectOption value="">{text('chooseCategory')}</NativeSelectOption>
              {healthInputs.reviewAttribution.shape.category.options.map((category) => (
                <NativeSelectOption key={category} value={category}>
                  {text(`cause_${category}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor={`attribution-note-${row.matrixCellId}`}>{text('humanNote')}</FieldLabel>
            <Textarea
              id={`attribution-note-${row.matrixCellId}`}
              data-testid="evaluation-attribution-note"
              value={value.note}
              maxLength={8000}
              disabled={pending}
              onChange={(event) => update({ note: event.target.value })}
            />
          </Field>
          <p className="text-xs">
            {text('basedOnVersion')}: {value.expectedVersion}
          </p>
          {value.expectedVersion !== human.version && (
            <Alert>
              <AlertDescription>{text('attributionConflict')}</AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              data-testid="evaluation-attribution-save"
              disabled={pending || !parsed.success || value.expectedVersion !== human.version}
              onClick={save}
            >
              {text(pending ? 'saving' : 'saveHumanAttribution')}
            </Button>
            {value.expectedVersion !== human.version && (
              <Button
                size="sm"
                variant="outline"
                data-testid="evaluation-attribution-rebase"
                disabled={pending}
                onClick={() => update({ expectedVersion: human.version })}
              >
                {text('useDisplayedVersion')}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              data-testid="evaluation-attribution-discard"
              onClick={() => {
                record(null)
                setOpened(false)
                setError(null)
              }}
            >
              {text('discardHumanDraft')}
            </Button>
            {onRefresh && (
              <Button size="sm" variant="outline" disabled={pending} onClick={onRefresh}>
                {text('reloadHumanAttribution')}
              </Button>
            )}
          </div>
        </div>
      )}
      {!allowed && <p className="text-xs">{text('attributionRequiresResult')}</p>}
    </section>
  )
}
