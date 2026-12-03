import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Streamdown } from 'streamdown'
import type { AnswerEvidenceView, SourceRef } from '@shared/knowledgeHealth'
import type { SourceLocation } from '@shared/ragCore'
import { mapOutsideFences } from '@shared/ui/fences'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from '@/components/ui/empty'
import { Spinner } from '@/components/ui/spinner'
import { useApp } from '@/store/app'
import { healthRequest } from './queries'
import { healthLocation } from './location'
import { useHealthText } from './useHealthText'
import { FeedbackForm, FeedbackHistory } from './FeedbackForm'
import { SourceComparison } from './SourceComparison'
import { ClaimWorkspace } from './ClaimWorkspace'
import { openCitation } from '@/features/chat/citationNavigation'

function selectedAnswer(location: ReturnType<typeof healthLocation.getSnapshot>) {
  if (!location.vaultId) return null
  const explicit = location.session.answerTarget
  if (explicit && !explicit.vaultId) return null
  const vaultId = explicit?.vaultId ?? location.vaultId,
    messageId = explicit?.messageId ?? (location.prefs.restore.type === 'message' ? location.prefs.restore.messageId : null),
    scope = location.session.scope
  if (
    !messageId ||
    !(scope.type === 'all-accessible' || (scope.type === 'current' ? vaultId === location.vaultId : scope.vaultId === vaultId))
  )
    return null
  return { vaultId, messageId, conversationId: explicit?.conversationId ?? null, citationNo: explicit?.citationNo ?? null }
}
function answerOwner(location: ReturnType<typeof healthLocation.getSnapshot>) {
  const target = selectedAnswer(location)
  return JSON.stringify([
    location.vaultId,
    location.authorityGeneration,
    location.session.scope,
    target && [target.vaultId, target.messageId, target.conversationId]
  ])
}

export function EvidenceTab({ advanced = false }: { advanced?: boolean }) {
  const text = useHealthText('evidence'),
    location = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    target = selectedAnswer(location),
    writable = !!target && target.vaultId === location.vaultId && location.session.scope.type !== 'all-accessible'
  return (
    <section className="flex flex-col gap-4" data-testid="health-evidence-tab">
      {!location.vaultId || !target ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{text('empty')}</EmptyTitle>
            <EmptyDescription>{text('emptyHelp')}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <AnswerWorkspace
          key={answerOwner(location)}
          {...target}
          activeVaultId={location.vaultId}
          owner={answerOwner(location)}
          writable={writable}
          generation={location.generation}
          advanced={advanced}
        />
      )}
    </section>
  )
}

function AnswerWorkspace({
  vaultId,
  activeVaultId,
  messageId,
  conversationId,
  owner,
  writable,
  generation,
  citationNo,
  advanced
}: {
  vaultId: string
  activeVaultId: string
  messageId: string
  conversationId: string | null
  owner: string
  writable: boolean
  generation: number
  citationNo: number | null
  advanced: boolean
}) {
  const text = useHealthText('evidence'),
    root = useRef<HTMLDivElement>(null),
    [preview, setPreview] = useState<{ ref: SourceRef; location?: SourceLocation; currentOnly?: true } | null>(null),
    query = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'answer', messageId, owner, generation],
      queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.answerEvidence({ vaultId, messageId })),
      staleTime: 0,
      gcTime: 0,
      retry: false
    }),
    ownerMismatch =
      !!query.data && (query.data.messageId !== messageId || (!!conversationId && query.data.conversationId !== conversationId)),
    view = !query.error && !ownerMismatch ? query.data : undefined,
    readable = !!view && view.state !== 'restricted' && view.answer !== null
  const feedbackProjection = useRef<Pick<AnswerEvidenceView, 'feedback' | 'citations' | 'messageStatus'> | null>(null)
  // This workspace is keyed by answer, scope and authority generation. A page
  // refresh can clear query data without retiring that owner; a denial cannot.
  if (query.error || ownerMismatch || (view && !readable)) feedbackProjection.current = null
  else if (readable) feedbackProjection.current = { feedback: view.feedback, citations: view.citations, messageStatus: view.messageStatus }
  const feedbackView = feedbackProjection.current
  // Keep the independently authorized claim editor mounted through an ordinary
  // parent cache reset, while explicit denials still retire it immediately.
  const claimOwnerReadable = useRef(false)
  if (query.error || ownerMismatch || (view && !readable)) claimOwnerReadable.current = false
  else if (readable) claimOwnerReadable.current = true
  const current = () => answerOwner(healthLocation.getSnapshot()) === owner,
    localOwner = vaultId === activeVaultId
  useEffect(() => {
    if (!readable) setPreview(null)
  }, [readable])
  useEffect(() => {
    if (!citationNo || !readable || preview) return
    const card = root.current?.querySelector<HTMLElement>(`[data-citation-no="${citationNo}"]`)
    card?.scrollIntoView({ block: 'nearest' })
  }, [citationNo, readable, preview])
  const choose = (number: number) => {
    if (!current() || !readable) return
    root.current?.querySelector<HTMLElement>(`[data-citation-no="${number}"]`)?.scrollIntoView({ block: 'nearest' })
    healthLocation.updateSession({ answerTarget: { vaultId, messageId, conversationId: view!.conversationId, citationNo: number } })
  }
  const md = mapOutsideFences(view?.answer ?? '', (part) => part.replace(/\[(\d+)\]/g, '[$1](#answer-cite-$1)'))
  return (
    <div ref={root} className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => void query.refetch()} disabled={query.isFetching}>
          {text('refresh')}
        </Button>
        {view && readable && localOwner && (
          <Button
            variant="secondary"
            onClick={() => void useApp.getState().returnToAnswer({ vaultId, messageId, conversationId: view.conversationId })}
          >
            {text('returnAnswer')}
          </Button>
        )}
      </div>
      {query.isPending && (
        <p role="status">
          <Spinner />
          {text('loading')}
        </p>
      )}
      {(query.isError || ownerMismatch) && (
        <Alert variant="destructive">
          <AlertDescription>{text('error')}</AlertDescription>
        </Alert>
      )}
      {view?.state === 'restricted' && (
        <Alert>
          <AlertDescription>{text('restricted')}</AlertDescription>
        </Alert>
      )}
      {preview && readable ? (
        <div className="flex min-h-[28rem] flex-col">
          {preview.currentOnly && (
            <Alert data-testid="health-evidence-current-source">
              <AlertDescription>{text('currentSourceHelp')}</AlertDescription>
            </Alert>
          )}
          <SourceComparison
            ref={preview.ref}
            location={preview.location}
            conversationId={view.conversationId}
            advanced={advanced}
            onReturn={() => setPreview(null)}
            returnLabel={text('returnEvidence')}
          />
        </div>
      ) : (
        readable && (
          <>
            <Alert>
              <AlertDescription>{text('warning')}</AlertDescription>
            </Alert>
            <div className="grid min-w-0 grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] items-start gap-3">
              <Card className="min-w-0" data-testid="health-evidence-answer">
                <CardHeader>
                  <CardTitle>{text('answer')}</CardTitle>
                  <CardDescription>
                    {text(view.state)} · {text(view.messageStatus)} · {text('unverified')}
                  </CardDescription>
                </CardHeader>
                <CardContent className="chat-md min-w-0 break-words">
                  <Streamdown
                    mode="static"
                    controls={{ code: true, table: true, mermaid: false }}
                    components={{
                      a: ({ href, children }) => {
                        const citation = href?.match(/^#answer-cite-(\d+)$/)
                        return citation ? (
                          <Button variant="link" size="sm" onClick={() => choose(Number(citation[1]))}>
                            [{children}]
                          </Button>
                        ) : (
                          <a href={href} target="_blank" rel="noreferrer">
                            {children}
                          </a>
                        )
                      }
                    }}
                  >
                    {md}
                  </Streamdown>
                </CardContent>
              </Card>
              <section className="flex min-w-0 flex-col gap-3" aria-label={text('citations')}>
                {!view.citations.length && <p>{text('noCitations')}</p>}
                {view.citations.map((item) => {
                  const citation = item.citation,
                    currentRoot: SourceRef | null =
                      citation.parentType === 'web'
                        ? null
                        : {
                            vaultId,
                            entityType: citation.parentType,
                            entityId: citation.parentId
                          },
                    locations =
                      item.snapshot?.selected?.nativeRefs.map((span) => ({
                        ref: { vaultId, entityType: citation.parentType, entityId: citation.parentId } as SourceRef,
                        location: span.location
                      })) ??
                      view.bundles
                        .find(
                          (bundle) =>
                            citation.binding?.state === 'sent' &&
                            citation.binding.evidenceRef.type === 'bundle' &&
                            bundle.bundleId === citation.binding.evidenceRef.bundleId
                        )
                        ?.members.flatMap((member) => {
                          const ref = member.identity.rootRef
                          return ref.entityType === 'web' ? [] : member.identity.spans.map((span) => ({ ref, location: span.location }))
                        }) ??
                      [],
                    uniqueLocations = [...new Map(locations.map((location) => [JSON.stringify(location), location])).values()]
                  return (
                    <Card key={citation.n} data-testid="health-evidence-citation" data-citation-no={citation.n}>
                      <CardHeader>
                        <CardTitle className="break-words">
                          [{citation.n}] {citation.title}
                        </CardTitle>
                        <CardDescription>{text(item.state)}</CardDescription>
                      </CardHeader>
                      <CardContent className="flex min-w-0 flex-col gap-2">
                        {item.snapshot ? (
                          <>
                            <p>{text(item.snapshot.sendCertification)}</p>
                            {advanced && (
                              <details data-testid="health-citation-technical">
                                <summary>{text('technicalDetails')}</summary>
                                <p className="text-xs break-all">{item.snapshot.contentHash}</p>
                                {citation.locator && <p className="break-all">{citation.locator}</p>}
                              </details>
                            )}
                            <details open>
                              <summary>
                                {text(
                                  item.snapshot.selected?.fieldSelection
                                    ? 'nativeFieldText'
                                    : citation.binding?.state === 'sent' && citation.binding.evidenceRef.type === 'bundle'
                                      ? 'derivedText'
                                      : 'originalText'
                                )}
                              </summary>
                              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{item.snapshot.originalText}</pre>
                            </details>
                            {item.snapshot.sentText !== item.snapshot.originalText && (
                              <details>
                                <summary>{text('sentText')}</summary>
                                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{item.snapshot.sentText}</pre>
                              </details>
                            )}
                          </>
                        ) : (
                          <p>{text(item.state)}</p>
                        )}
                        {citation.parentType === 'web' ? (
                          <>
                            <p>{text('webSourceHelp')}</p>
                            <Button
                              size="sm"
                              disabled={
                                (!localOwner && !citation.url) ||
                                (!citation.url && (!citation.parentId || !!citation.snippetOnly || citation.parentId.startsWith('tmp-')))
                              }
                              onClick={() => {
                                if (!current()) return
                                if (localOwner) openCitation(citation, view.conversationId)
                                else if (citation.url) useApp.getState().openBrowser(citation.url)
                              }}
                            >
                              {text('webSource')}
                            </Button>
                          </>
                        ) : uniqueLocations.length ? (
                          uniqueLocations.map((position, index) => (
                            <div key={index} className="flex flex-col items-start gap-1">
                              <p className="break-all text-xs">
                                {text(
                                  position.location.validationStatus !== 'verified'
                                    ? 'recordedLocationLimited'
                                    : position.location.precision === 'exact'
                                      ? 'recordedLocationExact'
                                      : 'recordedLocationVerified'
                                )}
                              </p>
                              {advanced && (
                                <details>
                                  <summary>{text('technicalDetails')}</summary>
                                  <p className="break-all text-xs">
                                    {position.location.kind} · {position.location.precision} · {position.location.validationStatus}
                                  </p>
                                </details>
                              )}
                              <Button size="sm" onClick={() => setPreview(position)}>
                                {text('source')}
                              </Button>
                            </div>
                          ))
                        ) : (
                          <>
                            <p>{text('noLocation')}</p>
                            {currentRoot && (
                              <Button
                                size="sm"
                                onClick={() =>
                                  setPreview({
                                    ref: currentRoot,
                                    currentOnly: true
                                  })
                                }
                              >
                                {text('currentSource')}
                              </Button>
                            )}
                          </>
                        )}
                      </CardContent>
                    </Card>
                  )
                })}
              </section>
            </div>
            <Card data-testid="health-reading-inspection">
              <CardHeader>
                <CardTitle>{text('reading')}</CardTitle>
                <CardDescription>{text('readingHelp')}</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                {view.assessment ? (
                  <>
                    <p>
                      {text('relevance')}: {text(view.assessment.relevance.state)}
                    </p>
                    {advanced && (
                      <p>
                        {text('facets')}:{' '}
                        {view.assessment.facets.map((facet) => `${facet.id}: ${text(facet.state)}`).join(' · ') || text('unknown')}
                      </p>
                    )}
                    <p>
                      {text('completeness')}: {text(view.assessment.sourceCompleteness)}
                    </p>
                    {view.assessment.answerSupport.modelCheck ? (
                      <p className="flex flex-wrap items-center gap-2" data-testid="health-answer-model-support">
                        <span>{text('modelSupport')}</span>
                        <Badge variant="secondary">
                          {text(
                            {
                              supported: 'modelSupported',
                              partial: 'modelPartialSupport',
                              unsupported: 'modelUnsupported'
                            }[view.assessment.answerSupport.modelCheck.state]
                          )}
                        </Badge>
                      </p>
                    ) : (
                      <p>
                        {text('support')}: {text(view.assessment.answerSupport.state)}
                      </p>
                    )}
                  </>
                ) : (
                  <p>{text('unknown')}</p>
                )}
                {view.readingInspection ? (
                  <>
                    <p>
                      {text('lookup')}: {text(view.readingInspection.lookup.state)}
                    </p>
                    {view.readingInspection.inputs.map((input, index) => (
                      <section key={index} className="flex flex-wrap gap-2">
                        <span className="break-all">
                          {view.coverage.find(
                            (item) =>
                              item.ref.entityType === input.rootRef.entityType &&
                              item.ref.entityId === input.rootRef.entityId &&
                              item.ref.vaultId === input.rootRef.vaultId
                          )?.title ?? text('unknown')}
                        </span>
                        <Badge variant="secondary">{text(input.reading.state)}</Badge>
                        <Badge variant="secondary">{text(input.lookup.state)}</Badge>
                      </section>
                    ))}
                    {view.readingInspection.checks.map((check, index) => (
                      <section key={index} className="flex flex-col gap-1">
                        <p className="break-all">
                          {text('checked')}
                          {advanced && (
                            <>
                              {' '}
                              · {check.textView} · {check.textRange.start}–{check.textRange.end} · {check.unitId}
                            </>
                          )}
                        </p>
                        {check.identifiers.map((identifier) => (
                          <p key={identifier.normalized}>
                            {identifier.normalized}: {text(identifier.state)}
                          </p>
                        ))}
                      </section>
                    ))}
                    {view.evidence
                      .filter((item) => item.fieldSelection)
                      .map((item) => (
                        <section key={item.evidenceId} className="flex flex-col gap-1" data-testid="health-evidence-native-fields">
                          <p>{text('nativeFieldsChecked')}</p>
                          {item.fieldSelection!.fields.map((field, index) => (
                            <p key={index} className="break-all">
                              {field.nativeRef.location.kind === 'sheet'
                                ? `${field.nativeRef.location.sheetName}!${field.nativeRef.location.region}`
                                : advanced
                                  ? field.nativeRef.unitId
                                  : text('nativeUnit')}{' '}
                              · {field.fields.join(', ')}
                            </p>
                          ))}
                          <p>{text('nativeFieldsHelp')}</p>
                        </section>
                      ))}
                  </>
                ) : (
                  <p>{text('unknown')}</p>
                )}
                {advanced && (
                  <>
                    <details>
                      <summary>{text('ledger')}</summary>
                      {view.ledger?.entries.map((entry) => (
                        <p key={entry.citationNo}>
                          [{entry.citationNo}] {text(entry.retired ? 'retired' : 'registered')}
                        </p>
                      )) ?? text('unknown')}
                    </details>
                    <details>
                      <summary>{text('attempts')}</summary>
                      {!view.attempts.length && <p>{text('unknown')}</p>}
                      {view.attempts.map((attempt) => (
                        <p key={attempt.attemptId}>
                          {attempt.protocol} · {text(attempt.sendStatus)} · HTTP {attempt.httpStatus ?? text('unknown')} ·{' '}
                          {attempt.citationNos.map((number) => `[${number}]`).join(' ')}
                        </p>
                      ))}
                    </details>
                    {!!view.reasonCodes.length && (
                      <details>
                        <summary>{text('details')}</summary>
                        <p className="break-all">{view.reasonCodes.join(' · ')}</p>
                      </details>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          </>
        )
      )}
      {advanced && claimOwnerReadable.current && <ClaimWorkspace vaultId={vaultId} messageId={messageId} />}
      {writable ? (
        <FeedbackForm
          vaultId={vaultId}
          messageId={messageId}
          choices={feedbackView?.citations ?? []}
          records={feedbackView?.feedback ?? []}
          disabled={!feedbackView || feedbackView.messageStatus === 'streaming'}
          writeDisabled={!readable || query.isFetching}
          onSaved={() => void query.refetch()}
        />
      ) : (
        <FeedbackHistory records={feedbackView?.feedback ?? []} />
      )}
    </div>
  )
}
