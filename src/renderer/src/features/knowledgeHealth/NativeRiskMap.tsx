import type { SourceLocation } from '@shared/ragCore'
import { useState, type ReactNode } from 'react'
import type { HealthSourceDetail, HealthIssue } from '@shared/knowledgeHealth'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/shadcn-button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { nativeLocation, projectNativeRisk, type NativeRiskUnit } from './nativeRisk'
import { useOverviewText } from './SourceList'
const flagLabels = {
  expected: 'riskExpected',
  represented: 'riskRepresented',
  lexicalIndexed: 'riskLexicalIndexed',
  vectorIndexed: 'riskVectorIndexed',
  unknown: 'riskUnknown',
  unavailable: 'riskUnavailable',
  explicitlyExcluded: 'riskExcluded'
}
export function NativeRiskMap({
  detail,
  advanced,
  renderIssue,
  onLocate
}: {
  detail: HealthSourceDetail
  advanced: boolean
  renderIssue: (issue: HealthIssue) => ReactNode
  onLocate?: (location: SourceLocation) => void
}) {
  const { text } = useOverviewText()
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const map = projectNativeRisk(detail.ref, detail.activeRevisionId, detail.inventory, detail.nativeRisks)
  const selected = map.units.find((unit) => unit.key === selectedKey) ?? map.units[0]
  const flags = (unit: NativeRiskUnit) =>
    unit.flags.map((flag) => (
      <Badge key={flag} variant="outline">
        {text(flagLabels[flag])}
      </Badge>
    ))
  const provenance = (unit: NativeRiskUnit) => (
    <div className="flex flex-col gap-1 break-all text-xs">
      <p>
        {text('representation')}: {text(unit.span.view)}
      </p>
      {advanced && (
        <details>
          <summary>{text('technicalDetails')}</summary>
          {text('activeRevision')}: {unit.span.revisionId}
        </details>
      )}
      <p>
        {text('precision')}: {[...new Set(unit.spans.map((span) => text(span.location.precision)))].join(' / ')} · {text('validation')}:{' '}
        {text(unit.span.location.validationStatus)}
      </p>
    </div>
  )
  return (
    <section aria-label={text('risks')} className="flex flex-col gap-3" data-testid="health-native-risk-map">
      <h3>{text('risks')}</h3>
      <p className="text-xs text-muted-foreground">{text('riskCompletenessUnknown')}</p>
      {!map.units.length ? (
        <p role="status">{text('riskMapUnavailable')}</p>
      ) : (
        <>
          <ToggleGroup
            type="single"
            value={selected?.key ?? ''}
            onValueChange={(key) => {
              if (key) setSelectedKey(key)
            }}
            aria-label={text('riskSelect')}
            className="grid grid-cols-1 gap-2 sm:grid-cols-2"
            variant="outline"
          >
            {map.units.map((unit) => (
              <ToggleGroupItem
                key={unit.key}
                value={unit.key}
                className="h-auto min-h-12 min-w-0 flex-col items-start whitespace-normal p-2 text-start"
                data-native-unit={nativeLocation(unit.span.location) ?? ''}
              >
                <span className="break-all">{nativeLocation(unit.span.location)}</span>
                <span className="text-xs">
                  {text(unit.span.view)} · {text('issueCount')}: {unit.issues.length}
                </span>
                <span className="text-xs">
                  {unit.flags
                    .filter((flag) => ['unknown', 'unavailable', 'explicitlyExcluded'].includes(flag))
                    .map((flag) => text(flagLabels[flag]))
                    .join(' · ') || text('checkCompleteness')}
                </span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <details>
            <summary>{text('riskTable')}</summary>
            <Table data-testid="health-native-risk-table">
              <TableHeader>
                <TableRow>
                  <TableHead>{text('location')}</TableHead>
                  <TableHead>{text('coverage')}</TableHead>
                  <TableHead>{text('issueCount')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {map.units.map((unit) => (
                  <TableRow key={unit.key}>
                    <TableCell className="whitespace-normal">
                      <Button size="sm" variant="link" onClick={() => setSelectedKey(unit.key)} aria-pressed={unit.key === selected?.key}>
                        {nativeLocation(unit.span.location)}
                      </Button>
                      {provenance(unit)}
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      <div className="flex flex-wrap gap-1">{flags(unit)}</div>
                      <p className="text-xs">{text('checkCompleteness')}</p>
                    </TableCell>
                    <TableCell>{unit.issues.length}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </details>
          {selected && (
            <div className="flex flex-col gap-2 rounded-md border border-border p-3" role="region" aria-label={text('riskSelected')}>
              <h4>{nativeLocation(selected.span.location)}</h4>
              {provenance(selected)}
              <div className="flex flex-wrap gap-1">{flags(selected)}</div>
              <p className="text-xs">{text('checkCompleteness')}</p>
              {selected.issues.length ? selected.issues.map(renderIssue) : <p>{text('riskNone')}</p>}
            </div>
          )}
        </>
      )}
      {map.rejectedSpans > 0 && <p>{text('riskRejected', { count: map.rejectedSpans })}</p>}
      {!!map.unlocated.length && (
        <div className="flex flex-col gap-2">
          <h4>{text('riskUnlocated')}</h4>
          {map.unlocated.map(renderIssue)}
        </div>
      )}
      {!map.units.length && !detail.nativeRisks.length && <p>{text('riskNone')}</p>}
      <Button
        size="sm"
        disabled={!selected || !onLocate}
        className="self-start"
        onClick={() => {
          if (selected) onLocate?.(selected.span.location)
        }}
      >
        {text(selected && onLocate ? 'locateReadOnly' : 'preciseNavigationUnavailable')}
      </Button>
      <p className="text-xs text-muted-foreground">{text('reviewNote')}</p>
    </section>
  )
}
