import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { AnswerFeedback, FeedbackEvaluationDraftView } from '@shared/knowledgeHealth'
import { healthLocation, type FeedbackCaseDraft } from './location'
import { updateManualFormDraft } from './manualFormSession'
import { settingsTransition } from '@/lib/settingsTransition'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Field, FieldLabel, FieldGroup, FieldSet, FieldLegend, FieldDescription } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { useHealthText } from './useHealthText'

export function FeedbackEvaluationDraft({
  vaultId,
  messageId,
  record,
  references,
  disabled,
  writeDisabled = false
}: {
  vaultId: string
  messageId: string
  record: AnswerFeedback
  references: { id: string; number: number; title: string }[]
  disabled: boolean
  writeDisabled?: boolean
}) {
  const text = useHealthText('evidence'),
    id = useId(),
    location = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    authorityGeneration = location.authorityGeneration,
    authority = JSON.stringify([vaultId, messageId, record.feedbackId, authorityGeneration]),
    readable = location.vaultId === vaultId && !disabled && record.state === 'available' && record.persistence === 'local',
    local = readable ? location.session.feedbackCaseDrafts[record.feedbackId] : undefined,
    [open, setOpen] = useState(!!local),
    [loaded, setLoaded] = useState<{ authority: string; view: FeedbackEvaluationDraftView } | null>(null),
    [pending, setPending] = useState(false),
    [loading, setLoading] = useState(false),
    [failed, setFailed] = useState(false),
    flight = useRef<Promise<void> | null>(null),
    live = useRef(true),
    writeBlocked = useRef(writeDisabled),
    readableNow = useRef({ value: readable, generation: 0 }),
    saved = readable && loaded?.authority === authority ? loaded.view : null,
    stored = saved?.state === 'available' ? saved.draft : null,
    draft: FeedbackCaseDraft = local ?? {
      question: stored?.question ?? '',
      expectedAnswer: stored?.expectedAnswer ?? '',
      evidenceRefs: stored?.evidenceRefs ?? (readable ? record.evidenceRefs : []),
      retained: false
    },
    locked =
      !readable ||
      pending ||
      loading ||
      record.persistence !== 'local' ||
      record.state !== 'available' ||
      saved?.state === 'restricted' ||
      saved?.state === 'unavailable'
  writeBlocked.current = writeDisabled
  if (readableNow.current.value !== readable) readableNow.current = { value: readable, generation: readableNow.current.generation + 1 }
  const sameOwner = () => {
    const owner = healthLocation.getSnapshot()
    return owner.vaultId === vaultId && owner.authorityGeneration === authorityGeneration
  }
  const update = (patch: Partial<FeedbackCaseDraft> | null) => {
    const owner = healthLocation.getSnapshot()
    if (!sameOwner()) return
    const value = patch ? { ...draft, ...owner.session.feedbackCaseDrafts[record.feedbackId], ...patch } : null,
      previous = owner.session.manualFormSelectors?.feedbackCaseDrafts?.[record.feedbackId]
    updateManualFormDraft(
      'feedbackCaseDrafts',
      record.feedbackId,
      value,
      previous?.kind === 'feedbackCase'
        ? previous
        : {
            kind: 'feedbackCase',
            vaultId,
            messageId,
            feedbackId: record.feedbackId,
            seed: stored ? { versionId: stored.versionId, contentHash: stored.contentHash } : null
          }
    )
  }
  useEffect(() => {
    live.current = true
    flight.current = null
    setPending(false)
    setLoaded(null)
    setFailed(false)
    const current = () => (sameOwner() ? healthLocation.getSnapshot().session.feedbackCaseDrafts[record.feedbackId] : undefined)
    const unregister = settingsTransition.register(`feedback-evaluation:${vaultId}:${record.feedbackId}`, {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => !!current() || !!flight.current,
      needsLeaveDecision: () => !!current() && !current()!.retained,
      flush: async () => {
        await flight.current
        if (healthLocation.getSnapshot().vaultId === vaultId && current()) update({ retained: true })
      },
      discard: async () => {
        await flight.current
        update(null)
      }
    })
    return () => {
      live.current = false
      unregister()
    }
    // The session owner supplies live draft reads to the Settings save barrier.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultId, messageId, record.feedbackId, authorityGeneration])
  useEffect(() => {
    if (!readable) {
      setLoading(false)
      if (record.state !== 'available' || record.persistence !== 'local') {
        setLoaded(null)
        if (healthLocation.getSnapshot().session.feedbackCaseDrafts[record.feedbackId]) update(null)
      }
      return
    }
    if (!open) return
    let current = true
    const readingGeneration = readableNow.current.generation,
      canPublish = () =>
        current && live.current && sameOwner() && readableNow.current.value && readableNow.current.generation === readingGeneration
    setLoading(true)
    setFailed(false)
    void window.jiwei.knowledgeHealth
      .feedbackEvaluationDraft({ vaultId, messageId, feedbackId: record.feedbackId })
      .then((response) => {
        if (!canPublish()) return
        if (response.ok) setLoaded({ authority, view: response.data })
        else setFailed(true)
      })
      .catch(() => {
        if (canPublish()) setFailed(true)
      })
      .finally(() => {
        if (canPublish()) setLoading(false)
      })
    return () => {
      current = false
    }
    // Authorization epochs invalidate late IPC completions, even if this exact
    // component stays mounted in the same vault while permissions change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, vaultId, messageId, record.feedbackId, authorityGeneration, readable, record.state, record.persistence])
  const submit = () => {
    if (locked || writeBlocked.current || flight.current || !draft.question.trim() || !draft.evidenceRefs.length) return
    setPending(true)
    setFailed(false)
    const request = {
      vaultId,
      messageId,
      feedbackId: record.feedbackId,
      question: draft.question,
      expectedAnswer: draft.expectedAnswer,
      evidenceRefs: [...draft.evidenceRefs]
    }
    const readingGeneration = readableNow.current.generation,
      current = () => live.current && sameOwner() && readableNow.current.value && readableNow.current.generation === readingGeneration
    flight.current = Promise.resolve().then(async () => {
      try {
        if (!current() || writeBlocked.current) return
        const response = await window.jiwei.knowledgeHealth.saveFeedbackEvaluationDraft(request)
        if (!current()) return
        if (!response.ok || response.data.state !== 'available') throw new Error('DRAFT_FAILED')
        setLoaded({ authority, view: response.data })
        update(null)
      } catch {
        if (current()) setFailed(true)
      } finally {
        if (sameOwner()) {
          flight.current = null
          if (live.current) setPending(false)
        }
      }
    })
  }
  return (
    <section className="flex flex-col gap-3" data-testid="feedback-evaluation-section">
      <Button type="button" variant="secondary" disabled={!readable} aria-expanded={open} onClick={() => setOpen(!open)}>
        {text(open ? 'closeCaseDraft' : 'openCaseDraft')}
      </Button>
      {record.persistence === 'memory_only' && <p>{text('casePrivate')}</p>}
      {open && (
        <Card data-testid="feedback-evaluation-editor">
          <CardHeader>
            <CardTitle>{text('caseDraft')}</CardTitle>
            <CardDescription>{text('caseDraftHelp')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {loading && <Spinner />}
            {stored && (
              <p data-testid="feedback-evaluation-saved">
                <Badge variant="secondary">{text('pendingConfirmation')}</Badge> · {text('caseVersion')} {stored.version}
              </p>
            )}
            {(saved?.state === 'restricted' || saved?.state === 'unavailable') && (
              <Alert>
                <AlertDescription>{text('caseUnavailable')}</AlertDescription>
              </Alert>
            )}
            {failed && (
              <Alert variant="destructive">
                <AlertDescription>{text('caseFailed')}</AlertDescription>
              </Alert>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault()
                submit()
              }}
            >
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor={`${id}-question`}>{text('caseQuestion')}</FieldLabel>
                  <Textarea
                    id={`${id}-question`}
                    value={draft.question}
                    maxLength={8000}
                    required
                    disabled={locked}
                    onChange={(event) => update({ question: event.target.value, retained: false })}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-expected`}>{text('caseExpected')}</FieldLabel>
                  <Textarea
                    id={`${id}-expected`}
                    value={draft.expectedAnswer}
                    maxLength={8000}
                    disabled={locked}
                    onChange={(event) => update({ expectedAnswer: event.target.value, retained: false })}
                  />
                  <FieldDescription>{text('caseExpectedHelp')}</FieldDescription>
                </Field>
                <FieldSet>
                  <FieldLegend>{text('caseReferences')}</FieldLegend>
                  <FieldDescription>{text('caseReferencesHelp')}</FieldDescription>
                  <FieldGroup>
                    {references.map((ref) => (
                      <Field key={ref.id} orientation="horizontal">
                        <Checkbox
                          id={`${id}-${ref.id}`}
                          checked={draft.evidenceRefs.includes(ref.id)}
                          disabled={locked || (!draft.evidenceRefs.includes(ref.id) && draft.evidenceRefs.length >= 50)}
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
                    {draft.evidenceRefs
                      .filter((ref) => !references.some((item) => item.id === ref))
                      .map((ref) => (
                        <Field key={ref} orientation="horizontal">
                          <Checkbox
                            id={`${id}-${ref}`}
                            checked
                            disabled={locked}
                            onCheckedChange={() =>
                              update({ retained: false, evidenceRefs: draft.evidenceRefs.filter((value) => value !== ref) })
                            }
                          />
                          <FieldLabel htmlFor={`${id}-${ref}`}>
                            {text('recordedReference')} {ref}
                          </FieldLabel>
                        </Field>
                      ))}
                  </FieldGroup>
                </FieldSet>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={locked || writeDisabled || !draft.question.trim() || !draft.evidenceRefs.length}
                >
                  {pending && <Spinner data-icon="inline-start" />}
                  {text(stored ? 'saveCaseVersion' : 'saveCaseDraft')}
                </Button>
                {local && (
                  <Button type="button" variant="secondary" disabled={pending} onClick={() => update(null)}>
                    {text('discardCaseDraft')}
                  </Button>
                )}
              </FieldGroup>
            </form>
          </CardContent>
        </Card>
      )}
    </section>
  )
}
