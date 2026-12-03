import { useEffect, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useHealthText } from './useHealthText'
import type { ReexecutionContext } from '@shared/knowledgeHealth'
import type { CoverageReadInput, CoverageSupplementInput, CoverageWitnessInput } from '@shared/knowledgeCoverage'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { healthLocation } from './location'
import { healthRequest, sourceKey } from './queries'
import { CoverageMatrix } from './CoverageMatrix'
import { ResourceWaterfall } from './ResourceWaterfall'
import { ReexecutionPanel } from './ReexecutionPanel'

type WitnessSelection = Pick<CoverageWitnessInput, 'cellKey' | 'witness'>
type SupplementSelection = Pick<CoverageSupplementInput, 'cellKey' | 'sourceRefs'>
type Input = Pick<CoverageReadInput, 'vaultId' | 'runId' | 'conversationId'>

/** Route and authority identity own every retained body and pending IPC result.
 * An invalidation also works when the surrounding route has not changed yet. */
export function CoverageWorkspace(props: Input & { onOpenRun(runId: string): void }) {
  const location = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    [epoch, setEpoch] = useState(0),
    owner = JSON.stringify([props.vaultId, location.authorityGeneration, location.session.scope, props.runId, props.conversationId, epoch])
  useEffect(() => window.jiweiEvents.on('knowledge:invalidated', () => setEpoch((value) => value + 1)), [])
  if (location.vaultId !== props.vaultId) return null
  return <CoverageReader key={owner} {...props} owner={owner} />
}
function CoverageReader({ owner, onOpenRun, ...input }: Input & { owner: string; onOpenRun(runId: string): void }) {
  const text = useHealthText('coverageWorkspace'),
    [matrixPages, setMatrixPages] = useState<(string | undefined)[]>([undefined]),
    [resourcePages, setResourcePages] = useState<(string | undefined)[]>([undefined]),
    [witness, setWitness] = useState<WitnessSelection | null>(null),
    [supplement, setSupplement] = useState<SupplementSelection | null>(null),
    matrixInput = { ...input, pageSize: 50, ...(matrixPages.at(-1) ? { cursor: matrixPages.at(-1) } : {}) },
    resourceInput = { ...input, pageSize: 50, ...(resourcePages.at(-1) ? { cursor: resourcePages.at(-1) } : {}) },
    matrixQuery = useQuery({
      queryKey: ['knowledgeHealth', input.vaultId, 'run', input.runId, 'coverage-matrix', owner, matrixInput],
      queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.readCoverageMatrix(matrixInput)),
      retry: false,
      gcTime: 0,
      staleTime: 0
    }),
    resourceQuery = useQuery({
      queryKey: ['knowledgeHealth', input.vaultId, 'run', input.runId, 'coverage-resources', owner, resourceInput],
      queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.readResourceWaterfall(resourceInput)),
      retry: false,
      gcTime: 0,
      staleTime: 0
    }),
    matches = (view: { vaultId: string; runId: string } | undefined) => view?.vaultId === input.vaultId && view.runId === input.runId,
    matrixDenied = !!(matrixQuery.error || (matrixQuery.data && (!matches(matrixQuery.data) || matrixQuery.data.state !== 'available'))),
    matrix = !matrixQuery.error && matches(matrixQuery.data) ? matrixQuery.data : undefined,
    resources = !resourceQuery.error && matches(resourceQuery.data) ? resourceQuery.data : undefined,
    witnessAvailable =
      witness &&
      matrix?.state === 'available' &&
      matrix.cells.some(
        (cell) => cell.key === witness.cellKey && cell.witnesses.some((value) => JSON.stringify(value) === JSON.stringify(witness.witness))
      ),
    supplementAvailable =
      supplement &&
      matrix?.state === 'available' &&
      matrix.cells.some((cell) => cell.key === supplement.cellKey) &&
      supplement.sourceRefs.every((ref) => matrix.sources.some((source) => sourceKey(source.ref) === sourceKey(ref)))
  useEffect(() => {
    if (!matrixDenied) return
    // A fresh denial retires the selection itself, so later availability cannot
    // reopen an old body or execution context without another user selection.
    setWitness(null)
    setSupplement(null)
  }, [matrixDenied])
  const clearSelection = () => {
    setWitness(null)
    setSupplement(null)
  }
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="coverage-workspace">
      <Button
        variant="secondary"
        className="self-start"
        disabled={matrixQuery.isFetching || resourceQuery.isFetching}
        data-testid="coverage-refresh"
        onClick={() => {
          clearSelection()
          void matrixQuery.refetch()
          void resourceQuery.refetch()
        }}
      >
        {text('refresh')}
      </Button>
      {(matrixQuery.isFetching || resourceQuery.isFetching) && <p role="status">{text('loading')}</p>}
      {(matrixQuery.error ||
        resourceQuery.error ||
        (matrixQuery.data && !matches(matrixQuery.data)) ||
        (resourceQuery.data && !matches(resourceQuery.data))) && (
        <Alert variant="destructive">
          <AlertDescription>{text('error')}</AlertDescription>
        </Alert>
      )}
      {matrix && (
        <CoverageMatrix
          key={matrixPages.at(-1) ?? 'first'}
          view={matrix}
          onWitness={!matrixQuery.isFetching ? setWitness : undefined}
          onSupplement={!matrixQuery.isFetching ? setSupplement : undefined}
          onNext={
            !matrixQuery.isFetching
              ? (cursor) => {
                  clearSelection()
                  setMatrixPages((pages) => [...pages, cursor])
                }
              : undefined
          }
        />
      )}
      {matrixPages.length > 1 && (
        <Button
          variant="secondary"
          className="self-start"
          data-testid="coverage-previous"
          disabled={matrixQuery.isFetching}
          onClick={() => {
            clearSelection()
            setMatrixPages((pages) => pages.slice(0, -1))
          }}
        >
          {text('previousMatrix')}
        </Button>
      )}
      {witnessAvailable && witness && (
        <WitnessReader key={JSON.stringify(witness)} input={input} owner={owner} selection={witness} onClose={() => setWitness(null)} />
      )}
      {supplementAvailable && supplement && (
        <SupplementReader key={JSON.stringify(supplement)} input={input} owner={owner} selection={supplement} onOpenRun={onOpenRun} />
      )}
      {resources && (
        <ResourceWaterfall
          view={resources}
          onNext={!resourceQuery.isFetching ? (cursor) => setResourcePages((pages) => [...pages, cursor]) : undefined}
        />
      )}
      {resourcePages.length > 1 && (
        <Button
          variant="secondary"
          className="self-start"
          data-testid="resource-previous"
          disabled={resourceQuery.isFetching}
          onClick={() => setResourcePages((pages) => pages.slice(0, -1))}
        >
          {text('previousResources')}
        </Button>
      )}
    </div>
  )
}
function WitnessReader({
  input,
  owner,
  selection,
  onClose
}: {
  input: Input
  owner: string
  selection: WitnessSelection
  onClose(): void
}) {
  const text = useHealthText('coverageWorkspace'),
    query = useQuery({
      queryKey: ['knowledgeHealth', input.vaultId, 'run', input.runId, 'coverage-witness', owner, selection],
      queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.readCoverageWitness({ ...input, ...selection })),
      retry: false,
      gcTime: 0,
      staleTime: 0
    }),
    response = query.data,
    matching = response?.vaultId === input.vaultId && response.runId === input.runId && response.cellKey === selection.cellKey,
    view = !query.error && matching ? response : undefined,
    readable = view?.state === 'available' && JSON.stringify(view.witness) === JSON.stringify(selection.witness)
  return (
    <Card data-testid="coverage-witness-panel">
      <CardHeader>
        <CardTitle>{text('witness')}</CardTitle>
        <CardDescription>{text('witnessHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col items-start gap-3">
        <Button variant="secondary" data-testid="coverage-witness-close" onClick={onClose}>
          {text('close')}
        </Button>
        {query.isFetching && <p role="status">{text('loading')}</p>}
        {(query.error || (response && (!matching || (response.state === 'available' && !readable)))) && <p role="alert">{text('error')}</p>}
        {view && view.state !== 'available' && <p role="status">{text(view.state)}</p>}
        {readable && view?.state === 'available' && (
          <pre className="max-h-96 max-w-full overflow-auto whitespace-pre-wrap break-words" data-testid="coverage-witness-text">
            {view.text}
          </pre>
        )}
      </CardContent>
    </Card>
  )
}
function SupplementReader({
  input,
  owner,
  selection,
  onOpenRun
}: {
  input: Input
  owner: string
  selection: SupplementSelection
  onOpenRun(runId: string): void
}) {
  const text = useHealthText('coverageWorkspace'),
    query = useQuery({
      queryKey: ['knowledgeHealth', input.vaultId, 'run', input.runId, 'coverage-supplement', owner, selection],
      queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.readCoverageSupplement({ ...input, ...selection })),
      retry: false,
      gcTime: 0,
      staleTime: 0
    }),
    response = query.data,
    view = !query.error && response?.cellKey === selection.cellKey ? response : undefined,
    request = view?.state === 'ready' ? view.request : null,
    selectedSources = new Set(selection.sourceRefs.map(sourceKey)),
    matching =
      request &&
      request.scope.vaultId === input.vaultId &&
      !request.includeAnswer &&
      request.scope.hardScope &&
      request.scope.hardScope.length === selectedSources.size &&
      request.scope.hardScope.every((ref) => selectedSources.has(sourceKey(ref))),
    context: ReexecutionContext | undefined =
      matching && request
        ? {
            state: 'ready',
            request,
            reasonCodes: view?.reasonCodes ?? [],
            answer: { state: 'blocked', modelTarget: null, reasonCodes: [] },
            externalStateReproduced: false
          }
        : undefined
  return (
    <section className="flex flex-col gap-3" data-testid="coverage-supplement-panel">
      <h3 className="font-medium">{text('supplement')}</h3>
      <p>{text('supplementHelp')}</p>
      {query.isFetching && <p role="status">{text('loading')}</p>}
      {(query.error || (response && (!view || (view.state === 'ready' && !matching)))) && <p role="alert">{text('error')}</p>}
      {view?.state === 'blocked' && (
        <p role="status">
          {text('blocked')} {view.reasonCodes.join(' · ')}
        </p>
      )}
      {context && <ReexecutionPanel context={context} onOpenRun={onOpenRun} />}
    </section>
  )
}
