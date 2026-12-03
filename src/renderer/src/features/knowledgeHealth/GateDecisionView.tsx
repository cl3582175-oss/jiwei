import type { GateDecision } from '@shared/knowledgeHealth'
import { useTranslation } from 'react-i18next'
import { Card, CardHeader, CardTitle, CardContent, CardDescription } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'
import { useHealthText } from './useHealthText'

export function GateDecisionView({ decision, advanced }: { decision: GateDecision | null; advanced: boolean }) {
  const text = useHealthText('gate')
  const { t } = useTranslation()
  const reasons = new Set([
    ...(decision?.reasons ?? []),
    ...(decision?.rules.flatMap((rule) => (rule.reasonCode ? [rule.reasonCode] : [])) ?? []),
    ...(decision?.caseVerdicts.flatMap((value) => value.reasons) ?? [])
  ])
  const explanations = new Set(
    [...reasons].map((reason) => t(`knowledgeHealth.gateReasons.${reason}`, { defaultValue: t('knowledgeHealth.gateReasonReview') }))
  )
  return (
    <Card data-testid="gate-decision" data-decision={decision?.decision ?? 'not_collected'}>
      <CardHeader>
        <CardTitle>{advanced ? text('gate') : t('knowledgeHealth.releaseCheck')}</CardTitle>
        <CardDescription>{text('decisionHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        <Badge variant="secondary">{text(decision?.decision ?? 'notChecked')}</Badge>
        {explanations.size > 0 && (
          <ul>
            {[...explanations].map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        )}
        {decision && advanced && (
          <details>
            <summary>{text('technicalDetails')}</summary>
            <p className="break-all text-xs">
              {text('policy')}: {decision.policyVersion ?? text('unknown')}
            </p>
            <ul>
              {decision.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
            {!!decision.rules.length && (
              <Table>
                <TableHeader>
                  <TableRow>
                    {['metric', 'value', 'denominator', 'verdict', 'reason'].map((name) => (
                      <TableHead key={name}>{text(name)}</TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {decision.rules.map((rule, index) => (
                    <TableRow key={index}>
                      <TableCell className="break-all">{rule.metric}</TableCell>
                      <TableCell>{rule.value.state === 'known' ? rule.value.value : text('unknown')}</TableCell>
                      <TableCell>{rule.denominator}</TableCell>
                      <TableCell>{text(rule.verdict)}</TableCell>
                      <TableCell>{rule.reasonCode ?? text('unknown')}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            {!!decision.caseVerdicts.length && (
              <details>
                <summary>{text('caseVerdicts')}</summary>
                <ul className="flex flex-col gap-2">
                  {decision.caseVerdicts.map((value) => (
                    <li key={value.caseId} className="break-all text-sm">
                      {value.caseId} · {text(value.verdict)}
                      {value.reasons.length ? ` · ${value.reasons.join(' · ')}` : ''}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </details>
        )}
      </CardContent>
    </Card>
  )
}
