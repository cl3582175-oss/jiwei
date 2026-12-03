import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { FEEDBACK_TYPES, type AnswerCitationView, type AnswerFeedback } from '@shared/knowledgeHealth'
import { healthLocation, type FeedbackDraft } from './location'
import { updateManualFormDraft } from './manualFormSession'
import { settingsTransition } from '@/lib/settingsTransition'
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldSet, FieldLegend } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { Button } from '@/components/ui/shadcn-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { useHealthText } from './useHealthText'
import { FeedbackEvaluationDraft } from './FeedbackEvaluationDraft'
import { IssueResolutionPanel } from './IssueResolutionPanel'

const initial = (): FeedbackDraft => ({ type: 'citation_error', note: '', evidenceRefs: [], retained: false })
export function FeedbackForm({
  vaultId,
  messageId,
  choices,
  records,
  disabled,
  writeDisabled = false,
  onSaved
}: {
  vaultId: string
  messageId: string
  choices: AnswerCitationView[]
  records: AnswerFeedback[]
  disabled: boolean
  writeDisabled?: boolean
  onSaved: () => void
}) {
  const text = useHealthText('evidence'),
    id = useId(),
    owner = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    authorityGeneration = owner.authorityGeneration,
    readable = owner.vaultId === vaultId && !disabled,
    draft = readable ? (owner.session.feedbackDrafts[messageId] ?? initial()) : initial(),
    [pending, setPending] = useState(false),
    [result, setResult] = useState<'saved' | 'failed' | null>(null),
    inFlight = useRef<Promise<void> | null>(null),
    live = useRef(true),
    writeBlocked = useRef(writeDisabled),
    readableNow = useRef({ value: readable, generation: 0 })
  writeBlocked.current = writeDisabled
  if (readableNow.current.value !== readable) readableNow.current = { value: readable, generation: readableNow.current.generation + 1 }
  const sameOwner = () => {
    const state = healthLocation.getSnapshot()
    return state.vaultId === vaultId && state.authorityGeneration === authorityGeneration
  }
  const update = (patch: Partial<FeedbackDraft> | null) => {
    const state = healthLocation.getSnapshot()
    if (!sameOwner()) return
    const value = patch ? { ...(state.session.feedbackDrafts[messageId] ?? initial()), ...patch } : null
    updateManualFormDraft('feedbackDrafts', messageId, value, { kind: 'feedback', vaultId, messageId })
  }
  useEffect(() => {
    live.current = true
    inFlight.current = null
    setPending(false)
    setResult(null)
    const read = () => (sameOwner() ? healthLocation.getSnapshot().session.feedbackDrafts[messageId] : undefined)
    const unregister = settingsTransition.register(`answer-feedback:${vaultId}:${messageId}`, {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => !!read() || !!inFlight.current,
      needsLeaveDecision: () => !!read() && !read()!.retained,
      flush: async () => {
        await inFlight.current
        if (healthLocation.getSnapshot().vaultId === vaultId && read()) update({ retained: true })
      },
      discard: async () => {
        await inFlight.current
        update(null)
      }
    })
    return () => {
      live.current = false
      unregister()
    }
    // The route owns this controller. Draft reads remain live through the shared session owner.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultId, messageId, authorityGeneration])
  const submit = () => {
    if (!readable || writeBlocked.current || inFlight.current || draft.note.length > 8000 || draft.evidenceRefs.length > 50) return
    setPending(true)
    setResult(null)
    const request = { vaultId, messageId, type: draft.type, note: draft.note, evidenceRefs: [...draft.evidenceRefs] }
    const readingGeneration = readableNow.current.generation,
      current = () => live.current && sameOwner() && readableNow.current.value && readableNow.current.generation === readingGeneration
    const task = Promise.resolve().then(async () => {
      try {
        if (!current() || writeBlocked.current) return
        const response = await window.jiwei.knowledgeHealth.submitFeedback(request)
        if (!current()) return
        if (!response.ok) throw new Error('FEEDBACK_FAILED')
        update(null)
        setResult('saved')
        onSaved()
      } catch {
        if (current()) setResult('failed')
      } finally {
        if (sameOwner()) {
          inFlight.current = null
          if (live.current) setPending(false)
        }
      }
    })
    inFlight.current = task
  }
  const refs = [
    ...new Map(
      choices.flatMap((item) => {
        const binding = item.citation.binding
        if (binding?.state !== 'sent') return []
        const ref = binding.evidenceRef,
          key = ref.type === 'evidence' ? ref.evidenceId : ref.bundleId
        return [[key, { id: key, number: item.citation.n, title: item.citation.title }] as const]
      })
    ).values()
  ]
  return (
    <Card data-testid="health-feedback-form">
      <CardHeader>
        <CardTitle>{text('feedback')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <form
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={`${id}-type`}>{text('type')}</FieldLabel>
              <NativeSelect
                id={`${id}-type`}
                disabled={disabled || pending}
                value={draft.type}
                onChange={(event) => {
                  const type = FEEDBACK_TYPES.find((item) => item === event.target.value)
                  if (type) update({ type, retained: false })
                }}
              >
                {FEEDBACK_TYPES.map((type) => (
                  <NativeSelectOption key={type} value={type}>
                    {text(type)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-note`}>{text('note')}</FieldLabel>
              <Textarea
                id={`${id}-note`}
                value={draft.note}
                maxLength={8000}
                disabled={disabled || pending}
                onChange={(event) => update({ note: event.target.value, retained: false })}
                aria-describedby={`${id}-note-help`}
              />
              <FieldDescription id={`${id}-note-help`}>
                {text('noteHelp')} {draft.note.length} / 8000
              </FieldDescription>
              <FieldDescription>{text('draftHelp')}</FieldDescription>
            </Field>
            {!!refs.length && (
              <FieldSet>
                <FieldLegend>{text('chooseEvidence')}</FieldLegend>
                <FieldGroup>
                  {refs.map((ref) => (
                    <Field key={ref.id} orientation="horizontal">
                      <Checkbox
                        id={`${id}-${ref.id}`}
                        data-testid="feedback-evidence-choice"
                        checked={draft.evidenceRefs.includes(ref.id)}
                        disabled={disabled || pending || (!draft.evidenceRefs.includes(ref.id) && draft.evidenceRefs.length >= 50)}
                        onCheckedChange={(checked) =>
                          update({
                            retained: false,
                            evidenceRefs:
                              checked === true
                                ? [...new Set([...draft.evidenceRefs, ref.id])]
                                : draft.evidenceRefs.filter((value) => value !== ref.id)
                          })
                        }
                      />
                      <FieldLabel htmlFor={`${id}-${ref.id}`}>
                        [{ref.number}] {ref.title}
                      </FieldLabel>
                    </Field>
                  ))}
                </FieldGroup>
              </FieldSet>
            )}
            <Button type="submit" variant="primary" disabled={disabled || pending || writeDisabled} className="self-start">
              {pending && <Spinner data-icon="inline-start" />}
              {text(pending ? 'submitting' : 'submit')}
            </Button>
          </FieldGroup>
        </form>
        {result && (
          <Alert variant={result === 'failed' ? 'destructive' : 'default'}>
            <AlertDescription>{text(result === 'saved' ? 'saved' : 'feedbackFailed')}</AlertDescription>
          </Alert>
        )}
        <FeedbackHistory
          records={records}
          renderActions={(record) => (
            <>
              <FeedbackEvaluationDraft
                vaultId={vaultId}
                messageId={messageId}
                record={record}
                references={refs}
                disabled={disabled}
                writeDisabled={writeDisabled}
              />
              <IssueResolutionPanel
                vaultId={vaultId}
                messageId={messageId}
                record={record}
                disabled={disabled}
                writeDisabled={writeDisabled}
                onSaved={onSaved}
              />
            </>
          )}
        />
      </CardContent>
    </Card>
  )
}

/** Authorized record projection only. A read-only consumer supplies no action
 * renderer, so it never mounts a current-vault draft or write controller. */
export function FeedbackHistory({
  records,
  renderActions
}: {
  records: readonly AnswerFeedback[]
  renderActions?: (record: AnswerFeedback) => ReactNode
}) {
  const text = useHealthText('evidence')
  if (!records.length) return null
  return (
    <section className="flex flex-col gap-3" aria-label={text('feedbackHistory')} data-testid="health-feedback-history">
      <h3 className="font-medium">{text('feedbackHistory')}</h3>
      {records.map((record) => (
        <article key={record.feedbackId} className="flex flex-col gap-1" data-testid="health-feedback-record">
          <p>
            {text(record.type)} · <Badge variant="secondary">{text(record.state)}</Badge> ·{' '}
            <Badge variant="secondary">{text(record.persistence)}</Badge> · {new Date(record.createdAt).toLocaleString()}
          </p>
          <p className="whitespace-pre-wrap break-words">{record.state === 'available' ? record.note : text('unavailable')}</p>
          <details className="break-all text-xs text-muted">
            <summary>{text('details')}</summary>
            {record.feedbackId}
            {record.issueId ? ` · ${record.issueId}` : ''}
          </details>
          {renderActions?.(record)}
        </article>
      ))}
    </section>
  )
}
