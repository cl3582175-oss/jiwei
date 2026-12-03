import { useCallback, useEffect, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useHealthText } from './useHealthText'
import type { SourceRef, WorkPreview, JobHandle, Measured } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type {
  StrategyComparison as Comparison,
  StrategySide,
  StrategyVersion,
  StrategyVersionRef,
  StrategyQueryResult
} from '@shared/knowledgeStrategies'
import { Button } from '@/components/ui/shadcn-button'
import { Field, FieldGroup, FieldLabel, FieldDescription } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Input } from '@/components/ui/input'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { useApp } from '@/store/app'
import { healthRequest } from './queries'
import { parsingQuery, useParsingAction } from './parsingQueries'
import { TechnicalDetails } from './TechnicalDetails'

const key = (value: StrategyVersionRef) => value.revisionId + ':' + (value.manifestId ?? 'none')
const versionLabel = (version: StrategyVersion, role: string, locale: string) =>
  `${role} · ${new Date(version.createdAt).toLocaleString(locale)}`
const count = (value: Measured<number>, unavailable: string) => (value.state === 'known' ? value.value : unavailable)

function Side({ value, query }: { value: StrategySide; query?: StrategyQueryResult }) {
  const { t, i18n } = useTranslation()
  const text = useHealthText('strategyComparison')
  const recipe = value.version.recipe
  const queryCounts = query ? [query.hitN, query.queryModelCalls, query.queryInputTokens] : []
  return (
    <section className="min-w-0 space-y-3 rounded-md border p-3" data-testid="health-strategy-side">
      <h4 className="break-all font-medium">
        {versionLabel(value.version, t(`knowledgeHealth.strategyRoles.${value.version.role}`), i18n.language)}
      </h4>
      {recipe.state === 'available' ? (
        <dl className="space-y-1 text-xs break-all">
          <dt>{text('storedRecipe')}</dt>
          <dd>
            {recipe.algorithm} v{recipe.version}
          </dd>
          <dt>{text('declaredSemanticSourceFamilies')}</dt>
          <dd>{recipe.semanticSourceFamilies.join(', ') || text('notConfigured')}</dd>
        </dl>
      ) : (
        <p>{t('knowledgeHealth.strategyRecipeUnavailable')}</p>
      )}
      <TechnicalDetails>
        <p>{value.version.ref.revisionId}</p>
        {value.version.ref.manifestId && <p>{value.version.ref.manifestId}</p>}
        {recipe.state === 'available' ? (
          <p>
            {recipe.id} · {recipe.hash}
          </p>
        ) : (
          <p>{recipe.reasonCode}</p>
        )}
        {value.units.total.state !== 'known' && <p>{value.units.total.reasonCode}</p>}
        {value.projectionN.state !== 'known' && <p>{value.projectionN.reasonCode}</p>}
      </TechnicalDetails>
      <p className="text-xs">
        {text('logicalUnits')}: {count(value.units.total, text('unknown'))} · {text('projections')}:{' '}
        {count(value.projectionN, text('unknown'))}
      </p>
      {value.version.activation === 'legacy_diagnostic_only' && (
        <Alert>
          <AlertDescription>{text('legacyDiagnostic')}</AlertDescription>
        </Alert>
      )}
      {value.units.items.map((unit) => (
        <article key={unit.unitId} className="min-w-0 space-y-1 border-t pt-2 text-xs">
          <p>
            {text('boundaryBasis')}: {text(`unitBasis.${unit.basis}`)} · {text('observedSemanticState')}:{' '}
            {text(`semanticState.${unit.semanticBoundary.state}`)}
          </p>
          <p>
            {text('children')}: {unit.childN} · {text('contextRelations')}: {unit.contextRelationN}
          </p>
          <p>
            {text('projectionsContextReferences')}: {unit.projectionN} / {unit.projectionContextN}
          </p>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-sans">
            {unit.textPreview ?? text('bodyUnavailable')}
          </pre>
          {!unit.previewComplete && <p>{text('boundedPreviewReviewCompleteContent')}</p>}
          <p>
            {text('originalPositions')}: {unit.spanN}
          </p>
          <TechnicalDetails>
            <p>
              {unit.kind} · {unit.unitId}
            </p>
            {unit.parentId && (
              <p>
                {text('parent')}: {unit.parentId}
              </p>
            )}
            {unit.semanticBoundary.reasonCode && <p>{unit.semanticBoundary.reasonCode}</p>}
            {unit.contextRelations.map((edge, index) => (
              <p key={index}>
                {edge.type} → {edge.targetUnitId} · {edge.validationState}
              </p>
            ))}
            {unit.spans.map((span, index) => (
              <p key={index}>{JSON.stringify(span.location)}</p>
            ))}
          </TechnicalDetails>
        </article>
      ))}
      {query && (
        <section className="space-y-2 border-t pt-3" data-testid="health-strategy-query-result">
          <h5>
            {text('localRetrievalDiagnostic')} · {text(`queryState.${query.state}`)}
          </h5>
          <TechnicalDetails>
            <p>{[query.method, query.availability, ...query.reasonCodes].filter(Boolean).join(' · ')}</p>
            {queryCounts.map((value, index) => value.state !== 'known' && <p key={index}>{value.reasonCode}</p>)}
          </TechnicalDetails>
          <p className="text-xs">
            {text('hitsActualQueryCallsInput')}: {queryCounts.map((value) => count(value, text('unknown'))).join(' / ')}
          </p>
          {query.hits.map((hit) => (
            <article key={hit.rank} className="text-xs">
              <p>{text('rankedHit', { rank: hit.rank })}</p>
              <p className="whitespace-pre-wrap break-words">{hit.textPreview}</p>
              {!hit.previewComplete && <p>{text('previewTruncated')}</p>}
              {hit.unitId && <TechnicalDetails>{hit.unitId}</TechnicalDetails>}
            </article>
          ))}
        </section>
      )}
    </section>
  )
}

/** One source owns its reads and reviewed work. Invalidation retires pending
 * results and confirmation tokens; Main revalidates all authority independently. */
export function StrategyComparison({ source, onRefresh }: { source: SourceRef; onRefresh: () => Promise<unknown> }) {
  return <SourceStrategyComparison key={JSON.stringify(source)} source={source} onRefresh={onRefresh} />
}
function SourceStrategyComparison({ source, onRefresh }: { source: SourceRef; onRefresh: () => Promise<unknown> }) {
  const { t, i18n } = useTranslation(),
    text = useHealthText('strategyComparison'),
    api = window.jiwei.knowledgeHealth,
    action = useParsingAction(),
    [generation, setGeneration] = useState(0),
    [leftKey, setLeft] = useState(''),
    [rightKey, setRight] = useState(''),
    [view, setView] = useState<Comparison | null>(null),
    [request, setRequest] = useState<HealthInput<'strategyComparison'> | null>(null),
    [query, setQuery] = useState(''),
    [calls, setCalls] = useState('2'),
    [tokens, setTokens] = useState('8192'),
    [choice, setChoice] = useState(''),
    [preview, setPreview] = useState<WorkPreview | null>(null),
    [job, setJob] = useState<JobHandle | null>(null),
    [now, setNow] = useState(Date.now()),
    revision = useRef(0),
    notified = useRef<string | null>(null),
    idempotency = useRef(new Map<string, string>()),
    versions = useInfiniteQuery({
      queryKey: ['knowledgeHealth', source.vaultId, 'strategy-versions', source, generation],
      initialPageParam: undefined as string | undefined,
      queryFn: ({ pageParam, signal }) =>
        healthRequest(signal, () => api.strategyVersions({ ref: source, pageSize: 20, ...(pageParam ? { cursor: pageParam } : {}) })),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      retry: false,
      gcTime: 0
    }),
    context = useQuery(
      parsingQuery(source.vaultId, ['strategy-context', source, generation], () => api.strategyBuildContext({ ref: source }))
    ),
    progress = useQuery({
      ...parsingQuery(source.vaultId, ['strategy-job', job?.jobId, generation], () =>
        api.workStatus({ vaultId: source.vaultId, jobId: job!.jobId })
      ),
      enabled: !!job,
      refetchInterval: (value) => (['queued', 'running'].includes(value.state.data?.status ?? 'queued') ? 1000 : false)
    }),
    readDenied = !!versions.error || !!context.error,
    denialStamp = Math.max(versions.errorUpdatedAt, context.errorUpdatedAt),
    items = !readDenied && !versions.isFetching ? (versions.data?.pages.flatMap((page) => page.items) ?? []) : [],
    left = items.find((item) => key(item.ref) === leftKey) ?? items.find((item) => item.role === 'active') ?? items[0],
    right = items.find((item) => key(item.ref) === rightKey) ?? items.find((item) => key(item.ref) !== (left && key(left.ref))) ?? items[0],
    selected =
      !readDenied && context.isSuccess && !context.isFetching && context.data.state === 'ready'
        ? (context.data.options.find((option) => option.id === choice) ?? context.data.options[0])
        : undefined,
    plannedId = preview?.work.type === 'reprocess' ? preview.work.recipeId : null,
    plannedRecipe = selected
      ? context.data?.options.find((option) => option.recipe.id === plannedId && option.kind === 'registered')?.recipe
      : undefined,
    validQueryBudget =
      calls.trim() !== '' &&
      tokens.trim() !== '' &&
      Number.isInteger(Number(calls)) &&
      Number(calls) >= 0 &&
      Number(calls) <= 64 &&
      Number.isInteger(Number(tokens)) &&
      Number(tokens) >= 0 &&
      Number(tokens) <= 524288,
    running = !!job && (!progress.data || ['queued', 'running'].includes(progress.data.status)),
    blockers = !readDenied && context.data?.state === 'blocked' ? context.data.reasonCodes : null,
    requiresModel = blockers?.some((code) => code === 'STRATEGY_LOCAL_MODEL_REQUIRED' || code.startsWith('EMBEDDING_')),
    recipeUnavailable = blockers?.some((code) => code.includes('RECIPE_'))
  const refreshVersions = versions.refetch,
    refreshContext = context.refetch
  const retire = useCallback(() => {
    revision.current++
    setView(null)
    setRequest(null)
    setPreview(null)
  }, [])
  useEffect(() => {
    if (readDenied) retire()
  }, [readDenied, denialStamp, retire])
  useEffect(
    () =>
      window.jiweiEvents.on('knowledge:invalidated', () => {
        retire()
        setGeneration((value) => value + 1)
        setJob(null)
        setLeft('')
        setRight('')
        setChoice('')
      }),
    [retire]
  )
  useEffect(
    () => () => {
      revision.current++
    },
    []
  )
  useEffect(() => {
    if (!preview) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [preview])
  useEffect(() => {
    if (!job || !progress.data || ['queued', 'running'].includes(progress.data.status) || notified.current === job.jobId) return
    notified.current = job.jobId
    void onRefresh().catch(() => {})
    void refreshVersions()
    void refreshContext()
  }, [job, progress.data, onRefresh, refreshVersions, refreshContext])
  const read = async (input: HealthInput<'strategyComparison'>) => {
      if (readDenied || versions.isFetching) return
      const captured = revision.current
      const result = await action.run(() => api.strategyComparison(input))
      if (result && captured === revision.current) {
        setRequest(input)
        setView(result)
      }
    },
    compare = (withQuery: boolean) => {
      if (!left || !right) return
      const nCalls = Number(calls),
        nTokens = Number(tokens)
      if (
        withQuery &&
        (!query.trim() ||
          !Number.isInteger(nCalls) ||
          nCalls < 0 ||
          nCalls > 64 ||
          !Number.isInteger(nTokens) ||
          nTokens < 0 ||
          nTokens > 524288)
      )
        return
      void read({
        ref: source,
        left: left.ref,
        right: right.ref,
        pageSize: 20,
        ...(withQuery
          ? {
              query: query.trim(),
              budget: { maxTokens: nTokens, maxModelCalls: nCalls, maxDurationMs: 120000, maxCost: 0, currency: 'USD' }
            }
          : {})
      })
    },
    prepare = async () => {
      if (!selected || readDenied) return
      const captured = revision.current,
        result = await action.run(() => api.previewWork(selected.request))
      if (result && captured === revision.current) {
        setPreview(result)
        setNow(Date.now())
        void context.refetch()
      }
    },
    confirm = async () => {
      if (!preview || !selected || !plannedRecipe || readDenied || now >= preview.expiresAt) return
      const captured = revision.current
      let id = idempotency.current.get(preview.previewToken)
      if (!id) {
        id = 'strategy-' + crypto.randomUUID()
        idempotency.current.set(preview.previewToken, id)
      }
      const result = await action.run(() => api.confirmWork({ previewToken: preview.previewToken, idempotencyKey: id! }))
      if (result && captured === revision.current) {
        setJob(result)
        setPreview(null)
      }
    }
  return (
    <section className="space-y-4 rounded-lg border p-4" data-testid="health-strategy-comparison">
      <h3 className="font-medium">{text('parsingStrategiesAndCandidates')}</h3>
      <p className="text-sm text-muted-foreground">{text('compareActualRetainedVersionsA')}</p>
      {[versions.error, context.error, progress.error].map(
        (error, index) =>
          error && (
            <Alert key={index}>
              <AlertDescription>
                <p>{text('readFailed')}</p>
                <TechnicalDetails>{error.message}</TechnicalDetails>
              </AlertDescription>
            </Alert>
          )
      )}
      {action.error && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{text('actionFailed')}</p>
            <TechnicalDetails>{action.error}</TechnicalDetails>
          </AlertDescription>
        </Alert>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        {(['left', 'right'] as const).map((side) => (
          <Field key={side}>
            <FieldLabel htmlFor={'health-strategy-' + side}>{side === 'left' ? text('leftVersion') : text('rightVersion')}</FieldLabel>
            <NativeSelect
              id={'health-strategy-' + side}
              value={side === 'left' ? (left ? key(left.ref) : '') : right ? key(right.ref) : ''}
              disabled={action.busy || !items.length}
              onChange={(event) => {
                ;(side === 'left' ? setLeft : setRight)(event.target.value)
                setView(null)
                setRequest(null)
              }}
            >
              {!items.length && (
                <NativeSelectOption value="">{versions.isFetching ? text('reading') : text('noVersions')}</NativeSelectOption>
              )}
              {items.map((item) => (
                <NativeSelectOption key={key(item.ref)} value={key(item.ref)}>
                  {versionLabel(item, t(`knowledgeHealth.strategyRoles.${item.role}`), i18n.language)} ·{' '}
                  {item.recipe.state === 'available'
                    ? item.recipe.algorithm + ' v' + item.recipe.version
                    : t('knowledgeHealth.strategyRecipeUnavailable')}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={action.busy || !left || !right} onClick={() => compare(false)}>
          {text('previewVersions')}
        </Button>
        {versions.hasNextPage && (
          <Button variant="ghost" disabled={versions.isFetching} onClick={() => void versions.fetchNextPage()}>
            {text('moreVersions')}
          </Button>
        )}
        <Button
          variant="ghost"
          disabled={versions.isFetching || context.isFetching}
          onClick={() => void Promise.all([refreshVersions(), refreshContext()])}
        >
          {text('refreshVersions')}
        </Button>
      </div>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="health-strategy-query">{text('sameLocalQuery')}</FieldLabel>
          <Input
            id="health-strategy-query"
            maxLength={8000}
            value={query}
            disabled={action.busy}
            onChange={(event) => setQuery(event.target.value)}
          />
        </Field>
        <div className="grid gap-3 md:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="health-strategy-calls">{text('combinedQueryModelCallCap')}</FieldLabel>
            <Input
              id="health-strategy-calls"
              disabled={action.busy}
              type="number"
              min={0}
              max={64}
              value={calls}
              onChange={(event) => setCalls(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="health-strategy-tokens">{text('combinedQueryInputTokenCap')}</FieldLabel>
            <Input
              id="health-strategy-tokens"
              disabled={action.busy}
              type="number"
              min={0}
              max={524288}
              value={tokens}
              onChange={(event) => setTokens(event.target.value)}
            />
          </Field>
        </div>
        <FieldDescription>{text('queryLimits')}</FieldDescription>
        {!validQueryBudget && <p role="alert">{text('enterNonnegativeIntegerCapsWithin')}</p>}
        <Button
          variant="secondary"
          disabled={action.busy || !left || !right || !query.trim() || !validQueryBudget}
          onClick={() => compare(true)}
        >
          {text('runLocalRetrievalComparison')}
        </Button>
      </FieldGroup>
      {!readDenied &&
        versions.isSuccess &&
        !versions.isFetching &&
        request &&
        items.some((item) => key(item.ref) === key(request.left)) &&
        items.some((item) => key(item.ref) === key(request.right)) &&
        view && (
          <>
            <Badge variant="secondary">{text(`comparisonState.${view.comparability.state}`)}</Badge>
            {view.comparability.reasonCode && <TechnicalDetails>{view.comparability.reasonCode}</TechnicalDetails>}
            {view.query && request?.query && (
              <p className="whitespace-pre-wrap break-words text-sm">
                {text('executedQuery')}: {request.query}
              </p>
            )}
            <div className="grid items-start gap-3 lg:grid-cols-2">
              <Side value={view.left} query={view.query?.left} />
              <Side value={view.right} query={view.query?.right} />
            </div>
            {request && (
              <div className="flex flex-wrap gap-2">
                {(['left', 'right'] as const).map(
                  (side) =>
                    view[side].units.nextCursor && (
                      <Button
                        key={side}
                        variant="secondary"
                        disabled={action.busy}
                        onClick={() => void read({ ...request, [side + 'Cursor']: view[side].units.nextCursor! })}
                      >
                        {side === 'left' ? text('nextLeftUnits') : text('nextRightUnits')}
                      </Button>
                    )
                )}
              </div>
            )}
            {view.query && (
              <div className="text-xs">
                <p>
                  {text('actualModelCost')}:{' '}
                  {view.query.actualModelUsd.state === 'known' ? view.query.actualModelUsd.value + ' USD' : text('unknown')}
                </p>
                {view.query.actualModelUsd.state !== 'known' && <TechnicalDetails>{view.query.actualModelUsd.reasonCode}</TechnicalDetails>}
              </div>
            )}
          </>
        )}
      <section className="space-y-3 border-t pt-4" data-testid="health-strategy-builder">
        <h4 className="font-medium">{text('buildAStrategyCandidateFrom')}</h4>
        <p className="text-xs">{text('buildRequirements')}</p>
        {blockers && (
          <Alert>
            <AlertDescription>
              <p>{text(requiresModel ? 'localModelRequired' : recipeUnavailable ? 'setupSourceAndModel' : 'buildBlocked')}</p>
              {(requiresModel || recipeUnavailable) && (
                <Button variant="outline" size="sm" onClick={() => void useApp.getState().openSettings('ai')}>
                  {text('openAiSettings')}
                </Button>
              )}
              {blockers.length > 0 && <TechnicalDetails>{blockers.join(' · ')}</TechnicalDetails>}
            </AlertDescription>
          </Alert>
        )}
        <Field>
          <FieldLabel htmlFor="health-strategy-recipe">{text('candidateRecipe')}</FieldLabel>
          <NativeSelect
            id="health-strategy-recipe"
            value={selected?.id ?? ''}
            disabled={action.busy || running || !selected}
            onChange={(event) => {
              setChoice(event.target.value)
              setPreview(null)
            }}
          >
            {!selected && <NativeSelectOption value="">{text('noConfiguredRecipe')}</NativeSelectOption>}
            {context.data?.options.map((option) => (
              <NativeSelectOption key={option.id} value={option.id}>
                {option.kind === 'structural_from_registered'
                  ? text('structuralStrategyFromThisRecipe')
                  : option.recipe.semanticSourceFamilies.length
                    ? text('configuredSemanticStrategy')
                    : text('structuralStrategy')}{' '}
                · {option.recipe.algorithm} v{option.recipe.version}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        {selected && (
          <TechnicalDetails>
            {selected.recipe.id} · {selected.recipe.hash}
          </TechnicalDetails>
        )}
        <Button variant="secondary" disabled={action.busy || running || !selected} onClick={() => void prepare()}>
          {text('previewBuildPlan')}
        </Button>
        {!readDenied && selected && preview && (
          <div className="space-y-2 rounded-md border p-3" data-testid="health-strategy-work-preview">
            {plannedRecipe ? (
              <>
                <p className="text-xs">
                  {text('actualTargetRecipe')}: {plannedRecipe.algorithm} v{plannedRecipe.version} ·{' '}
                  {plannedRecipe.semanticSourceFamilies.join(', ') || text('structuralStrategy')}
                </p>
                <TechnicalDetails>
                  {plannedRecipe.id} · {plannedRecipe.hash}
                </TechnicalDetails>
              </>
            ) : (
              <p role="status">{text('readingTargetRecipeDetails')}</p>
            )}
            <p className="text-xs">
              {text('projectionCallInputTokenCap')}: {preview.budget.maxModelCalls} / {preview.budget.maxTokens} · {text('jobDeadline')}:{' '}
              {preview.budget.maxDurationMs / 1000}s
            </p>
            <p className="text-xs">{text('actualLocalExecutionCostIs')}</p>
            <Button disabled={action.busy || now >= preview.expiresAt || !plannedRecipe} onClick={() => void confirm()}>
              {now >= preview.expiresAt ? text('previewExpiredPrepareAgain') : text('confirmAndBuildCandidate')}
            </Button>
          </div>
        )}
        {job && (
          <div role="status">
            <p>{t(`knowledgeHealth.sourceLabels.${progress.data?.status ?? job.status}`, { defaultValue: text('unknown') })}</p>
            {!!progress.data?.reasonCodes.length && <TechnicalDetails>{progress.data.reasonCodes.join(' · ')}</TechnicalDetails>}
            {running && (
              <Button
                variant="secondary"
                disabled={action.busy}
                onClick={() =>
                  void action
                    .run(() => api.taskAction({ vaultId: source.vaultId, jobId: job.jobId, action: 'cancel' }))
                    .then(() => progress.refetch())
                }
              >
                {text('cancelBuild')}
              </Button>
            )}
          </div>
        )}
      </section>
    </section>
  )
}
