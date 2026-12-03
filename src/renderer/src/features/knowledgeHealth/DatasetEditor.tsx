import { useEffect, useId, useRef, useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import type { DatasetCaseDraft, DatasetDetail, DatasetImportPreview, DatasetSummary } from '@shared/knowledgeHealth'
import { DatasetCaseDraftSchema, healthInputs } from '@shared/knowledgeHealthSchemas'
import { healthLocation, type DatasetFormDraft } from './location'
import { updateManualFormDraft } from './manualFormSession'
import { settingsTransition } from '@/lib/settingsTransition'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card'
import { FieldGroup, Field, FieldLabel, FieldDescription, FieldSet, FieldLegend } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { useHealthText } from './useHealthText'

const formCase = (value: DatasetCaseDraft) => ({
  value,
  scope: JSON.stringify(value.scope, null, 2),
  gold: JSON.stringify(value.expectedEvidence, null, 2),
  rubric: JSON.stringify(value.rubric, null, 2),
  pending: JSON.stringify(value.pendingEvidence, null, 2)
})
export function DatasetEditor({
  vaultId,
  authorityGeneration,
  detail,
  imported,
  sessionDraftKey,
  selectCaseId,
  readable,
  onSaved,
  onClose
}: {
  vaultId: string
  authorityGeneration: number
  detail: DatasetDetail | null
  imported: Extract<DatasetImportPreview, { state: 'preview' }> | null
  sessionDraftKey?: string | null
  selectCaseId?: string | null
  readable: boolean
  onSaved: (value: DatasetSummary) => Promise<void>
  onClose: () => void
}) {
  const text = useHealthText('evaluationDatasets'),
    id = useId(),
    draftKey = detail ? `${detail.datasetId}:${detail.versionId}` : (sessionDraftKey ?? imported?.importId ?? 'new')
  const incomplete =
    !!detail &&
    (detail.cases.items.length !== detail.caseCount || detail.cases.nextCursor !== null || detail.cases.items.some((item) => !item.value))
  const requestedCaseAvailable = !selectCaseId || !!detail?.cases.items.some((row) => row.caseId === selectCaseId)
  const bodyReadable = readable && !incomplete && requestedCaseAvailable
  const owner = JSON.stringify([vaultId, authorityGeneration, draftKey, detail?.contentHash ?? null, bodyReadable, selectCaseId ?? null])
  const initial = (): DatasetFormDraft => {
    const cases = bodyReadable
      ? (detail?.cases.items.flatMap((item) => (item.value ? [formCase(item.value)] : [])) ?? imported?.cases.map(formCase) ?? [])
      : []
    return {
      name: bodyReadable ? (detail?.name ?? imported?.name ?? '') : '',
      cases,
      selected: selectCaseId ? cases.findIndex((row) => row.value.id === selectCaseId) : 0,
      retained: false
    }
  }
  const savedSession = () => healthLocation.getSnapshot().session?.datasetFormDrafts?.[draftKey]
  const focus = (value: DatasetFormDraft) =>
    selectCaseId ? { ...value, selected: value.cases.findIndex((row) => row.value.id === selectCaseId) } : value
  const [state, setState] = useState(() => ({
      owner,
      value: bodyReadable ? focus(savedSession() ?? initial()) : initial(),
      dirty: bodyReadable && (!!savedSession() || !!imported)
    })),
    [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null),
    [ack, setAck] = useState(false),
    [basis, setBasis] = useState('')
  const data = bodyReadable && state.owner === owner ? state.value : initial(),
    dirty = bodyReadable && state.owner === owner && state.dirty
  const live = useRef({ owner, current: true }),
    flight = useRef<Promise<void> | null>(null),
    dataRef = useRef(data)
  dataRef.current = data
  live.current.owner = owner
  const current = () => {
    const snapshot = healthLocation.getSnapshot()
    return (
      live.current.current &&
      live.current.owner === owner &&
      snapshot.vaultId === vaultId &&
      snapshot.authorityGeneration === authorityGeneration &&
      snapshot.session.scope.type === 'current'
    )
  }
  const record = (value: DatasetFormDraft | null) => {
    if (!current()) return
    const previous = healthLocation.getSnapshot().session.manualFormSelectors?.datasetFormDrafts?.[draftKey]
    updateManualFormDraft(
      'datasetFormDrafts',
      draftKey,
      value,
      previous?.kind === 'dataset'
        ? previous
        : {
            kind: 'dataset',
            vaultId,
            target: detail
              ? {
                  type: 'version',
                  datasetId: detail.datasetId,
                  versionId: detail.versionId,
                  contentHash: detail.contentHash,
                  expectedVersion: detail.version
                }
              : { type: 'new', draftKey }
          }
    )
  }
  useEffect(() => {
    const lifetime = live.current
    lifetime.current = true
    const retained = savedSession(),
      value = bodyReadable ? focus(retained ?? initial()) : initial()
    setState({ owner, value, dirty: bodyReadable && (!!retained || !!imported) })
    if (!bodyReadable && retained) record(null)
    if (bodyReadable && imported && !retained) record(value)
    setPending(false)
    setError(null)
    setAck(false)
    setBasis('')
    const unregister = settingsTransition.register('dataset:' + owner, {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => !!savedSession() || !!flight.current,
      needsLeaveDecision: () => !!savedSession() && !savedSession()!.retained,
      flush: async () => {
        await flight.current
        if (current() && savedSession()) record({ ...savedSession()!, retained: true })
      },
      discard: async () => {
        await flight.current
        if (current()) {
          record(null)
          setState({ owner, value: initial(), dirty: false })
        }
      }
    })
    return () => {
      lifetime.current = false
      unregister()
    }
    // A dataset version and the shared authority lifetime own this editor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner])
  const editable = bodyReadable && detail?.state !== 'frozen' && (!detail || detail.version === detail.latestVersion) && !pending
  const update = (patch: Partial<DatasetFormDraft>) => {
    if (!editable || !current()) return
    const value = { ...dataRef.current, ...patch, retained: false }
    setState({ owner, value, dirty: true })
    record(value)
    setAck(false)
    setError(null)
  }
  const selected = data.cases[data.selected]
  const updateCase = (patch: Partial<DatasetCaseDraft>) =>
    update({ cases: data.cases.map((item, index) => (index === data.selected ? { ...item, value: { ...item.value, ...patch } } : item)) })
  const updateJson = (key: 'scope' | 'gold' | 'rubric' | 'pending', value: string) =>
    update({ cases: data.cases.map((item, index) => (index === data.selected ? { ...item, [key]: value } : item)) })
  const build = () =>
    dataRef.current.cases.map((item) =>
      DatasetCaseDraftSchema.parse({
        ...item.value,
        scope: JSON.parse(item.scope),
        expectedEvidence: JSON.parse(item.gold),
        rubric: JSON.parse(item.rubric),
        pendingEvidence: JSON.parse(item.pending)
      })
    )
  const act = (run: () => Promise<{ ok: true; data: DatasetSummary } | { ok: false; error: { code: string } }>) => {
    if (pending || flight.current || !current()) return
    setPending(true)
    setError(null)
    const promise: Promise<void> = Promise.resolve().then(async () => {
      try {
        const response = await run()
        if (!current()) return
        if (!response.ok) throw new Error(response.error.code)
        record(null)
        setState({ owner, value: dataRef.current, dirty: false })
        setAck(false)
        await onSaved(response.data)
      } catch (reason) {
        if (current()) setError(reason instanceof Error ? reason.message : 'INVALID_INPUT')
      } finally {
        if (current()) setPending(false)
        if (flight.current === promise) flight.current = null
      }
    })
    flight.current = promise
  }
  const addCase = () => {
    const value: DatasetCaseDraft = {
      id: uuidv7(),
      question: '',
      scenario: 'general',
      format: 'text',
      scope: null,
      expectedEvidence: [],
      expectedAnswer: '',
      mustPass: true,
      authorRef: null,
      annotationStatus: 'user_draft',
      requiresEvidence: true,
      pendingEvidence: [],
      rubric: { version: '1', criteria: [{ id: uuidv7(), description: text('newRubric'), required: true, weight: 1 }] }
    }
    update({ cases: [...data.cases, formCase(value)], selected: data.cases.length })
  }
  return (
    <Card data-testid="dataset-editor">
      <CardHeader>
        <CardTitle>{text('title')}</CardTitle>
        <CardDescription>{text('help')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {!bodyReadable ? (
          <Alert>
            <AlertDescription>{text('restricted')}</AlertDescription>
          </Alert>
        ) : null}
        {detail && detail.version !== detail.latestVersion ? (
          <Alert>
            <AlertDescription>{text('oldVersion')}</AlertDescription>
          </Alert>
        ) : null}
        {imported ? (
          <Alert>
            <AlertDescription>
              {text('importPending')}
              {imported.issues.length ? ` (${imported.issues.length})` : ''}
            </AlertDescription>
          </Alert>
        ) : null}
        {error ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>
              {text(error === 'DRAFT_CONFLICT' ? 'conflict' : error === 'INVALID_INPUT' ? 'invalid' : 'error')}
            </AlertDescription>
          </Alert>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">{text(detail?.state === 'frozen' ? 'frozen' : 'draft')}</Badge>
          {detail ? (
            <Badge variant="outline">
              {text('version')} {detail.version}
            </Badge>
          ) : null}
          <span role="status">{text(dirty || !detail ? 'unsaved' : 'saved')}</span>
        </div>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={id + '-name'}>{text('name')}</FieldLabel>
            <Input id={id + '-name'} value={data.name} disabled={!editable} onChange={(event) => update({ name: event.target.value })} />
          </Field>
          <Field>
            <FieldLabel htmlFor={id + '-case'}>
              {text('caseCount')} ({detail?.caseCount ?? data.cases.length})
            </FieldLabel>
            <NativeSelect
              id={id + '-case'}
              value={String(data.selected)}
              disabled={!bodyReadable || !data.cases.length || pending}
              onChange={(event) => setState({ owner, value: { ...data, selected: Number(event.target.value) }, dirty })}
            >
              {data.cases.map((item, index) => (
                <NativeSelectOption key={item.value.id} value={String(index)}>
                  {index + 1}. {item.value.question.slice(0, 70) || text('question')}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" disabled={!editable} onClick={addCase}>
              {text('addCase')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!editable || !selected}
              onClick={() =>
                update({ cases: data.cases.filter((_, index) => index !== data.selected), selected: Math.max(0, data.selected - 1) })
              }
            >
              {text('removeCase')}
            </Button>
          </div>
          {selected ? (
            <FieldSet disabled={!editable}>
              <FieldLegend>
                {text('question')} {data.selected + 1}
              </FieldLegend>
              <Field>
                <FieldLabel htmlFor={id + '-question'}>{text('question')}</FieldLabel>
                <Textarea
                  id={id + '-question'}
                  value={selected.value.question}
                  onChange={(event) => updateCase({ question: event.target.value })}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={id + '-previous'}>{text('previous')}</FieldLabel>
                <Textarea
                  id={id + '-previous'}
                  value={selected.value.previousQuestion ?? ''}
                  onChange={(event) => updateCase({ previousQuestion: event.target.value || undefined })}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={id + '-answer'}>{text('answer')}</FieldLabel>
                <Textarea
                  id={id + '-answer'}
                  value={selected.value.expectedAnswer}
                  onChange={(event) => updateCase({ expectedAnswer: event.target.value })}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={id + '-scenario'}>{text('scenario')}</FieldLabel>
                <Input
                  id={id + '-scenario'}
                  value={selected.value.scenario}
                  onChange={(event) => updateCase({ scenario: event.target.value })}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={id + '-format'}>{text('format')}</FieldLabel>
                <Input id={id + '-format'} value={selected.value.format} onChange={(event) => updateCase({ format: event.target.value })} />
              </Field>
              <Field orientation="horizontal">
                <Checkbox
                  id={id + '-must'}
                  checked={selected.value.mustPass}
                  onCheckedChange={(checked) => updateCase({ mustPass: checked === true })}
                />
                <FieldLabel htmlFor={id + '-must'}>{text('mustPass')}</FieldLabel>
              </Field>
              <Field orientation="horizontal">
                <Checkbox
                  id={id + '-evidence'}
                  checked={selected.value.requiresEvidence}
                  onCheckedChange={(checked) => updateCase({ requiresEvidence: checked === true })}
                />
                <FieldLabel htmlFor={id + '-evidence'}>{text('requiresEvidence')}</FieldLabel>
              </Field>
              <details>
                <summary>{text('annotation')}</summary>
                <FieldGroup>
                  <Field>
                    <FieldLabel htmlFor={id + '-scope'}>{text('scope')}</FieldLabel>
                    <Textarea id={id + '-scope'} value={selected.scope} onChange={(event) => updateJson('scope', event.target.value)} />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={id + '-gold'}>{text('gold')}</FieldLabel>
                    <FieldDescription>{text('goldHelp')}</FieldDescription>
                    <Textarea
                      id={id + '-gold'}
                      value={selected.gold}
                      rows={12}
                      onChange={(event) => updateJson('gold', event.target.value)}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={id + '-rubric'}>{text('rubric')}</FieldLabel>
                    <Textarea
                      id={id + '-rubric'}
                      value={selected.rubric}
                      rows={8}
                      onChange={(event) => updateJson('rubric', event.target.value)}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={id + '-pending'}>{text('pending')}</FieldLabel>
                    <FieldDescription>{text('pendingHelp')}</FieldDescription>
                    <Textarea
                      id={id + '-pending'}
                      value={selected.pending}
                      rows={8}
                      onChange={(event) => updateJson('pending', event.target.value)}
                    />
                  </Field>
                </FieldGroup>
              </details>
            </FieldSet>
          ) : (
            <p>{text('noCases')}</p>
          )}
          <FieldSet disabled={!bodyReadable || !detail || detail.state === 'frozen' || dirty || pending}>
            <FieldLegend>{text('confirm')}</FieldLegend>
            <Field orientation="horizontal">
              <Checkbox
                id={id + '-ack'}
                checked={bodyReadable && state.owner === owner && ack}
                onCheckedChange={(checked) => setAck(checked === true)}
              />
              <FieldLabel htmlFor={id + '-ack'}>{text('acknowledgement')}</FieldLabel>
            </Field>
            <Field>
              <FieldLabel htmlFor={id + '-basis'}>{text('basis')}</FieldLabel>
              <FieldDescription>{text('basisHelp')}</FieldDescription>
              <Textarea
                id={id + '-basis'}
                value={bodyReadable && state.owner === owner ? basis : ''}
                onChange={(event) => setBasis(event.target.value)}
              />
            </Field>
          </FieldSet>
          {bodyReadable && detail?.confirmation ? (
            <p>
              {text('confirmed')}: {detail.confirmation.actor} · {new Date(detail.confirmation.confirmedAt).toLocaleString()} ·{' '}
              {detail.confirmation.basis}
            </p>
          ) : null}
        </FieldGroup>
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">
        {pending ? <Spinner /> : null}
        <Button
          data-testid="dataset-save"
          disabled={!editable || (!dirty && !!detail)}
          onClick={() =>
            act(async () => {
              const cases = build()
              const request = healthInputs.saveDataset.parse({
                vaultId,
                name: data.name,
                cases,
                expectedVersion: detail?.version ?? 0,
                ...(detail ? { datasetId: detail.datasetId, baseVersionId: detail.versionId } : {})
              })
              return window.jiwei.knowledgeHealth.saveDataset(request)
            })
          }
        >
          {text('save')}
        </Button>
        <Button
          data-testid="dataset-confirm"
          variant="secondary"
          disabled={!editable || !detail || dirty || !ack || !basis.trim()}
          onClick={() =>
            detail &&
            act(() =>
              window.jiwei.knowledgeHealth.confirmDataset({
                vaultId,
                draftVersionId: detail.versionId,
                contentHash: detail.contentHash,
                confirmed: true,
                basis: basis.trim()
              })
            )
          }
        >
          {text('confirm')}
        </Button>
        <Button
          data-testid="dataset-freeze"
          variant="secondary"
          disabled={!editable || !detail || dirty || detail.annotationProvenance !== 'human_confirmed'}
          onClick={() =>
            detail &&
            act(() =>
              window.jiwei.knowledgeHealth.freezeDataset({ vaultId, draftVersionId: detail.versionId, contentHash: detail.contentHash })
            )
          }
        >
          {text('freeze')}
        </Button>
        <Button
          data-testid="dataset-clone"
          variant="outline"
          disabled={!bodyReadable || !detail || pending || dirty}
          onClick={() =>
            detail &&
            act(() =>
              window.jiwei.knowledgeHealth.cloneDataset({ vaultId, versionId: detail.versionId, expectedVersion: detail.latestVersion })
            )
          }
        >
          {text('clone')}
        </Button>
        <Button variant="ghost" disabled={pending} onClick={onClose}>
          {text('close')}
        </Button>
      </CardFooter>
    </Card>
  )
}
