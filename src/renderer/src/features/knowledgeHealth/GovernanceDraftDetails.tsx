import { useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import type { DraftView } from '@shared/knowledgeHealth'
import type { GovernanceTarget } from '@shared/knowledgeGovernance'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { healthLocation } from './location'
import { sourceKey } from './queries'
import { useHealthText } from './useHealthText'
import type { ParsingEditorMessages } from './messages'
import { PatchValue, readableSpanPosition, spanPosition } from './DraftPatchValue'
import { TechnicalDetails } from './TechnicalDetails'

type Target = Extract<GovernanceTarget, { type: 'draft' }>
/** loadDraft owns authorization and exact draft selection. A current saved
 * draft is never presented as a historical edit snapshot or a published view. */
export function GovernanceDraftDetails({
  target,
  advanced = false,
  onOpen,
  onClose
}: {
  target: Target
  advanced?: boolean
  onOpen: (target: GovernanceTarget) => void
  onClose: () => void
}) {
  const text = useHealthText('governance'),
    { t } = useTranslation(),
    m = t('knowledgeHealth.parsingEditor', { returnObjects: true }) as ParsingEditorMessages,
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    owner = JSON.stringify([health.vaultId, health.authorityGeneration, health.session.scope]),
    [attempt, setAttempt] = useState(0),
    key = JSON.stringify([owner, target, attempt])
  const [state, setState] = useState<{ key: string; draft: DraftView | null; loading: boolean; error: string | null }>({
    key,
    draft: null,
    loading: true,
    error: null
  })
  useEffect(() => {
    let active = true,
      sequence = 0
    const current = () => {
      const snapshot = healthLocation.getSnapshot()
      return active && JSON.stringify([snapshot.vaultId, snapshot.authorityGeneration, snapshot.session.scope]) === owner
    }
    const clear = () => {
      sequence++
      setState({ key, draft: null, loading: false, error: 'STALE_INPUT' })
    }
    const read = async () => {
      const selected = ++sequence,
        snapshot = healthLocation.getSnapshot()
      if (!current()) return
      setState({ key, draft: null, loading: true, error: null })
      const scope = snapshot.session.scope
      if (
        target.ref.vaultId !== snapshot.vaultId ||
        !(scope.type === 'current' || (scope.type === 'vault' && scope.vaultId === snapshot.vaultId))
      ) {
        setState({ key, draft: null, loading: false, error: 'WRONG_VAULT' })
        return
      }
      try {
        const result = await window.jiwei.knowledgeHealth.loadDraft({
          ref: target.ref,
          baseRevisionId: target.revisionId,
          draftId: target.draftId
        })
        if (!current() || selected !== sequence) return
        if (!result.ok) {
          setState({ key, draft: null, loading: false, error: result.error.code })
          return
        }
        const draft = result.data
        if (
          !draft ||
          draft.draftId !== target.draftId ||
          draft.baseRevisionId !== target.revisionId ||
          sourceKey(draft.ref) !== sourceKey(target.ref)
        ) {
          setState({ key, draft: null, loading: false, error: draft ? 'STALE_INPUT' : 'NOT_FOUND' })
          return
        }
        setState({ key, draft, loading: false, error: null })
      } catch {
        if (current() && selected === sequence) setState({ key, draft: null, loading: false, error: 'INTERNAL' })
      }
    }
    const off = (
      [
        'knowledge:invalidated',
        'knowledgeHealth:changed',
        'sources:changed',
        'notes:changed',
        'segments:changed',
        'recording:changed'
      ] as const
    ).map((event) => window.jiweiEvents.on(event, clear))
    const focus = () => void read()
    window.addEventListener('focus', focus)
    void read()
    return () => {
      active = false
      sequence++
      off.forEach((stop) => stop())
      window.removeEventListener('focus', focus)
    }
    // Exact target identities and authority generation own every returned body.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const view = state.key === key ? state : { key, draft: null, loading: true, error: null },
    draft = view.draft
  const navigate = (destination: GovernanceTarget) => {
    const snapshot = healthLocation.getSnapshot()
    if (draft && JSON.stringify([snapshot.vaultId, snapshot.authorityGeneration, snapshot.session.scope]) === owner) onOpen(destination)
  }
  return (
    <Card data-testid="governance-draft-details">
      <CardHeader>
        <CardTitle>{text('savedDraft')}</CardTitle>
        <CardDescription>{text('draftCurrentHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={onClose}>
            {text('close')}
          </Button>
          <Button variant="outline" data-testid="governance-draft-refresh" onClick={() => setAttempt((value) => value + 1)}>
            {text('refresh')}
          </Button>
        </div>
        {view.loading && <Spinner aria-label={text('loading')} />}
        {view.error && (
          <Alert variant="destructive">
            <AlertDescription>
              {text(view.error === 'RESTRICTED' || view.error === 'PERMISSION_CHANGED' ? 'restricted' : 'recordReadFailed')}
            </AlertDescription>
            {advanced && <TechnicalDetails>{view.error}</TechnicalDetails>}
          </Alert>
        )}
        {draft && (
          <>
            <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
              <dt>{text('savedSequence')}</dt>
              <dd data-testid="governance-draft-sequence">{draft.editSequence}</dd>
              <dt>{text('state')}</dt>
              <dd>
                <Badge variant="secondary">{t(`knowledgeHealth.parsing.${draft.validity}`)}</Badge>
              </dd>
            </dl>
            {advanced && (
              <TechnicalDetails>
                <p>
                  {text('draft')} · {draft.draftId}
                </p>
                <p>
                  {text('revision')} · {draft.baseRevisionId}
                </p>
              </TechnicalDetails>
            )}
            <Button
              className="self-start"
              variant="outline"
              onClick={() => navigate({ type: 'revision', ref: target.ref, revisionId: target.revisionId })}
            >
              {text('baseRevision')}
            </Button>
            {draft.rebase && (
              <>
                <p role="status">
                  {text('rebase')} · {t(`knowledgeHealth.parsing.${draft.rebase.state}`)}
                </p>
                {advanced && (
                  <TechnicalDetails>
                    {draft.rebase.version} / {draft.rebase.currentVersion} · {draft.rebase.reasonCode}
                  </TechnicalDetails>
                )}
              </>
            )}
            {!!draft.conflicts.length && (
              <Alert>
                <AlertDescription>{text('draftConflicts')}</AlertDescription>
                {advanced && (
                  <TechnicalDetails>
                    <ul>
                      {draft.conflicts.map((conflict, index) => (
                        <li key={`${conflict.constraintId}:${index}`}>
                          {conflict.constraintId} · {conflict.reasonCode ?? text('unknown')}
                        </li>
                      ))}
                    </ul>
                  </TechnicalDetails>
                )}
              </Alert>
            )}
            <section aria-label={text('savedPatches')} className="flex flex-col gap-2">
              <h4 className="font-medium">{text('savedPatches')}</h4>
              {draft.patches.length ? (
                draft.patches.map((patch) => (
                  <details key={patch.operationId} data-testid="governance-draft-patch" className="rounded-md border p-3">
                    <summary className="cursor-pointer">{t(`knowledgeHealth.parsing.${patch.type}`)}</summary>
                    <div className="mt-3 flex min-w-0 flex-col items-start gap-2">
                      <PatchValue patch={patch} m={m} advanced={false} />
                      {'reason' in patch && <p className="whitespace-pre-wrap break-words">{patch.reason}</p>}
                      <Button
                        variant="link"
                        size="sm"
                        className="h-auto whitespace-normal break-all"
                        data-testid="governance-draft-anchor"
                        onClick={() => navigate({ type: 'unit', span: patch.anchor })}
                      >
                        {readableSpanPosition(patch.anchor) || text('locateRecordedUnit')}
                      </Button>
                      {advanced && <TechnicalDetails>{spanPosition(patch.anchor)}</TechnicalDetails>}
                    </div>
                  </details>
                ))
              ) : (
                <p role="status">{text('noSavedPatches')}</p>
              )}
            </section>
            <section aria-label={text('savedConstraints')}>
              <h4 className="font-medium">{text('savedConstraints')}</h4>
              <p className="text-sm text-muted">{text('constraintPatchMappingUnavailable')}</p>
              <p>{text('savedConstraintCount', { number: draft.constraintIds.length })}</p>
              {advanced && draft.constraintIds.length > 0 && (
                <TechnicalDetails>
                  <ul>
                    {draft.constraintIds.map((constraintId) => (
                      <li key={constraintId} data-testid="governance-draft-constraint">
                        {constraintId}
                      </li>
                    ))}
                  </ul>
                </TechnicalDetails>
              )}
            </section>
          </>
        )}
      </CardContent>
    </Card>
  )
}
