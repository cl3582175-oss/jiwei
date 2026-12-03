import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { v7 as uuidv7 } from 'uuid'
import type { SourceRef } from '@shared/knowledgeHealth'
import {
  IndependentMediaReferencePreparationSchema,
  IndependentMediaReferenceSummarySchema,
  IndependentMediaReferenceSchema,
  SaveIndependentMediaReferenceInputSchema,
  type IndependentMediaReference,
  type IndependentMediaReferencePreparation,
  type IndependentMediaReferenceSummary
} from '@shared/knowledgeIndependentMediaReference'
import { Button } from '@/components/ui/shadcn-button'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { settingsTransition } from '@/lib/settingsTransition'
import { healthLocation } from './location'
import { updateManualFormDraft } from './manualFormSession'
import { sourceKey } from './queries'
import { useTranslation } from 'react-i18next'
import { useHealthText } from './useHealthText'
import { TechnicalDetails } from './TechnicalDetails'

/** A separate human declaration beside the original reader. Only the explicit
 * save action can submit it; session retention never creates a reference. */
export function IndependentMediaReferencePanel({
  source,
  originalHash,
  advanced = false,
  suspended = false
}: {
  source: SourceRef
  originalHash: string
  advanced?: boolean
  suspended?: boolean
}) {
  const { i18n } = useTranslation(),
    text = useHealthText('independentMedia', 'readFailed'),
    location = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    authority = location.authorityGeneration,
    key = JSON.stringify([source.vaultId, source.entityType, source.entityId, originalHash]),
    owner = JSON.stringify([key, authority]),
    readable = location.vaultId === source.vaultId && location.session.scope.type === 'current',
    stored = readable ? location.session.independentMediaReferenceDrafts?.[key] : undefined,
    id = useId(),
    [open, setOpen] = useState(!!stored),
    [refresh, setRefresh] = useState(0),
    [loaded, setLoaded] = useState<{ owner: string; value: IndependentMediaReferencePreparation } | null>(null),
    [reference, setReference] = useState<{ owner: string; value: IndependentMediaReference } | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null),
    alive = useRef(true),
    generation = useRef(0),
    flight = useRef<Promise<void> | null>(null),
    preparation = readable && !suspended && loaded?.owner === owner ? loaded.value : null,
    receipt = preparation?.existingReference,
    full = readable && !suspended && reference?.owner === owner ? reference.value : null,
    draft = stored ?? { originalHash, referenceId: '', transcript: '', basis: '', confirmedIndependentListening: false, retained: false }
  const sameOwner = () => {
    const current = healthLocation.getSnapshot()
    return current.vaultId === source.vaultId && current.authorityGeneration === authority && current.session.scope.type === 'current'
  }
  const current = (request: number) => alive.current && sameOwner() && generation.current === request
  const invalidateRequests = () => {
    generation.current++
  }
  const record = (value: typeof stored | null) => {
    if (!sameOwner()) return
    const state = healthLocation.getSnapshot(),
      referenceId = value?.referenceId ?? state.session.independentMediaReferenceDrafts?.[key]?.referenceId ?? uuidv7()
    updateManualFormDraft('independentMediaReferenceDrafts', key, value, {
      kind: 'independentMediaReference',
      vaultId: source.vaultId,
      ref: source,
      originalHash,
      referenceId
    })
  }
  const previousBinding = useRef({ ref: sourceKey(source), originalHash, authority, discard: () => record(null) })
  useEffect(() => {
    const previous = previousBinding.current
    if (previous.ref === sourceKey(source) && previous.authority === authority && previous.originalHash !== originalHash) previous.discard()
    previousBinding.current = { ref: sourceKey(source), originalHash, authority, discard: () => record(null) }
    // A fresh original preview proves a byte change; ordinary navigation retains its own draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner])
  useEffect(() => {
    alive.current = true
    const unregister = settingsTransition.register('independent-media-reference:' + key, {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => sameOwner() && (!!healthLocation.getSnapshot().session.independentMediaReferenceDrafts?.[key] || !!flight.current),
      needsLeaveDecision: () => {
        const value = healthLocation.getSnapshot().session.independentMediaReferenceDrafts?.[key]
        return sameOwner() && !!value && !value.retained
      },
      flush: async () => {
        await flight.current
        const value = healthLocation.getSnapshot().session.independentMediaReferenceDrafts?.[key]
        if (sameOwner() && value) record({ ...value, confirmedIndependentListening: false, retained: true })
      },
      discard: async () => {
        await flight.current
        record(null)
      }
    })
    const revalidate = () => {
        invalidateRequests()
        const value = healthLocation.getSnapshot().session.independentMediaReferenceDrafts?.[key]
        if (value) record({ ...value, confirmedIndependentListening: false })
        setLoaded(null)
        setReference(null)
        setBusy(true)
        setError(null)
        setRefresh((value) => value + 1)
      },
      changed = ({ id }: { id: string }) => {
        if (id === source.entityId) revalidate()
      },
      invalidate = () => {
        invalidateRequests()
        record(null)
        setLoaded(null)
        setReference(null)
        setOpen(false)
        setBusy(false)
        setError('STALE_INPUT')
      },
      off = [
        window.jiweiEvents.on('knowledge:invalidated', invalidate),
        window.jiweiEvents.on('knowledgeHealth:changed', ({ vaultId }) => {
          if (vaultId === source.vaultId) revalidate()
        }),
        window.jiweiEvents.on('sources:changed', changed),
        window.jiweiEvents.on('recording:changed', changed)
      ]
    return () => {
      alive.current = false
      invalidateRequests()
      unregister()
      off.forEach((stop) => stop())
    }
    // The actual source, original bytes and vault authority own the form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner])
  useEffect(() => {
    const request = ++generation.current
    setLoaded(null)
    setReference(null)
    setError(null)
    if (!open || !readable) {
      setBusy(false)
      return
    }
    setBusy(true)
    void window.jiwei.knowledgeHealth
      .prepareIndependentMediaReference({ ref: source })
      .then((response) => {
        if (!current(request)) return
        if (!response.ok) throw new Error(response.error.code)
        const value = IndependentMediaReferencePreparationSchema.parse(response.data)
        if (sourceKey(value.ref) !== sourceKey(source) || value.originalHash !== originalHash) throw new Error('STALE_INPUT')
        const retained = healthLocation.getSnapshot().session.independentMediaReferenceDrafts?.[key]
        if (retained) record({ ...retained, confirmedIndependentListening: false })
        setLoaded({ owner, value })
      })
      .catch((cause) => {
        if (current(request)) {
          const code = cause instanceof Error ? cause.message : 'INTERNAL'
          if (['RESTRICTED', 'STALE_INPUT', 'WRONG_VAULT', 'NOT_FOUND'].includes(code)) record(null)
          setError(code)
        }
      })
      .finally(() => {
        if (current(request)) setBusy(false)
      })
    return () => {
      invalidateRequests()
    }
    // Editing the independent text never refreshes metadata or imports ASR.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, open, readable, refresh, suspended])
  const editable = !!preparation && !receipt && !busy && !draft.pendingSubmission
  const update = (patch: Partial<typeof draft>) => {
    if (!preparation || receipt || busy || !sameOwner()) return
    if (draft.pendingSubmission && (patch.transcript !== undefined || patch.basis !== undefined)) return
    const value = healthLocation.getSnapshot().session.independentMediaReferenceDrafts?.[key] ?? draft
    record({ ...value, ...patch, referenceId: value.referenceId || uuidv7(), retained: false })
    setError(null)
  }
  const read = async (summary: IndependentMediaReferenceSummary, request: number) => {
    const response = await window.jiwei.knowledgeHealth.readIndependentMediaReference({ ref: source, referenceId: summary.referenceId })
    if (!current(request)) return
    if (!response.ok) throw new Error(response.error.code)
    const value = IndependentMediaReferenceSchema.parse(response.data)
    if (
      sourceKey(value.ref) !== sourceKey(source) ||
      value.originalHash !== originalHash ||
      value.referenceId !== summary.referenceId ||
      value.referenceHash !== summary.referenceHash
    )
      throw new Error('STALE_INPUT')
    const retained = healthLocation.getSnapshot().session.independentMediaReferenceDrafts?.[key]
    if (
      retained?.referenceId === value.referenceId &&
      retained.transcript === value.transcript &&
      retained.basis === value.humanOrigin.basis
    )
      record(null)
    setReference({ owner, value })
  }
  const act = (save: boolean) => {
    if (!sameOwner() || !preparation || busy || flight.current || (save ? !!receipt || !draft.confirmedIndependentListening : !receipt))
      return
    const request = generation.current,
      task = Promise.resolve().then(async () => {
        try {
          if (!current(request)) return
          if (save) {
            const input =
              draft.pendingSubmission ??
              SaveIndependentMediaReferenceInputSchema.parse({
                ref: source,
                referenceId: draft.referenceId,
                originalHash: preparation.originalHash,
                range: preparation.range,
                coverage: preparation.coverage,
                transcript: draft.transcript,
                basis: draft.basis,
                confirmedIndependentListening: draft.confirmedIndependentListening
              })
            record({ ...draft, pendingSubmission: input })
            const response = await window.jiwei.knowledgeHealth.saveIndependentMediaReference(input)
            if (!current(request)) return
            if (!response.ok) throw new Error(response.error.code)
            const value = IndependentMediaReferenceSummarySchema.parse(response.data)
            if (
              sourceKey(value.ref) !== sourceKey(source) ||
              value.originalHash !== originalHash ||
              value.referenceId !== input.referenceId
            )
              throw new Error('STALE_INPUT')
            record(null)
            setLoaded({ owner, value: { ...preparation, existingReference: value } })
            await read(value, request)
          } else await read(receipt!, request)
        } catch (cause) {
          if (current(request)) {
            const code = cause instanceof Error ? cause.message : 'INTERNAL'
            setReference(null)
            if (!save || ['RESTRICTED', 'STALE_INPUT', 'WRONG_VAULT', 'NOT_FOUND'].includes(code)) {
              setLoaded(null)
              record(null)
            }
            setError(code)
          }
        } finally {
          if (flight.current === task) flight.current = null
          if (current(request)) setBusy(false)
        }
      })
    flight.current = task
    setBusy(true)
    setReference(null)
    setError(null)
  }
  return (
    <section className="flex shrink-0 flex-col gap-3 rounded border p-3" aria-label={text('title')}>
      <Button
        type="button"
        variant="outline"
        data-testid="health-independent-media-open"
        aria-expanded={open}
        disabled={!readable || suspended || busy}
        onClick={() => {
          void settingsTransition.request('independent-media-reference:toggle:' + key, () => setOpen(!open))
        }}
      >
        {text('title')}
      </Button>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{text(`errors.${error}`)}</p>
            {advanced && <TechnicalDetails>{error}</TechnicalDetails>}
          </AlertDescription>
        </Alert>
      )}
      {open && readable && !suspended && (
        <>
          <p className="text-xs text-muted-foreground">{text('instructions')}</p>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setRefresh((value) => value + 1)}>
            {text('reviewBinding')}
          </Button>
          {busy && <p role="status">{text('checking')}</p>}
          {preparation && <p>{text('fullRange', { start: preparation.range.startMs, end: preparation.range.endMs })}</p>}
          {receipt ? (
            <div data-testid="health-independent-media-receipt" className="flex flex-col gap-2">
              <p>
                {text('saved')} · {new Date(receipt.humanOrigin.confirmedAt).toLocaleString(i18n.language)}
              </p>
              {advanced && (
                <TechnicalDetails>
                  <p>
                    {text('author')}: {receipt.humanOrigin.authorRef}
                  </p>
                  <p>
                    {text('audioHash')}: {receipt.originalHash}
                  </p>
                  <p>
                    {text('referenceId')}: {receipt.referenceId}
                  </p>
                </TechnicalDetails>
              )}
              <Button
                type="button"
                variant="secondary"
                data-testid="health-independent-media-read"
                disabled={busy}
                onClick={() => act(false)}
              >
                {text('readSaved')}
              </Button>
            </div>
          ) : preparation ? (
            <>
              {draft.retained && (
                <p role="status" data-testid="health-independent-media-draft-status">
                  {text('retainedDraft')}
                </p>
              )}
              <Field>
                <FieldLabel htmlFor={id + '-transcript'}>{text('transcript')}</FieldLabel>
                <Textarea
                  id={id + '-transcript'}
                  data-testid="health-independent-media-transcript"
                  value={draft.transcript}
                  maxLength={1000000}
                  disabled={!editable}
                  onInput={(event) => update({ transcript: event.currentTarget.value, confirmedIndependentListening: false })}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={id + '-basis'}>{text('reviewBasis')}</FieldLabel>
                <Textarea
                  id={id + '-basis'}
                  data-testid="health-independent-media-basis"
                  value={draft.basis}
                  maxLength={8000}
                  disabled={!editable}
                  onInput={(event) => update({ basis: event.currentTarget.value, confirmedIndependentListening: false })}
                />
                <FieldDescription>{text('basisHelp')}</FieldDescription>
              </Field>
              <Field orientation="horizontal">
                <Checkbox
                  id={id + '-confirmed'}
                  data-testid="health-independent-media-confirmed"
                  checked={draft.confirmedIndependentListening}
                  disabled={!preparation || !!receipt || busy}
                  onCheckedChange={(value) => update({ confirmedIndependentListening: value === true })}
                />
                <FieldLabel htmlFor={id + '-confirmed'}>{text('confirmListening')}</FieldLabel>
              </Field>
              {draft.pendingSubmission && <p role="status">{text('pendingSubmission')}</p>}
              <Button
                type="button"
                data-testid="health-independent-media-save"
                disabled={busy || !draft.transcript.trim() || !draft.basis.trim() || !draft.confirmedIndependentListening}
                onClick={() => act(true)}
              >
                {text('save')}
              </Button>
            </>
          ) : null}
          {receipt && stored && (
            <details data-testid="health-independent-media-pending-draft">
              <summary>{text('pendingDraft')}</summary>
              <p className="whitespace-pre-wrap">{stored.transcript}</p>
              <p className="whitespace-pre-wrap">
                {text('draftBasis')}: {stored.basis}
              </p>
            </details>
          )}
          {full && (
            <div data-testid="health-independent-media-reference" className="whitespace-pre-wrap">
              <p>{full.transcript}</p>
              <p>
                {text('humanBasis')}: {full.humanOrigin.basis}
              </p>
            </div>
          )}
        </>
      )}
    </section>
  )
}
