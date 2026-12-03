import { useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/shadcn-button'
import type { ParsingDraftOwner } from './parsingDraft'
import type { ParsingEditorMessages } from './messages'
import { TechnicalDetails } from './TechnicalDetails'

export function ParsingPreviewActions({
  owner,
  now,
  m,
  advanced = false
}: {
  owner: ParsingDraftOwner
  now: number
  m: ParsingEditorMessages
  advanced?: boolean
}) {
  const state = useSyncExternalStore(owner.subscribe, owner.getSnapshot)
  if (!state.preview) return null
  const stale = state.preview.previewToken === state.stalePreviewToken,
    projectionState = state.preview.projectionChanges.state,
    message =
      stale || state.error === 'STALE_PREVIEW'
        ? m.stalePreview
        : state.error === 'RESTRICTED'
          ? m.confirmRestricted
          : state.error === 'PERMISSION_CHANGED'
            ? m.confirmPermissionsChanged
            : m.confirmFailed
  return (
    <>
      {(stale || state.error) && (
        <div role="alert">
          <p>{message}</p>
          {advanced && state.error && <TechnicalDetails>{state.error}</TechnicalDetails>}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={state.pending} onClick={() => owner.closePreview()}>
          {m.closePreview}
        </Button>
        <Button
          disabled={
            state.pending ||
            stale ||
            state.preview.draftValidity !== 'valid' ||
            !['ready', 'keyword_only', 'pending_cloud'].includes(projectionState) ||
            now >= state.preview.expiresAt ||
            state.preview.impact.overrideConflicts.length > 0
          }
          onClick={() => void owner.confirm().catch(() => {})}
        >
          {m.confirm}
        </Button>
      </div>
    </>
  )
}
