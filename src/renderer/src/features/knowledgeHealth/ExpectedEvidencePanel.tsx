import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ExpectedEvidenceDiagnosis, SourceRef } from '@shared/knowledgeHealth'
import type { SourceSpanRef } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { sourcesQuery, sourceKey } from './queries'
import { parsingQuery, useParsingAction } from './parsingQueries'
import { changeHealthLocation } from './location'
import { useHealthText } from './useHealthText'

function PageButtons({ previous, next, onPrevious, onNext }: { previous: boolean; next: boolean; onPrevious(): void; onNext(): void }) {
  const text = useHealthText('retrieval')
  return (
    <div className="flex gap-2">
      <Button variant="secondary" disabled={!previous} onClick={onPrevious}>
        {text('previous')}
      </Button>
      <Button variant="secondary" disabled={!next} onClick={onNext}>
        {text('next')}
      </Button>
    </div>
  )
}

function UnitPicker({
  source,
  revisionId,
  onAdd,
  disabled
}: {
  source: SourceRef
  revisionId: string
  onAdd(span: SourceSpanRef): void
  disabled: boolean
}) {
  const text = useHealthText('retrieval'),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [unitId, setUnitId] = useState(''),
    [spanIndex, setSpanIndex] = useState(0),
    units = useQuery(
      parsingQuery(source.vaultId, ['diagnostic-units', source, revisionId, pages.at(-1)], () =>
        window.jiwei.knowledgeHealth.unitMap({ ref: source, revisionId, pageSize: 50, cursor: pages.at(-1) })
      )
    ),
    selected = units.data?.units.items.find((unit) => unit.unitId === unitId) ?? units.data?.units.items[0],
    spans = selected ? (selected.orderedSpans.length ? selected.orderedSpans : selected.nativeRefs) : [],
    span = spans[spanIndex] ?? spans[0]
  return (
    <div className="flex flex-col gap-2">
      {units.error && <p role="alert">{units.error.message}</p>}
      <Field>
        <FieldLabel htmlFor="health-expected-unit">{text('expectedUnit')}</FieldLabel>
        <NativeSelect
          id="health-expected-unit"
          value={selected?.unitId ?? ''}
          disabled={disabled || !selected}
          onChange={(event) => {
            setUnitId(event.target.value)
            setSpanIndex(0)
          }}
        >
          {!selected && <NativeSelectOption value="">{text('noUnits')}</NativeSelectOption>}
          {units.data?.units.items.map((unit) => {
            const ids = new Set([...unit.orderedSpans, ...unit.nativeRefs].map((item) => item.unitId)),
              excerpt = units.data?.texts.find((item) => ids.has(item.span.unitId))?.text
            return (
              <NativeSelectOption key={unit.unitId} value={unit.unitId}>
                {unit.kind} · {excerpt?.slice(0, 100) ?? unit.unitId}
              </NativeSelectOption>
            )
          })}
        </NativeSelect>
      </Field>
      {spans.length > 1 && (
        <Field>
          <FieldLabel htmlFor="health-expected-span">{text('expectedRange')}</FieldLabel>
          <NativeSelect
            id="health-expected-span"
            value={spans.indexOf(span)}
            disabled={disabled}
            onChange={(event) => setSpanIndex(Number(event.target.value))}
          >
            {spans.map((item, index) => (
              <NativeSelectOption key={index} value={index}>
                {index + 1} · {item.location.kind} · {item.view}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      )}
      <PageButtons
        previous={pages.length > 1}
        next={!!units.data?.units.nextCursor}
        onPrevious={() => {
          setPages((value) => value.slice(0, -1))
          setUnitId('')
          setSpanIndex(0)
        }}
        onNext={() => {
          if (units.data?.units.nextCursor) {
            setPages((value) => [...value, units.data.units.nextCursor!])
            setUnitId('')
            setSpanIndex(0)
          }
        }}
      />
      <Button variant="secondary" disabled={disabled || !span} onClick={() => span && onAdd(span)}>
        {text('addExpected')}
      </Button>
    </div>
  )
}

function RevisionPicker({ source, onAdd, disabled }: { source: SourceRef; onAdd(span: SourceSpanRef): void; disabled: boolean }) {
  const text = useHealthText('retrieval'),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [revisionId, setRevisionId] = useState(''),
    workspace = useQuery(
      parsingQuery(source.vaultId, ['diagnostic-revisions', source, pages.at(-1)], () =>
        window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref: source, pageSize: 50, cursor: pages.at(-1) })
      )
    ),
    selected = workspace.data?.revisions.items.find((revision) => revision.revisionId === revisionId) ?? workspace.data?.revisions.items[0]
  return (
    <div className="flex flex-col gap-2">
      {workspace.error && <p role="alert">{workspace.error.message}</p>}
      <Field>
        <FieldLabel htmlFor="health-expected-revision">{text('expectedRevision')}</FieldLabel>
        <NativeSelect
          id="health-expected-revision"
          value={selected?.revisionId ?? ''}
          disabled={disabled || !selected}
          onChange={(event) => setRevisionId(event.target.value)}
        >
          {!selected && <NativeSelectOption value="">{text('noRevisions')}</NativeSelectOption>}
          {workspace.data?.revisions.items.map((revision) => (
            <NativeSelectOption key={revision.revisionId} value={revision.revisionId}>
              {new Date(revision.createdAt).toLocaleString()} · {text(revision.origin)} ·{' '}
              {text(revision.current ? 'current' : 'historical')}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      <PageButtons
        previous={pages.length > 1}
        next={!!workspace.data?.revisions.nextCursor}
        onPrevious={() => {
          setPages((value) => value.slice(0, -1))
          setRevisionId('')
        }}
        onNext={() => {
          if (workspace.data?.revisions.nextCursor) {
            setPages((value) => [...value, workspace.data.revisions.nextCursor!])
            setRevisionId('')
          }
        }}
      />
      {selected && (
        <UnitPicker key={selected.revisionId} source={source} revisionId={selected.revisionId} onAdd={onAdd} disabled={disabled} />
      )}
    </div>
  )
}

export function ExpectedEvidencePanel({ vaultId, runId, conversationId }: { vaultId: string; runId: string; conversationId?: string }) {
  const text = useHealthText('retrieval'),
    action = useParsingAction(),
    [search, setSearch] = useState(''),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [selectedSource, setSelectedSource] = useState(''),
    [spans, setSpans] = useState<SourceSpanRef[]>([]),
    [diagnosis, setDiagnosis] = useState<ExpectedEvidenceDiagnosis | null>(null),
    sources = useQuery(
      sourcesQuery(vaultId, { scope: { type: 'vault', vaultId }, filters: { search }, pageSize: 50, cursor: pages.at(-1) })
    ),
    source = sources.data?.items.find((item) => sourceKey(item.ref) === selectedSource) ?? sources.data?.items[0]
  const diagnose = async () => {
    const result = await action.run(() => window.jiwei.knowledgeHealth.runDetail({ vaultId, runId, conversationId, expectedSpans: spans }))
    if (result) setDiagnosis(result.expectedEvidence ?? null)
  }
  return (
    <Card data-testid="health-expected-evidence">
      <CardHeader>
        <CardTitle>{text('expectedEvidence')}</CardTitle>
        <CardDescription>{text('expectedHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        {(sources.error || action.error) && (
          <Alert variant="destructive">
            <AlertDescription>{sources.error?.message ?? action.error}</AlertDescription>
          </Alert>
        )}
        <Field>
          <FieldLabel htmlFor="health-expected-source-search">{text('findExpectedSource')}</FieldLabel>
          <Input
            id="health-expected-source-search"
            value={search}
            maxLength={8000}
            onChange={(event) => {
              setSearch(event.target.value)
              setPages([undefined])
              setSelectedSource('')
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="health-expected-source">{text('expectedSource')}</FieldLabel>
          <NativeSelect
            id="health-expected-source"
            value={source ? sourceKey(source.ref) : ''}
            disabled={!source || action.busy}
            onChange={(event) => setSelectedSource(event.target.value)}
          >
            {!source && <NativeSelectOption value="">{text('noSources')}</NativeSelectOption>}
            {sources.data?.items.map((item) => (
              <NativeSelectOption key={sourceKey(item.ref)} value={sourceKey(item.ref)}>
                {item.title ?? text('unknown')}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        <PageButtons
          previous={pages.length > 1}
          next={!!sources.data?.nextCursor}
          onPrevious={() => {
            setPages((value) => value.slice(0, -1))
            setSelectedSource('')
          }}
          onNext={() => {
            if (sources.data?.nextCursor) {
              setPages((value) => [...value, sources.data.nextCursor!])
              setSelectedSource('')
            }
          }}
        />
        {source && (
          <RevisionPicker
            key={sourceKey(source.ref)}
            source={source.ref}
            disabled={action.busy || spans.length >= 200}
            onAdd={(span) => {
              setSpans((value) => (value.some((item) => JSON.stringify(item) === JSON.stringify(span)) ? value : [...value, span]))
              setDiagnosis(null)
            }}
          />
        )}
        {!!spans.length && (
          <div className="flex flex-col gap-2">
            <p>
              {text('selectedRanges')}: {spans.length}/200
            </p>
            {spans.map((span, index) => (
              <div key={index} className="flex flex-wrap items-center gap-2">
                <span>
                  {index + 1} · {span.location.kind} · {span.view}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={action.busy}
                  onClick={() => {
                    setSpans((value) => value.filter((_, i) => i !== index))
                    setDiagnosis(null)
                  }}
                >
                  {text('removeRange')}
                </Button>
              </div>
            ))}
            <Button data-testid="health-expected-diagnose" disabled={action.busy} onClick={() => void diagnose()}>
              {text('diagnoseExpected')}
            </Button>
          </div>
        )}
        {diagnosis && (
          <div data-testid="health-expected-result" className="flex flex-col gap-3">
            <p role="status">
              {text(diagnosis.state)} · {text('diagnosisNoCalls')}
            </p>
            {diagnosis.items.map((item, index) => (
              <div key={index} className="flex flex-col items-start gap-2 rounded-md border p-3">
                <p>
                  {index + 1} · {text(item.state)}
                </p>
                <p>
                  {text('sendState')}: {text(item.sendStatus)} · {text('supportUnknown')}
                </p>
                <p className="break-words">{item.reasonCodes.join(' · ')}</p>
                {item.repairTarget && (
                  <Button
                    variant="secondary"
                    onClick={() => void changeHealthLocation({ tab: 'parsing', restore: { type: 'source', ref: item.repairTarget! } })}
                  >
                    {text('repairSource')}
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
