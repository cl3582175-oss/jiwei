import { useTranslation } from 'react-i18next'
import type { HealthSourceRow, Measured, SourceRef, SourceStatus } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import { Badge } from '@/components/ui/badge'
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from '@/components/ui/empty'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableCaption } from '@/components/ui/table'
import { sourceKey } from './queries'
import { CapabilityFacts } from './CapabilityFacts'

export function useOverviewText() {
  const { t, i18n } = useTranslation()
  const text = (key: string, values?: Record<string, string | number>) => t(`knowledgeHealth.overview.${key}`, values)
  const status = (value: SourceStatus) => t(`knowledgeHealth.sourceStatus.${value}`)
  const reason = (code: string | null | undefined) => (code ? text(`reasons.${code}`, { defaultValue: '' }) : '')
  const measured = (value: Measured<number> | undefined, date = false): string => {
    if (!value) return text('unmeasured')
    if (value.state === 'known') return date ? new Date(value.value).toLocaleString(i18n.language) : String(value.value)
    return [
      text(value.state === 'unknown' ? 'unmeasured' : value.state === 'not_applicable' ? 'notApplicable' : value.state),
      reason(value.reasonCode)
    ]
      .filter(Boolean)
      .join(' · ')
  }
  const label = (value: string) => t(`knowledgeHealth.sourceLabels.${value}`, { defaultValue: value })
  return { text, status, measured, label, reason }
}
export function SourceList({
  rows,
  onSelect,
  advanced,
  vaultName
}: {
  rows: HealthSourceRow[]
  onSelect: (ref: SourceRef) => void
  advanced: boolean
  vaultName?: (id: string) => string
}) {
  const { text, status, measured, reason } = useOverviewText()
  if (!rows.length)
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>{text('noSources')}</EmptyTitle>
          <EmptyDescription>{text('noSourcesDescription')}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  return (
    <Table data-testid="health-source-list">
      <TableCaption>{text('measureNote')}</TableCaption>
      <TableHeader>
        <TableRow>
          {['name', 'format', 'issueCount', 'stage', 'lastCheck', 'actions'].map((key) => (
            <TableHead key={key}>{text(key)}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={sourceKey(row.ref)} data-source-key={sourceKey(row.ref)} data-vault-id={row.ref.vaultId}>
            <TableCell className="max-w-48 whitespace-normal break-words">
              <Button variant="link" size="auto" onClick={() => onSelect(row.ref)}>
                {row.title ?? text('unnamed')}
              </Button>
              {vaultName && <p className="text-xs text-muted-foreground">{vaultName(row.ref.vaultId)}</p>}
              {advanced && (
                <details className="text-xs text-muted-foreground">
                  <summary>{text('technicalDetails')}</summary>
                  <p>{row.ref.vaultId}</p>
                  <p>
                    {row.ref.entityType} · {row.ref.entityId}
                  </p>
                  {row.issueCount.state !== 'known' && <p>{row.issueCount.reasonCode}</p>}
                  {row.checkedAt.state !== 'known' && <p>{row.checkedAt.reasonCode}</p>}
                </details>
              )}
            </TableCell>
            <TableCell className="max-w-56 whitespace-normal">
              {row.format}
              <CapabilityFacts capabilities={row.capabilities} text={text} reason={reason} advanced={advanced} compact />
            </TableCell>
            <TableCell>{measured(row.issueCount)}</TableCell>
            <TableCell>
              <Badge variant={row.status === 'failed' ? 'destructive' : 'secondary'}>{status(row.status)}</Badge>
            </TableCell>
            <TableCell className="whitespace-normal">{measured(row.checkedAt, true)}</TableCell>
            <TableCell>
              <Button size="sm" data-health-source-trigger={sourceKey(row.ref)} onClick={() => onSelect(row.ref)}>
                {text('openDetail')}
              </Button>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
export function HealthPagination({
  cursors,
  next,
  onChange
}: {
  cursors: (string | undefined)[]
  next: string | null | undefined
  onChange: (cursors: (string | undefined)[]) => void
}) {
  const { text } = useOverviewText()
  return (
    <nav className="flex flex-wrap items-center justify-between gap-2" aria-label={text('page', { page: cursors.length })}>
      <Button size="sm" disabled={cursors.length < 2} onClick={() => onChange(cursors.slice(0, -1))}>
        {text('previous')}
      </Button>
      <span className="text-xs text-muted-foreground">{text('page', { page: cursors.length })}</span>
      <Button
        size="sm"
        disabled={!next}
        onClick={() => {
          if (next) onChange([...cursors, next])
        }}
      >
        {text('next')}
      </Button>
    </nav>
  )
}
