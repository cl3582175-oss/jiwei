import { z } from 'zod'
import { DomainIdSchema, Sha256Schema, SourceRefSchema, SourceIRSchema, SourceLocationSchema, sameSource } from './ragCore'
import type { RepresentationView } from './knowledgeHealth'
import { originalTableRowId } from './originalTable'
const identitySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('immutable_revision'), revisionId: DomainIdSchema, snapshotHash: Sha256Schema }),
  z.strictObject({ kind: z.literal('captured_current'), captureId: DomainIdSchema, snapshotHash: Sha256Schema }),
  z.strictObject({ kind: z.literal('unavailable') })
])
/** Output invariant, enforced before the generated bridge can disclose any preview. */
export function assertRepresentationIdentity(view: RepresentationView): void {
  SourceRefSchema.parse(view.ref)
  const identity = identitySchema.parse(view.identity)
  if (identity.kind === 'unavailable') {
    if (
      view.revisionId !== null ||
      view.sourceIR !== null ||
      view.reading !== null ||
      view.units.items.length ||
      view.unitTexts?.length ||
      view.projections.length ||
      view.coverage.length
    )
      throw new Error('INVALID_PREVIEW_IDENTITY')
    return
  }
  DomainIdSchema.parse(view.previewId)
  if (identity.kind === 'captured_current') {
    if (
      view.revisionId !== null ||
      view.sourceIR !== null ||
      identity.captureId !== view.previewId ||
      view.units.items.length ||
      view.unitTexts?.length ||
      view.projections.length ||
      view.reading?.nativeTable ||
      view.reading?.rows.some((row) => row.location !== null)
    )
      throw new Error('INVALID_PREVIEW_IDENTITY')
  } else {
    if (
      identity.revisionId !== view.revisionId ||
      view.units.items.some((unit) => unit.revisionId !== identity.revisionId) ||
      view.projections.some((projection) => projection.revisionId !== identity.revisionId) ||
      view.reading?.rows.some((row) => row.location && row.location.revisionId !== identity.revisionId)
    )
      throw new Error('INVALID_PREVIEW_IDENTITY')
    if (view.sourceIR) {
      const ir = SourceIRSchema.parse(view.sourceIR)
      if (
        !sameSource(ir.rootRef, view.ref) ||
        ir.snapshotHash !== identity.snapshotHash ||
        ir.nodes.some((node) =>
          node.nativeRefs.some((span) => span.revisionId !== identity.revisionId || !sameSource(span.rootRef, view.ref))
        )
      )
        throw new Error('INVALID_PREVIEW_IDENTITY')
    }
    const unitIds = new Set(view.units.items.map((unit) => unit.unitId)),
      textIds = new Set<string>()
    for (const value of view.unitTexts ?? []) {
      if (!unitIds.has(value.unitId) || textIds.has(value.unitId)) throw new Error('INVALID_PREVIEW_IDENTITY')
      textIds.add(value.unitId)
    }
    const table = view.reading?.nativeTable
    if (table) {
      if (
        view.view !== 'original' ||
        view.ref.entityType !== 'source' ||
        view.reading?.original.state !== 'available' ||
        (table.format === 'xlsx'
          ? view.reading.original.mime !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : table.format !== 'csv' || view.reading.original.mime !== 'text/plain' || !table.csv) ||
        !view.sourceIR ||
        table.basis !== 'original_native_structure' ||
        table.sourceSnapshotHash !== identity.snapshotHash ||
        table.artifactHash !== view.sourceIR.artifactHash
      )
        throw new Error('INVALID_PREVIEW_IDENTITY')
      const nodes = new Map(view.sourceIR.nodes.map((node) => [node.id, node])),
        rowIds = new Set<string>()
      for (const cell of table.cells) {
        const location = SourceLocationSchema.parse(cell.location),
          node = cell.boundUnitId ? nodes.get(cell.boundUnitId) : null
        if (
          location.kind !== 'sheet' ||
          location.revisionId !== identity.revisionId ||
          originalTableRowId(location) !== cell.id ||
          rowIds.has(cell.id) ||
          (cell.boundUnitId !== null &&
            (!node?.cell || !node.nativeRefs.some((span) => JSON.stringify(span.location) === JSON.stringify(location))))
        )
          throw new Error('INVALID_PREVIEW_IDENTITY')
        rowIds.add(cell.id)
      }
    }
  }
}
