import type { SourceIR, SourceSpanRef } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { validateNativeCellFields } from '../../lib/nativeCellFields'
import { mediaContentView } from '../../lib/mediaContent'
import type { EvidenceTextUnit } from './evidenceReader'
import type { RevisionChunkRead, RevisionRead } from './representationRevisions'

/** Only an explicitly declared selected chapter path is a heading. Section
 * node text may contain body text and is not silently reinterpreted as a title. */
export function selectedHeading(spans: readonly SourceSpanRef[]): string {
  return [
    ...new Set(
      spans.flatMap((span) =>
        span.location.kind === 'text' && span.location.chapterPath?.length ? [span.location.chapterPath.join(' › ')] : []
      )
    )
  ].join(' | ')
}

/** Code line coordinates are used only when the selected payload can be mapped
 * exactly to its ordered native text. A failed mapping never means line one. */
function codeParts(
  refs: readonly SourceSpanRef[],
  text: string | null,
  nodes: Map<string, SourceIR['nodes'][number]>,
  maps: Map<string, SourceIR['sourceMaps'][number]>
): EvidenceTextUnit['codeParts'] {
  if (text === null || !refs.some((ref) => ref.location.kind === 'code')) return undefined
  const seen = new Set<string>(),
    result: NonNullable<EvidenceTextUnit['codeParts']>[number][] = []
  let body = ''
  for (const ref of refs) {
    const key = JSON.stringify([ref.unitId, ref.view, ref.textRange])
    if (seen.has(key)) continue
    seen.add(key)
    const node = nodes.get(ref.unitId),
      map = maps.get(ref.unitId),
      location = ref.location
    if (
      !node ||
      node.text === null ||
      !map ||
      location.kind !== 'code' ||
      location.validationStatus !== 'verified' ||
      ref.view === 'corrected'
    )
      return undefined
    const canonical = map.newlineNormalization === 'lf' ? node.text.replace(/\r\n?/g, '\n') : node.text
    const points = [...canonical],
      start = ref.textRange ? ref.textRange.start - map.canonicalStart : 0,
      end = ref.textRange ? ref.textRange.end - map.canonicalStart : points.length
    if (start < 0 || end > points.length || end <= start) return undefined
    const part = points.slice(start, end).join('')
    if (ref.textRange && payloadHash(part) !== ref.textRange.rangeHash) return undefined
    if (body) body += '\n'
    result.push({
      fileIdentity: location.fileIdentity,
      fromLine: location.lineStart + (points.slice(0, start).join('').match(/\n/g)?.length ?? 0),
      start: body.length,
      end: body.length + part.length
    })
    body += part
  }
  return body === text ? result : undefined
}
export function buildRevisionEvidence(revision: RevisionRead | RevisionChunkRead, eligible: ReadonlySet<string>) {
  const ir = revision.sourceIR
  if (!ir) throw new Error('REPRESENTATION_UNAVAILABLE')
  const nodes = new Map(ir.nodes.map((node) => [node.id, node])),
    media =
      ir.formatFamily === 'media'
        ? mediaContentView(
            ir,
            revision.units.map((item) => item.unit)
          )
        : null
  const maps = new Map(ir.sourceMaps.map((map) => [map.nativeSpan.unitId, map]))
  // Full-source tools share the same effective chunk membership as retrieval.
  // The storage owner's full SourceIR is not a bypass around disabled units.
  const selectedUnits = revision.units.filter((item) => eligible.has(item.chunkId) && item.unit.enabled)
  const units = selectedUnits
    // Media roots and capability placeholders remain in SourceIR/navigation,
    // not in the text-body view. Their genuine content gaps stay in inventory.
    .filter((item) => !media?.metadataUnitIds.has(item.unit.unitId))
    .map((item, ordinal): EvidenceTextUnit => {
      const refs = item.unit.orderedSpans,
        typedFields = validateNativeCellFields(ir, item.unit, nodes)
      const nativeWhole = (ref: SourceSpanRef) => {
        if (item.text === null || nodes.get(ref.unitId)?.text == null || ref.view === 'corrected') return false
        const map = maps.get(ref.unitId)
        return !ref.textRange || (!!map && ref.textRange.start === map.canonicalStart && ref.textRange.end === map.canonicalEnd)
      }
      const valueReadable = (id: string) => refs.some((ref) => ref.unitId === id && nativeWhole(ref))
      const ids = [
        ...new Set(
          refs.flatMap((span) => {
            const location = span.location
            if ('blockId' in location && location.blockId) return [location.blockId]
            if ('segmentId' in location && location.segmentId) return [location.segmentId]
            if (location.kind === 'native') return [location.recordId]
            return []
          })
        )
      ]
      const location = refs[0]?.location
      const value =
        location?.kind === 'page'
          ? `page=${location.page}`
          : location?.kind === 'media'
            ? `t=${location.startMs / 1000},${location.endMs / 1000}`
            : location?.kind === 'sheet'
              ? `${location.sheetName}!${location.region}`
              : location?.kind === 'code'
                ? `${location.fileIdentity}:${location.lineStart}-${location.lineEnd}`
                : undefined
      return {
        identity: { kind: 'semantic_unit', id: item.unit.unitId },
        sourceFormatFamily: ir.formatFamily,
        ordinal: item.ordinal ?? ordinal,
        text: item.text === '' && media?.unavailableTextUnitIds.has(item.unit.unitId) ? null : item.text,
        heading: selectedHeading(refs),
        nativeRefs: refs,
        nativeId: ids.length === 1 ? ids[0] : null,
        kind: item.unit.kind,
        projectionRole: item.unit.projectionRole,
        parentId: item.unit.parent,
        childrenIds: item.unit.children,
        relations: item.unit.relations,
        fullNativeRefs: refs.filter(nativeWhole),
        ...(item.text !== null && typedFields.length ? { nativeCellFields: typedFields } : {}),
        codeParts: codeParts(refs, item.text, nodes, maps),
        cells: [...new Set(refs.map((ref) => ref.unitId))].flatMap((id) => {
          const node = nodes.get(id)
          const readable = valueReadable(id),
            missingFormula =
              !!node?.cell?.formula &&
              node.cell.cachedValue === null &&
              node.text === null &&
              item.text !== null &&
              refs.some((ref) => {
                const location = ref.location
                return (
                  ref.unitId === id &&
                  !ref.textRange &&
                  ref.view !== 'corrected' &&
                  location.kind === 'sheet' &&
                  location.validationStatus === 'verified' &&
                  ['exact', 'unit'].includes(location.precision) &&
                  location.rowStart === location.rowEnd &&
                  location.columnStart === location.columnEnd &&
                  node.nativeRefs.some(
                    (original) =>
                      !original.textRange && original.view === ref.view && JSON.stringify(original.location) === JSON.stringify(location)
                  )
                )
              }),
            metadataReadable =
              readable || missingFormula || (item.text !== null && typedFields.some((field) => field.nativeRef.unitId === id))
          return node?.cell
            ? [
                {
                  ...node.cell,
                  ...(metadataReadable ? {} : { cachedValue: null, formula: null, display: null, declaredUnit: null }),
                  nodeId: id,
                  nativeRefs: refs.filter((ref) => ref.unitId === id),
                  valueReadable: readable,
                  metadataReadable,
                  header: node.document?.basis !== 'model' && node.document?.role === 'table_header'
                }
              ]
            : []
        }),
        fields: [...new Set(refs.map((ref) => ref.unitId))].flatMap((id) => {
          const node = nodes.get(id)
          const readable = valueReadable(id)
          return node?.field
            ? [
                {
                  ...node.field,
                  ...(readable ? {} : { value: null }),
                  nodeId: id,
                  nativeRefs: refs.filter((ref) => ref.unitId === id),
                  valueReadable: readable
                }
              ]
            : []
        }),
        locator: {
          ...(value ? { value } : {}),
          ...(location?.kind === 'page' && location.pageEnd ? { pageEnd: location.pageEnd } : {}),
          semanticUnitId: item.unit.unitId,
          locations: refs.map((span) => span.location)
        }
      }
    })
  return {
    units,
    excludedUnitCount:
      'totalUnitCount' in revision ? Math.max(0, revision.totalUnitCount - eligible.size) : revision.units.length - selectedUnits.length,
    inventory: media?.inventory ?? ir.contentInventory
  }
}
