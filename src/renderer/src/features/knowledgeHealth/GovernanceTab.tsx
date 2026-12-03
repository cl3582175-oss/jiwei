import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { preservesSavedRevision, type SourceRef } from '@shared/knowledgeHealth'
import { governanceTargetVault, type GovernanceTarget } from '@shared/knowledgeGovernance'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { healthLocation, changeHealthLocation } from './location'
import { sourcesQuery, sourceKey, healthRequest } from './queries'
import { useHealthText } from './useHealthText'
import { governanceTargetId } from './governanceTargets'
import { LineageTree } from './LineageTree'
import { RevisionHistory } from './RevisionHistory'
import { RevisionDiff, type VersionSelection } from './RevisionDiff'
import { GovernanceRevisionViewer } from './GovernanceRevisionViewer'
import { GovernanceDraftDetails } from './GovernanceDraftDetails'
import { GovernanceConstraintDetails } from './GovernanceConstraintDetails'
import { GovernanceTargetDetails } from './GovernanceTargetDetails'
import { SourceComparison } from './SourceComparison'
import { DuplicateWorkspace } from './DuplicateWorkspace'
import { currentGovernanceOwner } from './governanceOwner'
import { TechnicalDetails } from './TechnicalDetails'
import { settingsTransition } from '@/lib/settingsTransition'
import { useApp } from '@/store/app'

export function GovernanceTab({ advanced = false }: { advanced?: boolean }) {
  const text = useHealthText('governance'),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    selectionOwner = healthLocation.captureReadOwner()
  const [search, setSearch] = useState(''),
    [duplicatesOpen, setDuplicatesOpen] = useState(false),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [epoch, setEpoch] = useState(0)
  const currentOnly =
      !!health.vaultId &&
      (health.session.scope.type === 'current' ||
        (health.session.scope.type === 'vault' && health.session.scope.vaultId === health.vaultId)),
    allowed = !!health.vaultId,
    owner = JSON.stringify([health.vaultId, health.authorityGeneration, health.session.scope]),
    includes = (vaultId: string) =>
      health.session.scope.type === 'all-accessible' ||
      (health.session.scope.type === 'current' ? vaultId === health.vaultId : vaultId === health.session.scope.vaultId),
    sessionTarget = health.session.governanceTarget,
    target =
      sessionTarget && includes(sessionTarget.ref.vaultId)
        ? sessionTarget
        : health.prefs.restore.type === 'source' &&
            health.prefs.restore.ref.vaultId === health.vaultId &&
            includes(health.prefs.restore.ref.vaultId)
          ? { ref: health.prefs.restore.ref }
          : null
  const sourceOptions = sourcesQuery(health.vaultId ?? '', {
    scope: health.session.scope,
    filters: { search },
    pageSize: 50,
    cursor: pages.at(-1)
  })
  const sources = useQuery({ ...sourceOptions, queryKey: [...sourceOptions.queryKey, owner, String(epoch)], enabled: allowed })
  const sourceView = !sources.error ? sources.data : undefined
  useEffect(() => setDuplicatesOpen(false), [owner])
  useEffect(() => {
    const invalidate = () => {
      setPages([undefined])
      setEpoch((value) => value + 1)
    }
    const stop = (['knowledge:invalidated', 'sources:changed', 'notes:changed', 'segments:changed', 'recording:changed'] as const).map(
      (event) => window.jiweiEvents.on(event, invalidate)
    )
    stop.push(
      window.jiweiEvents.on('knowledgeHealth:changed', (event) => {
        if (!preservesSavedRevision(event?.kind)) invalidate()
      })
    )
    return () => stop.forEach((close) => close())
  }, [])
  if (!allowed)
    return (
      <Alert>
        <AlertDescription>{text('currentScope')}</AlertDescription>
      </Alert>
    )
  const select = async (source: SourceRef | null) => {
    if (!selectionOwner.isCurrent()) return
    if (!currentOnly) {
      if (!source || includes(source.vaultId))
        healthLocation.updateSession({ governanceTarget: source ? { ref: source } : null, governanceInspection: null })
      return
    }
    const ok = await changeHealthLocation({ restore: source ? { type: 'source', ref: source } : { type: 'list' } })
    if (ok && selectionOwner.isCurrent())
      healthLocation.updateSession({ governanceTarget: source ? { ref: source } : null, governanceInspection: null })
  }
  return (
    <section className="flex min-w-0 flex-col gap-4" data-testid="health-governance">
      <header>
        <h3 className="font-semibold">{text('title')}</h3>
        <p className="text-sm text-muted">{text('help')}</p>
      </header>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="health-governance-search">{text('search')}</FieldLabel>
          <Input
            id="health-governance-search"
            value={search}
            maxLength={8000}
            onChange={(event) => {
              setSearch(event.target.value)
              setPages([undefined])
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="health-governance-source">{text('source')}</FieldLabel>
          <NativeSelect
            id="health-governance-source"
            value={target ? sourceKey(target.ref) : ''}
            disabled={sources.isPending}
            onChange={(event) => void select(sourceView?.items.find((row) => sourceKey(row.ref) === event.target.value)?.ref ?? null)}
          >
            <NativeSelectOption value="">{text('selectSource')}</NativeSelectOption>
            {target && !sourceView?.items.some((row) => sourceKey(row.ref) === sourceKey(target.ref)) && (
              <NativeSelectOption value={sourceKey(target.ref)}>{text('selectedSource')}</NativeSelectOption>
            )}
            {sourceView?.items.map((row) => (
              <NativeSelectOption key={sourceKey(row.ref)} value={sourceKey(row.ref)}>
                {row.title ?? text('untitled')}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      </div>
      {sources.error && (
        <Alert variant="destructive">
          <AlertDescription>{text('recordReadFailed')}</AlertDescription>
          {advanced && <TechnicalDetails>{sources.error.message}</TechnicalDetails>}
        </Alert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={pages.length < 2} onClick={() => setPages((value) => value.slice(0, -1))}>
          {text('previous')}
        </Button>
        <Button
          variant="secondary"
          disabled={!sourceView?.nextCursor}
          onClick={() => {
            if (sourceView?.nextCursor) setPages((value) => [...value, sourceView.nextCursor!])
          }}
        >
          {text('nextSources')}
        </Button>
        <Button
          variant="secondary"
          data-testid="governance-refresh"
          onClick={() => {
            setPages([undefined])
            setEpoch((value) => value + 1)
          }}
        >
          {text('refresh')}
        </Button>
      </div>
      {currentOnly && (
        <Button
          data-testid="duplicate-workspace-open"
          variant="outline"
          className="self-start"
          onClick={() => {
            void settingsTransition.request(`duplicates:${owner}:${!duplicatesOpen}`, () => {
              if (currentGovernanceOwner(owner, health.vaultId!)) setDuplicatesOpen(!duplicatesOpen)
            })
          }}
        >
          {text('duplicates')}
        </Button>
      )}
      {currentOnly && duplicatesOpen && !sources.error && (
        <DuplicateWorkspace
          vaultId={health.vaultId!}
          ownerKey={owner}
          sourceOptions={(sourceView?.items ?? []).map((row) => ({ ref: row.ref, title: row.title ?? text('untitled') }))}
          onInspect={(selection) => {
            void settingsTransition.request(
              `duplicate-inspect:${JSON.stringify(selection)}`,
              () => {
                if (currentGovernanceOwner(owner, health.vaultId!))
                  healthLocation.updateSession({
                    governanceTarget: { ref: selection.ref, revisionId: selection.revisionId },
                    governanceInspection: { type: 'revision', ref: selection.ref, revisionId: selection.revisionId }
                  })
              },
              { preservesManualDraft: true }
            )
          }}
        />
      )}
      {target ? (
        <GovernanceWorkspace
          key={JSON.stringify([owner, epoch, target])}
          source={target.ref}
          revisionId={target.revisionId}
          requestOwner={JSON.stringify([owner, epoch])}
          authorityOwner={owner}
          initialInspection={health.session.governanceInspection}
          advanced={advanced}
        />
      ) : (
        <p role="status">{text('empty')}</p>
      )}
    </section>
  )
}

function inspectionForSource(target: GovernanceTarget | null | undefined, source: SourceRef): GovernanceTarget | null {
  if (!target || governanceTargetVault(target) !== source.vaultId) return null
  const root = target.type === 'unit' ? target.span.rootRef : 'ref' in target ? target.ref : null
  if (root?.entityType === 'web') return null
  return root && sourceKey(root) !== sourceKey(source) ? null : target
}
function GovernanceWorkspace({
  source,
  revisionId,
  requestOwner,
  authorityOwner,
  initialInspection,
  advanced
}: {
  source: SourceRef
  revisionId?: string
  requestOwner: string
  authorityOwner: string
  initialInspection?: GovernanceTarget | null
  advanced: boolean
}) {
  const text = useHealthText('governance'),
    [lineagePages, setLineagePages] = useState<(string | undefined)[]>([undefined]),
    [historyPages, setHistoryPages] = useState<(string | undefined)[]>([undefined]),
    [inspection, setInspection] = useState<GovernanceTarget | null>(() => inspectionForSource(initialInspection, source)),
    [comparison, setComparison] = useState<{ before: VersionSelection | null; after: VersionSelection | null }>({
      before: null,
      after: null
    }),
    [navigationError, setNavigationError] = useState<string | null>(null)
  const readOwner = healthLocation.captureReadOwner(),
    currentOnly = currentGovernanceOwner(authorityOwner, source.vaultId),
    readCurrent = () => {
      const state = healthLocation.getSnapshot(),
        scope = state.session.scope
      return (
        readOwner.isCurrent() &&
        !!state.vaultId &&
        JSON.stringify([state.vaultId, state.authorityGeneration, scope]) === authorityOwner &&
        (scope.type === 'all-accessible' ||
          (scope.type === 'current' ? source.vaultId === state.vaultId : source.vaultId === scope.vaultId))
      )
    }
  const lineage = useQuery({
      queryKey: ['knowledgeHealth', source.vaultId, 'lineage', requestOwner, source, revisionId, lineagePages.at(-1)],
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          window.jiwei.knowledgeHealth.lineage({
            ref: source,
            ...(revisionId ? { revisionId } : {}),
            ...(lineagePages.at(-1) ? { cursor: lineagePages.at(-1) } : {})
          })
        ),
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    history = useQuery({
      queryKey: ['knowledgeHealth', source.vaultId, 'history', requestOwner, source, revisionId, historyPages.at(-1)],
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          window.jiwei.knowledgeHealth.history({
            ref: source,
            ...(revisionId ? { revisionId } : {}),
            ...(historyPages.at(-1) ? { cursor: historyPages.at(-1) } : {})
          })
        ),
      gcTime: 0,
      staleTime: 0,
      retry: false,
      enabled: currentOnly
    })
  const setActiveInspection = useCallback(
    (target: GovernanceTarget | null) => {
      if (!currentGovernanceOwner(authorityOwner, source.vaultId)) return
      const value = inspectionForSource(target, source)
      setInspection(value)
      if (healthLocation.getSnapshot().session.governanceInspection !== value) healthLocation.updateSession({ governanceInspection: value })
    },
    [authorityOwner, source]
  )
  useEffect(() => setInspection(inspectionForSource(initialInspection, source)), [initialInspection, source])
  useEffect(() => {
    if (lineage.error || history.error) {
      setActiveInspection(null)
      setComparison({ before: null, after: null })
    }
  }, [lineage.error, history.error, setActiveInspection])
  const open = async (target: GovernanceTarget) => {
    if (!readCurrent() || governanceTargetVault(target) !== source.vaultId) {
      setNavigationError('WRONG_VAULT')
      return
    }
    setNavigationError(null)
    if (!currentOnly) {
      if (
        target.type !== 'citation' ||
        target.scopeType !== 'message' ||
        lineage.error ||
        lineage.data?.subject.visibility !== 'available'
      ) {
        setNavigationError('WRONG_VAULT')
        return
      }
      const opened = await useApp.getState().openSettings({
        tab: 'knowledge-health',
        location: { tab: 'evidence' },
        answerTarget: { vaultId: source.vaultId, messageId: target.scopeId, citationNo: null }
      })
      if (!opened && readCurrent()) setNavigationError('ANSWER_OWNER_UNAVAILABLE')
      return
    }
    if (target.type === 'run' || (target.type === 'citation' && target.scopeType === 'message')) {
      await changeHealthLocation(
        target.type === 'run'
          ? { tab: 'retrieval', restore: { type: 'run', runId: target.runId } }
          : { tab: 'evidence', restore: { type: 'message', messageId: target.scopeId } },
        target.type === 'run' ? { traceTarget: null, scope: { type: 'current' } } : { answerTarget: null }
      )
    } else setActiveInspection(target)
  }
  const inspect = (target: GovernanceTarget) => {
    if (governanceTargetVault(target) !== source.vaultId) {
      setNavigationError('WRONG_VAULT')
      return
    }
    setNavigationError(null)
    setActiveInspection(target)
  }
  const openGate = (manifestId: string, evalRunId?: string) =>
    void changeHealthLocation(
      { tab: 'evaluation' },
      { gateTarget: { ref: source, manifestId, ...(evalRunId ? { evalRunId } : {}) }, scope: { type: 'current' } }
    )
  const readable =
    !lineage.error &&
    !history.error &&
    !!lineage.data &&
    !!history.data &&
    lineage.data.subject.visibility !== 'restricted' &&
    history.data.subject.visibility !== 'restricted'
  const bodyTarget =
    inspection?.type === 'revision'
      ? { ref: inspection.ref, revisionId: inspection.revisionId }
      : inspection?.type === 'unit' && inspection.span.rootRef.entityType !== 'web'
        ? { ref: inspection.span.rootRef, revisionId: inspection.span.revisionId, span: inspection.span }
        : null
  const failure = lineage.error?.message ?? history.error?.message ?? navigationError
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="governance-workspace">
      {(lineage.isPending || history.isPending) && <Spinner aria-label={text('loading')} />}
      {failure && (
        <Alert variant="destructive">
          <AlertDescription>{text('recordReadFailed')}</AlertDescription>
          {advanced && <TechnicalDetails>{failure}</TechnicalDetails>}
        </Alert>
      )}
      {readable && inspection?.type === 'source' ? (
        <div className="flex min-h-[28rem] flex-col">
          <SourceComparison
            ref={inspection.ref}
            advanced={advanced}
            onReturn={() => setActiveInspection(null)}
            returnLabel={text('returnGovernance')}
          />
        </div>
      ) : readable && bodyTarget ? (
        <GovernanceRevisionViewer
          key={JSON.stringify(bodyTarget)}
          source={bodyTarget.ref}
          revisionId={bodyTarget.revisionId}
          span={bodyTarget.span}
          advanced={advanced}
          onClose={() => setActiveInspection(null)}
        />
      ) : readable && inspection?.type === 'draft' ? (
        <GovernanceDraftDetails
          key={JSON.stringify(inspection)}
          target={inspection}
          advanced={advanced}
          onOpen={(target) => void open(target)}
          onClose={() => setActiveInspection(null)}
        />
      ) : readable && inspection?.type === 'constraint' && lineage.data ? (
        <GovernanceConstraintDetails
          target={inspection}
          page={lineage.data}
          advanced={advanced}
          onOpen={(target) => void open(target)}
          onClose={() => setActiveInspection(null)}
        />
      ) : readable &&
        inspection &&
        (inspection.type === 'manifest' || inspection.type === 'publication' || inspection.type === 'citation') ? (
        <GovernanceTargetDetails
          key={JSON.stringify(inspection)}
          source={source}
          target={inspection}
          advanced={advanced}
          onOpen={(target) => void open(target)}
          onGate={openGate}
          onAnswer={(messageId) =>
            void changeHealthLocation({ tab: 'evidence', restore: { type: 'message', messageId } }, { answerTarget: null })
          }
          onClose={() => setActiveInspection(null)}
        />
      ) : readable && inspection ? (
        <Card data-testid="governance-target-inspection">
          <CardHeader>
            <CardTitle>{text(inspection.type)}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col items-start gap-3">
            {advanced && <TechnicalDetails>{governanceTargetId(inspection)}</TechnicalDetails>}
            <p>{text('bodyUnavailable')}</p>
            <Button variant="secondary" onClick={() => setActiveInspection(null)}>
              {text('close')}
            </Button>
          </CardContent>
        </Card>
      ) : null}
      {!advanced && !currentOnly && lineage.data && <p role="status">{text('foreignLineage')}</p>}
      {advanced && lineage.data && (
        <>
          <LineageTree
            page={lineage.data}
            onOpen={(target) => void open(target)}
            onInspect={currentOnly ? inspect : undefined}
            onNext={(cursor) => setLineagePages((pages) => [...pages, cursor])}
          />
          <Button
            className="self-start"
            variant="secondary"
            data-testid="governance-lineage-previous"
            disabled={lineagePages.length < 2 || lineage.data.subject.visibility === 'restricted'}
            onClick={() => setLineagePages((pages) => pages.slice(0, -1))}
          >
            {text('previous')}
          </Button>
        </>
      )}
      {history.data && (
        <>
          <RevisionHistory
            page={history.data}
            advanced={advanced}
            onOpen={(target) => void open(target)}
            onInspect={inspect}
            onRestore={(target) => {
              if (target.type === 'manifest') openGate(target.manifestId)
              else inspect(target)
            }}
            onChooseVersion={(version, side) => setComparison((current) => ({ ...current, [side]: version }))}
            onNext={(cursor) => setHistoryPages((pages) => [...pages, cursor])}
          />
          <Button
            className="self-start"
            variant="secondary"
            data-testid="governance-history-previous"
            disabled={historyPages.length < 2 || history.data.subject.visibility === 'restricted'}
            onClick={() => setHistoryPages((pages) => pages.slice(0, -1))}
          >
            {text('previous')}
          </Button>
        </>
      )}
      {readable && comparison.before && comparison.after && (
        <RevisionDiff
          key={JSON.stringify(comparison)}
          source={source}
          before={comparison.before}
          after={comparison.after}
          advanced={advanced}
        />
      )}
    </div>
  )
}
