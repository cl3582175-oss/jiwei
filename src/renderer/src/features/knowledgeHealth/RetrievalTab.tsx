import { Fragment, useEffect, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from '@/components/ui/empty'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { useSettings, useUpdateSettings } from '@/lib/queries'
import { healthRequest } from './queries'
import { healthLocation, changeHealthLocation } from './location'
import { useHealthText } from './useHealthText'
import { StageTimeline } from './StageTimeline'
import { CandidateTable } from './CandidateTable'
import { ModelEvidence } from './ModelEvidence'
import { ReexecutionPanel } from './ReexecutionPanel'
import { ExpectedEvidencePanel } from './ExpectedEvidencePanel'
import { CoverageWorkspace } from './CoverageWorkspace'
import { KnowledgeGaps } from './KnowledgeGaps'
import { DiagnosticExport } from './DiagnosticExport'
import { TraceRetentionSettings } from './TraceRetentionSettings'

export function RetrievalTab({ advanced }: { advanced: boolean }) {
  const text = useHealthText('retrieval')
  const location = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot)
  const { vaultId, authorityGeneration, prefs, session } = location
  if (!vaultId) return null
  const input: HealthInput<'listRuns'> = {
    scope: session.scope,
    filters: { ...prefs.filters, ...(session.search ? { search: session.search } : {}) },
    pageSize: 50,
    ...(session.traceTarget ?? (prefs.restore.type === 'message' ? { messageId: prefs.restore.messageId } : {}))
  }
  return (
    <section className="flex flex-col gap-4" data-testid="health-retrieval-tab">
      <Alert>
        <AlertDescription>{text('replayHelp')}</AlertDescription>
      </Alert>
      <Fragment key={vaultId}>
        <TraceRetentionSettings vaultId={vaultId} />
        <DetailedTraceSetting />
      </Fragment>
      <div className="flex flex-wrap items-end gap-2">
        <Field className="max-w-lg">
          <FieldLabel htmlFor="health-run-search">{text('search')}</FieldLabel>
          <Input
            id="health-run-search"
            value={session.search}
            onChange={(event) => healthLocation.updateSession({ search: event.target.value })}
          />
        </Field>
        <Button
          variant="secondary"
          onClick={() => {
            void changeHealthLocation({ restore: { type: 'list' } }).then((ok) => {
              if (ok) healthLocation.updateSession({ traceTarget: null })
            })
          }}
        >
          {text('all')}
        </Button>
      </div>
      <RunWorkspace
        key={JSON.stringify([vaultId, authorityGeneration, input])}
        vaultId={vaultId}
        input={input}
        initialRunId={prefs.restore.type === 'run' ? prefs.restore.runId : null}
        advanced={advanced}
      />
    </section>
  )
}

function DetailedTraceSetting() {
  const text = useHealthText('retrieval'),
    settings = useSettings(),
    update = useUpdateSettings()
  return (
    <Field>
      <div className="flex items-center gap-3">
        <Switch
          id="health-detailed-traces"
          data-testid="health-detailed-traces"
          checked={settings.data?.retrieval.detailedTraces === true}
          disabled={!settings.data || update.isPending}
          onCheckedChange={(detailedTraces) => update.mutate({ retrieval: { detailedTraces } })}
        />
        <FieldLabel htmlFor="health-detailed-traces">{text('detailedTraceSetting')}</FieldLabel>
      </div>
      {update.isError && <p role="alert">{text('detailedTraceSaveFailed')}</p>}
    </Field>
  )
}

function RunWorkspace({
  vaultId,
  input,
  initialRunId,
  advanced
}: {
  vaultId: string
  input: HealthInput<'listRuns'>
  initialRunId: string | null
  advanced: boolean
}) {
  const text = useHealthText('retrieval')
  const [runId, setRunId] = useState(initialRunId)
  const [gapsOpen, setGapsOpen] = useState(false)
  const [conversationId, setConversationId] = useState(input.conversationId)
  const [runPages, setRunPages] = useState<(string | undefined)[]>([undefined])
  const [candidatePages, setCandidatePages] = useState<(string | undefined)[]>([undefined])
  const runs = useQuery({
    queryKey: ['knowledgeHealth', vaultId, 'runs', input, runPages.at(-1)],
    queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.listRuns({ ...input, cursor: runPages.at(-1) })),
    staleTime: 0,
    gcTime: 0,
    retry: false
  })
  const selected = runId ?? runs.data?.items[0]?.id
  useEffect(() => {
    if (runId === null && selected) setRunId(selected)
  }, [runId, selected])
  const detail = useQuery({
    queryKey: ['knowledgeHealth', vaultId, 'run', selected, conversationId, candidatePages.at(-1)],
    queryFn: ({ signal }) =>
      healthRequest(signal, () =>
        window.jiwei.knowledgeHealth.runDetail({
          vaultId,
          runId: selected!,
          conversationId,
          cursor: candidatePages.at(-1)
        })
      ),
    enabled: !!selected,
    staleTime: 0,
    gcTime: 0,
    retry: false
  })
  const openRun = (nextRunId: string) => {
    setConversationId(undefined)
    setRunId(nextRunId)
    setCandidatePages([undefined])
    void runs.refetch()
  }
  return (
    <>
      <Button
        className="self-start"
        variant="secondary"
        onClick={() => {
          setCandidatePages([undefined])
          setRunPages([undefined])
          void runs.refetch()
          if (selected) void detail.refetch()
        }}
      >
        {text('refresh')}
      </Button>
      <Button
        variant="outline"
        className="self-start"
        data-testid="knowledge-gaps-open"
        aria-expanded={gapsOpen}
        onClick={() => setGapsOpen((open) => !open)}
      >
        {text('gaps')}
      </Button>
      {gapsOpen && (
        <KnowledgeGaps
          vaultId={vaultId}
          runs={!runs.error && !runs.isFetching ? (runs.data?.items ?? []) : []}
          advanced={advanced}
          onOpenRun={openRun}
        />
      )}
      {(runs.isPending || detail.isFetching) && (
        <p role="status">
          <Spinner />
          {text('loading')}
        </p>
      )}
      {(runs.error || detail.error) && (
        <Alert variant="destructive">
          <AlertDescription>{text('error')}</AlertDescription>
        </Alert>
      )}
      {runs.data && !runs.data.items.length && !selected && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{text('empty')}</EmptyTitle>
            <EmptyDescription>{text('emptyHelp')}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {!!runs.data?.items.length && (
        <Card>
          <CardHeader>
            <CardTitle>{text('records')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col items-start gap-2">
            {runs.data.items.map((run) => (
              <Button
                key={run.id}
                variant={selected === run.id ? 'secondary' : 'ghost'}
                className="h-auto max-w-full whitespace-normal break-words"
                onClick={() => {
                  setRunId(run.id)
                  setConversationId(input.conversationId)
                  setCandidatePages([undefined])
                }}
              >
                <span>
                  {new Date(run.createdAt).toLocaleString()} · {run.query ?? text(run.retentionState)}
                </span>
                <Badge variant="outline">{text(run.retentionState)}</Badge>
                <Badge variant="outline">{text(`intent_${run.intent}`)}</Badge>
              </Button>
            ))}
          </CardContent>
        </Card>
      )}
      {runs.data && (
        <div className="flex gap-2">
          <Button
            variant="secondary"
            disabled={runPages.length <= 1}
            onClick={() => {
              setRunPages((pages) => pages.slice(0, -1))
              setRunId(null)
            }}
          >
            {text('previous')}
          </Button>
          <Button
            variant="secondary"
            disabled={!runs.data.nextCursor}
            onClick={() => {
              if (runs.data.nextCursor) {
                setRunPages((pages) => [...pages, runs.data.nextCursor!])
                setRunId(null)
              }
            }}
          >
            {text('next')}
          </Button>
        </div>
      )}
      {detail.data && detail.data.state !== 'available' && (
        <Alert>
          <AlertDescription>
            {text(detail.data.state)}. {text('emptyHelp')}
          </AlertDescription>
        </Alert>
      )}
      {detail.data?.state === 'available' && detail.data.run && (
        <>
          <Card data-testid="retrieval-run-detail">
            <CardHeader>
              <CardTitle>{text('replay')}</CardTitle>
              <CardDescription>{text('noHistoricalCallCount')}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <Badge variant="secondary">{text(detail.data.captureState)}</Badge>
              <Badge variant="outline">{text(`intent_${detail.data.run.intent}`)}</Badge>
              {detail.data.run.parentRunId && (
                <Button
                  variant="secondary"
                  className="self-start"
                  onClick={() => {
                    setRunId(detail.data!.run!.parentRunId!)
                    setConversationId(undefined)
                    setCandidatePages([undefined])
                  }}
                >
                  {text('openParentRun')}
                </Button>
              )}
              <p className="whitespace-pre-wrap break-words">{detail.data.run.query ?? text('not_collected')}</p>
              <p>
                {detail.data.inputBasis === 'native_snapshot'
                  ? text('nativeSnapshot')
                  : `${text('manifest')} · ${text(detail.data.run.manifestId ? 'recorded' : 'not_collected')}`}
              </p>
              <p>
                {text('lexical')} · {text(detail.data.lexicalBinding ? 'recorded' : 'not_collected')}
              </p>
              <p>
                {text('vector')} ·{' '}
                {text(
                  detail.data.vectorBinding.state === 'available'
                    ? 'recorded'
                    : detail.data.vectorBinding.state === 'not_collected'
                      ? 'not_collected'
                      : 'unavailable'
                )}
              </p>
              {advanced && (
                <details>
                  <summary>{text('scope')}</summary>
                  <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all">
                    {JSON.stringify(
                      {
                        run: detail.data.run,
                        queryPlan: detail.data.queryPlan,
                        lexicalBinding: detail.data.lexicalBinding,
                        vectorBinding: detail.data.vectorBinding,
                        reasonCodes: detail.data.reasonCodes
                      },
                      null,
                      2
                    )}
                  </pre>
                </details>
              )}
              <DiagnosticExport vaultId={detail.data.run.vaultId} target={{ type: 'run', runId: detail.data.run.id }} advanced={advanced} />
            </CardContent>
          </Card>
          {detail.data.answer !== undefined && (
            <Card data-testid="health-reexecution-answer">
              <CardHeader>
                <CardTitle>{text('retainedAnswer')}</CardTitle>
                <CardDescription>{text('supportUnknown')}</CardDescription>
              </CardHeader>
              <CardContent className="whitespace-pre-wrap break-words">{detail.data.answer ?? text('not_collected')}</CardContent>
            </Card>
          )}
          <ReexecutionPanel key={`reexecution:${detail.data.run.id}`} context={detail.data.reexecutionContext} onOpenRun={openRun} />
          <CoverageWorkspace vaultId={vaultId} runId={detail.data.run.id} conversationId={conversationId} onOpenRun={openRun} />
          <ExpectedEvidencePanel
            key={`expected:${detail.data.run.id}`}
            vaultId={vaultId}
            runId={detail.data.run.id}
            conversationId={conversationId}
          />
          <StageTimeline key={`timeline:${selected}`} events={detail.data.stages} advanced={advanced} />
          <CandidateTable
            page={detail.data.candidates}
            advanced={advanced}
            previous={candidatePages.length > 1}
            onPrevious={() => setCandidatePages((pages) => pages.slice(0, -1))}
            onNext={(cursor) => setCandidatePages((pages) => [...pages, cursor])}
          />
          <ModelEvidence record={detail.data} advanced={advanced} />
        </>
      )}
    </>
  )
}
