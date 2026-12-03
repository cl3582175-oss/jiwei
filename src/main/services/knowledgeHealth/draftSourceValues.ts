import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceIR, SourceSpanRef, SemanticUnit } from '@shared/ragCore'
import { createSourceTextMap } from '../../lib/sourceSpans'

/** Human table text is separate from its declared-unit annotation. Earlier
 * machine parsers may record a unit without appending it to the cell body. */
export function draftTableText(node: SourceIR['nodes'][number]): string {
  if (!node.cell) throw new Error('INVALID_INPUT')
  if (node.cell.textOverride !== undefined) return node.cell.textOverride
  const text = node.text ?? '',
    suffix = node.cell.declaredUnit ? `\n[声明单位: ${node.cell.declaredUnit}]` : ''
  return suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text
}

/** Source values only. The calling main owner must authorize the genuine
 * revision; draft validation still checks every native ref and hard boundary. */
export function createDraftSourceValues(
  ir: SourceIR,
  units: readonly SemanticUnit[],
  textMap = createSourceTextMap(ir),
  onWork?: () => void,
  readText?: (span: SourceSpanRef) => string
) {
  const nodes = new Map(ir.nodes.map((node) => [node.id, node]))
  let work = 0
  const tick =
    onWork ??
    (() => {
      if (++work > 4_000_000) throw new Error('INVALID_INPUT')
    })
  return {
    text(span: SourceSpanRef): string {
      const node = nodes.get(span.unitId)
      if (!node) throw new Error('INVALID_INPUT')
      if (node.text !== null) return node.text === '' ? '' : readText ? readText(span) : textMap.resolve(span).text
      return ir.nodes
        .filter((candidate) => {
          let parent = candidate.parentId
          while (parent) {
            tick()
            if (!nodes.has(parent)) throw new Error('INVALID_INPUT')
            if (parent === node.id) return true
            parent = nodes.get(parent)!.parentId
          }
          return false
        })
        .filter((node) => node.text !== null && node.text !== '')
        .sort((a, b) => a.order - b.order)
        .map((node) => (readText ? readText(node.nativeRefs[0]) : textMap.resolve(node.nativeRefs[0]).text))
        .join('')
    },
    table(ref: SourceSpanRef, field: Extract<HealthPatch, { type: 'table_correct' }>['field']) {
      const node = nodes.get(ref.unitId)
      if (!node?.cell) throw new Error('INVALID_INPUT')
      switch (field) {
        case 'cached_value':
          return node.cell.cachedValue
        case 'text':
          return node.text === null ? null : draftTableText(node)
        case 'display':
          return node.cell.display
        case 'declared_unit':
          return node.cell.declaredUnit
        case 'header':
          return (
            node.cell.headerOverride ??
            (units.some((unit) =>
              unit.relations.some(
                (edge) => edge.type === 'requires_header' && edge.to.unitId === node.id && edge.validationState !== 'invalid'
              )
            )
              ? true
              : null)
          )
      }
    }
  }
}
