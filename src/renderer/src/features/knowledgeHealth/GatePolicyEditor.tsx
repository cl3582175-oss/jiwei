import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { DatasetDetail, GatePolicyVersion } from '@shared/knowledgeHealth'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { settingsTransition } from '@/lib/settingsTransition'
import { healthLocation, type GateCaseRuleForm, type GateScenarioRuleForm, type GatePolicyFormDraft } from './location'
import { currentGateOwner, gateOwnerKey } from './gateOwner'
import { useHealthText } from './useHealthText'
import { updateManualFormDraft } from './manualFormSession'

const essentials = ['integrity', 'authorization', 'coverage'] as const,
  checks = [...essentials, 'citations', 'budget'] as const,
  SIZE = 20
const number = (value: string) => (value.trim() ? Number(value) : NaN)
export function GatePolicyEditor({
  vaultId,
  dataset,
  currentPolicyVersion,
  frozenPolicy,
  mayCopy,
  onSaved
}: {
  vaultId: string
  dataset: DatasetDetail
  currentPolicyVersion: string | null
  frozenPolicy: GatePolicyVersion | null
  mayCopy: boolean
  onSaved?: () => void
}) {
  const text = useHealthText('gate'),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    owner = gateOwnerKey(),
    scope = JSON.stringify([owner, dataset.versionId]),
    key = `${vaultId}:${dataset.versionId}`,
    initial = (): GatePolicyFormDraft => ({
      basePolicyVersion: currentPolicyVersion,
      mandatoryChecks: [...essentials],
      caseRules: [],
      scenarioRules: [],
      retained: false
    }),
    read = () => healthLocation.getSnapshot().session.gatePolicyDrafts?.[key],
    data = health.session.gatePolicyDrafts?.[key] ?? initial(),
    live = useRef({ scope, current: true }),
    flight = useRef<Promise<void> | null>(null),
    [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null),
    [saved, setSaved] = useState<{ owner: string; policy: GatePolicyVersion } | null>(null),
    [caseSearch, setCaseSearch] = useState(''),
    [casePage, setCasePage] = useState(0),
    [scenarioPage, setScenarioPage] = useState(0)
  live.current.scope = scope
  const current = () => live.current.current && live.current.scope === scope && currentGateOwner(owner, vaultId)
  const record = (value: GatePolicyFormDraft | null) => {
    if (!current()) return
    updateManualFormDraft('gatePolicyDrafts', key, value, {
      kind: 'gatePolicy',
      vaultId,
      datasetId: dataset.datasetId,
      datasetVersionId: dataset.versionId,
      basePolicyVersion: value ? value.basePolicyVersion : (read()?.basePolicyVersion ?? currentPolicyVersion)
    })
  }
  const update = (patch: Partial<GatePolicyFormDraft>) => {
    if (!flight.current) {
      record({ ...(read() ?? initial()), ...patch, retained: false })
      setError(null)
    }
  }
  useEffect(() => {
    const lifetime = live.current
    lifetime.current = true
    setError(null)
    setPending(false)
    const stop = settingsTransition.register(`gate-policy:${owner}:${dataset.versionId}`, {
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
      lifetime.current = false
      stop()
    }
    // Session values are read live; bodies never enter durable preferences.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope])
  const cases = dataset.cases.items.flatMap((row) =>
      row.availability === 'available' && row.value
        ? [{ caseId: row.caseId, question: row.value.question, scenario: row.value.scenario }]
        : []
    ),
    options = cases
      .filter((row) => !caseSearch || `${row.caseId} ${row.question}`.toLocaleLowerCase().includes(caseSearch.toLocaleLowerCase()))
      .slice(0, 100),
    caseRules = data.caseRules.slice(casePage * SIZE, (casePage + 1) * SIZE),
    scenarioRules = data.scenarioRules.slice(scenarioPage * SIZE, (scenarioPage + 1) * SIZE),
    parsed = healthInputs.saveGatePolicy.safeParse({
      vaultId,
      ...(data.basePolicyVersion ? { basePolicyVersion: data.basePolicyVersion } : {}),
      rules: {
        mandatoryChecks: data.mandatoryChecks,
        mustPassCaseRules: data.caseRules.map((row) => ({
          ...row,
          threshold: number(row.threshold),
          minimumSamples: number(row.minimumSamples)
        })),
        scenarioThresholds: data.scenarioRules.map((row) => ({
          ...row,
          threshold: number(row.threshold),
          minimumSamples: number(row.minimumSamples)
        }))
      }
    }),
    stale = data.basePolicyVersion !== currentPolicyVersion
  const save = () => {
    if (!current() || flight.current || !parsed.success || stale) {
      setError(text('policyInvalid'))
      return
    }
    setPending(true)
    setError(null)
    const task = Promise.resolve().then(async () => {
      try {
        const result = await window.jiwei.knowledgeHealth.saveGatePolicy(parsed.data)
        if (!current()) return
        if (!result.ok) {
          setError(result.error.code)
          return
        }
        if (result.data.vaultId !== vaultId) {
          setError('WRONG_VAULT')
          return
        }
        setSaved({ owner: scope, policy: result.data })
        record(null)
        onSaved?.()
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
  const changeCase = (index: number, patch: Partial<GateCaseRuleForm>) =>
      update({ caseRules: data.caseRules.map((row, at) => (at === index ? { ...row, ...patch } : row)) }),
    changeScenario = (index: number, patch: Partial<GateScenarioRuleForm>) =>
      update({ scenarioRules: data.scenarioRules.map((row, at) => (at === index ? { ...row, ...patch } : row)) })
  const copy = () => {
    if (!frozenPolicy || !mayCopy || pending) return
    update({
      basePolicyVersion: currentPolicyVersion,
      mandatoryChecks: [...new Set([...essentials, ...frozenPolicy.rules.mandatoryChecks])],
      caseRules: frozenPolicy.rules.mustPassCaseRules.map((row) => ({
        ...row,
        threshold: String(row.threshold),
        minimumSamples: String(row.minimumSamples)
      })),
      scenarioRules: frozenPolicy.rules.scenarioThresholds.map((row) => ({
        ...row,
        threshold: String(row.threshold),
        minimumSamples: String(row.minimumSamples)
      }))
    })
    setCasePage(0)
    setScenarioPage(0)
  }
  return (
    <Card data-testid="gate-policy-editor">
      <CardHeader>
        <CardTitle>{text('configurePolicy')}</CardTitle>
        <CardDescription>
          {text('policyDataset')} {text('frozenBinding')}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        <p>
          {dataset.name} · {dataset.version}
        </p>
        <p className="break-all text-xs">
          {text('policyBase')}: {data.basePolicyVersion ?? text('noBase')}
        </p>
        {stale && (
          <Alert>
            <AlertDescription>
              <p>STALE_INPUT · {currentPolicyVersion ?? text('noBase')}</p>
              <Button
                variant="outline"
                disabled={pending}
                data-testid="gate-policy-use-current-base"
                onClick={() => update({ basePolicyVersion: currentPolicyVersion })}
              >
                {text('useCurrentBase')}
              </Button>
            </AlertDescription>
          </Alert>
        )}
        <Field>
          <FieldLabel>{text('mandatory')}</FieldLabel>
          <ToggleGroup
            type="multiple"
            value={data.mandatoryChecks}
            disabled={pending}
            onValueChange={(values) =>
              update({ mandatoryChecks: [...new Set([...essentials, ...checks.filter((check) => values.includes(check))])] })
            }
            className="flex flex-wrap justify-start"
          >
            {checks.map((check) => (
              <ToggleGroupItem key={check} value={check} disabled={essentials.some((required) => required === check)}>
                {text(check)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Field>
        <Field>
          <FieldLabel htmlFor="gate-policy-case-search">{text('search')}</FieldLabel>
          <Input id="gate-policy-case-search" value={caseSearch} maxLength={8000} onChange={(event) => setCaseSearch(event.target.value)} />
        </Field>
        <section className="flex flex-col gap-3">
          <h4 className="font-medium">{text('caseRules')}</h4>
          {caseRules.map((row, offset) => {
            const index = casePage * SIZE + offset
            return (
              <div key={index} data-testid="gate-policy-case-rule" className="grid grid-cols-2 gap-2 rounded-md border p-3 lg:grid-cols-3">
                <Field>
                  <FieldLabel>{text('caseId')}</FieldLabel>
                  <NativeSelect
                    aria-label={text('caseId')}
                    value={row.caseId}
                    disabled={pending}
                    onChange={(event) => changeCase(index, { caseId: event.target.value })}
                  >
                    {!options.some((item) => item.caseId === row.caseId) && (
                      <NativeSelectOption value={row.caseId}>{row.caseId}</NativeSelectOption>
                    )}
                    {options.map((item) => (
                      <NativeSelectOption key={item.caseId} value={item.caseId}>
                        {item.question.slice(0, 80)} · {item.caseId}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
                <Field>
                  <FieldLabel>{text('metric')}</FieldLabel>
                  <Input
                    aria-label={text('metric')}
                    value={row.metric}
                    maxLength={8000}
                    disabled={pending}
                    onChange={(event) => changeCase(index, { metric: event.target.value })}
                  />
                </Field>
                <Field>
                  <FieldLabel>{text('verdict')}</FieldLabel>
                  <NativeSelect
                    aria-label={text('verdict')}
                    value={row.direction}
                    disabled={pending}
                    onChange={(event) => {
                      if (event.target.value === 'at_least' || event.target.value === 'at_most')
                        changeCase(index, { direction: event.target.value })
                    }}
                  >
                    <NativeSelectOption value="at_least">{text('at_least')}</NativeSelectOption>
                    <NativeSelectOption value="at_most">{text('at_most')}</NativeSelectOption>
                  </NativeSelect>
                </Field>
                <Field>
                  <FieldLabel>{text('threshold')}</FieldLabel>
                  <Input
                    type="number"
                    aria-label={text('threshold')}
                    data-testid="gate-policy-threshold"
                    value={row.threshold}
                    disabled={pending}
                    onChange={(event) => changeCase(index, { threshold: event.target.value })}
                  />
                </Field>
                <Field>
                  <FieldLabel>{text('minimumSamples')}</FieldLabel>
                  <Input
                    type="number"
                    min="1"
                    step="1"
                    aria-label={text('minimumSamples')}
                    value={row.minimumSamples}
                    disabled={pending}
                    onChange={(event) => changeCase(index, { minimumSamples: event.target.value })}
                  />
                </Field>
                <Button
                  variant="ghost"
                  disabled={pending}
                  onClick={() => {
                    update({ caseRules: data.caseRules.filter((_, at) => at !== index) })
                    setCasePage(Math.max(0, Math.min(casePage, Math.ceil((data.caseRules.length - 1) / SIZE) - 1)))
                  }}
                >
                  {text('remove')}
                </Button>
              </div>
            )
          })}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              disabled={!options.length || pending}
              data-testid="gate-policy-add-case"
              onClick={() => {
                update({
                  caseRules: [
                    ...data.caseRules,
                    { caseId: options[0].caseId, metric: '', direction: 'at_least', threshold: '', minimumSamples: '1' }
                  ]
                })
                setCasePage(Math.floor(data.caseRules.length / SIZE))
              }}
            >
              {text('addCaseRule')}
            </Button>
            <Button variant="secondary" disabled={!casePage} onClick={() => setCasePage((page) => page - 1)}>
              {text('previous')}
            </Button>
            <Button
              variant="secondary"
              disabled={(casePage + 1) * SIZE >= data.caseRules.length}
              onClick={() => setCasePage((page) => page + 1)}
            >
              {text('next')}
            </Button>
          </div>
        </section>
        <section className="flex flex-col gap-3">
          <h4 className="font-medium">{text('scenarioRules')}</h4>
          {scenarioRules.map((row, offset) => {
            const index = scenarioPage * SIZE + offset
            return (
              <div key={index} className="grid grid-cols-2 gap-2 rounded-md border p-3 lg:grid-cols-4">
                {(['scenario', 'metric', 'definitionVersion', 'unit'] as const).map((field) => (
                  <Field key={field}>
                    <FieldLabel>{text(field)}</FieldLabel>
                    <Input
                      aria-label={text(field)}
                      value={row[field]}
                      maxLength={8000}
                      disabled={pending}
                      onChange={(event) => changeScenario(index, { [field]: event.target.value })}
                    />
                  </Field>
                ))}
                <Field>
                  <FieldLabel>{text('verdict')}</FieldLabel>
                  <NativeSelect
                    aria-label={text('verdict')}
                    value={row.direction}
                    disabled={pending}
                    onChange={(event) => {
                      if (event.target.value === 'at_least' || event.target.value === 'at_most')
                        changeScenario(index, { direction: event.target.value })
                    }}
                  >
                    <NativeSelectOption value="at_least">{text('at_least')}</NativeSelectOption>
                    <NativeSelectOption value="at_most">{text('at_most')}</NativeSelectOption>
                  </NativeSelect>
                </Field>
                {(['threshold', 'minimumSamples'] as const).map((field) => (
                  <Field key={field}>
                    <FieldLabel>{text(field)}</FieldLabel>
                    <Input
                      type="number"
                      aria-label={text(field)}
                      value={row[field]}
                      disabled={pending}
                      onChange={(event) => changeScenario(index, { [field]: event.target.value })}
                    />
                  </Field>
                ))}
                <Button
                  variant="ghost"
                  disabled={pending}
                  onClick={() => {
                    update({ scenarioRules: data.scenarioRules.filter((_, at) => at !== index) })
                    setScenarioPage(Math.max(0, Math.min(scenarioPage, Math.ceil((data.scenarioRules.length - 1) / SIZE) - 1)))
                  }}
                >
                  {text('remove')}
                </Button>
              </div>
            )
          })}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              disabled={pending}
              onClick={() => {
                update({
                  scenarioRules: [
                    ...data.scenarioRules,
                    {
                      scenario: cases[0]?.scenario ?? '',
                      metric: '',
                      definitionVersion: dataset.metricDefinitionVersions[0] ?? '',
                      direction: 'at_least',
                      threshold: '',
                      minimumSamples: '1',
                      unit: ''
                    }
                  ]
                })
                setScenarioPage(Math.floor(data.scenarioRules.length / SIZE))
              }}
            >
              {text('addScenarioRule')}
            </Button>
            <Button variant="secondary" disabled={!scenarioPage} onClick={() => setScenarioPage((page) => page - 1)}>
              {text('previous')}
            </Button>
            <Button
              variant="secondary"
              disabled={(scenarioPage + 1) * SIZE >= data.scenarioRules.length}
              onClick={() => setScenarioPage((page) => page + 1)}
            >
              {text('next')}
            </Button>
          </div>
        </section>
        <div className="flex flex-wrap gap-2">
          <Button data-testid="gate-policy-save" disabled={pending || !parsed.success || stale} onClick={save}>
            {pending && <Spinner data-icon="inline-start" />}
            {text('savePolicy')}
          </Button>
          <Button variant="outline" disabled={!mayCopy || !frozenPolicy || pending} onClick={copy}>
            {text('copyFrozenPolicy')}
          </Button>
          <Button variant="secondary" disabled={pending || !read()} onClick={() => record(null)}>
            {text('clearDraft')}
          </Button>
        </div>
        {!parsed.success && (
          <p role="status" className="text-sm text-muted">
            {text('policyInvalid')}
          </p>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {saved?.owner === scope && (
          <Alert data-testid="gate-policy-saved">
            <AlertDescription>
              {text('policySaved')}
              <p className="break-all font-mono text-xs">{saved.policy.id}</p>
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  )
}
