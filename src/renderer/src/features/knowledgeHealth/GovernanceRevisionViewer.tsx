import { useEffect, useRef, useState } from 'react'
import type { RepresentationView, SourceRef, SourceTargetResult } from '@shared/knowledgeHealth'
import type { SourceSpanRef } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { SourceViewer } from '../workspace/SourceViewer'
import { healthLocation } from './location'
import { useGovernanceRevisions } from './governanceRevisions'
import { useHealthText } from './useHealthText'
import { sourceKey } from './queries'
import { TechnicalDetails } from './TechnicalDetails'

export function GovernanceRevisionViewer({
  source,
  revisionId,
  span,
  advanced = false,
  onClose
}: {
  source: SourceRef
  revisionId: string
  span?: SourceSpanRef
  advanced?: boolean
  onClose: () => void
}) {
  const text = useHealthText('governance'),
    reader = useGovernanceRevisions(source, [revisionId]),
    view = reader.views[0]
  const [target, setTarget] = useState<{ previewId: string; value: SourceTargetResult } | null>(null),
    [error, setError] = useState<string | null>(null),
    intent = useRef(0),
    live = useRef<RepresentationView | undefined>(view)
  live.current = view
  useEffect(
    () => () => {
      intent.current++
      live.current = undefined
    },
    []
  )
  const locate = async (location: SourceSpanRef['location']) => {
    if (!view?.previewId) return
    const captured = healthLocation.getSnapshot(),
      selected = ++intent.current,
      previewId = view.previewId
    const current = () => {
      const snapshot = healthLocation.getSnapshot()
      return (
        selected === intent.current &&
        live.current?.previewId === previewId &&
        snapshot.vaultId === captured.vaultId &&
        snapshot.authorityGeneration === captured.authorityGeneration &&
        JSON.stringify(snapshot.session.scope) === JSON.stringify(captured.session.scope)
      )
    }
    setTarget(null)
    setError(null)
    try {
      const result = await window.jiwei.knowledgeHealth.resolveLocation({ ref: source, revisionId, location, previewId })
      if (!current()) return
      if (result.ok) setTarget({ previewId, value: result.data })
      else setError(result.error.code)
    } catch {
      if (current()) setError('INTERNAL')
    }
  }
  const validSpan =
    !!span &&
    !!view &&
    view.identity.kind === 'immutable_revision' &&
    span.rootRef.entityType !== 'web' &&
    sourceKey(span.rootRef) === sourceKey(source) &&
    span.revisionId === revisionId &&
    span.sourceSnapshotHash === view.identity.snapshotHash
  const failure = reader.error ?? (view ? (error ?? (!view.reading ? view.reasonCode : null)) : null)
  return (
    <section className="flex min-h-[24rem] min-w-0 flex-col gap-3" data-testid="governance-revision-viewer">
      <Button variant="secondary" className="self-start" onClick={onClose}>
        {text('returnGovernance')}
      </Button>
      <h4 className="break-words font-medium">{view?.reading?.title || text('revision')}</h4>
      {advanced && view && (
        <TechnicalDetails>
          <p>{revisionId}</p>
          {validSpan && <p>{span.unitId}</p>}
        </TechnicalDetails>
      )}
      {reader.loading && <Spinner aria-label={text('loading')} />}
      {(failure || (view && !view.reading)) && (
        <Alert variant="destructive">
          <AlertDescription>{text('historicalBodyUnavailable')}</AlertDescription>
          {advanced && failure && <TechnicalDetails>{failure}</TechnicalDetails>}
        </Alert>
      )}
      {view?.reading && (
        <>
          {span && (
            <Button
              variant="outline"
              className="self-start"
              disabled={!validSpan}
              data-testid="governance-locate-unit"
              onClick={() => void locate(span.location)}
            >
              {text('locateRecordedUnit')}
            </Button>
          )}
          <SourceViewer
            key={view.previewId}
            view={view}
            target={target?.previewId === view.previewId ? target.value : null}
            onFailure={setError}
            onSelect={(row) => {
              if (row.location) void locate(row.location)
            }}
          />
        </>
      )}
    </section>
  )
}
