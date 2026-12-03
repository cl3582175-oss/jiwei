import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { AnswerFeedback } from '@shared/knowledgeHealth'
import type { IssueResolutionPreview, IssueResolutionView } from '@shared/knowledgeIssueResolution'
import { healthLocation, changeHealthLocation } from './location'
import { settingsTransition } from '@/lib/settingsTransition'
import { useHealthText } from './useHealthText'
import { Field, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import { Button } from '@/components/ui/shadcn-button'
import { Checkbox } from '@/components/ui/checkbox'
import { Alert, AlertDescription } from '@/components/ui/alert'

export function IssueResolutionPanel({
  vaultId,
  messageId,
  record,
  disabled,
  writeDisabled = false,
  onSaved
}: {
  vaultId: string
  messageId: string
  record: AnswerFeedback
  disabled: boolean
  writeDisabled?: boolean
  onSaved(): void
}) {
  const text = useHealthText('issueResolution', 'genericBlocked'),
    id = useId(),
    location = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    authority = location.authorityGeneration,
    key = record.feedbackId,
    readable = !disabled && location.vaultId === vaultId && record.state === 'available' && record.persistence === 'local',
    stored = readable ? location.session.issueResolutionDrafts?.[key] : undefined,
    draft = stored ?? { note: '', originalsCompared: false, newAnswerCompared: false, retained: false },
    [open, setOpen] = useState(!!stored),
    [loaded, setLoaded] = useState<{ owner: string; value: IssueResolutionView } | null>(null),
    [preview, setPreview] = useState<Extract<IssueResolutionPreview, { state: 'ready' }> | null>(null),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false),
    [refresh, setRefresh] = useState(0),
    generation = useRef(0),
    confirmation = useRef<{ token: string; key: string } | null>(null),
    flight = useRef<Promise<void> | null>(null),
    alive = useRef(true),
    writeBlocked = useRef(writeDisabled),
    owner = JSON.stringify([vaultId, messageId, key, authority]),
    view = readable && loaded?.owner === owner ? loaded.value : null
  writeBlocked.current = writeDisabled
  const sameOwner = () => {
    const state = healthLocation.getSnapshot()
    return state.vaultId === vaultId && state.authorityGeneration === authority
  }
  const invalidateRequests = () => {
    generation.current++
  }
  const update = (patch: Partial<typeof draft> | null) => {
    if (!sameOwner()) return
    const state = healthLocation.getSnapshot(),
      values = { ...state.session.issueResolutionDrafts }
    if (patch) values[key] = { ...draft, ...values[key], ...patch, retained: false }
    else delete values[key]
    healthLocation.updateSession({ issueResolutionDrafts: values })
    setPreview(null)
    confirmation.current = null
  }
  const choose = (patch: Partial<typeof draft>) => update({ ...patch, originalsCompared: false, newAnswerCompared: false })
  useEffect(() => {
    alive.current = true
    const unregister = settingsTransition.register(`issue-resolution:${vaultId}:${key}`, {
      kind: 'manual-draft',
      retentionScope: 'session',
      dirty: () => sameOwner() && (!!healthLocation.getSnapshot().session.issueResolutionDrafts?.[key] || !!flight.current),
      needsLeaveDecision: () =>
        sameOwner() &&
        !!healthLocation.getSnapshot().session.issueResolutionDrafts?.[key] &&
        !healthLocation.getSnapshot().session.issueResolutionDrafts[key].retained,
      flush: async () => {
        await flight.current
        if (sameOwner()) {
          const state = healthLocation.getSnapshot(),
            value = state.session.issueResolutionDrafts?.[key]
          if (value)
            healthLocation.updateSession({
              issueResolutionDrafts: { ...state.session.issueResolutionDrafts, [key]: { ...value, retained: true } }
            })
        }
      },
      discard: async () => {
        await flight.current
        update(null)
      }
    })
    return () => {
      alive.current = false
      invalidateRequests()
      unregister()
    }
    // This controller is owned by the actual feedback/vault authority.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner])
  useEffect(() => {
    const request = ++generation.current
    if (!open || !readable) return
    setBusy(true)
    setFailed(false)
    setLoaded(null)
    setPreview(null)
    const state = healthLocation.getSnapshot(),
      comparison = state.session.issueResolutionDrafts?.[key]
    if (comparison && (comparison.originalsCompared || comparison.newAnswerCompared))
      healthLocation.updateSession({
        issueResolutionDrafts: {
          ...state.session.issueResolutionDrafts,
          [key]: { ...comparison, originalsCompared: false, newAnswerCompared: false }
        }
      })
    void window.jiwei.knowledgeHealth
      .readIssueResolution({
        vaultId,
        messageId,
        feedbackId: key,
        evalRunId: draft.evalRunId,
        caseId: draft.caseId,
        verificationRunId: draft.verificationRunId
      })
      .then((response) => {
        if (!alive.current || !sameOwner() || generation.current !== request) return
        if (!response.ok) {
          setFailed(true)
          setLoaded(null)
        } else setLoaded({ owner, value: response.data })
      })
      .catch(() => {
        if (alive.current && sameOwner() && generation.current === request) {
          setFailed(true)
          setLoaded(null)
        }
      })
      .finally(() => {
        if (alive.current && sameOwner() && generation.current === request) setBusy(false)
      })
    return () => {
      invalidateRequests()
    }
    // Note edits do not issue new proof reads or implicitly record comparison.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, readable, owner, draft.evalRunId, draft.caseId, draft.verificationRunId, refresh])
  const act = (confirm: boolean) => {
    if (
      !readable ||
      writeBlocked.current ||
      busy ||
      flight.current ||
      !view ||
      view.state !== 'ready' ||
      !draft.evalRunId ||
      !draft.caseId ||
      !draft.verificationRunId ||
      !draft.originalsCompared ||
      !draft.newAnswerCompared ||
      !draft.note.trim()
    )
      return
    const request = generation.current
    setBusy(true)
    setFailed(false)
    const current = () => alive.current && sameOwner() && generation.current === request
    const task = Promise.resolve().then(async () => {
      try {
        if (!current() || writeBlocked.current) return
        if (confirm && preview) {
          if (confirmation.current?.token !== preview.previewToken)
            confirmation.current = { token: preview.previewToken, key: crypto.randomUUID() }
          const response = await window.jiwei.knowledgeHealth.confirmIssueResolution({
            vaultId,
            previewToken: preview.previewToken,
            idempotencyKey: confirmation.current.key
          })
          if (!current()) return
          if (!response.ok) throw new Error('ISSUE_RESOLUTION_UNAVAILABLE')
          if (response.data.state === 'blocked') {
            setLoaded({ owner, value: { ...view, state: 'blocked', reasonCodes: response.data.reasonCodes } })
            setPreview(null)
          } else {
            update(null)
            setLoaded({ owner, value: { ...view, state: 'resolved', receipt: response.data.receipt } })
            onSaved()
          }
        } else {
          const response = await window.jiwei.knowledgeHealth.previewIssueResolution({
            vaultId,
            messageId,
            feedbackId: key,
            evalRunId: draft.evalRunId!,
            caseId: draft.caseId!,
            verificationRunId: draft.verificationRunId!,
            expectedIssueVersion: view.issue!.version,
            humanReview: { originalsCompared: true, newAnswerCompared: true, note: draft.note }
          })
          if (!current()) return
          if (!response.ok) throw new Error('ISSUE_RESOLUTION_UNAVAILABLE')
          if (response.data.state === 'ready') setPreview(response.data)
          else setLoaded({ owner, value: { ...view, state: 'blocked', reasonCodes: response.data.reasonCodes } })
        }
      } catch {
        if (current()) {
          setFailed(true)
          setLoaded(null)
          setPreview(null)
        }
      } finally {
        flight.current = null
        if (current()) setBusy(false)
      }
    })
    flight.current = task
  }
  if (!record.issueId || record.persistence !== 'local') return null
  return (
    <section className="mt-2 flex flex-col gap-3 rounded border p-3" data-testid="health-issue-resolution">
      <Button type="button" variant="outline" disabled={!readable} aria-expanded={open} onClick={() => setOpen(!open)}>
        {text('title')}
      </Button>
      {open && readable && (
        <>
          <p className="text-xs text-muted-foreground">{text('help')}</p>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setRefresh(refresh + 1)}>
            {text('refresh')}
          </Button>
          {failed && (
            <Alert role="alert">
              <AlertDescription>{text('error')}</AlertDescription>
            </Alert>
          )}
          {view?.original && (
            <div>
              <strong>{text('original')}</strong>
              <p className="whitespace-pre-wrap">{view.original.question}</p>
              {view.original.previousQuestion && (
                <p>
                  {text('previous')}: {view.original.previousQuestion}
                </p>
              )}
            </div>
          )}
          {view?.state === 'resolved' ? (
            <div role="status">
              <strong>{text('resolved')}</strong>
              <p>
                {text('reviewer')}: {view.receipt?.actor} · {view.receipt && new Date(view.receipt.confirmedAt).toLocaleString()}
              </p>
              <p className="whitespace-pre-wrap">{view.receipt?.comparison?.note ?? text('unavailable')}</p>
            </div>
          ) : (
            view && (
              <>
                <Field>
                  <FieldLabel htmlFor={`${id}-evaluation`}>{text('evaluation')}</FieldLabel>
                  <NativeSelect
                    id={`${id}-evaluation`}
                    disabled={busy}
                    value={draft.evalRunId ?? ''}
                    onChange={(e) => choose({ evalRunId: e.target.value || undefined, caseId: undefined, verificationRunId: undefined })}
                  >
                    <NativeSelectOption value="">{text('choose')}</NativeSelectOption>
                    {view.evaluations.map((value) => (
                      <NativeSelectOption key={value.evalRunId} value={value.evalRunId}>
                        {new Date(value.createdAt).toLocaleString()} · {text(value.resultKind)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
                {!!view.cases.length && (
                  <Field>
                    <FieldLabel htmlFor={`${id}-case`}>{text('case')}</FieldLabel>
                    <NativeSelect
                      id={`${id}-case`}
                      disabled={busy}
                      value={draft.caseId ?? ''}
                      onChange={(e) => choose({ caseId: e.target.value || undefined, verificationRunId: undefined })}
                    >
                      <NativeSelectOption value="">{text('choose')}</NativeSelectOption>
                      {view.cases.map((value) => (
                        <NativeSelectOption key={value.caseId} value={value.caseId}>
                          {value.scenario} · {value.format}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </Field>
                )}
                {!!view.verifications.length && (
                  <Field>
                    <FieldLabel htmlFor={`${id}-verification`}>{text('verification')}</FieldLabel>
                    <NativeSelect
                      id={`${id}-verification`}
                      disabled={busy}
                      value={draft.verificationRunId ?? ''}
                      onChange={(e) => choose({ verificationRunId: e.target.value || undefined })}
                    >
                      <NativeSelectOption value="">{text('choose')}</NativeSelectOption>
                      {view.verifications.map((value) => (
                        <NativeSelectOption key={value.runId} value={value.runId}>
                          {new Date(value.createdAt).toLocaleString()}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </Field>
                )}
                {!!view.reasonCodes.length && (
                  <Alert role="status">
                    <AlertDescription>
                      {view.reasonCodes.map((reason) => (
                        <p key={reason}>{text(reason)}</p>
                      ))}
                    </AlertDescription>
                  </Alert>
                )}
                {!!view.gold.length && (
                  <div>
                    <strong>{text('evidence')}</strong>
                    {view.gold.map((atom) => (
                      <div key={atom.id}>
                        <p>{atom.fact}</p>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => void changeHealthLocation({ tab: 'parsing', restore: { type: 'source', ref: atom.rootRef } })}
                        >
                          {text('openOriginal')}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
                {view.newAnswer && (
                  <div>
                    <strong>{text('answer')}</strong>
                    <p className="whitespace-pre-wrap">{view.newAnswer.text}</p>
                  </div>
                )}
                {view.state === 'ready' && (
                  <>
                    <p role="status">{text('ready')}</p>
                    <label className="flex items-start gap-2">
                      <Checkbox
                        disabled={busy}
                        checked={draft.originalsCompared}
                        onCheckedChange={(value) => update({ originalsCompared: value === true })}
                      />
                      {text('originalsCompared')}
                    </label>
                    <label className="flex items-start gap-2">
                      <Checkbox
                        disabled={busy}
                        checked={draft.newAnswerCompared}
                        onCheckedChange={(value) => update({ newAnswerCompared: value === true })}
                      />
                      {text('newAnswerCompared')}
                    </label>
                    <Field>
                      <FieldLabel htmlFor={`${id}-note`}>{text('note')}</FieldLabel>
                      <Textarea
                        id={`${id}-note`}
                        disabled={busy}
                        maxLength={8000}
                        value={draft.note}
                        onChange={(e) => update({ note: e.target.value })}
                      />
                    </Field>
                    <Button
                      type="button"
                      disabled={busy || writeDisabled || !draft.originalsCompared || !draft.newAnswerCompared || !draft.note.trim()}
                      onClick={() => act(false)}
                    >
                      {text('preview')}
                    </Button>
                    {preview && (
                      <div>
                        <p>{text('previewHelp')}</p>
                        <details>
                          <summary>{text('details')}</summary>
                          <pre className="overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify(preview.proof, null, 2)}</pre>
                        </details>
                        <Button type="button" disabled={busy || writeDisabled} onClick={() => act(true)}>
                          {text('confirm')}
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </>
            )
          )}
        </>
      )}
    </section>
  )
}
