import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useHealthText, type HealthText } from './useHealthText'
import type { z } from 'zod'
import type { HealthResult } from '@shared/knowledgeHealth'
import type { SourceRef } from '@shared/ragCore'
import {
  type DuplicateAction,
  type DuplicatePreview,
  type DuplicateReceipt,
  type DuplicateReviewState,
  type DuplicateUnitsPage,
  type DuplicateUnitText,
  type DuplicateGroupsPage,
  type DuplicateMembersPage,
  type DuplicateHistoryPage,
  type DuplicateUnitsInputSchema,
  type DuplicateUnitTextInputSchema,
  type DuplicateGroupsInputSchema,
  type DuplicateGroupInputSchema,
  type DuplicateUnitLocation,
  type DuplicateUnitRef
} from '@shared/knowledgeDuplicates'
import { Button } from '@/components/ui/shadcn-button'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { settingsTransition } from '@/lib/settingsTransition'
import { healthRequest, HealthRequestError } from './queries'
import { useParsingAction } from './parsingQueries'
import { nativeLocation } from './nativeRisk'
import { TechnicalDetails } from './TechnicalDetails'
import {
  cacheDuplicateMemberPage,
  duplicateSelectionKey,
  DuplicateDraftSnapshotSchema,
  duplicateDraftWithinBudget,
  initialDuplicateDraft,
  mergeDuplicateMemberLabels,
  type DuplicateDraftSnapshot
} from './duplicateDraft'

type VaultInput<T> = T & { vaultId: string }
/** Every operation is supplied by the real typed IPC adapter. No product fallback. */
export interface DuplicateGroupsApi {
  readDuplicateUnits(input: VaultInput<z.input<typeof DuplicateUnitsInputSchema>>): Promise<HealthResult<DuplicateUnitsPage>>
  readDuplicateUnitText(input: VaultInput<z.input<typeof DuplicateUnitTextInputSchema>>): Promise<HealthResult<DuplicateUnitText>>
  readDuplicateGroups(input: VaultInput<z.input<typeof DuplicateGroupsInputSchema>>): Promise<HealthResult<DuplicateGroupsPage>>
  readDuplicateGroupMembers(input: VaultInput<z.input<typeof DuplicateGroupInputSchema>>): Promise<HealthResult<DuplicateMembersPage>>
  readDuplicateReviewHistory(input: VaultInput<z.input<typeof DuplicateGroupInputSchema>>): Promise<HealthResult<DuplicateHistoryPage>>
  previewDuplicateReview(input: { vaultId: string; action: DuplicateAction }): Promise<HealthResult<DuplicatePreview>>
  confirmDuplicateReview(input: { vaultId: string; previewToken: string; idempotencyKey: string }): Promise<HealthResult<DuplicateReceipt>>
}
export interface DuplicateGroupsProps {
  vaultId: string
  ownerKey: string
  writable: boolean
  advanced?: boolean
  sourceOptions: { ref: SourceRef; title: string }[]
  api: DuplicateGroupsApi
  initialDraft?: DuplicateDraftSnapshot
  durableRetention?: boolean
  onDraftChange?: (snapshot: DuplicateDraftSnapshot) => void
  onRetainDraft?: () => Promise<void>
  onInspect?: (selection: DuplicateUnitRef) => void
}
const keyOf = (ref: SourceRef) => JSON.stringify([ref.vaultId, ref.entityType, ref.entityId])
function Pages({
  pages,
  next,
  busy,
  change,
  label
}: {
  pages: (string | undefined)[]
  next?: string | null
  busy: boolean
  change: (pages: (string | undefined)[]) => void
  label: string
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        variant="secondary"
        disabled={busy || pages.length < 2}
        onClick={() => change(pages.slice(0, -1))}
        aria-label={`Previous ${label}`}
      >
        ‹
      </Button>
      <span>{pages.length}</span>
      <Button variant="secondary" disabled={busy || !next} onClick={() => next && change([...pages, next])} aria-label={`Next ${label}`}>
        ›
      </Button>
    </div>
  )
}
function reviewText(value: DuplicateReviewState | null | undefined, preferred: string | undefined, text: HealthText) {
  if (!value) return '—'
  const decision = text(`decisions.${value.decision}`),
    source = value.preferredMemberId ? (preferred ?? text('memberLocationUnavailable')) : '—'
  return `${decision} · ${value.note || '—'} · ${text('preferredMember')}: ${source}`
}
export function DuplicateGroups(props: DuplicateGroupsProps) {
  const { i18n } = useTranslation(),
    { vaultId, ownerKey, api, writable, advanced } = props,
    text = useHealthText('duplicateGroups'),
    reasonText = useHealthText('duplicateGroups', 'errors.general'),
    unitLabel = (unit: DuplicateUnitLocation) =>
      text('unitLabel', { title: unit.sourceTitle || text('untitledSource'), number: unit.ordinal + 1 }),
    memberField = (field: string, unit: DuplicateUnitLocation) => text('memberField', { field: text(field), unit: unitLabel(unit) }),
    [draft, setDraft] = useState(() => initialDuplicateDraft(vaultId, ownerKey, props.initialDraft)),
    [source, setSource] = useState<{ ref: SourceRef; title: string } | null>(null),
    [revision, setRevision] = useState<string>(''),
    [revisionPages, setRevisionPages] = useState<(string | undefined)[]>([undefined]),
    [unitPages, setUnitPages] = useState<(string | undefined)[]>([undefined]),
    [groupPages, setGroupPages] = useState<(string | undefined)[]>([undefined]),
    [memberPages, setMemberPages] = useState<(string | undefined)[]>([undefined]),
    [historyPages, setHistoryPages] = useState<(string | undefined)[]>([undefined]),
    [showHistory, setShowHistory] = useState(false),
    [chosen, setChosen] = useState<DuplicateGroupsPage['items'][number] | null>(null),
    [epoch, setEpoch] = useState(0),
    [proposal, setProposal] = useState<{ value: DuplicatePreview; key: string } | null>(null),
    [localError, setLocalError] = useState<string | null>(null),
    [inspection, setInspection] = useState<{ selection: DuplicateUnitRef; pages: (string | undefined)[] } | null>(null),
    action = useParsingAction(),
    lifetime = useRef({ live: true, ownerKey, epoch }),
    flight = useRef<Promise<unknown> | null>(null),
    editedGroups = useRef(new Set(draft.dirty ? draft.reviews.map((r) => r.groupId) : [])),
    draftRef = useRef(draft),
    propsRef = useRef(props)
  lifetime.current.ownerKey = ownerKey
  lifetime.current.epoch = epoch
  draftRef.current = draft
  propsRef.current = props
  const current = (captured = epoch) =>
    lifetime.current.live && lifetime.current.ownerKey === ownerKey && lifetime.current.epoch === captured
  const change = (next: DuplicateDraftSnapshot) => {
    const parsed = DuplicateDraftSnapshotSchema.safeParse(next)
    if (!parsed.success || !duplicateDraftWithinBudget(parsed.data)) {
      setLocalError('DUPLICATE_DRAFT_RESOURCE_LIMIT')
      return
    }
    setProposal(null)
    setDraft(parsed.data)
  }
  useEffect(() => {
    const owned = lifetime.current
    owned.live = true
    const invalidate = () => {
      setProposal(null)
      setInspection(null)
      setEpoch((v) => v + 1)
      setGroupPages([undefined])
      setMemberPages([undefined])
      setHistoryPages([undefined])
      setUnitPages([undefined])
      setRevisionPages([undefined])
    }
    const stop = (
      ['knowledge:invalidated', 'knowledgeHealth:changed', 'sources:changed', 'notes:changed', 'segments:changed'] as const
    ).map((event) => window.jiweiEvents.on(event, invalidate))
    return () => {
      owned.live = false
      stop.forEach((close) => close())
    }
  }, [])
  useEffect(() => {
    if (draft.ownerKey === ownerKey && draft.vaultId === vaultId) propsRef.current.onDraftChange?.(structuredClone(draft))
  }, [draft, ownerKey, vaultId])
  useEffect(() => {
    const field = {
      kind: 'manual-draft' as const,
      retentionScope: propsRef.current.durableRetention ? ('durable' as const) : ('session' as const),
      dirty: () => draftRef.current.dirty,
      needsLeaveDecision: () => draftRef.current.dirty,
      flush: async () => {
        await flight.current
        if (!draftRef.current.dirty) return
        if (!propsRef.current.onRetainDraft) throw new Error('DUPLICATE_DRAFT_RETAIN_UNAVAILABLE')
        propsRef.current.onDraftChange?.(structuredClone(draftRef.current))
        await propsRef.current.onRetainDraft()
      },
      discard: async () => {
        await flight.current
        const cleared = initialDuplicateDraft(vaultId, ownerKey)
        editedGroups.current.clear()
        draftRef.current = cleared
        setDraft(cleared)
        setProposal(null)
        propsRef.current.onDraftChange?.(cleared)
      }
    }
    return settingsTransition.register(`duplicates:${ownerKey}`, field)
  }, [ownerKey, vaultId])
  const options = { gcTime: 0, staleTime: 0, retry: false } as const,
    revisions = useQuery({
      ...options,
      queryKey: ['knowledgeHealth', vaultId, 'duplicate-revisions', ownerKey, epoch, source?.ref, revisionPages.at(-1)],
      enabled: !!source,
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          window.jiwei.knowledgeHealth.loadParsingWorkspace({
            ref: source!.ref,
            pageSize: 20,
            ...(revisionPages.at(-1) ? { cursor: revisionPages.at(-1) } : {})
          })
        )
    }),
    units = useQuery({
      ...options,
      queryKey: ['knowledgeHealth', vaultId, 'duplicate-units', ownerKey, epoch, source?.ref, revision, unitPages.at(-1)],
      enabled: !!source && !!revision,
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          api.readDuplicateUnits({
            vaultId,
            ref: source!.ref,
            revisionId: revision,
            pageSize: 10,
            ...(unitPages.at(-1) ? { cursor: unitPages.at(-1) } : {})
          })
        )
    }),
    groups = useQuery({
      ...options,
      queryKey: ['knowledgeHealth', vaultId, 'duplicates', ownerKey, epoch, groupPages.at(-1)],
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          api.readDuplicateGroups({ vaultId, pageSize: 10, ...(groupPages.at(-1) ? { cursor: groupPages.at(-1) } : {}) })
        )
    }),
    members = useQuery({
      ...options,
      queryKey: ['knowledgeHealth', vaultId, 'duplicate-members', ownerKey, epoch, chosen?.groupId, memberPages.at(-1)],
      enabled: !!chosen && chosen.state === 'available',
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          api.readDuplicateGroupMembers({
            vaultId,
            groupId: chosen!.groupId,
            pageSize: 10,
            ...(memberPages.at(-1) ? { cursor: memberPages.at(-1) } : {})
          })
        )
    }),
    latest = useQuery({
      ...options,
      queryKey: ['knowledgeHealth', vaultId, 'duplicate-latest-review', ownerKey, epoch, chosen?.groupId],
      enabled: !!chosen && chosen.state === 'available',
      queryFn: ({ signal }) =>
        healthRequest(signal, () => api.readDuplicateReviewHistory({ vaultId, groupId: chosen!.groupId, pageSize: 1 }))
    }),
    history = useQuery({
      ...options,
      queryKey: ['knowledgeHealth', vaultId, 'duplicate-history', ownerKey, epoch, chosen?.groupId, historyPages.at(-1)],
      enabled: !!chosen && showHistory && chosen.state === 'available',
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          api.readDuplicateReviewHistory({
            vaultId,
            groupId: chosen!.groupId,
            pageSize: 10,
            ...(historyPages.at(-1) ? { cursor: historyPages.at(-1) } : {})
          })
        )
    }),
    unitText = useQuery({
      ...options,
      queryKey: ['knowledgeHealth', vaultId, 'duplicate-text', ownerKey, epoch, inspection],
      enabled: !!inspection,
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          api.readDuplicateUnitText({
            vaultId,
            selection: inspection!.selection,
            ...(inspection!.pages.at(-1) ? { cursor: inspection!.pages.at(-1) } : {})
          })
        )
    })
  const visibleMembers =
      !members.error && members.data && members.data.groupId === chosen?.groupId && members.data.state === 'available'
        ? members.data
        : null,
    base = visibleMembers && latest.data?.version === visibleMembers.version ? latest.data.events[0]?.review : undefined,
    form = draft.reviews.find((r) => r.groupId === chosen?.groupId),
    drift = !!form && !!visibleMembers && form.expectedVersion !== visibleMembers.version,
    editable =
      !!writable && !!visibleMembers && !members.isFetching && !latest.isFetching && !drift && (visibleMembers.version === 0 || !!base),
    complete = !!form && form.review.labels.length === chosen?.memberCount
  useEffect(() => {
    if (!visibleMembers || latest.isFetching || (visibleMembers.version > 0 && !base)) return
    setDraft((previous) => cacheDuplicateMemberPage(previous, visibleMembers, base ?? undefined, editedGroups.current).snapshot)
  }, [visibleMembers, base, latest.isFetching])
  const errors = [revisions.error, units.error, groups.error, members.error, latest.error, history.error, unitText.error].filter(Boolean)
  const denial = errors.some(
    (error) =>
      error instanceof HealthRequestError &&
      ['RESTRICTED', 'PERMISSION_CHANGED', 'SOURCE_UNAVAILABLE', 'WRONG_VAULT', 'DUPLICATE_GROUP_UNAVAILABLE'].includes(error.code)
  )
  const preview = denial ? undefined : proposal?.value,
    previewLocations = new Map(preview?.state === 'ready' ? preview.reviewMembers?.map((location) => [location.memberId, location]) : []),
    previewLocation = (id: string | null | undefined) => {
      const location = id ? previewLocations.get(id) : undefined
      return location && unitLabel(location)
    },
    errorCodes = [localError, action.error, ...errors.map((error) => error?.message)].filter((code): code is string => !!code)
  useEffect(() => {
    if (!denial) return
    editedGroups.current.clear()
    setDraft(initialDuplicateDraft(vaultId, ownerKey))
    setProposal(null)
    setInspection(null)
    setLocalError('DUPLICATE_AUTHORITY_CHANGED')
  }, [denial, vaultId, ownerKey])
  const run = async <T,>(work: () => Promise<HealthResult<T>>) => {
    const pending = action.run(work)
    flight.current = pending
    try {
      return await pending
    } finally {
      if (flight.current === pending) flight.current = null
    }
  }
  const prepare = async (input: DuplicateAction) => {
    if (!writable || action.busy || !current()) return
    setProposal(null)
    setLocalError(null)
    const generation = epoch,
      result = await run(() => api.previewDuplicateReview({ vaultId, action: input }))
    if (result && current(generation)) setProposal({ value: result, key: crypto.randomUUID() })
  }
  const confirm = async () => {
    if (!writable || action.busy || !preview || preview.state !== 'ready' || !proposal || !current()) return
    if (preview.expiresAt <= Date.now()) {
      setProposal(null)
      setLocalError('STALE_PREVIEW')
      return
    }
    const receipt = await run(() =>
      api.confirmDuplicateReview({ vaultId, previewToken: preview.previewToken, idempotencyKey: proposal.key })
    )
    if (!receipt || !lifetime.current.live || lifetime.current.ownerKey !== ownerKey) return
    const changed = new Set(receipt.changes.map((c) => c.groupId)),
      remaining = draftRef.current.reviews.filter((r) => !changed.has(r.groupId)),
      selections = preview.action === 'create_groups' ? [] : draftRef.current.selections
    changed.forEach((id) => editedGroups.current.delete(id))
    change({ ...draftRef.current, selections, reviews: remaining, dirty: selections.length > 0 || editedGroups.current.size > 0 })
    setGroupPages([undefined])
    setMemberPages([undefined])
    setHistoryPages([undefined])
    setEpoch((v) => v + 1)
  }
  const edit = (value: DuplicateReviewState) => {
    if (!form || !editable) return
    editedGroups.current.add(form.groupId)
    change({ ...draft, reviews: draft.reviews.map((r) => (r === form ? { ...r, review: value } : r)), dirty: true })
  }
  const editLabel = (memberId: string, patch: Partial<DuplicateReviewState['labels'][number]>) => {
    if (form) edit({ ...form.review, labels: form.review.labels.map((l) => (l.memberId === memberId ? { ...l, ...patch } : l)) })
  }
  const chooseGroup = (card: DuplicateGroupsPage['items'][number]) => {
    setProposal(null)
    setChosen(card)
    setMemberPages([undefined])
    setHistoryPages([undefined])
    setShowHistory(false)
  }
  return (
    <section className="flex min-w-0 flex-col gap-4" data-testid="duplicate-groups">
      <header>
        <h4 className="font-semibold">{text('duplicateAndNearCopyGroups')}</h4>
        <p className="text-sm text-muted">{text('compareExplicitlySelectedUnitsOnly')}</p>
      </header>
      {errorCodes.length > 0 && (
        <Alert variant="destructive">
          <AlertDescription>{[...new Set(errorCodes.map((code) => reasonText(`errors.${code}`)))].join(' · ')}</AlertDescription>
          {advanced && <TechnicalDetails>{errorCodes.join(' · ')}</TechnicalDetails>}
        </Alert>
      )}
      <Button
        variant="secondary"
        onClick={() => {
          setProposal(null)
          setGroupPages([undefined])
          setMemberPages([undefined])
          setHistoryPages([undefined])
          setRevisionPages([undefined])
          setUnitPages([undefined])
          setEpoch((v) => v + 1)
        }}
      >
        {text('refresh')}
      </Button>
      <fieldset disabled={!writable || action.busy} className="flex flex-col gap-2">
        <legend>{text('selectComparisonUnits2100')}</legend>
        <label>
          {text('source')}
          <NativeSelect
            aria-label="Duplicate source"
            value={source ? keyOf(source.ref) : ''}
            onChange={(e) => {
              const selected = props.sourceOptions.find((s) => keyOf(s.ref) === e.target.value)
              setSource(selected ?? null)
              setRevision('')
              setRevisionPages([undefined])
              setUnitPages([undefined])
              setProposal(null)
            }}
          >
            <NativeSelectOption value="">{text('selectSource')}</NativeSelectOption>
            {source && !props.sourceOptions.some((s) => keyOf(s.ref) === keyOf(source.ref)) && (
              <NativeSelectOption value={keyOf(source.ref)}>{source.title}</NativeSelectOption>
            )}
            {props.sourceOptions.map((s) => (
              <NativeSelectOption key={keyOf(s.ref)} value={keyOf(s.ref)}>
                {s.title}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        {source && (
          <>
            <label>
              {text('storedRevision')}
              <NativeSelect
                aria-label="Duplicate revision"
                value={revision}
                disabled={revisions.isFetching || !!revisions.error}
                onChange={(e) => {
                  setRevision(e.target.value)
                  setUnitPages([undefined])
                  setProposal(null)
                }}
              >
                <NativeSelectOption value="">{text('selectRevision')}</NativeSelectOption>
                {revision && !revisions.data?.revisions.items.some((r) => r.revisionId === revision) && (
                  <NativeSelectOption value={revision}>{text('selectedRevision')}</NativeSelectOption>
                )}
                {revisions.data?.revisions.items.map((r, index) => (
                  <NativeSelectOption key={r.revisionId} value={r.revisionId}>
                    {text('revisionChoice', {
                      type: text(`revisionOrigins.${r.origin}`),
                      number: index + 1,
                      date: new Date(r.createdAt).toLocaleString(i18n.language)
                    })}
                    {r.current ? ` · ${text('currentRevision')}` : ''}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
            {advanced && revision && <TechnicalDetails>{revision}</TechnicalDetails>}
            <Pages
              pages={revisionPages}
              next={revisions.data?.revisions.nextCursor}
              busy={revisions.isFetching}
              change={setRevisionPages}
              label="duplicate revisions"
            />
          </>
        )}
        {!units.error &&
          units.data?.items.map((unit) => {
            const key = duplicateSelectionKey(unit.selection),
              selected = draft.selections.some((s) => duplicateSelectionKey(s) === key),
              noText = unit.textLength === 0 || (unit.previewComplete && !unit.preview.trim())
            return (
              <article key={key} className="rounded border p-2">
                <label className="flex gap-2">
                  <input
                    aria-label={`Select unit ${unit.ordinal + 1}`}
                    type="checkbox"
                    checked={selected}
                    disabled={noText || (!selected && draft.selections.length >= 100)}
                    onChange={() =>
                      change({
                        ...draft,
                        selections: selected
                          ? draft.selections.filter((s) => duplicateSelectionKey(s) !== key)
                          : [...draft.selections, unit.selection],
                        dirty: true
                      })
                    }
                  />
                  <span>{unitLabel(unit)}</span>
                </label>
                <p className="whitespace-pre-wrap break-words">{unit.preview}</p>
                {advanced && (
                  <TechnicalDetails>
                    {unit.kind} · {unit.origin} · {unit.selection.revisionId}
                  </TechnicalDetails>
                )}
                {noText && <p>{text('thisUnitHasNoComparable')}</p>}
                {!unit.previewComplete && (
                  <p>
                    {text('excerptFullUnitHas')} {unit.textLength} {text('characters')}
                  </p>
                )}
                <Button
                  variant="secondary"
                  disabled={noText}
                  onClick={() => setInspection({ selection: unit.selection, pages: [undefined] })}
                >
                  {text('readUnitPages')}
                </Button>
              </article>
            )
          })}
        {revision && (
          <Pages
            pages={unitPages}
            next={units.data?.page.nextCursor}
            busy={units.isFetching}
            change={setUnitPages}
            label="duplicate units"
          />
        )}
        <p>
          {text('selected')}: {draft.selections.length}
        </p>
        <ul>
          {draft.selections.map((selection, index) => {
            const sourceTitle = props.sourceOptions.find(({ ref }) => keyOf(ref) === keyOf(selection.ref))?.title
            return (
              <li key={duplicateSelectionKey(selection)} className="break-words">
                {text('selectionLabel', { number: index + 1 })}
                {sourceTitle && ` · ${sourceTitle}`}
                <Button
                  variant="ghost"
                  onClick={() =>
                    change({
                      ...draft,
                      selections: draft.selections.filter((other) => duplicateSelectionKey(other) !== duplicateSelectionKey(selection)),
                      dirty: true
                    })
                  }
                >
                  {text('removeSelection')}
                </Button>
                {advanced && (
                  <TechnicalDetails>
                    {selection.ref.entityId} · {selection.revisionId} · {selection.chunkId}
                  </TechnicalDetails>
                )}
              </li>
            )
          })}
        </ul>
        <Button
          data-testid="duplicate-create-preview"
          disabled={draft.selections.length < 2 || denial}
          onClick={() => void prepare({ action: 'create_groups', members: draft.selections })}
        >
          {text('previewGroups')}
        </Button>
      </fieldset>
      {inspection && (
        <aside className="rounded border p-3">
          <Button variant="secondary" onClick={() => setInspection(null)}>
            {text('closeUnit')}
          </Button>
          {!unitText.error && unitText.data && (
            <>
              <p>
                {unitText.data.range.start}–{unitText.data.range.end} / {unitText.data.range.total}
              </p>
              <pre className="whitespace-pre-wrap break-words">{unitText.data.text}</pre>
              <Pages
                pages={inspection.pages}
                next={unitText.data.nextCursor}
                busy={unitText.isFetching}
                change={(pages) => setInspection({ ...inspection, pages })}
                label="duplicate unit text"
              />
            </>
          )}
        </aside>
      )}
      <div>
        {!groups.error &&
          groups.data?.items.map((card, index) => (
            <article key={card.groupId} className="rounded border p-2" data-testid="duplicate-group">
              <p>
                {card.state === 'available' && card.kind && card.decision
                  ? `${text(`groupKinds.${card.kind}`)} · ${text('groupSize', { number: card.memberCount ?? 0 })} · ${text(`decisions.${card.decision}`)}`
                  : text('unavailableBodyAndAnnotationsAre')}
              </p>
              {advanced && (
                <TechnicalDetails>
                  {card.groupId} · {card.algorithm?.method} · {card.reasonCodes.join(' · ')}
                </TechnicalDetails>
              )}
              <Button
                variant="secondary"
                disabled={card.state !== 'available'}
                onClick={() => chooseGroup(card)}
                aria-label={text('expandGroupNumber', { number: index + 1 })}
              >
                {text('expandGroup')}
              </Button>
            </article>
          ))}
        <Pages
          pages={groupPages}
          next={groups.data?.page.nextCursor}
          busy={groups.isFetching}
          change={setGroupPages}
          label="duplicate groups"
        />
      </div>
      {chosen && visibleMembers && !denial && (
        <section className="flex flex-col gap-3" data-testid="duplicate-review-form">
          <h5>{text('humanReviewPreferredSourceApplies')}</h5>
          {drift && (
            <Alert>
              <AlertDescription>
                {text('thisGroupHasANewer')}
                <Button
                  onClick={() => {
                    setProposal(null)
                    const remaining = draft.reviews.filter((r) => r.groupId !== chosen.groupId)
                    editedGroups.current.delete(chosen.groupId)
                    change({
                      ...draft,
                      reviews: [
                        ...remaining,
                        {
                          groupId: chosen.groupId,
                          expectedVersion: visibleMembers.version,
                          review: mergeDuplicateMemberLabels(undefined, visibleMembers, base ?? undefined)
                        }
                      ],
                      dirty: draft.selections.length > 0 || editedGroups.current.size > 0
                    })
                  }}
                >
                  {text('discardThisOldDraftAnd')}
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {!form && !latest.isFetching && (
            <Alert>
              <AlertDescription>{text('humanDraftCapacityIsFull')}</AlertDescription>
            </Alert>
          )}
          {form && (
            <fieldset disabled={!editable || action.busy} className="flex flex-col gap-2">
              <label>
                {text('decision')}
                <NativeSelect
                  aria-label="Duplicate decision"
                  value={form.review.decision}
                  onChange={(e) => edit({ ...form.review, decision: e.target.value as DuplicateReviewState['decision'] })}
                >
                  {(['unreviewed', 'duplicate', 'similar', 'distinct'] as const).map((d) => (
                    <NativeSelectOption key={d} value={d}>
                      {d}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </label>
              <label>
                {text('reviewNote')}
                <textarea
                  aria-label="Duplicate review note"
                  maxLength={8000}
                  className="min-h-20 rounded border"
                  value={form.review.note}
                  onChange={(e) => edit({ ...form.review, note: e.target.value })}
                />
              </label>
              <label>
                <input
                  type="radio"
                  name="preferred-duplicate-member"
                  checked={form.review.preferredMemberId === null}
                  onChange={() => edit({ ...form.review, preferredMemberId: null })}
                />
                {text('noPreferredSource')}
              </label>
              {visibleMembers.members.map((member) => {
                const label = form.review.labels.find((l) => l.memberId === member.memberId) ?? member.label,
                  annotation = (value: string) =>
                    value.trim()
                      ? { state: 'known' as const, text: value, origin: 'human' as const }
                      : { state: 'unknown' as const, reasonCode: 'HUMAN_UNSPECIFIED' },
                  time = label.effectiveTime
                return (
                  <article key={member.memberId} className="rounded border p-2">
                    <p>{unitLabel(member.unit)}</p>
                    <p className="whitespace-pre-wrap break-words">{member.unit.preview}</p>
                    {advanced && (
                      <TechnicalDetails>
                        {member.memberId} · {member.unit.origin} · {member.unit.selection.revisionId}
                      </TechnicalDetails>
                    )}
                    <p>
                      {text('nativeReferences')}: {member.nativeRefCount} ·{' '}
                      {member.primaryNativeRef
                        ? (nativeLocation(member.primaryNativeRef.location) ?? member.primaryNativeRef.location.kind)
                        : '—'}{' '}
                      · {text('contextRelations')}: {member.contextRelationCount}
                    </p>
                    <Button variant="secondary" onClick={() => setInspection({ selection: member.unit.selection, pages: [undefined] })}>
                      {text('readUnitPages')}
                    </Button>
                    {props.onInspect && (
                      <Button variant="secondary" onClick={() => props.onInspect?.(member.unit.selection)}>
                        {text('inspectThisRevision')}
                      </Button>
                    )}
                    <label>
                      <input
                        type="radio"
                        name="preferred-duplicate-member"
                        checked={form.review.preferredMemberId === member.memberId}
                        onChange={() => edit({ ...form.review, preferredMemberId: member.memberId })}
                      />
                      {text('preferThisMemberForThese')}
                    </label>
                    <label>
                      {text('role')}
                      <NativeSelect
                        aria-label={memberField('role', member.unit)}
                        value={label.role}
                        onChange={(e) => editLabel(member.memberId, { role: e.target.value as typeof label.role })}
                      >
                        {(['unassigned', 'template', 'copy', 'variant'] as const).map((role) => (
                          <NativeSelectOption key={role} value={role}>
                            {text(`roles.${role}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </label>
                    <label>
                      {text('versionAnnotationBlankMeansUnknown')}
                      <Input
                        aria-label={memberField('versionAnnotationBlankMeansUnknown', member.unit)}
                        maxLength={8000}
                        value={label.version.state === 'known' ? label.version.text : ''}
                        onChange={(e) => editLabel(member.memberId, { version: annotation(e.target.value) })}
                      />
                    </label>
                    <label>
                      {text('conditionsBlankMeansUnknown')}
                      <Input
                        aria-label={memberField('conditionsBlankMeansUnknown', member.unit)}
                        maxLength={8000}
                        value={label.condition.state === 'known' ? label.condition.text : ''}
                        onChange={(e) => editLabel(member.memberId, { condition: annotation(e.target.value) })}
                      />
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={time.state === 'all_time'}
                        onChange={(e) =>
                          editLabel(member.memberId, {
                            effectiveTime: e.target.checked
                              ? { state: 'all_time', origin: 'human' }
                              : { state: 'unknown', reasonCode: 'TIME_NOT_RECORDED' }
                          })
                        }
                      />
                      {text('humanConfirmedAllTime')}
                    </label>
                    {(['from', 'to'] as const).map((side) => (
                      <label key={side}>
                        {side === 'from' ? text('fromDate') : text('toDate')}
                        <Input
                          aria-label={memberField(side === 'from' ? 'fromDate' : 'toDate', member.unit)}
                          type="date"
                          disabled={time.state === 'all_time'}
                          value={time.state === 'range' ? (time[side] ?? '') : ''}
                          onChange={(e) => {
                            const from = side === 'from' ? e.target.value : time.state === 'range' ? time.from : null,
                              to = side === 'to' ? e.target.value : time.state === 'range' ? time.to : null
                            editLabel(member.memberId, {
                              effectiveTime:
                                from || to
                                  ? { state: 'range', from: from || null, to: to || null, origin: 'human' }
                                  : { state: 'unknown', reasonCode: 'TIME_NOT_RECORDED' }
                            })
                          }}
                        />
                      </label>
                    ))}
                  </article>
                )
              })}
              <p>
                {text('allMemberReferencesRemainNo')} {form.review.labels.length}/{chosen.memberCount}
              </p>
              {!complete && <p role="status">{text('readEveryMemberPageBefore')}</p>}
              <Button
                data-testid="duplicate-review-preview"
                disabled={!complete || form.review.decision === 'unreviewed' || !form.review.note.trim()}
                onClick={() =>
                  void prepare({
                    action: 'review_group',
                    groupId: chosen.groupId,
                    expectedVersion: form.expectedVersion,
                    review: form.review
                  })
                }
              >
                {text('previewReview')}
              </Button>
            </fieldset>
          )}
          <Pages
            pages={memberPages}
            next={visibleMembers.page.nextCursor}
            busy={members.isFetching}
            change={setMemberPages}
            label="duplicate members"
          />
          <Button variant="secondary" onClick={() => setShowHistory((v) => !v)}>
            {text('toggleHistory')}
          </Button>
          {showHistory && !history.error && history.data?.state === 'available' && history.data.version === visibleMembers.version && (
            <>
              <ol data-testid="duplicate-review-history">
                {history.data.events.map((event) => (
                  <li key={event.id}>
                    <p>
                      {text(`historyKinds.${event.kind}`, { version: event.version })} ·{' '}
                      {new Date(event.createdAt).toLocaleString(i18n.language)}
                    </p>
                    <p>{reviewText(event.review, event.preferredUnit ? unitLabel(event.preferredUnit) : undefined, text)}</p>
                    {advanced && (
                      <TechnicalDetails>
                        {event.id} · {event.actor} · {event.undoOf} · {event.review?.preferredMemberId}
                      </TechnicalDetails>
                    )}
                  </li>
                ))}
              </ol>
              <Pages
                pages={historyPages}
                next={history.data.page.nextCursor}
                busy={history.isFetching}
                change={setHistoryPages}
                label="duplicate review history"
              />
            </>
          )}
          {latest.data?.events[0]?.kind === 'review' && latest.data.version === visibleMembers.version && (
            <Button
              disabled={!writable || action.busy || (!!form && !!base && JSON.stringify(form.review) !== JSON.stringify(base))}
              onClick={() =>
                void prepare({
                  action: 'undo_review',
                  groupId: chosen.groupId,
                  expectedVersion: visibleMembers.version,
                  eventId: latest.data!.events[0].id
                })
              }
            >
              {text('previewUndoLatestReview')}
            </Button>
          )}
        </section>
      )}
      {preview && (
        <section className="rounded border p-3" data-testid="duplicate-preview">
          <h5>{text('previewBeforeConfirmation')}</h5>
          {preview.state === 'ready' ? (
            <>
              <p>{text('aNewReviewRecordWill')}</p>
              {preview.groups.map((group) => (
                <article key={group.groupId}>
                  <p>{text(`groupKinds.${group.kind}`)}</p>
                  {advanced && (
                    <TechnicalDetails>
                      {group.groupId} · {group.algorithm.method} · {group.algorithm.threshold ?? '—'} · {group.algorithm.grouping}
                    </TechnicalDetails>
                  )}
                  <ul>
                    {group.members.map((member) => (
                      <li key={member.memberId}>
                        {unitLabel(member.unit)}
                        <p className="whitespace-pre-wrap break-words">{member.unit.preview}</p>
                        {advanced && (
                          <TechnicalDetails>
                            {member.memberId} · {member.unit.selection.revisionId}
                          </TechnicalDetails>
                        )}
                      </li>
                    ))}
                  </ul>
                </article>
              ))}
              {preview.before && (
                <p>
                  {text('before')}: {reviewText(preview.before, previewLocation(preview.before.preferredMemberId), text)}
                </p>
              )}
              {preview.after && (
                <>
                  <p>
                    {text('after')}: {reviewText(preview.after, previewLocation(preview.after.preferredMemberId), text)}
                  </p>
                  <ul>
                    {preview.after.labels.map((label) => (
                      <li key={label.memberId} className="break-words">
                        {previewLocation(label.memberId) ?? text('memberLocationUnavailable')} · {text(`roles.${label.role}`)} ·{' '}
                        {label.version.state === 'known' ? label.version.text : '?'} ·{' '}
                        {label.condition.state === 'known' ? label.condition.text : '?'} ·{' '}
                        {label.effectiveTime.state === 'range'
                          ? `${label.effectiveTime.from ?? '?'} – ${label.effectiveTime.to ?? '?'}`
                          : text(`timeRanges.${label.effectiveTime.state}`)}
                        {advanced && <TechnicalDetails>{label.memberId}</TechnicalDetails>}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <Button
                data-testid="duplicate-confirm"
                disabled={!writable || action.busy || preview.expiresAt <= Date.now()}
                onClick={() => void confirm()}
              >
                {text('confirmAppend')}
              </Button>
            </>
          ) : (
            <p>{text(`previewStates.${preview.state}`)}</p>
          )}
          {advanced && preview.reasonCodes.length > 0 && <TechnicalDetails>{preview.reasonCodes.join(' · ')}</TechnicalDetails>}
          <Button variant="secondary" onClick={() => setProposal(null)}>
            {text('closePreview')}
          </Button>
        </section>
      )}
    </section>
  )
}
