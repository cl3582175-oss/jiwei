import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { EvaluationDefinitionConfiguration } from '@shared/knowledgeHealth'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { useTranslation } from 'react-i18next'
import { EvaluationEffortSelect, useEvaluationEffort } from './EvaluationEffortSelect'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { settingsTransition } from '@/lib/settingsTransition'
import { ModelPicker } from '../ai/ModelPicker'
import { healthLocation } from './location'
import { healthRequest } from './queries'
import { currentGateOwner, gateOwnerKey } from './gateOwner'
import { EvaluationBudgetFields } from './EvaluationBudgetFields'
import { emptyEvaluationBudget, evaluationBudget, type EvaluationDefinitionFormDraft } from './evaluationForms'
import { useHealthText } from './useHealthText'
import { updateManualFormDraft } from './manualFormSession'
import { TechnicalDetails } from './TechnicalDetails'

export function EvaluationDefinitionPanel({
  vaultId,
  onSelected,
  selectedId = null,
  advanced = false
}: {
  vaultId: string
  onSelected(value: EvaluationDefinitionConfiguration): void
  selectedId?: string | null
  advanced?: boolean
}) {
  const text = useHealthText('evaluationDefinition'),
    [opened, setOpened] = useState(false)
  return (
    <Card data-testid="evaluation-definition-panel">
      <CardHeader>
        <CardTitle>{text('title')}</CardTitle>
        <CardDescription>{text('registrationHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        <Button
          className="self-start"
          variant="outline"
          data-testid="evaluation-definition-open"
          onClick={() => setOpened((value) => !value)}
        >
          {text('open')}
        </Button>
        {opened && (
          <DefinitionWorkspace key={gateOwnerKey()} vaultId={vaultId} onSelected={onSelected} selectedId={selectedId} advanced={advanced} />
        )}
      </CardContent>
    </Card>
  )
}
function DefinitionWorkspace({
  vaultId,
  onSelected,
  selectedId,
  advanced
}: {
  vaultId: string
  onSelected(value: EvaluationDefinitionConfiguration): void
  selectedId: string | null
  advanced: boolean
}) {
  const { t } = useTranslation(),
    text = useHealthText('evaluationDefinition'),
    owner = gateOwnerKey(),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [editing, setEditing] = useState(false),
    [epoch, setEpoch] = useState(0),
    query = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'evaluation-definitions', owner, pages.at(-1), epoch],
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          window.jiwei.knowledgeHealth.listEvaluationDefinitions({
            vaultId,
            pageSize: 50,
            ...(pages.at(-1) ? { cursor: pages.at(-1) } : {})
          })
        ),
      retry: false,
      staleTime: 0,
      gcTime: 0
    }),
    select = (value: EvaluationDefinitionConfiguration) => {
      if (currentGateOwner(owner, vaultId) && value.registration.state === 'registered') {
        onSelected(value)
      }
    }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {query.isFetching && <Spinner aria-label={text('loading')} />}
      {query.error && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{text('readFailed')}</p>
            {advanced && <TechnicalDetails>{query.error.message}</TechnicalDetails>}
          </AlertDescription>
        </Alert>
      )}
      {query.data?.items.map((row) => (
        <section
          key={row.configurationId}
          className="flex min-w-0 flex-col items-start gap-2 rounded-md border p-3"
          data-testid="evaluation-definition-record"
        >
          <p>
            {row.judgeTarget.model} · {t(`ai.efforts.${row.judgeTarget.effort}`)} ·{' '}
            <Badge variant="secondary">{text(row.registration.state)}</Badge>
          </p>
          <p className="text-xs">
            {text('createdAt')} · {new Date(row.createdAt).toLocaleString()}
          </p>
          <p className="text-xs">
            {text('generation')}: {row.generationBudget.maxTokens} tokens · {row.generationBudget.maxModelCalls} calls ·{' '}
            {row.generationBudget.maxCost} USD
          </p>
          <p className="text-xs">
            {text('judge')}: {row.judgeBudget.maxTokens} tokens · {row.judgeBudget.maxModelCalls} calls · {row.judgeBudget.maxCost} USD
          </p>
          {row.registration.state === 'unconfigured' && <p>{text('protocolUnavailable')}</p>}
          {advanced && (
            <TechnicalDetails>
              <p>{row.configurationId}</p>
              <p>{row.metricVersion}</p>
              {row.registration.reasonCode && <p>{row.registration.reasonCode}</p>}
            </TechnicalDetails>
          )}
          <Button
            variant="outline"
            data-testid="evaluation-definition-select"
            disabled={row.registration.state !== 'registered' || query.isFetching}
            onClick={() => select(row)}
          >
            {text(selectedId === row.configurationId ? 'selected' : 'select')}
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
        <Button variant="outline" data-testid="evaluation-definition-new" onClick={() => setEditing(true)}>
          {text('new')}
        </Button>
      </div>
      {(editing || !!health.session.evaluationDefinitionDrafts?.[vaultId]) && (
        <DefinitionEditor
          vaultId={vaultId}
          advanced={advanced}
          onSaved={(value) => {
            select(value)
            setPages([undefined])
            setEpoch((current) => current + 1)
            setEditing(false)
          }}
        />
      )}
    </div>
  )
}
function DefinitionEditor({
  vaultId,
  onSaved,
  advanced
}: {
  vaultId: string
  onSaved(value: EvaluationDefinitionConfiguration): void
  advanced: boolean
}) {
  const text = useHealthText('evaluationDefinition'),
    owner = gateOwnerKey(),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    initial = (): EvaluationDefinitionFormDraft => ({
      target: { providerId: null, model: null },
      effort: 'off',
      generation: emptyEvaluationBudget(),
      judge: emptyEvaluationBudget(),
      retained: false
    }),
    read = () => healthLocation.getSnapshot().session.evaluationDefinitionDrafts?.[vaultId],
    value = health.session.evaluationDefinitionDrafts?.[vaultId] ?? initial(),
    selection = useEvaluationEffort(value.target, value.effort),
    lifetime = useRef({ owner, current: true }),
    flight = useRef<Promise<void> | null>(null),
    [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null)
  lifetime.current.owner = owner
  const current = () => lifetime.current.current && lifetime.current.owner === owner && currentGateOwner(owner, vaultId),
    record = (draft: EvaluationDefinitionFormDraft | null) => {
      if (!current()) return
      updateManualFormDraft('evaluationDefinitionDrafts', vaultId, draft, { kind: 'evaluationDefinition', vaultId })
    },
    update = (patch: Partial<EvaluationDefinitionFormDraft>) => {
      if (!flight.current) {
        record({ ...(read() ?? initial()), ...patch, retained: false })
        setError(null)
      }
    },
    parsed = healthInputs.configureEvaluationDefinition.safeParse({
      vaultId,
      judgeTarget: { ...value.target, effort: selection.effort },
      generationBudget: evaluationBudget(value.generation),
      judgeBudget: evaluationBudget(value.judge)
    })
  useEffect(() => {
    const live = lifetime.current
    live.current = true
    const stop = settingsTransition.register(`evaluation-definition:${owner}`, {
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
        if (current()) record(null)
      }
    })
    return () => {
      live.current = false
      stop()
    }
    // The session owner is read live and cleared when authority changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, vaultId])
  const save = () => {
    if (!parsed.success || !current() || flight.current) return
    setPending(true)
    setError(null)
    const task = Promise.resolve().then(async () => {
      try {
        const result = await window.jiwei.knowledgeHealth.configureEvaluationDefinition(parsed.data)
        if (!current()) return
        if (!result.ok) {
          setError(result.error.code)
          return
        }
        record(null)
        onSaved(result.data)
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
  return (
    <section className="flex min-w-0 flex-col gap-4 rounded-md border p-3" data-testid="evaluation-definition-editor">
      <fieldset disabled={pending} className="flex min-w-0 flex-col gap-3">
        <Field>
          <FieldLabel>{text('judgeTarget')}</FieldLabel>
          <ModelPicker value={value.target} onChange={(target) => update({ target })} />
        </Field>
        <Field>
          <FieldLabel htmlFor="evaluation-judge-effort">{text('effort')}</FieldLabel>
          <EvaluationEffortSelect id="evaluation-judge-effort" selection={selection} onChange={(effort) => update({ effort })} />
        </Field>
        <p className="text-sm text-muted">{text('budgetHelp')}</p>
        <EvaluationBudgetFields label={text('generation')} value={value.generation} onChange={(generation) => update({ generation })} />
        <EvaluationBudgetFields label={text('judge')} value={value.judge} onChange={(judge) => update({ judge })} />
      </fieldset>
      <div className="flex gap-2">
        <Button data-testid="evaluation-definition-save" disabled={pending || !parsed.success} onClick={save}>
          {pending && <Spinner />}
          {text('save')}
        </Button>
        <Button variant="secondary" disabled={pending || !read()} onClick={() => record(null)}>
          {text('discard')}
        </Button>
      </div>
      {!parsed.success && <p className="text-sm text-muted">{text('invalid')}</p>}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{text('saveFailed')}</p>
            {advanced && <TechnicalDetails>{error}</TechnicalDetails>}
          </AlertDescription>
        </Alert>
      )}
    </section>
  )
}
