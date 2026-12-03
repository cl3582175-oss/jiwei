import { useEffect, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { ParsingRevision, SourceRef } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import { healthLocation, changeHealthLocation } from './location'
import { sourcesQuery, sourceKey } from './queries'
import { parsingQuery, useParsingAction } from './parsingQueries'
import { OverrideConflictPanel } from './OverrideConflictPanel'
import { ParsingEditor } from './ParsingEditor'
import { StrategyComparison } from './StrategyComparison'
import { settingsTransition } from '@/lib/settingsTransition'

function RevisionDraft({ revision, source, advanced }: { revision: ParsingRevision; source: SourceRef; advanced: boolean }) {
  const { t } = useTranslation(),
    text = (key: string) => t(`knowledgeHealth.parsing.${key}`)
  const action = useParsingAction(),
    [inheritWorking, setInheritWorking] = useState(false),
    [editorEpoch, setEditorEpoch] = useState(0)
  const draft = useQuery(
    parsingQuery(source.vaultId, ['draft', source, revision.revisionId], () =>
      window.jiwei.knowledgeHealth.loadDraft({ ref: source, baseRevisionId: revision.revisionId })
    )
  )
  const prepare = async () => {
    const result = await action.run(() =>
      window.jiwei.knowledgeHealth.prepareOverrideRebase({
        ref: source,
        candidateRevisionId: revision.revisionId,
        ...(inheritWorking && revision.parentDraft
          ? {
              sourceDraft: {
                draftId: revision.parentDraft.draftId,
                expectedEditSequence: revision.parentDraft.editSequence
              }
            }
          : {})
      })
    )
    if (result) await draft.refetch()
  }
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {draft.isSuccess && (
        <ParsingEditor
          key={editorEpoch}
          source={source}
          revision={revision}
          initial={draft.data ?? null}
          advanced={advanced}
          onRefresh={async () => {
            const result = await draft.refetch()
            if (result.error) throw result.error
            setEditorEpoch((value) => value + 1)
          }}
        />
      )}
      <Card>
        <CardHeader>
          <CardTitle>{text('manualWork')}</CardTitle>
          <CardDescription>{text('notActive')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {(action.error || draft.error) && (
            <Alert variant="destructive">
              <AlertDescription>{action.error ?? draft.error?.message}</AlertDescription>
            </Alert>
          )}
          {draft.isPending && <Spinner aria-label={text('loading')} />}
          {draft.data && (
            <p role="status" data-testid="rebase-draft-state" data-state={draft.data.rebase?.state ?? draft.data.validity}>
              {text(draft.data.rebase?.state ?? draft.data.validity)} ·{' '}
              {t('knowledgeHealth.parsing.savedChanges', { count: draft.data.constraintIds.length })}
            </p>
          )}
          {!revision.current && (
            <Alert>
              <AlertDescription>{text('staleSource')}</AlertDescription>
            </Alert>
          )}
          {draft.data?.rebase && (
            <OverrideConflictPanel
              key={`${draft.data.draftId}:${draft.data.rebase.currentVersion}`}
              source={source}
              draft={draft.data}
              onChanged={() => draft.refetch()}
            />
          )}
          {!draft.data?.rebase && revision.current && revision.parentRevisionId && !draft.data && (
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="health-inherit-scope">{text('inheritScope')}</FieldLabel>
                <NativeSelect
                  id="health-inherit-scope"
                  value={inheritWorking ? 'working_draft' : 'applied'}
                  disabled={action.busy}
                  onChange={(event) => setInheritWorking(event.target.value === 'working_draft')}
                >
                  <NativeSelectOption value="applied">{text('appliedOnly')}</NativeSelectOption>
                  {revision.parentDraft && <NativeSelectOption value="working_draft">{text('includeDraft')}</NativeSelectOption>}
                </NativeSelect>
              </Field>
            </FieldGroup>
          )}
          {draft.data && !draft.data.rebase && <p>{text('existingDraft')}</p>}
        </CardContent>
        <CardFooter>
          {!draft.data && revision.current && revision.parentRevisionId && (
            <Button disabled={action.busy || draft.isPending || !!draft.error} onClick={() => void prepare()}>
              {action.busy && <Spinner data-icon="inline-start" />}
              {text('prepare')}
            </Button>
          )}
        </CardFooter>
      </Card>
    </div>
  )
}

function SourceWorkspace({ source, advanced }: { source: SourceRef; advanced: boolean }) {
  const { t } = useTranslation(),
    text = (key: string) => t(`knowledgeHealth.parsing.${key}`)
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]),
    [pinnedRevision, setPinnedRevision] = useState<ParsingRevision | null>(null)
  const workspace = useQuery(
    parsingQuery(source.vaultId, ['workspace', source, cursors.at(-1)], () =>
      window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref: source, pageSize: 50, cursor: cursors.at(-1) })
    )
  )
  const selected =
    workspace.data?.revisions.items.find((revision) => revision.revisionId === pinnedRevision?.revisionId) ??
    pinnedRevision ??
    workspace.data?.revisions.items[0]
  useEffect(() => {
    if (!pinnedRevision && workspace.data?.revisions.items[0]) setPinnedRevision(workspace.data.revisions.items[0])
  }, [pinnedRevision, workspace.data])
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {workspace.isPending && <Spinner aria-label={text('loading')} />}
      {workspace.error && (
        <Alert variant="destructive">
          <AlertDescription>
            {workspace.error.message}
            <Button
              variant="secondary"
              onClick={() => {
                setCursors([undefined])
                void workspace.refetch()
              }}
            >
              {text('refresh')}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {workspace.data && !workspace.data.revisions.items.length && <p role="status">{text('noRevisions')}</p>}
      {selected && (
        <>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="health-revision">{text('revision')}</FieldLabel>
              <NativeSelect
                id="health-revision"
                value={selected.revisionId}
                onChange={(event) => {
                  const next = workspace.data?.revisions.items.find((revision) => revision.revisionId === event.target.value)
                  if (next && next.revisionId !== selected.revisionId)
                    void settingsTransition.request('health-revision:' + next.revisionId, () => setPinnedRevision(next))
                }}
              >
                {!workspace.data?.revisions.items.some((revision) => revision.revisionId === selected.revisionId) && (
                  <NativeSelectOption value={selected.revisionId}>
                    {new Date(selected.createdAt).toLocaleString()} · {text(selected.origin)}
                  </NativeSelectOption>
                )}
                {workspace.data?.revisions.items.map((revision) => (
                  <NativeSelectOption key={revision.revisionId} value={revision.revisionId}>
                    {new Date(revision.createdAt).toLocaleString()} · {text(revision.origin)} ·{' '}
                    {text(revision.current ? 'current' : 'historical')}
                    {workspace.data?.activeRevisionId === revision.revisionId ? ` · ${text('active')}` : ''}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
          </FieldGroup>
          <RevisionDraft key={selected.revisionId} revision={selected} source={source} advanced={advanced} />
        </>
      )}
      <div className="flex gap-2">
        <Button
          variant="secondary"
          disabled={cursors.length < 2}
          onClick={() =>
            void settingsTransition.request('health-revisions:previous', () => {
              setPinnedRevision(null)
              setCursors((pages) => pages.slice(0, -1))
            })
          }
        >
          {text('previous')}
        </Button>
        <Button
          variant="secondary"
          disabled={!workspace.data?.revisions.nextCursor}
          onClick={() => {
            const cursor = workspace.data?.revisions.nextCursor
            if (!cursor) return
            void settingsTransition.request('health-revisions:next', () => {
              setPinnedRevision(null)
              setCursors((pages) => [...pages, cursor])
            })
          }}
        >
          {text('nextRevisions')}
        </Button>
      </div>
      {advanced && (
        <StrategyComparison
          source={source}
          onRefresh={async () => {
            const result = await workspace.refetch()
            if (result.error) throw result.error
          }}
        />
      )}
    </div>
  )
}

export function ParsingTab({ advanced }: { advanced: boolean }) {
  const { t } = useTranslation(),
    text = (key: string) => t(`knowledgeHealth.parsing.${key}`)
  const health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot)
  const [search, setSearch] = useState(''),
    [cursors, setCursors] = useState<(string | undefined)[]>([undefined])
  const sources = useQuery({
    ...sourcesQuery(health.vaultId ?? '', {
      scope: { type: 'current' },
      filters: { search },
      pageSize: 50,
      cursor: cursors.at(-1)
    }),
    enabled: !!health.vaultId
  })
  const source =
    health.prefs.restore.type === 'source' && health.prefs.restore.ref.vaultId === health.vaultId ? health.prefs.restore.ref : null
  return (
    <section className="flex min-w-0 flex-col gap-4" data-testid="health-parsing">
      <FieldGroup className="grid grid-cols-2 gap-2">
        <Field>
          <FieldLabel htmlFor="health-parsing-search">{text('search')}</FieldLabel>
          <Input
            id="health-parsing-search"
            value={search}
            maxLength={8000}
            onChange={(event) => {
              setSearch(event.target.value)
              setCursors([undefined])
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="health-parsing-source">{text('source')}</FieldLabel>
          <NativeSelect
            id="health-parsing-source"
            value={source ? sourceKey(source) : ''}
            disabled={sources.isPending}
            onChange={(event) => {
              const next = sources.data?.items.find((row) => sourceKey(row.ref) === event.target.value)?.ref
              if (next && source && sourceKey(next) === sourceKey(source)) return
              void changeHealthLocation({ restore: next ? { type: 'source', ref: next } : { type: 'list' } })
            }}
          >
            <NativeSelectOption value="">{text('selectSource')}</NativeSelectOption>
            {source && !sources.data?.items.some((row) => sourceKey(row.ref) === sourceKey(source)) && (
              <NativeSelectOption value={sourceKey(source)}>{text('selectedSource')}</NativeSelectOption>
            )}
            {sources.data?.items.map((row) => (
              <NativeSelectOption key={sourceKey(row.ref)} value={sourceKey(row.ref)}>
                {row.title ?? text('untitled')}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      </FieldGroup>
      {sources.error && (
        <Alert variant="destructive">
          <AlertDescription>{sources.error.message}</AlertDescription>
        </Alert>
      )}
      <div className="flex gap-2">
        <Button variant="secondary" disabled={cursors.length < 2} onClick={() => setCursors((pages) => pages.slice(0, -1))}>
          {text('previous')}
        </Button>
        <Button
          variant="secondary"
          disabled={!sources.data?.nextCursor}
          onClick={() => setCursors((pages) => [...pages, sources.data!.nextCursor!])}
        >
          {text('nextSources')}
        </Button>
        <Button
          variant="secondary"
          onClick={() => {
            setCursors([undefined])
            void sources.refetch()
          }}
        >
          {text('refresh')}
        </Button>
      </div>
      {source ? <SourceWorkspace key={sourceKey(source)} source={source} advanced={advanced} /> : <p role="status">{text('empty')}</p>}
    </section>
  )
}
