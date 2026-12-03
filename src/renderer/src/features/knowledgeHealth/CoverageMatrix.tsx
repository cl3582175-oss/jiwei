import { useState } from 'react'
import { useHealthText } from './useHealthText'
import type { CoverageMatrixView, CoverageSupplementInput, CoverageWitnessInput } from '@shared/knowledgeCoverage'
import { Button } from '@/components/ui/shadcn-button'
import { Badge } from '@/components/ui/badge'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'

export function CoverageMatrix({
  view,
  onSupplement,
  onWitness,
  onNext
}: {
  view: CoverageMatrixView
  onSupplement?: (selection: Pick<CoverageSupplementInput, 'cellKey' | 'sourceRefs'>) => void
  onWitness?: (selection: Pick<CoverageWitnessInput, 'cellKey' | 'witness'>) => void
  onNext?: (cursor: string) => void
}) {
  const text = useHealthText('coverageMatrix'),
    [selection, setSelection] = useState<{ runId: string; refs: string[] }>({ runId: view.runId, refs: [] }),
    selected =
      view.state === 'available' && selection.runId === view.runId
        ? view.sources.filter((source) => selection.refs.includes(JSON.stringify(source.ref))).map((source) => source.ref)
        : [],
    objects = [...new Map(view.cells.map((cell) => [cell.objectKey, cell])).values()],
    fields = [...new Set(view.cells.map((cell) => cell.field))]
  return (
    <section className="space-y-3" aria-label={text('title')} data-testid="coverage-matrix">
      <h3 className="font-medium">{text('title')}</h3>
      <p>{text('help')}</p>
      {view.state !== 'available' ? (
        <p role="status">{text(view.state)}</p>
      ) : (
        <>
          <p data-testid="coverage-source-completeness">
            {text('completeness')}: {text(view.sourceCompleteness)}
          </p>
          <fieldset className="space-y-2" data-testid="coverage-source-picker">
            <legend>{text('sources')}</legend>
            <p>{text('select')}</p>
            {view.sources.map((source) => {
              const key = JSON.stringify(source.ref),
                checked = selected.some((ref) => JSON.stringify(ref) === key)
              return (
                <label key={key} className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      setSelection((old) => ({
                        runId: view.runId,
                        refs: checked
                          ? (old.runId === view.runId ? old.refs : []).filter((ref) => ref !== key)
                          : [...(old.runId === view.runId ? old.refs : []), key]
                      }))
                    }
                  />
                  <span>
                    {source.title ?? source.ref.entityId} · {text(source.reading)} · {text(source.lookup)}
                  </span>
                </label>
              )
            })}
            {view.sourceTotal.state === 'known' && view.sourceTotal.value > view.sources.length && <p>{text('sourceLimit')}</p>}
          </fieldset>
          {!view.cells.length ? (
            <p>{text('empty')}</p>
          ) : (
            <Table data-testid="coverage-matrix-table">
              <TableHeader>
                <TableRow>
                  <TableHead>{text('object')}</TableHead>
                  {fields.map((field) => (
                    <TableHead key={field ?? ''}>{field ?? text('noField')}</TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {objects.map((object) => (
                  <TableRow key={object.objectKey}>
                    <TableCell>{object.objectLabel}</TableCell>
                    {fields.map((field) => {
                      const cell = view.cells.find((cell) => cell.objectKey === object.objectKey && cell.field === field)
                      return (
                        <TableCell key={field ?? ''} className="align-top">
                          {!cell ? (
                            <span>{text('notOnPage')}</span>
                          ) : (
                            <div className="space-y-2" data-testid="coverage-cell" data-cell-key={cell.key}>
                              <Badge variant={cell.fieldState === 'conflict' ? 'destructive' : 'secondary'}>{text(cell.fieldState)}</Badge>
                              <p>
                                {text('reading')}: {text(cell.reading)}
                              </p>
                              <p>
                                {text('lookup')}: {text(cell.lookup)}
                              </p>
                              {cell.witnesses.map((witness, index) => (
                                <Button
                                  key={JSON.stringify(witness.evidenceRef)}
                                  variant="ghost"
                                  disabled={!onWitness}
                                  onClick={() => onWitness?.({ cellKey: cell.key, witness })}
                                  data-testid="coverage-witness"
                                >
                                  {text('witness')} {index + 1}
                                </Button>
                              ))}
                              <Button
                                variant="secondary"
                                disabled={!selected.length || !onSupplement}
                                onClick={() => {
                                  if (selected.length) onSupplement?.({ cellKey: cell.key, sourceRefs: selected })
                                }}
                                data-testid="coverage-supplement"
                              >
                                {text('supplement')}
                              </Button>
                              <details>
                                <summary>
                                  {text('reading')} / {text('lookup')}
                                </summary>
                                {cell.reasonCodes.map((reason) => (
                                  <p key={reason}>
                                    <code>{reason}</code>
                                  </p>
                                ))}
                              </details>
                            </div>
                          )}
                        </TableCell>
                      )
                    })}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <p>{text('confirm')}</p>
          {view.nextCursor && (
            <Button variant="secondary" disabled={!onNext} onClick={() => onNext?.(view.nextCursor!)} data-testid="coverage-next">
              {text('next')}
            </Button>
          )}
        </>
      )}
    </section>
  )
}
