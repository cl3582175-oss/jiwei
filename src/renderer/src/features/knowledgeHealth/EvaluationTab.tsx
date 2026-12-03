import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { DatasetDetail, DatasetImportPreview, DatasetSummary, PageResult } from '@shared/knowledgeHealth'
import { healthLocation } from './location'
import { settingsTransition } from '@/lib/settingsTransition'
import { DatasetEditor } from './DatasetEditor'
import { useHealthText } from './useHealthText'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from '@/components/ui/empty'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { GatePanel, type EvaluationGateStage } from './GatePanel'

const evaluationSteps = [
  ['questions', 'prepareQuestions'],
  ['run', 'runEvaluation'],
  ['results', 'viewResults'],
  ['publish', 'publishVersion']
] as const
type EvaluationStep = 'questions' | EvaluationGateStage

export function EvaluationTab() {
  const text = useHealthText('evaluationDatasets'),
    location = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot)
  const advanced = location.prefs.mode === 'advanced'
  const [step, setStep] = useState<EvaluationStep>(() => (location.session.gateTarget ? 'publish' : 'questions'))
  const vaultId = location.vaultId,
    authorityGeneration = location.authorityGeneration,
    allowed = !!vaultId && location.session.scope.type === 'current'
  const owner = JSON.stringify([vaultId, authorityGeneration, location.session.scope])
  const ownerRef = useRef(owner),
    mounted = useRef(true),
    sequences = useRef({ list: 0, detail: 0 }).current
  ownerRef.current = owner
  const [listing, setListing] = useState<{ owner: string; page: PageResult<DatasetSummary> } | null>(null)
  const [selection, setSelection] = useState<{
    owner: string
    detail: DatasetDetail | null
    imported: Extract<DatasetImportPreview, { state: 'preview' }> | null
    sessionDraftKey: string | null
    editing: boolean
  }>({ owner, detail: null, imported: null, sessionDraftKey: null, editing: false })
  const [loading, setLoading] = useState(false),
    [detailLoading, setDetailLoading] = useState(false),
    [error, setError] = useState<string | null>(null),
    [caseTarget, setCaseTarget] = useState<{ owner: string; versionId: string; caseId: string } | null>(null)
  const current = () => {
    const snapshot = healthLocation.getSnapshot()
    return (
      mounted.current &&
      ownerRef.current === owner &&
      JSON.stringify([snapshot.vaultId, snapshot.authorityGeneration, snapshot.session.scope]) === owner
    )
  }
  const page = listing?.owner === owner ? listing.page : null,
    visible = selection.owner === owner ? selection : null,
    sessionDrafts = allowed ? Object.entries(location.session.datasetFormDrafts).filter(([key]) => !key.includes(':')) : []
  const loadList = async (cursor?: string) => {
    if (!vaultId || !allowed) return
    const sequence = ++sequences.list
    setLoading(true)
    setError(null)
    try {
      const response = await window.jiwei.knowledgeHealth.listDatasets({ vaultId, pageSize: 50, ...(cursor ? { cursor } : {}) })
      if (!current() || sequence !== sequences.list) return
      if (!response.ok) throw new Error(response.error.code)
      setListing({ owner, page: response.data })
    } catch (reason) {
      if (current() && sequence === sequences.list) setError(reason instanceof Error ? reason.message : 'INTERNAL')
    } finally {
      if (current() && sequence === sequences.list) setLoading(false)
    }
  }
  const loadDetail = async (datasetId: string, versionId?: string, caseId?: string) => {
    if (!vaultId || !allowed) return
    const sequence = ++sequences.detail
    setDetailLoading(true)
    setError(null)
    setSelection({ owner, detail: null, imported: null, sessionDraftKey: null, editing: false })
    setCaseTarget(null)
    try {
      const response = await window.jiwei.knowledgeHealth.datasetDetail({
        vaultId,
        datasetId,
        ...(versionId ? { versionId } : {}),
        purpose: 'edit',
        pageSize: 100
      })
      if (!current() || sequence !== sequences.detail) return
      if (!response.ok) throw new Error(response.error.code)
      if (
        caseId &&
        (!versionId || response.data.versionId !== versionId || !response.data.cases.items.some((row) => row.caseId === caseId))
      )
        throw new Error('NOT_FOUND')
      // The editor explicitly requests the entire bounded collection. A browse
      // page must never be saved as a smaller replacement dataset.
      setSelection({ owner, detail: response.data, imported: null, sessionDraftKey: null, editing: true })
      if (caseId) setCaseTarget({ owner, versionId: response.data.versionId, caseId })
    } catch (reason) {
      if (current() && sequence === sequences.detail) setError(reason instanceof Error ? reason.message : 'INTERNAL')
    } finally {
      if (current() && sequence === sequences.detail) setDetailLoading(false)
    }
  }
  useEffect(() => {
    mounted.current = true
    setListing(null)
    setSelection({ owner, detail: null, imported: null, sessionDraftKey: null, editing: false })
    setError(null)
    void loadList()
    if (allowed && location.prefs.restore.type === 'dataset') void loadDetail(location.prefs.restore.datasetId)
    const invalidate = () => {
      ++sequences.detail
      ++sequences.list
      setSelection({ owner, detail: null, imported: null, sessionDraftKey: null, editing: false })
      setListing(null)
      setDetailLoading(false)
      setError('RESTRICTED')
      void loadList()
    }
    const stop = window.jiweiEvents.on('knowledge:invalidated', invalidate)
    const changed = window.jiweiEvents.on('knowledgeHealth:changed', () => {
      void loadList()
    })
    return () => {
      mounted.current = false
      ++sequences.detail
      ++sequences.list
      stop()
      changed()
    }
    // Query outcomes are owned by the vault, scope and authority generation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner])
  useEffect(() => {
    if (caseTarget?.owner === owner)
      document.querySelector<HTMLElement>('[data-testid="dataset-editor"]')?.scrollIntoView?.({ block: 'start' })
  }, [caseTarget, owner])
  useEffect(() => {
    if (advanced && location.session.gateTarget)
      document.querySelector<HTMLElement>('[data-testid="gate-panel"]')?.scrollIntoView?.({ block: 'start' })
  }, [advanced, location.session.gateTarget])
  const navigate = (key: string, commit: () => void | Promise<void>) => {
    void settingsTransition.request('dataset:' + key, async (isCurrent) => {
      if (current() && isCurrent()) await commit()
    })
  }
  const imported = async (format: 'json' | 'jsonl') => {
    if (!vaultId || !allowed) return
    const sequence = ++sequences.detail
    setDetailLoading(true)
    setError(null)
    try {
      const result = await window.jiwei.knowledgeHealth.importDataset({ vaultId, format })
      if (!current() || sequence !== sequences.detail) return
      if (!result.ok) throw new Error(result.error.code)
      if (result.data.state === 'preview')
        setSelection({ owner, detail: null, imported: result.data, sessionDraftKey: null, editing: true })
    } catch (reason) {
      if (current() && sequence === sequences.detail) setError(reason instanceof Error ? reason.message : 'INTERNAL')
    } finally {
      if (current() && sequence === sequences.detail) setDetailLoading(false)
    }
  }
  return (
    <section className="flex flex-col gap-4" data-testid="evaluation-datasets">
      {!advanced && (
        <nav aria-label={text('evaluationSteps')} className="sticky top-0 z-10 flex flex-wrap gap-2 bg-surface py-2">
          {evaluationSteps.map(([value, label]) => (
            <Button
              key={value}
              size="sm"
              variant={step === value ? 'default' : 'outline'}
              aria-current={step === value ? 'step' : undefined}
              onClick={() => {
                if (step !== value) navigate('step:' + value, () => setStep(value))
              }}
            >
              {text(label)}
            </Button>
          ))}
        </nav>
      )}
      <div className="flex flex-col gap-4" data-testid="evaluation-dataset-step" hidden={!advanced && step !== 'questions'}>
        <Card>
          <CardHeader>
            <CardTitle>{text('title')}</CardTitle>
            <CardDescription>{text('help')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {!allowed ? (
              <Alert>
                <AlertDescription>{text('readonly')}</AlertDescription>
              </Alert>
            ) : null}
            {error ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{text(error === 'RESTRICTED' ? 'restricted' : 'error')}</AlertDescription>
              </Alert>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={!allowed || detailLoading}
                onClick={() =>
                  navigate('new', () => {
                    ++sequences.detail
                    setSelection({ owner, detail: null, imported: null, sessionDraftKey: 'new', editing: true })
                  })
                }
              >
                {text('create')}
              </Button>
              <Button
                data-testid="dataset-import-json"
                variant="secondary"
                disabled={!allowed || detailLoading}
                onClick={() => navigate('import-json', () => imported('json'))}
              >
                {text('importJson')}
              </Button>
              <Button
                variant="secondary"
                disabled={!allowed || detailLoading}
                onClick={() => navigate('import-jsonl', () => imported('jsonl'))}
              >
                {text('importJsonl')}
              </Button>
              <Button
                variant="outline"
                disabled={!allowed || loading}
                onClick={() => {
                  void loadList()
                }}
              >
                {text('refresh')}
              </Button>
            </div>
            {sessionDrafts.length ? (
              <Field>
                <FieldLabel>{text('sessionDrafts')}</FieldLabel>
                <ul className="flex flex-col gap-2">
                  {sessionDrafts.map(([key, draft]) => (
                    <li key={key} className="flex flex-wrap items-center justify-between gap-2">
                      <span>{draft.name || text('create')}</span>
                      <Button
                        data-testid="dataset-resume-draft"
                        variant="outline"
                        size="sm"
                        disabled={detailLoading}
                        onClick={() =>
                          navigate('draft:' + key, () => {
                            ++sequences.detail
                            setSelection({ owner, detail: null, imported: null, sessionDraftKey: key, editing: true })
                          })
                        }
                      >
                        {text('resumeDraft')}
                      </Button>
                    </li>
                  ))}
                </ul>
              </Field>
            ) : null}
            {loading || detailLoading ? (
              <p role="status" className="flex items-center gap-2">
                <Spinner />
                {text('loading')}
              </p>
            ) : null}
            {page?.items.length ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{text('name')}</TableHead>
                    <TableHead>{text('version')}</TableHead>
                    <TableHead>{text('state')}</TableHead>
                    <TableHead>{text('caseCount')}</TableHead>
                    <TableHead>{text('open')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {page.items.map((value) => (
                    <TableRow key={value.datasetId}>
                      <TableCell>{value.name}</TableCell>
                      <TableCell>{value.version}</TableCell>
                      <TableCell>
                        <Badge variant="secondary">{text(value.state === 'frozen' ? 'frozen' : 'draft')}</Badge>
                      </TableCell>
                      <TableCell>{value.caseCount}</TableCell>
                      <TableCell>
                        <Button
                          data-testid="dataset-open"
                          variant="outline"
                          size="sm"
                          disabled={detailLoading || !allowed}
                          onClick={() => navigate(value.datasetId, () => loadDetail(value.datasetId, value.versionId))}
                        >
                          {text('open')}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : !loading ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{text('empty')}</EmptyTitle>
                  <EmptyDescription>{text('noCases')}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : null}
            {page?.nextCursor ? (
              <Button
                variant="outline"
                disabled={loading}
                onClick={() => {
                  void loadList(page.nextCursor!)
                }}
              >
                {text('more')}
              </Button>
            ) : null}
          </CardContent>
        </Card>
        {visible?.editing && vaultId ? (
          <>
            {visible.detail ? (
              <Field>
                <FieldLabel htmlFor="dataset-version">{text('version')}</FieldLabel>
                <NativeSelect
                  id="dataset-version"
                  value={visible.detail.versionId}
                  disabled={detailLoading}
                  onChange={(event) => {
                    const versionId = event.target.value
                    navigate('version:' + versionId, () => loadDetail(visible.detail!.datasetId, versionId))
                  }}
                >
                  {visible.detail.versions.map((version) => (
                    <NativeSelectOption key={version.versionId} value={version.versionId}>
                      {version.version} · {text(version.state === 'frozen' ? 'frozen' : 'draft')}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
            ) : null}
            <DatasetEditor
              key={
                owner +
                ':' +
                (visible.detail?.versionId ?? visible.sessionDraftKey ?? visible.imported?.importId ?? 'new') +
                ':' +
                (caseTarget?.owner === owner ? caseTarget.caseId : '')
              }
              vaultId={vaultId}
              authorityGeneration={authorityGeneration}
              detail={visible.detail}
              imported={visible.imported}
              sessionDraftKey={visible.sessionDraftKey}
              selectCaseId={caseTarget?.owner === owner && caseTarget.versionId === visible.detail?.versionId ? caseTarget.caseId : null}
              readable={allowed}
              onSaved={async (value) => {
                if (current()) {
                  await loadDetail(value.datasetId, value.versionId)
                  void loadList()
                }
              }}
              onClose={() =>
                navigate('list', () => setSelection({ owner, detail: null, imported: null, sessionDraftKey: null, editing: false }))
              }
            />
          </>
        ) : null}
      </div>
      <div hidden={!advanced && step === 'questions'}>
        <GatePanel
          dataset={visible?.detail ?? null}
          stage={advanced || step === 'questions' ? undefined : step}
          onOpenDataset={(target) =>
            navigate('case:' + target.caseId, () => {
              setStep('questions')
              return loadDetail(target.datasetId, target.versionId, target.caseId)
            })
          }
        />
      </div>
    </section>
  )
}
