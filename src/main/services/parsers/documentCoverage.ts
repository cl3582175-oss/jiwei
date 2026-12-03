import type { CoverageInventory, SourceIR, SourceSpanRef } from '../../../shared/ragCore'

/** The caller has verified the captured original bytes against snapshotHash.
 * Offsets address that complete decoded original, never concatenated leaves.
 * This measures source accounting; semantic and visual quality stay separate.
 */
export function originalTextInventory(ir: SourceIR, text: string, offsets: number[]): CoverageInventory {
  const root = ir.nodes.find((node) => node.parentId === null)?.nativeRefs[0]
  if (!root) throw new Error('DOCUMENT_TEXT_ROOT_UNAVAILABLE')
  const length = offsets.length - 1,
    span = (start: number, end: number): SourceSpanRef => ({
      ...root,
      view: 'original',
      location: { kind: 'text', start, end, precision: 'exact', validationStatus: 'verified', revisionId: root.revisionId }
    }),
    represented: SourceSpanRef[] = [],
    unavailable: SourceSpanRef[] = [],
    unavailableIds = new Set(ir.contentInventory.unavailable.spans.map((ref) => ref.unitId))
  for (const node of ir.nodes) {
    for (const ref of node.nativeRefs) {
      const location = ref.location
      if (
        location.kind !== 'text' ||
        location.validationStatus !== 'verified' ||
        !['exact', 'unit'].includes(location.precision) ||
        location.start >= location.end ||
        offsets[location.start] === undefined ||
        offsets[location.end] === undefined
      )
        continue
      if (unavailableIds.has(node.id)) unavailable.push(ref)
      else if (node.text !== null && text.slice(offsets[location.start], offsets[location.end]).replace(/\r\n?/g, '\n') === node.text)
        represented.push(ref)
    }
  }
  const ranges = [...represented, ...unavailable]
      .map((ref) => {
        if (ref.location.kind !== 'text') throw new Error('DOCUMENT_TEXT_RANGE_UNAVAILABLE')
        return [ref.location.start, ref.location.end]
      })
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    excluded: SourceSpanRef[] = [],
    unknown: SourceSpanRef[] = [],
    gap = (start: number, end: number) => {
      if (start >= end) return
      const part = text.slice(offsets[start], offsets[end])
      // Do not classify unlocated markup, tables, repeated words or lost
      // content as harmless syntax. Only actual whitespace is excluded.
      if (/^\s+$/u.test(part)) excluded.push(span(start, end))
      else unknown.push(span(start, end))
    }
  let cursor = 0
  for (const [start, end] of ranges) {
    gap(cursor, start)
    cursor = Math.max(cursor, end)
  }
  gap(cursor, length)
  return {
    unit: 'char',
    expected: { state: 'known', value: [span(0, length)], unit: 'char' },
    basis:
      'Hash-bound complete decoded original code points; verified literal/newline-normalized text only; omitted whitespace excluded; other unmapped ranges explicitly unknown; no semantic or visual completeness claim',
    represented: { spans: represented },
    lexicalIndexed: { spans: [] },
    vectorIndexed: { spans: [] },
    explicitlyExcluded: { spans: excluded, reasonCode: 'DOCUMENT_WHITESPACE_NOT_INDEXED' },
    unavailable: { spans: unavailable, reasonCode: 'NATIVE_CONTENT_NOT_EXTRACTED' },
    unknown: { spans: unknown, reasonCode: 'DOCUMENT_TEXT_RANGE_UNMAPPED' }
  }
}
