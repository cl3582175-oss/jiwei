import { useCallback, useEffect, useRef, useState } from 'react'
import type { RepresentationView, SourceRef, SourceTargetResult, PreviewTextRow } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { SourceLocation } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { SourceViewer } from '../workspace/SourceViewer'
import { sourceKey } from './queries'
import { IndependentMediaReferencePanel } from './IndependentMediaReferencePanel'
import { settingsTransition } from '@/lib/settingsTransition'
import { useHealthText } from './useHealthText'
import { TechnicalDetails } from './TechnicalDetails'

const views = ['original', 'machine', 'corrected', 'chunks'] as const
const release = (previewId: string | null | undefined) => {
  if (previewId) void window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId })
}
/** Owns a temporary, local reading session, never workspace navigation or persistent preferences. */
export function SourceComparison({
  ref: source,
  location,
  conversationId,
  initialView,
  allowIndependentReference = false,
  advanced = false,
  onReturn,
  returnLabel
}: {
  ref: SourceRef
  location?: SourceLocation
  conversationId?: string
  initialView?: RepresentationView['view']
  allowIndependentReference?: boolean
  advanced?: boolean
  onReturn: () => void
  returnLabel?: string
}) {
  const text = useHealthText('sourceComparison', 'readFailed')
  const [mode, setMode] = useState<RepresentationView['view']>(initialView ?? (location ? 'machine' : 'original'))
  const [view, setView] = useState<RepresentationView | null>(null),
    [target, setTarget] = useState<SourceTargetResult | null>(null)
  const [error, setError] = useState<string | null>(null),
    [loading, setLoading] = useState(true),
    [suspended, setSuspended] = useState(true),
    [attempt, setAttempt] = useState(0)
  const [selection, setSelection] = useState('')
  const epoch = useRef(0),
    locationIntent = useRef(0),
    live = useRef<RepresentationView | null>(null),
    root = useRef<HTMLDivElement>(null)
  const key = sourceKey(source)
  const pause = useCallback(() => {
    epoch.current++
    locationIntent.current++
    release(live.current?.previewId)
    live.current = null
    setSuspended(true)
    setTarget(null)
    setSelection('')
  }, [])
  const clear = useCallback(() => {
    pause()
    setView(null)
  }, [pause])
  const locate = useCallback(
    async (input: HealthInput<'resolveLocation'>, viewEpoch: number) => {
      const intent = ++locationIntent.current
      const current = () => viewEpoch === epoch.current && intent === locationIntent.current && live.current?.previewId === input.previewId
      setTarget(null)
      setError(null)
      try {
        const result = await window.jiwei.knowledgeHealth.resolveLocation({ ...input, conversationId })
        if (!current()) return
        if (result.ok) setTarget(result.data)
        else setError(result.error.code)
      } catch {
        if (current()) setError('LOCATION_READ_FAILED')
      }
    },
    [conversationId]
  )
  const fail = useCallback((reason: string) => setError(reason), [])
  useEffect(() => {
    pause()
    setLoading(true)
    setError(null)
    const request = epoch.current
    void window.jiwei.knowledgeHealth
      .loadRepresentation({ ref: source, view: mode, conversationId, ...(location ? { revisionId: location.revisionId } : {}) })
      .then(async (result) => {
        if (request !== epoch.current) {
          if (result.ok) release(result.data.previewId)
          return
        }
        if (!result.ok) {
          setLoading(false)
          setError(result.error.code)
          return
        }
        live.current = result.data
        setView(result.data)
        setSuspended(false)
        setLoading(false)
        if (location && result.data.previewId) {
          await locate(
            {
              ref: source,
              location,
              revisionId: location.revisionId,
              previewId: result.data.previewId
            },
            request
          )
        }
      })
      .catch(() => {
        if (request === epoch.current) {
          setLoading(false)
          setError('READ_FAILED')
        }
      })
    return pause
    // Source identity is canonical; object recreation must not reopen the reader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, mode, attempt, location, conversationId, pause, locate])
  useEffect(() => {
    const invalidate = () => {
      clear()
      setLoading(false)
      setError('READER_INVALIDATED')
    }
    // Main retires preview receipts on background changes. Renew the preview
    // without unmounting the draft owner; the form rechecks its original binding.
    const refresh = () => {
      pause()
      setAttempt((value) => value + 1)
    }
    const changed = ({ id }: { id: string }) => {
      if (id === source.entityId) refresh()
    }
    const off = [
      window.jiweiEvents.on('knowledge:invalidated', invalidate),
      window.jiweiEvents.on('knowledgeHealth:changed', ({ vaultId }) => {
        if (vaultId === source.vaultId) refresh()
      }),
      window.jiweiEvents.on('sources:changed', changed),
      window.jiweiEvents.on('notes:changed', ({ ids }) => {
        if (source.entityType === 'note' && ids.includes(source.entityId)) refresh()
      }),
      window.jiweiEvents.on('segments:changed', ({ sourceId }) => {
        if (source.entityType === 'source' && sourceId === source.entityId) refresh()
      }),
      window.jiweiEvents.on('recording:changed', changed)
    ]
    let checking = false
    const verify = async () => {
      const current = live.current
      if (checking || !current?.previewId) return
      checking = true
      const request = epoch.current
      try {
        const result = await window.jiwei.knowledgeHealth.verifySourcePreview({ previewId: current.previewId })
        if (request === epoch.current && !result.ok) refresh()
      } catch {
        if (request === epoch.current) refresh()
      } finally {
        checking = false
      }
    }
    const timer = setInterval(() => void verify(), 3000)
    window.addEventListener('focus', verify)
    return () => {
      off.forEach((fn) => fn())
      clearInterval(timer)
      window.removeEventListener('focus', verify)
    }
    // Canonical source identity owns event filtering; object recreation is harmless.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clear, pause, key])
  const select = (row: PreviewTextRow) => {
    if (!view?.previewId) return
    const request = epoch.current
    const loc =
      row.location ??
      (view.identity.kind === 'captured_current'
        ? { kind: 'captured_current' as const, captureId: view.identity.captureId, rowId: row.id }
        : null)
    if (!loc) {
      locationIntent.current++
      setTarget(null)
      setError('NO_RELIABLE_LOCATION')
      return
    }
    void locate(
      {
        ref: source,
        location: loc,
        previewId: view.previewId,
        ...(view.revisionId ? { revisionId: view.revisionId } : {})
      },
      request
    )
  }
  const captureSelection = () => {
    const chosen = window.getSelection()
    if (chosen?.anchorNode && root.current?.contains(chosen.anchorNode)) setSelection(chosen.toString().slice(0, 4000))
  }
  const visible = !suspended && view && sourceKey(view.ref) === key && view.view === mode ? view : null
  const original = visible?.reading?.original
  const unavailableOriginal =
    visible?.view === 'original' && source.entityType === 'source' && original?.state === 'unavailable' ? original : null
  const unavailable = visible !== null && (!visible.reading || (unavailableOriginal !== null && visible.reading.rows.length === 0))
  const reasonCode = error ?? (unavailable ? (unavailableOriginal?.reasonCode ?? visible?.reasonCode) : null)
  return (
    <section
      ref={root}
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-4 pb-4"
      data-testid="source-comparison"
      aria-label={text('title')}
      onMouseUp={captureSelection}
      onKeyUp={captureSelection}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void settingsTransition.request('source-comparison:return:' + key, () => {
              clear()
              onReturn()
            })
          }}
        >
          {returnLabel ?? text('backToDetails')}
        </Button>
        <Badge variant="secondary">{text('readOnly')}</Badge>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            locationIntent.current++
            setTarget(null)
            setSelection('')
            setError(null)
          }}
        >
          {text('resetLocation')}
        </Button>
        {loading && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              clear()
              setLoading(false)
              setError('READ_CANCELED')
            }}
          >
            {text('cancelRead')}
          </Button>
        )}
      </div>
      <ToggleGroup
        type="single"
        value={mode}
        onValueChange={(value) => {
          if (value) void settingsTransition.request('source-comparison:view:' + key, () => setMode(value as typeof mode))
        }}
        variant="outline"
        aria-label={text('viewLabel')}
        className="flex shrink-0 flex-wrap justify-start"
      >
        {views.map((value) => (
          <ToggleGroupItem key={value} value={value}>
            {text(`views.${value}`)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {loading && (
        <div role="status" className="flex flex-col gap-2">
          <span>{text('loading')}</span>
          <Skeleton className="h-12 w-full" />
        </div>
      )}
      {(error || unavailable) && (
        <Alert variant={error ? 'destructive' : 'default'}>
          <AlertDescription>
            <p>{reasonCode ? text(`errors.${reasonCode}`) : text('sourceUnavailable')}</p>
            {advanced && reasonCode && <TechnicalDetails>{reasonCode}</TechnicalDetails>}
          </AlertDescription>
          <Button size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
            {text('reload')}
          </Button>
        </Alert>
      )}
      {view && sourceKey(view.ref) === key && view.view === mode && (
        <>
          {!suspended && !unavailable && view.reading && (
            <>
              <h3 className="truncate">{view.reading?.title ?? text('sourceUnavailable')}</h3>
              <p className="text-xs text-muted-foreground">
                {text(`identity.${view.identity.kind}`)}{' '}
                {view.view === 'machine' && view.identity.kind === 'captured_current' && text('extractionUnverified')}
              </p>
              {view.view === 'original' && view.reading.original.state === 'available' && view.reading.rows.length > 0 && (
                <p className="text-xs text-muted-foreground">{text('originalTextView')}</p>
              )}
              {target && (
                <div>
                  <p role="status">
                    {target.target
                      ? text('unitLocation', {
                          status: text(
                            target.status === 'historical' ? 'historical' : target.status === 'captured_current' ? 'snapshot' : 'current'
                          )
                        })
                      : text('locationUnavailable')}
                  </p>
                  {advanced && !target.target && <TechnicalDetails>{target.reasonCode}</TechnicalDetails>}
                </div>
              )}
              {selection && (
                <p role="status" className="text-xs text-muted-foreground">
                  {text('selectedCharacters', { count: selection.length })}
                </p>
              )}
              <SourceViewer key={view.previewId} view={view} target={target} onSelect={(row) => void select(row)} onFailure={fail} />
            </>
          )}
          {allowIndependentReference &&
            source.entityType === 'source' &&
            !location &&
            mode === 'original' &&
            view.state === 'available' &&
            view.reading?.original.state === 'available' &&
            /^audio\/(?:wav|x-wav|wave|vnd\.wave)(?:;|$)/i.test(view.reading.original.mime) &&
            view.identity.kind !== 'unavailable' && (
              <div className="max-h-[50%] shrink-0 overflow-y-auto">
                <IndependentMediaReferencePanel
                  source={source}
                  originalHash={view.identity.snapshotHash}
                  suspended={suspended || !!error}
                  advanced={advanced}
                />
              </div>
            )}
        </>
      )}
    </section>
  )
}
