import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { HealthFilters, HealthIssue, HealthResult, HealthSummary, SourceRef, SourceStatus } from '@shared/knowledgeHealth'
import { HealthFiltersSchema } from '@shared/knowledgeHealthSchemas'
import { SearchIcon, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { FieldGroup, Field, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupInput, InputGroupAddon } from '@/components/ui/input-group'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApp } from '@/store/app'
import { healthLocation, changeHealthLocation } from './location'
import { healthRequest, issuesQuery, sourceKey, sourcesQuery, summaryQuery } from './queries'
import { SourceList, HealthPagination, useOverviewText } from './SourceList'
import { SourceDetail } from './SourceDetail'
import { statusDrill } from './drilldown'
import { useOverviewScroll } from './overviewScroll'
import { QualityTrends } from './QualityTrends'

const statuses: SourceStatus[] = [
  'not_started',
  'queued',
  'running',
  'ready',
  'partial',
  'failed',
  'paused',
  'skipped',
  'unknown',
  'restricted'
]
const kinds = ['book', 'pdf', 'video', 'audio', 'recording', 'image', 'document', 'web', 'other', 'note', 'native']
const origins = ['import', 'capture', 'native', 'attachment', 'derived']
const privacy = ['ai_allowed', 'ai_excluded', 'private_attachment', 'ephemeral']
const localDetectors = ['processing', 'coverage', 'location', 'structure', 'truncation', 'short_chunk', 'machine_description'] as const
const conclusionStatuses: { key: 'usable' | 'attention' | 'failed'; states: SourceStatus[] }[] = [
  { key: 'usable', states: ['ready'] },
  { key: 'attention', states: ['not_started', 'queued', 'running', 'partial', 'paused', 'unknown'] },
  { key: 'failed', states: ['failed'] }
]
const countStatuses = (counts: HealthSummary['vaults'][number]['sourceCounts'], states?: readonly SourceStatus[]) => {
  const selected = counts.filter((entry) => !states || states.includes(entry.status))
  return selected.every((entry) => entry.count.state === 'known')
    ? selected.reduce((sum, entry) => sum + (entry.count.value ?? 0), 0)
    : null
}
const dateValue = (epoch: number | undefined) => {
  if (epoch === undefined) return ''
  const date = new Date(epoch)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function OverviewTab({ scrollElement }: { scrollElement: HTMLDivElement | null }) {
  const { text, status, measured, label, reason } = useOverviewText()
  const health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot)
  const { vaultId, prefs, session } = health
  const advanced = prefs.mode === 'advanced'
  const scope = session.scope
  const { data: vaults } = useQuery({
    queryKey: ['vaults'],
    queryFn: () => window.jiwei.vaults.list(),
    enabled: scope.type !== 'current'
  })
  const vaultName = (id: string) => (id === vaultId ? text('current') : (vaults?.find((vault) => vault.id === id)?.name ?? text('vault')))
  const filters: HealthFilters = { ...prefs.filters, ...(session.search ? { search: session.search } : {}) }
  const client = useQueryClient()
  const summary = useQuery({ ...summaryQuery(vaultId ?? '', scope, filters), enabled: !!vaultId })
  const measuredStatuses = summary.data?.vaults.length ? summary.data.vaults.flatMap((vault) => vault.sourceCounts) : null
  const sources = useQuery({
    ...sourcesQuery(vaultId ?? '', { scope, filters, cursor: session.sourceCursors.at(-1), pageSize: 50 }),
    enabled: !!vaultId
  })
  const issues = useQuery({
    ...issuesQuery(vaultId ?? '', { scope, filters, cursor: session.issueCursors.at(-1), pageSize: 50 }),
    enabled: !!vaultId
  })
  useOverviewScroll(scrollElement, healthLocation.scrollKey(), !!summary.data && !!sources.data && !!issues.data)
  const selected = session.selected === undefined ? (prefs.restore.type === 'source' ? prefs.restore.ref : null) : session.selected
  const readonly = scope.type !== 'current'
  const [actionState, setActionState] = useState<{ busy: boolean; error: string | null; notice: string | null }>({
    busy: false,
    error: null,
    notice: null
  })
  const operation = useRef<AbortController | null>(null)
  useEffect(() => {
    const reset = () => {
      operation.current?.abort()
      operation.current = null
      setActionState({ busy: false, error: null, notice: null })
    }
    const stop = window.jiweiEvents.on('knowledge:invalidated', reset)
    return () => {
      operation.current?.abort()
      operation.current = null
      stop()
    }
  }, [vaultId, scope])
  const refresh = () => {
    healthLocation.resetPages()
    void client.cancelQueries({ queryKey: ['knowledgeHealth'] }, { revert: false })
    void client.resetQueries({ queryKey: ['knowledgeHealth'] })
  }
  const reload = () => {
    // Keep the current authorized rows visible while a submitted action settles.
    void client.invalidateQueries({ queryKey: ['knowledgeHealth'] })
  }
  const act = async <T,>(run: () => Promise<HealthResult<T>>, notice: string) => {
    // A ref, not render state, owns the in-flight operation. React can batch
    // several clicks (or Enter repeats) before actionState.busy is observable.
    if (operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setActionState({ busy: true, error: null, notice: null })
    try {
      await healthRequest(controller.signal, run)
      if (operation.current !== controller) return
      setActionState({ busy: false, error: null, notice })
      reload()
    } catch (error) {
      if (controller.signal.aborted || operation.current !== controller) return
      setActionState({ busy: false, error: error instanceof Error ? error.message : 'INTERNAL', notice: null })
      reload()
    } finally {
      if (operation.current === controller) operation.current = null
    }
  }
  const filterChange = (patch: Partial<HealthFilters>, targetVault?: string) => {
    const next = { ...prefs.filters, ...patch }
    if (!HealthFiltersSchema.safeParse(next).success) {
      setActionState((previous) => ({ ...previous, error: text('invalidRange'), notice: null }))
      return
    }
    healthLocation.resetPages()
    if (targetVault && scope.type !== 'current')
      healthLocation.updateSession({ scope: { type: 'vault', vaultId: targetVault }, selected: null })
    void changeHealthLocation({ filters: next })
  }
  const select = async (ref: SourceRef | null) => {
    if (ref && (scope.type !== 'current' || ref.vaultId !== vaultId)) {
      healthLocation.updateSession({ selected: ref })
      return
    }
    if (await changeHealthLocation({ restore: ref ? { type: 'source', ref } : { type: 'list' } })) {
      const restored = healthLocation.getSnapshot().prefs.restore
      if ((ref && restored.type === 'source' && sourceKey(restored.ref) === sourceKey(ref)) || (!ref && restored.type === 'list'))
        healthLocation.updateSession({ selected: ref })
    }
  }
  const check = (ref?: SourceRef) => {
    if (readonly || !vaultId || (ref && ref.vaultId !== vaultId)) return
    const snapshot = sources.data?.filterSnapshotId
    if (!ref && !snapshot) return
    void act(
      () =>
        window.jiwei.knowledgeHealth.startCheck({
          scope,
          selection: ref ? { type: 'ids', refs: [ref] } : { type: 'filter', filterSnapshotId: snapshot! },
          detectorSet: [...localDetectors]
        }),
      text('submitted')
    )
  }
  const review = (issue: HealthIssue, decision: 'confirmed' | 'deferred' | 'dismissed') => {
    if (readonly || issue.ref.vaultId !== vaultId) return
    void act(
      () =>
        window.jiwei.knowledgeHealth.reviewIssue({ scope, ref: issue.ref, issueId: issue.id, decision, expectedVersion: issue.version }),
      text('saved')
    )
  }
  const formatValues = [
    ...new Set([
      ...(prefs.filters.format ?? []),
      ...(summary.data?.vaults.flatMap((vault) => vault.formatCounts.map((entry) => entry.format)) ?? [])
    ])
  ].sort()
  const selectFilter = (key: 'format' | 'sourceKind' | 'origin' | 'status' | 'privacy', values: string[]) => (
    <Field key={key}>
      <FieldLabel htmlFor={`health-${key}`}>{text(key)}</FieldLabel>
      <NativeSelect
        id={`health-${key}`}
        value={(prefs.filters[key]?.length ?? 0) > 1 ? '__multiple' : (prefs.filters[key]?.[0] ?? '')}
        onChange={(event) => filterChange({ [key]: event.target.value ? [event.target.value] : undefined })}
      >
        <NativeSelectOption value="">{text('any')}</NativeSelectOption>
        {(prefs.filters[key]?.length ?? 0) > 1 && (
          <NativeSelectOption value="__multiple" disabled>
            {prefs.filters[key]?.map((value) => (key === 'status' ? status(value as SourceStatus) : label(value))).join(' / ')}
          </NativeSelectOption>
        )}
        {values.map((value) => (
          <NativeSelectOption key={value} value={value}>
            {key === 'status' ? status(value as SourceStatus) : key === 'format' ? value : label(value)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </Field>
  )
  return (
    <div className="flex flex-col gap-4 p-1" tabIndex={-1} data-testid="health-overview">
      {measuredStatuses && (
        <Card size="sm" data-testid="health-overview-conclusion">
          <CardHeader>
            <CardTitle>{text('conclusion')}</CardTitle>
            {summary.data?.unavailableVaults.length ? <CardDescription>{text('conclusionPartial')}</CardDescription> : null}
          </CardHeader>
          <CardContent>
            <dl className="grid grid-cols-3 gap-2">
              {conclusionStatuses.map(({ key, states }) => (
                <div key={key}>
                  <dt className="text-xs text-muted-foreground">{text(`conclusion_${key}`)}</dt>
                  <dd className="text-lg tabular-nums" data-testid={`health-overview-${key}`}>
                    {countStatuses(measuredStatuses, states) ?? text('unmeasured')}
                  </dd>
                </div>
              ))}
            </dl>
          </CardContent>
        </Card>
      )}
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor="health-scope">{text('scope')}</FieldLabel>
          <NativeSelect
            id="health-scope"
            value={scope.type}
            onChange={(event) => {
              operation.current?.abort()
              operation.current = null
              setActionState({ busy: false, error: null, notice: null })
              healthLocation.updateSession({
                scope: { type: event.target.value === 'all-accessible' ? 'all-accessible' : 'current' },
                selected: null,
                sourceCursors: [undefined],
                issueCursors: [undefined]
              })
            }}
          >
            <NativeSelectOption value="current">{text('current')}</NativeSelectOption>
            <NativeSelectOption value="all-accessible">{text('all')}</NativeSelectOption>
            {scope.type === 'vault' && (
              <NativeSelectOption value="vault">
                {vaultName(scope.vaultId)} ({text('readOnlyScope')})
              </NativeSelectOption>
            )}
          </NativeSelect>
        </Field>
        <Field>
          <FieldLabel htmlFor="health-search">{text('search')}</FieldLabel>
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              id="health-search"
              maxLength={8000}
              value={session.search}
              onChange={(event) => {
                healthLocation.updateSession({ search: event.target.value, sourceCursors: [undefined], issueCursors: [undefined] })
              }}
            />
          </InputGroup>
        </Field>
        <details
          open={advanced || !!session.overviewFiltersOpen}
          data-testid="health-overview-filters"
          onToggle={(event) => {
            const open = event.currentTarget.open
            if (!advanced && open !== !!session.overviewFiltersOpen) healthLocation.updateSession({ overviewFiltersOpen: open })
          }}
        >
          <summary className="cursor-pointer rounded-sm text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            <span>{text('moreFilters')}</span>
            {Object.values(prefs.filters).some((value) => value !== undefined) && (
              <span className="ml-2 text-xs text-muted-foreground">{text('filtersApplied')}</span>
            )}
          </summary>
          <FieldGroup className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-3">
            {selectFilter('format', formatValues)}
            {selectFilter('sourceKind', kinds)}
            {selectFilter('origin', origins)}
            {selectFilter('status', statuses)}
            {selectFilter('privacy', privacy)}
            <Field>
              <FieldLabel htmlFor="health-anomaly">{text('anomaly')}</FieldLabel>
              <NativeSelect
                id="health-anomaly"
                value={prefs.filters.unresolvedOnly ? 'unresolved' : ''}
                onChange={(event) => filterChange({ unresolvedOnly: event.target.value === 'unresolved' || undefined })}
              >
                <NativeSelectOption value="">{text('any')}</NativeSelectOption>
                <NativeSelectOption value="unresolved">{text('unresolved')}</NativeSelectOption>
              </NativeSelect>
            </Field>
            {(['from', 'to'] as const).map((key) => (
              <Field key={key}>
                <FieldLabel htmlFor={`health-${key}`}>{text(key)}</FieldLabel>
                <Input
                  id={`health-${key}`}
                  type="date"
                  value={dateValue(prefs.filters[key])}
                  onChange={(event) =>
                    filterChange({
                      [key]: event.target.value
                        ? new Date(`${event.target.value}T${key === 'from' ? '00:00:00.000' : '23:59:59.999'}`).getTime()
                        : undefined
                    })
                  }
                />
              </Field>
            ))}
          </FieldGroup>
        </details>
      </FieldGroup>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={readonly || actionState.busy || !sources.data?.filterSnapshotId || sources.data.items.length === 0}
          onClick={() => check()}
        >
          {actionState.busy && <Spinner data-icon="inline-start" />}
          {text(actionState.busy ? 'checking' : 'check')}
        </Button>
        <Button onClick={refresh}>
          <RefreshCw data-icon="inline-start" />
          {text('refresh')}
        </Button>
        <a href="#health-tasks" className="text-sm text-primary underline">
          {text('taskTitle')}
        </a>
      </div>
      {readonly && (
        <Alert>
          <AlertDescription>{text('readonly')}</AlertDescription>
        </Alert>
      )}
      {actionState.error && (
        <Alert variant="destructive">
          <AlertDescription>
            {text('error')} · {actionState.error}
          </AlertDescription>
        </Alert>
      )}
      {actionState.notice && <p role="status">{actionState.notice}</p>}
      {(summary.isPending || sources.isPending || issues.isPending) && (
        <p role="status" className="flex items-center gap-2">
          <Spinner />
          {text('loading')}
        </p>
      )}
      {(summary.isError || sources.isError || issues.isError) && (
        <Alert variant="destructive">
          <AlertDescription>
            {text('readingError')}
            {advanced && (
              <details>
                <summary>{text('technicalDetails')}</summary>
                {summary.error?.message ?? sources.error?.message ?? issues.error?.message}
              </details>
            )}
          </AlertDescription>
          <Button size="sm" onClick={refresh}>
            {text('retry')}
          </Button>
        </Alert>
      )}
      {!!summary.data?.unavailableVaults.length && (
        <Alert>
          <AlertDescription>
            {text('subset')}
            {summary.data.unavailableVaults.map((vault) => (
              <div key={vault.vaultId}>
                <p>
                  {vaultName(vault.vaultId)} · {reason(vault.reasonCode) || text('readingError')}
                </p>
                {advanced && (
                  <details>
                    <summary>{text('technicalDetails')}</summary>
                    {vault.vaultId} · {vault.reasonCode}
                  </details>
                )}
              </div>
            ))}
          </AlertDescription>
        </Alert>
      )}
      <section className="flex flex-col gap-3" aria-label={text('issues')}>
        <h3>{text('issues')}</h3>
        <p className="text-xs text-muted-foreground">{text('issueOrder')}</p>
        {issues.data &&
          (issues.data.items.length ? (
            <Table data-testid="health-issue-list">
              <TableHeader>
                <TableRow>
                  <TableHead>{text('name')}</TableHead>
                  <TableHead>{text('anomaly')}</TableHead>
                  <TableHead>{text('status')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {issues.data.items.map((issue) => (
                  <TableRow key={`${sourceKey(issue.ref)}:${issue.id}`}>
                    <TableCell className="max-w-48 whitespace-normal break-all">
                      <Button
                        variant="link"
                        size="auto"
                        onClick={() => {
                          void select(issue.ref)
                        }}
                      >
                        {issue.sourceTitle || text('unnamed')}
                      </Button>
                      {advanced && (
                        <details className="mt-1 text-xs text-muted-foreground">
                          <summary className="cursor-pointer">{text('technicalDetails')}</summary>
                          <p>
                            {issue.ref.entityType} · {issue.ref.entityId}
                          </p>
                          <p>{issue.ref.vaultId}</p>
                          <p>{issue.reasonCode}</p>
                        </details>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      <Badge variant={issue.severity === 'error' ? 'destructive' : 'secondary'}>
                        {text(issue.severity === 'error' ? 'errorSeverity' : issue.severity)}
                      </Badge>
                      <p>{text(`issue_${issue.category}`)}</p>
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      {text(issue.reviewStatus)} · {text(issue.resolution === 'open' ? 'resolutionOpen' : issue.resolution)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <p>{text('noIssues')}</p>
          ))}
        {issues.data && (
          <>
            <p className="text-xs">
              {text('issueCount')}: {measured(issues.data.total)} ({text('issueUnit')})
            </p>
            <HealthPagination
              cursors={session.issueCursors}
              next={issues.data.nextCursor}
              onChange={(issueCursors) => healthLocation.updateSession({ issueCursors })}
            />
          </>
        )}
      </section>
      {summary.data?.vaults.map((vault) => {
        const cards = [
          { label: text('total'), states: undefined },
          { label: status('ready'), states: ['ready'] as SourceStatus[] },
          { label: status('partial'), states: ['partial'] as SourceStatus[] },
          { label: text('pending'), states: ['not_started', 'queued', 'running', 'paused'] as SourceStatus[] },
          { label: status('failed'), states: ['failed'] as SourceStatus[] }
        ]
        return (
          <section
            key={vault.vaultId}
            className="flex flex-col gap-3"
            aria-label={vaultName(vault.vaultId)}
            data-testid="health-vault-summary"
            data-vault-id={vault.vaultId}
          >
            <h3>{vaultName(vault.vaultId)}</h3>
            <p className="text-xs text-muted-foreground">
              {text('lastCheck')}: {measured(vault.checkedAt, true)} · {text('issueCount')}: {measured(vault.issueCount)}
            </p>
            {advanced && (
              <details className="text-xs text-muted-foreground">
                <summary>{text('technicalDetails')}</summary>
                <p>{vault.vaultId}</p>
                {vault.checkedAt.state !== 'known' && <p>{vault.checkedAt.reasonCode}</p>}
                {vault.issueCount.state !== 'known' && <p>{vault.issueCount.reasonCode}</p>}
              </details>
            )}
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
              {cards.map((card) => {
                const value = countStatuses(vault.sourceCounts, card.states)
                const drill = statusDrill(prefs.filters, scope, vault.vaultId, card.states, value)
                return (
                  <Card key={card.label} size="sm" data-health-card={card.states?.[0] ?? 'total'}>
                    <CardHeader>
                      <CardTitle>{card.label}</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <p className="text-xl tabular-nums">{value ?? text('unmeasured')}</p>
                    </CardContent>
                    <CardFooter>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!drill.enabled}
                        onClick={() => filterChange(drill.filters, drill.scope.type === 'vault' ? drill.scope.vaultId : undefined)}
                      >
                        {text(drill.enabled ? 'sources' : 'noMatches')}
                      </Button>
                    </CardFooter>
                  </Card>
                )
              })}
              <Card size="sm">
                <CardHeader>
                  <CardTitle>{text('indexPending')}</CardTitle>
                </CardHeader>
                <CardContent>{text('unmeasured')}</CardContent>
                <CardFooter>
                  <Button size="sm" variant="ghost" disabled>
                    {text('unavailable')}
                  </Button>
                </CardFooter>
              </Card>
            </div>
            <Card size="sm">
              <CardHeader>
                <CardTitle>{text('distributions')}</CardTitle>
                <CardDescription>{text('methodologyBody')}</CardDescription>
              </CardHeader>
              <CardContent className="grid grid-cols-2 gap-3">
                <div>
                  {vault.formatCounts.map((entry) => (
                    <div key={entry.format} className="flex items-center justify-between gap-2">
                      <Button size="sm" variant="link" onClick={() => filterChange({ format: [entry.format] }, vault.vaultId)}>
                        {entry.format}
                      </Button>
                      <span className="tabular-nums">{measured(entry.count)}</span>
                    </div>
                  ))}
                </div>
                <div>
                  {vault.sourceCounts.map((entry) => {
                    const drill = statusDrill(
                      prefs.filters,
                      scope,
                      vault.vaultId,
                      [entry.status],
                      entry.count.state === 'known' ? entry.count.value : null
                    )
                    return (
                      <div key={entry.status} className="flex items-center justify-between gap-2">
                        <Button
                          size="sm"
                          variant="link"
                          disabled={!drill.enabled}
                          onClick={() => filterChange(drill.filters, drill.scope.type === 'vault' ? drill.scope.vaultId : undefined)}
                        >
                          {status(entry.status)}
                          {!drill.enabled && ` · ${text('noMatches')}`}
                        </Button>
                        <span className="tabular-nums">{measured(entry.count)}</span>
                      </div>
                    )
                  })}
                </div>
              </CardContent>
            </Card>
          </section>
        )
      })}
      <section className="flex flex-col gap-3" aria-label={text('sources')}>
        <h3>{text('sources')}</h3>
        {sources.data && (
          <>
            <SourceList
              rows={sources.data.items}
              advanced={advanced}
              vaultName={scope.type === 'current' ? undefined : vaultName}
              onSelect={(ref) => {
                void select(ref)
              }}
            />
            <p className="text-xs">
              {text('total')}: {measured(sources.data.total)} ({text('sourceUnit')})
            </p>
            <HealthPagination
              cursors={session.sourceCursors}
              next={sources.data.nextCursor}
              onChange={(sourceCursors) => healthLocation.updateSession({ sourceCursors })}
            />
          </>
        )}
      </section>
      <section id="health-tasks" className="flex flex-col gap-3" aria-label={text('taskTitle')}>
        <h3>{text('taskTitle')}</h3>
        <p className="text-xs text-muted-foreground">{text('taskNotice')}</p>
        {summary.data?.vaults.map((vault) => (
          <div key={vault.vaultId}>
            {scope.type !== 'current' && <p>{vaultName(vault.vaultId)}</p>}
            {vault.tasksAvailability && vault.tasksAvailability.state !== 'known' ? (
              <p>
                {text('taskUnavailable')} · {measured(vault.tasksAvailability)}
              </p>
            ) : !vault.tasks.length ? (
              <p>{text('noTasks')}</p>
            ) : (
              vault.tasks.map((task) => (
                <div key={`${task.vaultId}:${task.jobId}`} className="flex flex-wrap items-center gap-2">
                  <span>{label(task.status)}</span>
                  {advanced && (
                    <details>
                      <summary>{text('technicalDetails')}</summary>
                      {task.jobId}
                    </details>
                  )}
                  {task.allowedActions?.length ? (
                    task.allowedActions.map((action) => (
                      <Button
                        key={action}
                        size="sm"
                        disabled={readonly || task.vaultId !== vaultId || actionState.busy}
                        onClick={() => {
                          void act(
                            () => window.jiwei.knowledgeHealth.taskAction({ vaultId: task.vaultId, jobId: task.jobId, action }),
                            text('taskUpdated')
                          )
                        }}
                      >
                        {text(action === 'retry' ? 'taskRetry' : action)}
                      </Button>
                    ))
                  ) : (
                    <span>{text('noTaskActions')}</span>
                  )}
                </div>
              ))
            )}
          </div>
        ))}
      </section>
      {advanced && vaultId && scope.type === 'current' && <QualityTrends key={vaultId} vaultId={vaultId} />}
      <details>
        <summary>{text('methodology')}</summary>
        <p>{text('methodologyBody')}</p>
        <p>{text('measureNote')}</p>
      </details>
      {vaultId && (
        <SourceDetail
          vaultId={vaultId}
          scope={scope}
          selected={selected}
          advanced={advanced}
          vaultName={vaultName}
          busy={actionState.busy}
          actionError={actionState.error}
          actionNotice={actionState.notice}
          onClose={() => {
            void select(null)
          }}
          onReview={review}
          onCheck={check}
          onJump={(ref) => {
            void useApp
              .getState()
              .openHealthObject(ref, scope)
              .then((opened) => {
                if (!opened) setActionState({ busy: false, error: 'NAVIGATION_NOT_COMPLETED', notice: null })
              })
          }}
        />
      )}
    </div>
  )
}
