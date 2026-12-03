import type { SourceIR, SourceSpanRef, SemanticUnit, RetrievalProjection, NativeFieldEvidenceSelection } from '@shared/ragCore'

export function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}
// Only qualified domain references are localized. Native cell/field values are opaque data.
export function qualifySpan(span: SourceSpanRef, vaultId: string): SourceSpanRef {
  return { ...span, rootRef: { ...span.rootRef, vaultId } }
}
export function qualifyFieldSelection(selection: NativeFieldEvidenceSelection, vaultId: string): NativeFieldEvidenceSelection {
  return {
    representation: selection.representation,
    fields: selection.fields.map((field) => ({ ...field, nativeRef: qualifySpan(field.nativeRef, vaultId) }))
  }
}
export function qualifyUnit(unit: SemanticUnit, vaultId: string): SemanticUnit {
  const evidence = unit.boundaryEvidence,
    semantic = evidence?.semantic,
    spans = (values: SourceSpanRef[]) => values.map((span) => qualifySpan(span, vaultId)),
    boundaryEvidence =
      !evidence || !semantic || semantic.state === 'not_applicable'
        ? evidence
        : {
            ...evidence,
            semantic:
              semantic.state === 'unavailable'
                ? { ...semantic, ...(semantic.uncertainSpans ? { uncertainSpans: spans(semantic.uncertainSpans) } : {}) }
                : {
                    ...semantic,
                    decisions: semantic.decisions.map((decision) => ({
                      ...decision,
                      left: { ...decision.left, spans: spans(decision.left.spans) },
                      right: { ...decision.right, spans: spans(decision.right.spans) }
                    })),
                    ...(semantic.state === 'partial' ? { uncertainSpans: spans(semantic.uncertainSpans) } : {})
                  }
          }
  return {
    ...unit,
    nativeRefs: unit.nativeRefs.map((s) => qualifySpan(s, vaultId)),
    ...(unit.nativeCellFields
      ? { nativeCellFields: unit.nativeCellFields.map((item) => ({ ...item, nativeRef: qualifySpan(item.nativeRef, vaultId) })) }
      : {}),
    orderedSpans: unit.orderedSpans.map((s) => qualifySpan(s, vaultId)),
    relations: unit.relations.map((r) => ({ ...r, from: qualifySpan(r.from, vaultId), to: qualifySpan(r.to, vaultId) })),
    ...(boundaryEvidence ? { boundaryEvidence } : {})
  }
}
export function qualifyIR(ir: SourceIR, vaultId: string): SourceIR {
  const part = (p: SourceIR['contentInventory']['represented']) => ({ ...p, spans: p.spans.map((s) => qualifySpan(s, vaultId)) })
  const i = ir.contentInventory
  return {
    ...ir,
    rootRef: { ...ir.rootRef, vaultId },
    nodes: ir.nodes.map((n) => ({ ...n, nativeRefs: n.nativeRefs.map((s) => qualifySpan(s, vaultId)) })),
    sourceMaps: ir.sourceMaps.map((m) => ({ ...m, nativeSpan: qualifySpan(m.nativeSpan, vaultId) })),
    issues: ir.issues.map((i) => ({ ...i, spans: i.spans.map((s) => qualifySpan(s, vaultId)) })),
    contentInventory: {
      ...i,
      expected: i.expected.state === 'known' ? { ...i.expected, value: i.expected.value.map((s) => qualifySpan(s, vaultId)) } : i.expected,
      represented: part(i.represented),
      lexicalIndexed: part(i.lexicalIndexed),
      vectorIndexed: part(i.vectorIndexed),
      ...(i.vectorFieldCoverage
        ? {
            vectorFieldCoverage: {
              ...i.vectorFieldCoverage,
              fields: i.vectorFieldCoverage.fields.map((field) => ({ ...field, nativeRef: qualifySpan(field.nativeRef, vaultId) }))
            }
          }
        : {}),
      explicitlyExcluded: part(i.explicitlyExcluded),
      unavailable: part(i.unavailable),
      unknown: part(i.unknown)
    }
  }
}
export function qualifyProjection(p: RetrievalProjection, vaultId: string): RetrievalProjection {
  return {
    ...p,
    orderedSourceSpans: p.orderedSourceSpans.map((s) => qualifySpan(s, vaultId)),
    ...(p.encodedNativeFields
      ? { encodedNativeFields: p.encodedNativeFields.map((item) => ({ ...item, nativeRef: qualifySpan(item.nativeRef, vaultId) })) }
      : {}),
    ...(p.nativeFieldContent
      ? { nativeFieldContent: { ...p.nativeFieldContent, nativeRef: qualifySpan(p.nativeFieldContent.nativeRef, vaultId) } }
      : {}),
    contextRefs: p.contextRefs.map((s) => qualifySpan(s, vaultId))
  }
}
/** Internal locator summaries are deliberately not public SourceSpanRef DTOs. */
export function structuralSpan(span: SourceSpanRef): unknown {
  const l = span.location
  const common = { kind: l.kind, precision: l.precision, revisionId: l.revisionId, validationStatus: l.validationStatus }
  let position: object
  switch (l.kind) {
    case 'text':
      position = { start: l.start, end: l.end, unitId: l.unitId }
      break
    case 'block':
      position = { blockId: l.blockId, start: l.start, end: l.end }
      break
    case 'page':
      position = { page: l.page, pageEnd: l.pageEnd, rects: l.rects }
      break
    case 'sheet':
      position = {
        rowStart: l.rowStart,
        rowEnd: l.rowEnd,
        columnStart: l.columnStart,
        columnEnd: l.columnEnd
      }
      break
    case 'slide':
      position = { slide: l.slide, bbox: l.bbox }
      break
    case 'code':
      position = { lineStart: l.lineStart, lineEnd: l.lineEnd, byteStart: l.byteStart, byteEnd: l.byteEnd }
      break
    case 'field':
      position = { start: l.start, end: l.end }
      break
    case 'media':
      position = { startMs: l.startMs, endMs: l.endMs, frame: l.frame, region: l.region }
      break
    case 'message':
      position = {}
      break
    case 'native':
      position = { blockId: l.blockId }
      break
    case 'source':
      position = {}
      break
  }
  return {
    rootRef: { entityType: span.rootRef.entityType, entityId: span.rootRef.entityId },
    sourceSnapshotHash: span.sourceSnapshotHash,
    revisionId: span.revisionId,
    unitId: span.unitId,
    view: span.view,
    ...(span.textRange ? { textRange: { ...span.textRange } } : {}),
    location: { ...common, ...position }
  }
}
