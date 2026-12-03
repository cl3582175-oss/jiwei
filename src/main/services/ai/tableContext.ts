import type { SourceSpanRef } from '@shared/ragCore'
import type { SearchHit } from '@shared/types'
import { readEvidenceChunks, type EvidenceTextUnit } from './evidenceReader'
import type { RequestReadSession } from './requestReadSession'
import { sameSelectedEvidence, selectedContextCost, selectedContextHit } from './selectedContext'

const MAX_ROW_CELLS = 16
const MAX_LABEL_CHARS = 120
const MAX_CONTEXT_TOKENS = 900

type ColumnContext = {
  address: string
  value: string
  label: SearchHit
  relationship: 'verified' | 'confirmed' | 'suggested'
}
type Cell = NonNullable<EvidenceTextUnit['cells']>[number]

function cellLocation(span: SourceSpanRef) {
  const { location } = span
  return location.kind === 'sheet' &&
    span.view !== 'corrected' &&
    span.view !== 'auxiliary' &&
    location.validationStatus === 'verified' &&
    (location.precision === 'exact' || location.precision === 'unit') &&
    location.rowStart === location.rowEnd &&
    location.columnStart === location.columnEnd
    ? location
    : null
}

function wholeCell(cell: Cell, unit: EvidenceTextUnit) {
  if (!cell.valueReadable || cell.display === null || cell.formula || cell.mergeRange || cell.nativeRefs.length !== 1) return null
  const [span] = cell.nativeRefs
  const location = cellLocation(span)
  if (!location || location.region !== cell.address || !unit.fullNativeRefs?.includes(span)) return null
  return { span, location, address: cell.address, value: cell.display }
}

/** Read published column labels for selected table records. Each source cell
 * retains its own citation, and the parser's inferred relationship keeps its
 * validation state. */
export function selectTableColumnContext(
  reader: RequestReadSession,
  matched: readonly { hit: SearchHit; n: number }[],
  tokenBudget: number,
  zh: boolean
): Map<number, ColumnContext[]> {
  const result = new Map<number, ColumnContext[]>()
  const budget = Math.min(tokenBudget, MAX_CONTEXT_TOKENS)
  if (!reader.durable || budget <= 0) return result
  const byRevision = new Map<string, (typeof matched)[number][]>()
  for (const item of matched) {
    const { evidence, sourceFormatFamily } = item.hit
    if (
      sourceFormatFamily !== 'table' ||
      evidence?.bindingKind !== 'durable_manifest' ||
      evidence.requestId !== reader.requestId ||
      evidence.unitKind !== 'semantic_unit' ||
      !evidence.nativeRefs.length ||
      evidence.nativeRefs.length > MAX_ROW_CELLS
    )
      continue
    const rows = byRevision.get(evidence.versionId) ?? []
    rows.push(item)
    byRevision.set(evidence.versionId, rows)
  }
  if (!byRevision.size) return result

  type Member = (typeof reader.durable.scope.members)[number]
  const byRevisionUnit = new Map<string, Map<string, Member>>()
  for (const member of reader.durable.scope.members) {
    if (!byRevision.has(member.revisionId)) continue
    const byUnit = byRevisionUnit.get(member.revisionId) ?? new Map<string, Member>()
    byUnit.set(member.unitId, member)
    byRevisionUnit.set(member.revisionId, byUnit)
  }
  const additions = new Map<string, SearchHit>()
  for (const [revisionId, candidates] of byRevision) {
    const byUnit = byRevisionUnit.get(revisionId)
    if (!byUnit) continue
    const rows = candidates.flatMap(({ hit, n }) => {
      const member = byUnit.get(hit.evidence!.unitId)
      return member && member.rootRef.entityType === hit.parentType && member.rootRef.entityId === hit.parentId ? [{ hit, n, member }] : []
    })
    if (!rows.length) continue
    const root = rows[0].member.rootRef
    const rowView = readEvidenceChunks(reader, root, [...new Set(rows.map(({ member }) => member.chunkRevisionId))])
    const units = new Map(rowView.units.map((unit) => [unit.identity.id, unit]))
    const labelChunks = new Set<string>()
    const pending = rows.flatMap(({ hit, n, member }) => {
      const unit = units.get(member.unitId)
      if (
        unit?.kind !== 'record' ||
        unit.projectionRole === 'navigation' ||
        !unit.text ||
        !unit.cells?.length ||
        unit.cells.length !== unit.nativeRefs.length ||
        !sameSelectedEvidence(hit, selectedContextHit(reader, rowView, unit))
      )
        return []
      const cells = unit.cells.map((cell) => wholeCell(cell, unit))
      if (cells.some((cell) => !cell) || cells.map((cell) => cell?.value).join('\n') !== hit.text) return []
      const relations = (unit.relations ?? []).filter((relation) => {
        const { basis, validationState, to, from } = relation
        return (
          relation.type === 'requires_header' &&
          ((basis === 'parser' && (validationState === 'verified' || validationState === 'suggested')) ||
            (basis === 'human' && validationState === 'confirmed')) &&
          JSON.stringify(from) === JSON.stringify(unit.nativeRefs.find((span) => span.unitId === from.unitId)) &&
          to.revisionId === revisionId &&
          to.sourceSnapshotHash === from.sourceSnapshotHash
        )
      })
      const columns = cells.flatMap((cell) => {
        if (!cell) return []
        const possible = relations.filter((relation) => {
          const label = cellLocation(relation.to)
          return (
            label?.sheetId === cell.location.sheetId &&
            label.columnStart === cell.location.columnStart &&
            label.rowEnd < cell.location.rowStart
          )
        })
        if (possible.length !== 1) return []
        const [relation] = possible
        const target = byUnit.get(relation.to.unitId)
        if (!target) return []
        labelChunks.add(target.chunkRevisionId)
        return [{ ...cell, relation }]
      })
      return [{ n, columns }]
    })
    if (!labelChunks.size) continue
    const labelView = readEvidenceChunks(reader, root, [...labelChunks])
    const labelUnits = new Map(labelView.units.map((unit) => [unit.identity.id, unit]))
    for (const { n, columns } of pending) {
      const resolved: ColumnContext[] = []
      for (const { address, value, relation } of columns) {
        const target = labelUnits.get(relation.to.unitId)
        if (
          target?.kind !== 'field' ||
          target.projectionRole === 'navigation' ||
          target.cells?.length !== 1 ||
          !target.text?.trim() ||
          target.text.length > MAX_LABEL_CHARS
        )
          continue
        const labelCell = wholeCell(target.cells[0], target)
        if (!labelCell || labelCell.value !== target.text || JSON.stringify(labelCell.span) !== JSON.stringify(relation.to)) continue
        const key = revisionId + '/' + target.identity.id
        let label = additions.get(key)
        if (!label) {
          label = selectedContextHit(reader, labelView, target)
          if (selectedContextCost([...additions.values(), label], zh) > budget) continue
          additions.set(key, label)
        }
        const relationship = relation.validationState
        if (relationship !== 'invalid') resolved.push({ address, value, label, relationship })
      }
      if (resolved.length) result.set(n, resolved)
    }
  }
  return result
}
