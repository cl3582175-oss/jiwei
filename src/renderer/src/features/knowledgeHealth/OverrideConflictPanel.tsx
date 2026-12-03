import { useState } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { DraftInfo, OverrideConflict, SourceRef, UnitMap, HealthPatch } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { SourceSpanRef } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { parsingQuery, useParsingAction } from './parsingQueries'
import { healthRequest } from './queries'
import { OverrideAnchorComparison } from './OverrideAnchorComparison'
import {
  overridePositionLabel,
  overrideTargetLabel,
  type OverridePositionLabels,
  type OverrideTargetChoice as Choice
} from './overrideTargetLabels'

type Selection = { index: number; start: number; end: number }
function manualValue(patch: HealthPatch): string | null {
  switch (patch.type) {
    case 'text_correct':
      return patch.replacementText
    case 'ocr_region':
      return `human · page ${patch.frame.page} · ${JSON.stringify(patch.beforeRects)} → ${JSON.stringify(patch.rects)}`
    case 'aux_edit':
      return `${patch.field}: ${patch.value}`
    case 'table_correct':
      return `${patch.field}: ${JSON.stringify(patch.machineValue)} → ${JSON.stringify(patch.humanValue)}`
    case 'relation_edit':
      return `${patch.edit.action} · ${patch.edit.relationType} · ${patch.edit.basis ?? ''}`
    default:
      return null
  }
}
async function selectedAnchor(choice: Choice, selection: Selection): Promise<SourceSpanRef> {
  if (!choice.span.textRange || choice.text === null) return choice.span
  const chars = [...choice.text]
  if (
    !Number.isSafeInteger(selection.start) ||
    !Number.isSafeInteger(selection.end) ||
    selection.start < 0 ||
    selection.end <= selection.start ||
    selection.end > chars.length
  )
    throw new Error('INVALID_INPUT')
  const bytes = new TextEncoder().encode(chars.slice(selection.start, selection.end).join('')),
    digest = await crypto.subtle.digest('SHA-256', bytes),
    rangeHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return {
    ...choice.span,
    textRange: {
      start: choice.span.textRange.start + selection.start,
      end: choice.span.textRange.start + selection.end,
      rangeHash
    }
  }
}

function ConflictRow({
  conflict,
  choices,
  busy,
  decide
}: {
  conflict: OverrideConflict
  choices: Choice[]
  busy: boolean
  decide: (decision: 'retain' | 'remap' | 'discard', reason: string, anchors?: SourceSpanRef[]) => Promise<void>
}) {
  const { t } = useTranslation(),
    text = (key: string) => t(`knowledgeHealth.parsing.${key}`)
  const [reason, setReason] = useState(''),
    [selections, setSelections] = useState<Record<number, Selection>>({}),
    [localError, setLocalError] = useState<string | null>(null),
    [preparing, setPreparing] = useState(false)
  const slots = conflict.remapAnchors ?? conflict.originalAnchors,
    disabled = busy || preparing || !reason.trim()
  const positionLabels: OverridePositionLabels = {
    range: (start, end) => t('knowledgeHealth.parsing.canonicalCharacters', { start, end }),
    unavailable: text('unavailablePosition')
  }
  const remap = async () => {
    setPreparing(true)
    setLocalError(null)
    try {
      const anchors = await Promise.all(
        slots.map((_slot, index) => {
          const selection = selections[index],
            choice = selection && choices[selection.index]
          if (!selection || !choice) throw new Error('INVALID_INPUT')
          return selectedAnchor(choice, selection)
        })
      )
      await decide('remap', reason.trim(), anchors)
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'INVALID_INPUT')
    } finally {
      setPreparing(false)
    }
  }
  return (
    <article data-testid="override-conflict-row" className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{text(conflict.state)}</Badge>
        <span>{conflict.reasonCode}</span>
      </div>
      {conflict.originalPatch && (
        <>
          <p>{text(conflict.originalPatch.type)}</p>
          {manualValue(conflict.originalPatch) !== null && (
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{manualValue(conflict.originalPatch)}</pre>
          )}
        </>
      )}
      {conflict.originalTexts?.map(
        (item, index) =>
          item.text !== null && (
            <blockquote key={index} className="max-h-48 overflow-auto whitespace-pre-wrap break-words">
              {item.text}
            </blockquote>
          )
      )}
      <details>
        <summary>{text('originalPositions')}</summary>
        <ol>
          {conflict.originalAnchors.map((span, index) => (
            <li key={index} className="break-all">
              {overridePositionLabel(span, positionLabels)}
            </li>
          ))}
        </ol>
      </details>
      <details>
        <summary>{text('remapPositions')}</summary>
        <FieldGroup>
          {slots.map((_slot, index) => {
            const selection = selections[index],
              choice = selection && choices[selection.index]
            return (
              <Field key={index}>
                <FieldLabel htmlFor={`${conflict.constraintId}-target-${index}`}>
                  {text('targetPosition')} {index + 1}
                </FieldLabel>
                <NativeSelect
                  id={`${conflict.constraintId}-target-${index}`}
                  aria-describedby={`${conflict.constraintId}-comparison-${index}`}
                  value={selection?.index ?? ''}
                  disabled={busy || preparing}
                  onChange={(event) => {
                    const next = choices[Number(event.target.value)]
                    setSelections((current) => ({
                      ...current,
                      [index]: { index: Number(event.target.value), start: 0, end: next.text === null ? 0 : [...next.text].length }
                    }))
                  }}
                >
                  <NativeSelectOption value="" disabled>
                    {text('selectPosition')}
                  </NativeSelectOption>
                  {choices.map((option, i) => (
                    <NativeSelectOption key={i} value={i}>
                      {overrideTargetLabel(option, positionLabels)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {choice?.text !== null && choice?.span.textRange && (
                  <div className="flex gap-2">
                    <Input
                      type="number"
                      min={0}
                      max={[...choice.text!].length - 1}
                      aria-label={`${text('rangeStart')} ${index + 1}`}
                      value={selection.start}
                      disabled={busy || preparing}
                      onChange={(event) =>
                        setSelections((current) => ({ ...current, [index]: { ...selection, start: Number(event.target.value) } }))
                      }
                    />
                    <Input
                      type="number"
                      min={1}
                      max={[...choice.text!].length}
                      aria-label={`${text('rangeEnd')} ${index + 1}`}
                      value={selection.end}
                      disabled={busy || preparing}
                      onChange={(event) =>
                        setSelections((current) => ({ ...current, [index]: { ...selection, end: Number(event.target.value) } }))
                      }
                    />
                  </div>
                )}
                <OverrideAnchorComparison
                  id={`${conflict.constraintId}-comparison-${index}`}
                  slot={index + 1}
                  original={slots[index]}
                  originalTexts={conflict.originalTexts}
                  candidate={choice}
                  selection={selection}
                  positionLabels={positionLabels}
                  text={text}
                />
              </Field>
            )
          })}
        </FieldGroup>
        <p className="text-xs text-muted">{text('rangeHelp')}</p>
      </details>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={`${conflict.constraintId}-reason`}>{text('reason')}</FieldLabel>
          <Input
            id={`${conflict.constraintId}-reason`}
            value={reason}
            maxLength={2000}
            disabled={busy || preparing}
            onChange={(event) => setReason(event.target.value)}
          />
        </Field>
      </FieldGroup>
      {localError && (
        <Alert variant="destructive">
          <AlertDescription>{localError}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          disabled={disabled || conflict.state !== 'mapped' || !conflict.candidateAnchors.length}
          onClick={() => void decide('retain', reason.trim(), conflict.candidateAnchors)}
        >
          {text('retain')}
        </Button>
        <Button disabled={disabled || !slots.length || slots.some((_slot, index) => !selections[index])} onClick={() => void remap()}>
          {text('remap')}
        </Button>
        <Button
          variant="destructive"
          disabled={disabled || conflict.state === 'discarded'}
          onClick={() => void decide('discard', reason.trim())}
        >
          {text('discard')}
        </Button>
      </div>
    </article>
  )
}

export function OverrideConflictPanel({
  source,
  draft,
  onChanged
}: {
  source: SourceRef
  draft: DraftInfo
  onChanged: () => Promise<unknown>
}) {
  const { t } = useTranslation(),
    text = (key: string) => t(`knowledgeHealth.parsing.${key}`),
    rebase = draft.rebase!
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]),
    [cancelReason, setCancelReason] = useState('')
  const action = useParsingAction(),
    binding = { ref: source, candidateRevisionId: draft.baseRevisionId, rebaseId: rebase.rebaseId }
  const allowed = rebase.state === 'ready' || rebase.state === 'conflicted'
  const conflicts = useQuery({
    ...parsingQuery(source.vaultId, ['conflicts', binding, rebase.currentVersion, cursors.at(-1)], () =>
      window.jiwei.knowledgeHealth.overrideConflicts({ ...binding, cursor: cursors.at(-1) })
    ),
    enabled: allowed
  })
  const map = useInfiniteQuery({
    queryKey: ['knowledgeHealth', source.vaultId, 'parsing', 'remap-targets', source, draft.baseRevisionId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) =>
      healthRequest(signal, () =>
        window.jiwei.knowledgeHealth.unitMap({
          ref: source,
          revisionId: draft.baseRevisionId,
          pageSize: 100,
          cursor: pageParam
        })
      ),
    getNextPageParam: (last: UnitMap) => last.units.nextCursor ?? undefined,
    enabled: allowed,
    gcTime: 0,
    staleTime: 0,
    retry: false
  })
  const choices = new Map<string, Choice>()
  for (const page of map.data?.pages ?? [])
    for (const span of page.spans) {
      if (span.location.validationStatus !== 'verified' || !['exact', 'unit'].includes(span.location.precision)) continue
      const value = page.texts.find((item) => JSON.stringify(item.span) === JSON.stringify(span))
      choices.set(JSON.stringify(span), { span, text: value?.text ?? null })
    }
  const decide = async (
    conflict: OverrideConflict,
    decision: 'retain' | 'remap' | 'discard',
    reason: string,
    anchors?: SourceSpanRef[]
  ) => {
    const input: HealthInput<'resolveOverrideConflict'> =
      decision === 'discard'
        ? { ...binding, constraintId: conflict.constraintId, expectedVersion: conflict.version, decision, reason }
        : {
            ...binding,
            constraintId: conflict.constraintId,
            expectedVersion: conflict.version,
            decision,
            reason,
            verifiedTargetAnchors: anchors!
          }
    const result = await action.run(() => window.jiwei.knowledgeHealth.resolveOverrideConflict(input))
    if (result) await onChanged()
  }
  return (
    <section className="flex min-w-0 flex-col gap-3" data-testid="override-conflict-panel" aria-label={text('conflicts')}>
      <h3>{text('conflicts')}</h3>
      {!allowed && (
        <Alert>
          <AlertDescription>
            {text(rebase.state)} · {rebase.reasonCode}
          </AlertDescription>
        </Alert>
      )}
      {(action.error || conflicts.error || map.error) && (
        <Alert variant="destructive">
          <AlertDescription>{action.error ?? conflicts.error?.message ?? map.error?.message}</AlertDescription>
        </Alert>
      )}
      {allowed && (
        <>
          <p>{text('conflictHelp')}</p>
          {conflicts.data?.items.map((conflict) => (
            <ConflictRow
              key={`${conflict.constraintId}:${conflict.version}`}
              conflict={conflict}
              choices={[...choices.values()]}
              busy={action.busy}
              decide={(decision, reason, anchors) => decide(conflict, decision, reason, anchors)}
            />
          ))}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={action.busy || cursors.length < 2}
              onClick={() => setCursors((pages) => pages.slice(0, -1))}
            >
              {text('previous')}
            </Button>
            <Button
              variant="secondary"
              disabled={action.busy || !conflicts.data?.nextCursor}
              onClick={() => setCursors((pages) => [...pages, conflicts.data!.nextCursor!])}
            >
              {text('nextConflicts')}
            </Button>
            <Button variant="secondary" disabled={!map.hasNextPage || map.isFetchingNextPage} onClick={() => void map.fetchNextPage()}>
              {text('morePositions')}
            </Button>
          </div>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={`cancel-${draft.draftId}`}>{text('cancelReason')}</FieldLabel>
              <Input
                id={`cancel-${draft.draftId}`}
                value={cancelReason}
                maxLength={2000}
                disabled={action.busy}
                onChange={(event) => setCancelReason(event.target.value)}
              />
            </Field>
          </FieldGroup>
          <Button
            variant="secondary"
            disabled={action.busy || !cancelReason.trim()}
            onClick={async () => {
              const result = await action.run(() =>
                window.jiwei.knowledgeHealth.cancelOverrideRebase({
                  ...binding,
                  expectedVersion: rebase.currentVersion,
                  reason: cancelReason.trim()
                })
              )
              if (result) await onChanged()
            }}
          >
            {text('cancelRebase')}
          </Button>
        </>
      )}
    </section>
  )
}
