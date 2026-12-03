import { useEffect, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SourceRef } from '@shared/knowledgeHealth'
import type { SourceIR, SourceSpanRef } from '@shared/ragCore'
import { MultimodalKindSchema, MultimodalEditTargetSchema, type MultimodalEditTarget } from '@shared/knowledgeMultimodal'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { healthRequest, sourceKey } from './queries'
import type { ParsingDraftOwner } from './parsingDraft'
import { MultimodalVerifier } from './MultimodalVerifier'
import { MediaAnnotationEditor } from './MediaAnnotationEditor'
import { useHealthText } from './useHealthText'
import { useApp } from '@/store/app'
import { TechnicalDetails } from './TechnicalDetails'

/** One selected source/revision, the actual bounded read API and the already
 * mounted ParsingDraft. No source write or separate saved draft is introduced. */
export function MultimodalWorkspace({
  source,
  revisionId,
  ir,
  owner,
  disabled,
  advanced = false,
  onLocate,
  onEdit
}: {
  source: SourceRef
  revisionId: string
  ir: SourceIR | undefined
  owner: ParsingDraftOwner
  disabled: boolean
  advanced?: boolean
  onLocate?: (span: SourceSpanRef) => void
  onEdit(target: MultimodalEditTarget): void
}) {
  const text = useHealthText('multimodalEditing'),
    state = useSyncExternalStore(owner.subscribe, owner.getSnapshot),
    [opened, setOpened] = useState(false),
    [kind, setKind] = useState<'' | (typeof MultimodalKindSchema.options)[number]>(''),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [epoch, setEpoch] = useState(0),
    [selection, setSelection] = useState<MultimodalEditTarget | null>(null),
    refKey = sourceKey(source),
    input = {
      ref: source,
      revisionId,
      pageSize: 20,
      ...(kind ? { kinds: [kind] } : {}),
      ...(pages.at(-1) ? { cursor: pages.at(-1) } : {})
    },
    query = useQuery({
      queryKey: ['knowledgeHealth', source.vaultId, 'multimodal-verification', refKey, revisionId, input, epoch],
      queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.readMultimodalVerification(input)),
      enabled: opened && !state.invalidated,
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    actual = query.data,
    matching =
      actual &&
      sourceKey(actual.ref) === refKey &&
      actual.revisionId === revisionId &&
      (actual.state !== 'available' || !ir || actual.snapshotHash === ir.snapshotHash),
    view = !state.invalidated && !query.error && matching ? actual : undefined,
    needsProcessingReview =
      view?.state === 'unavailable' ||
      (view?.state === 'available' && !kind && pages.length === 1 && view.records.length === 0 && !view.nextCursor),
    currentRecord = selection && view?.state === 'available' ? view.records.find((record) => record.nodeId === selection.nodeId) : null,
    selected =
      selection && currentRecord?.edit?.operations.includes(selection.operation)
        ? { ...currentRecord.edit, operation: selection.operation }
        : selection &&
            query.isPending &&
            !actual &&
            !query.error &&
            ir &&
            sourceKey(selection.ref) === refKey &&
            selection.revisionId === revisionId &&
            selection.anchor.sourceSnapshotHash === ir.snapshotHash &&
            ir.nodes.some((node) => node.id === selection.nodeId)
          ? // An ordinary query refresh cannot close the user's form. Its
            // original source reader remains current; Main revalidates each
            // typed cue again on save. Fresh denial/error never uses this path.
            selection
          : null,
    editable = !disabled && !state.pending && !state.invalidated && !!ir
  useEffect(() => {
    const changed = window.jiweiEvents.on('knowledgeHealth:changed', () => {
        setPages([undefined])
        setEpoch((value) => value + 1)
      }),
      revoked = window.jiweiEvents.on('knowledge:invalidated', () => {
        setOpened(false)
        setSelection(null)
        setPages([undefined])
        setEpoch((value) => value + 1)
      })
    return () => {
      changed()
      revoked()
    }
  }, [refKey, revisionId])
  const edit = (raw: MultimodalEditTarget) => {
    const parsed = MultimodalEditTargetSchema.safeParse(raw)
    if (!editable || !parsed.success || !ir || view?.state !== 'available') return
    const value = parsed.data,
      record = view.records.find((record) => record.nodeId === value.nodeId)
    if (
      !record?.edit ||
      !record.edit.operations.includes(value.operation) ||
      JSON.stringify({ ...record.edit, operation: value.operation }) !== JSON.stringify(value) ||
      !ir.nodes.some((node) => node.id === value.nodeId) ||
      value.anchor.sourceSnapshotHash !== ir.snapshotHash
    )
      return
    setSelection(value)
    onEdit(value)
  }
  return (
    <Card data-testid="health-multimodal-workspace">
      <CardHeader>
        <CardTitle>{text('title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        <Button
          variant="outline"
          className="self-start"
          data-testid="health-multimodal-open"
          disabled={state.invalidated}
          onClick={() => setOpened((value) => !value)}
        >
          {text(opened ? 'close' : 'open')}
        </Button>
        {state.invalidated && (
          <Alert>
            <AlertDescription>{text('unavailable')}</AlertDescription>
          </Alert>
        )}
        {opened && !state.invalidated && (
          <>
            <Field className="max-w-72">
              <FieldLabel htmlFor={`multimodal-kind-${revisionId}`}>{text('filter')}</FieldLabel>
              <NativeSelect
                id={`multimodal-kind-${revisionId}`}
                data-testid="health-multimodal-kind"
                value={kind}
                onChange={(event) => {
                  const value = event.target.value,
                    parsed = MultimodalKindSchema.safeParse(value)
                  if (!value || parsed.success) {
                    setKind(parsed.success ? parsed.data : '')
                    setPages([undefined])
                    setSelection(null)
                  }
                }}
              >
                <NativeSelectOption value="">{text('all')}</NativeSelectOption>
                {MultimodalKindSchema.options.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {text(kind)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            {query.isFetching && <p role="status">{text('loading')}</p>}
            {(query.error || (actual && !matching)) && (
              <Alert variant="destructive">
                <AlertDescription>
                  <p>{text('readFailed')}</p>
                  {advanced && <TechnicalDetails>{query.error?.message ?? 'STALE_INPUT'}</TechnicalDetails>}
                </AlertDescription>
              </Alert>
            )}
            {view && (
              <MultimodalVerifier
                view={view}
                advanced={advanced}
                onLocate={onLocate}
                onEdit={editable ? edit : undefined}
                onNext={(cursor) => {
                  setPages((value) => [...value, cursor])
                  setSelection(null)
                }}
              />
            )}
            {needsProcessingReview && (
              <Alert>
                <AlertDescription>
                  <p>{text('processingReview')}</p>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      void useApp.getState().openSettings({
                        tab: 'knowledge-health',
                        location: { tab: 'overview', restore: { type: 'source', ref: source } }
                      })
                    }
                  >
                    {text('openProcessingStatus')}
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {selected && editable && (selected.operation === 'media_time' || selected.operation === 'speaker_reference') && (
              <MediaAnnotationEditor
                key={`${selected.nodeId}:${selected.operation}`}
                target={selected}
                owner={owner}
                disabled={!editable}
                advanced={advanced}
              />
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                disabled={pages.length < 2 || query.isFetching}
                onClick={() => {
                  setPages((value) => value.slice(0, -1))
                  setSelection(null)
                }}
              >
                {text('previous')}
              </Button>
              <Button
                variant="outline"
                disabled={query.isFetching}
                onClick={() => {
                  setPages([undefined])
                  setEpoch((value) => value + 1)
                }}
              >
                {text('refresh')}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}
