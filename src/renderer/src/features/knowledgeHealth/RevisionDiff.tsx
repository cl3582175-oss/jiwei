import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { diffLines } from 'diff'
import type { SourceRef } from '@shared/knowledgeHealth'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { useGovernanceRevisions } from './governanceRevisions'
import { useHealthText } from './useHealthText'
import { TechnicalDetails } from './TechnicalDetails'

export type VersionSelection = { revisionId: string; at: number }

export function RevisionDiff({
  source,
  before,
  after,
  advanced = false
}: {
  source: SourceRef
  before: VersionSelection
  after: VersionSelection
  advanced?: boolean
}) {
  const text = useHealthText('governance'),
    { i18n } = useTranslation(),
    reader = useGovernanceRevisions(source, [before.revisionId, after.revisionId])
  const difference = useMemo(() => {
    if (reader.views.length !== 2) return null
    const texts = reader.views.map((view) =>
      view
        .sourceIR!.nodes.filter((node) => node.text !== null)
        .map((node) => node.text)
        .join('\n')
    )
    if (texts.some((value) => value.length > 200_000)) return { error: 'RESOURCE_LIMIT' }
    if (reader.views.some((view) => !view.sourceIR!.nodes.some((node) => node.text !== null))) return { error: 'NO_PAYLOAD' }
    const changes = diffLines(texts[0], texts[1], { timeout: 200, maxEditLength: 4000 })
    return changes ? { changes } : { error: 'RESOURCE_LIMIT' }
  }, [reader.views])
  const failure = reader.error ?? difference?.error
  return (
    <Card data-testid="governance-revision-diff">
      <CardHeader>
        <CardTitle>{text('comparison')}</CardTitle>
        <CardDescription>{text('textOnly')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        <div className="text-sm">
          <p>{text('comparisonBeforeAt', { date: new Date(before.at).toLocaleString(i18n.language) })}</p>
          <p>{text('comparisonAfterAt', { date: new Date(after.at).toLocaleString(i18n.language) })}</p>
        </div>
        {advanced && (
          <TechnicalDetails>
            <p>{before.revisionId}</p>
            <p>{after.revisionId}</p>
          </TechnicalDetails>
        )}
        {reader.loading && <Spinner aria-label={text('loading')} />}
        {failure && (
          <Alert variant="destructive">
            <AlertDescription>{text(failure === 'RESOURCE_LIMIT' ? 'comparisonTooLarge' : 'historicalBodyUnavailable')}</AlertDescription>
            {advanced && <TechnicalDetails>{failure}</TechnicalDetails>}
          </Alert>
        )}
        {difference?.changes && (
          <>
            {!difference.changes.some((change) => change.added || change.removed) && <p role="status">{text('noDifference')}</p>}
            <div className="max-h-[32rem] overflow-auto rounded-md border font-mono text-xs" data-testid="governance-diff-text">
              {difference.changes.map((change, index) => (
                <div
                  key={index}
                  className={
                    change.added
                      ? 'border-l-4 border-emerald-600 bg-emerald-500/10 p-2'
                      : change.removed
                        ? 'border-l-4 border-red-600 bg-red-500/10 p-2'
                        : 'border-l-4 border-transparent p-2'
                  }
                  data-change={change.added ? 'added' : change.removed ? 'removed' : 'unchanged'}
                >
                  <span className="font-sans text-xs">{text(change.added ? 'added' : change.removed ? 'removed' : 'unchanged')}</span>
                  <pre className="whitespace-pre-wrap break-words">{change.value}</pre>
                </div>
              ))}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}
