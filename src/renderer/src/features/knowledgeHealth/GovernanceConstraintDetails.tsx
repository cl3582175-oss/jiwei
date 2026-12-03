import type { GovernanceTarget, LineagePage } from '@shared/knowledgeGovernance'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { sourceKey } from './queries'
import { useHealthText } from './useHealthText'
import { governanceTargetId } from './governanceTargets'
import { TechnicalDetails } from './TechnicalDetails'
import { readableSpanPosition } from './DraftPatchValue'

/** The public draft DTO does not map a constraint ID to a patch. Only already
 * recorded, verified edges can name an owning draft or a native anchor here. */
export function GovernanceConstraintDetails({
  target,
  page,
  advanced = false,
  onOpen,
  onClose
}: {
  target: Extract<GovernanceTarget, { type: 'constraint' }>
  page: LineagePage
  advanced?: boolean
  onOpen: (target: GovernanceTarget) => void
  onClose: () => void
}) {
  const text = useHealthText('governance'),
    restricted = page.subject.visibility === 'restricted' || page.coverage.state === 'restricted',
    sameRoot = (ref: typeof target.ref, revisionId: string) => sourceKey(ref) === sourceKey(target.ref) && revisionId === target.revisionId,
    matches = (value: GovernanceTarget) =>
      value.type === 'constraint' && sameRoot(value.ref, value.revisionId) && value.constraintId === target.constraintId,
    drafts = page.items.filter(
      (edge) =>
        edge.visibility === 'available' &&
        edge.validation === 'verified' &&
        edge.relation === 'contains' &&
        matches(edge.to) &&
        edge.from.type === 'draft' &&
        sameRoot(edge.from.ref, edge.from.revisionId)
    ),
    anchors = page.items.filter(
      (edge) =>
        edge.visibility === 'available' &&
        edge.validation === 'verified' &&
        edge.relation === 'bound_to' &&
        matches(edge.from) &&
        edge.to.type === 'unit' &&
        edge.to.span.rootRef.entityType !== 'web' &&
        sameRoot(edge.to.span.rootRef, edge.to.span.revisionId)
    ),
    reasons = [
      ...new Set(
        page.items.filter((edge) => matches(edge.from) || matches(edge.to)).flatMap((edge) => (edge.reasonCode ? [edge.reasonCode] : []))
      )
    ]
  return (
    <Card data-testid="governance-constraint-details">
      <CardHeader>
        <CardTitle>{text('constraint')}</CardTitle>
        <CardDescription>{text('constraintBodyUnavailable')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col items-start gap-3">
        <Button variant="secondary" onClick={onClose}>
          {text('close')}
        </Button>
        {restricted ? (
          <Alert>
            <AlertDescription>{text('restricted')}</AlertDescription>
          </Alert>
        ) : (
          <>
            <p className="text-sm text-muted">{text('partialHelp')}</p>
            {!drafts.length && !anchors.length && <p role="status">{text('constraintRelationsMissing')}</p>}
            {drafts.map((edge) => (
              <Button
                key={edge.id}
                variant="outline"
                className="h-auto whitespace-normal break-all"
                data-testid="governance-constraint-draft"
                onClick={() => onOpen(edge.from)}
              >
                {text('savedDraft')}
              </Button>
            ))}
            {anchors.map((edge) => (
              <Button
                key={edge.id}
                variant="outline"
                className="h-auto whitespace-normal break-all"
                data-testid="governance-constraint-anchor"
                onClick={() => onOpen(edge.to)}
              >
                {edge.to.type === 'unit' ? readableSpanPosition(edge.to.span) || text('locateRecordedUnit') : text('locateRecordedUnit')}
              </Button>
            ))}
            {advanced && (
              <TechnicalDetails>
                <p>{target.constraintId}</p>
                <ul>
                  {drafts.map((edge) => (
                    <li key={edge.id}>{governanceTargetId(edge.from)}</li>
                  ))}
                  {anchors.map((edge) => (
                    <li key={edge.id}>{governanceTargetId(edge.to)}</li>
                  ))}
                  {reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              </TechnicalDetails>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}
