import { z } from 'zod'
import { EFFORTS } from './ai'
import { EvaluationAuthorizationObservationV2Schema } from './evaluationRetrievalObservation'
import { SELECTED_TEXT_VIEWS } from './types'
import { RecognitionInputFrameSchema } from './recognitionFrame'
import { MediaTimeRangeSchema } from './mediaTime'
import { SpeakerReferenceValueSchema } from './personReference'
import { AuxiliaryFieldSchema } from './auxiliaryFields'

/** New domain identities are UUIDv7; roots deliberately retain legacy identities. */
export const DomainIdSchema = z.uuid({ version: 'v7' })
export const LegacyIdSchema = z.string().min(1).max(64)
/** Legacy references may be composite note-image keys: noteId:blockId:assetHash. */
export const LegacyReferenceIdSchema = z.string().min(1).max(256)
export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)
/** A captured native input is not a persistent SourceIR revision. Retained
 * evidence keeps this exact main-owned binding instead of manufacturing one. */
export const NativeEvidenceBindingSchema = z
  .strictObject({
    kind: z.literal('transient_snapshot'),
    requestId: DomainIdSchema,
    snapshotId: DomainIdSchema,
    textSnapshotHash: Sha256Schema,
    originalHash: Sha256Schema.nullable(),
    nativeStateHash: Sha256Schema.nullable(),
    provenance: z.enum(['captured_native_state', 'captured_current_legacy', 'captured_annotation_state'])
  })
  .superRefine((value, ctx) => {
    if (
      value.provenance === 'captured_native_state'
        ? value.nativeStateHash === null || value.originalHash !== value.nativeStateHash
        : value.nativeStateHash !== null || (value.provenance === 'captured_annotation_state' && value.originalHash !== null)
    )
      ctx.addIssue({ code: 'custom', message: 'Native capture provenance/hash mismatch' })
  })
export type NativeEvidenceBinding = z.infer<typeof NativeEvidenceBindingSchema>
/** A real public web producer's input receipt. It is neither a native capture
 * nor a SourceIR revision; navigation and historical retention stay separate. */
export const WebEvidenceBindingSchema = z.strictObject({
  kind: z.literal('captured_web_input'),
  requestId: DomainIdSchema,
  view: z.enum(['search_result', 'read_page', 'retained_citation']),
  capturedInputHash: Sha256Schema
})
export type WebEvidenceBinding = z.infer<typeof WebEvidenceBindingSchema>
export const EpochSchema = z.number().int().nonnegative().safe()
export const ReasonSchema = z.string().min(1).max(2000)
export const QuerySchema = z.string().min(1).max(8000)
export const SourceRefSchema = z.strictObject({
  vaultId: LegacyIdSchema,
  entityType: z.enum(['source', 'note', 'native']),
  entityId: LegacyIdSchema
})
export type SourceRef = z.infer<typeof SourceRefSchema>
export const WebEvidenceRootRefSchema = z.strictObject({
  vaultId: LegacyIdSchema,
  entityType: z.literal('web'),
  entityId: DomainIdSchema,
  snapshotHash: Sha256Schema,
  authorizedEntryRef: LegacyIdSchema,
  conversationId: LegacyIdSchema
})
export const EvidenceRootRefSchema = z.union([SourceRefSchema, WebEvidenceRootRefSchema])
export type EvidenceRootRef = z.infer<typeof EvidenceRootRefSchema>
export const ProcessStatusSchema = z.enum(['complete', 'partial', 'blocked', 'failed', 'canceled', 'unknown'])
export function measuredSchema<T extends z.ZodType>(value: T) {
  return z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('known'), value, unit: z.string().max(64).optional() }),
    z.strictObject({
      state: z.enum(['unknown', 'restricted', 'unavailable', 'not_applicable']),
      value: z.null(),
      reasonCode: ReasonSchema,
      unit: z.string().max(64).optional()
    })
  ])
}
export type Measured<T> =
  | { state: 'known'; value: T; unit?: string }
  | { state: 'unknown' | 'restricted' | 'unavailable' | 'not_applicable'; value: null; reasonCode: string; unit?: string }
const position = {
  precision: z.enum(['exact', 'unit', 'source', 'unknown']),
  validationStatus: z.enum(['verified', 'unverified', 'invalid', 'restricted'])
}
const range = { start: EpochSchema, end: EpochSchema }
const rect = z
  .strictObject({
    x: z.number().finite().nonnegative(),
    y: z.number().finite().nonnegative(),
    width: z.number().finite().nonnegative(),
    height: z.number().finite().nonnegative(),
    coordinateSystem: z.enum(['normalized', 'original'])
  })
  .refine((r) => r.coordinateSystem !== 'normalized' || (r.x + r.width <= 1 && r.y + r.height <= 1), 'Normalized rectangle outside image')
/** A human overlay uses the original page's normalized frame. It is never a
 * replacement for, or a verification of, a machine/native SourceLocation. */
export const OcrRegionRectSchema = z
  .strictObject({
    x: z.number().finite().nonnegative(),
    y: z.number().finite().nonnegative(),
    width: z.number().finite().positive(),
    height: z.number().finite().positive(),
    coordinateSystem: z.literal('normalized')
  })
  .refine((r) => r.x + r.width <= 1 && r.y + r.height <= 1, 'Human OCR region outside original page')
export const OcrRegionRectsSchema = z.array(OcrRegionRectSchema).min(1).max(200)
export type OcrRegionRect = z.infer<typeof OcrRegionRectSchema>
/** Both receipts come from existing original-page render owners. RGB hashes
 * are retained as RGB hashes, never relabeled as encoded image byte hashes. */
export const OcrPageFrameSchema = z.union([
  RecognitionInputFrameSchema,
  z.strictObject({
    version: z.literal(1),
    sourceHash: Sha256Schema,
    page: z.number().int().positive().max(100000),
    renderer: z.literal('docling-input-page-v1'),
    sourceFormat: z.enum(['pdf', 'image']),
    size: z.strictObject({ width: z.number().finite().positive(), height: z.number().finite().positive() }),
    raster: z.strictObject({
      width: z.number().int().positive().max(4096),
      height: z.number().int().positive().max(4096),
      rgbSha256: Sha256Schema
    })
  })
])
export const HumanOcrRegionSchema = z.strictObject({
  origin: z.literal('human'),
  rects: OcrRegionRectsSchema,
  frame: OcrPageFrameSchema,
  authorRef: LegacyIdSchema,
  revisionId: DomainIdSchema,
  constraintRef: DomainIdSchema
})
/** A human overlay retains the original cue's clock frame. It does not replace
 * or verify the native/ASR location, and carries no speaker-profile bytes. */
export const HumanMediaTimeSchema = z.strictObject({
  origin: z.literal('human'),
  range: MediaTimeRangeSchema,
  nativeRange: MediaTimeRangeSchema,
  segmentId: LegacyIdSchema.nullable(),
  sourceHash: Sha256Schema,
  authorRef: LegacyIdSchema,
  revisionId: DomainIdSchema,
  constraintRef: DomainIdSchema,
  cueHash: Sha256Schema.optional()
})
/** Only opaque profile references or a user's local label are retained here. */
export const HumanSpeakerReferenceSchema = z.strictObject({
  origin: z.literal('human'),
  reference: SpeakerReferenceValueSchema,
  nativeRange: MediaTimeRangeSchema,
  originalSpeakerRef: LegacyIdSchema.nullable(),
  sourceHash: Sha256Schema,
  cueHash: Sha256Schema,
  authorRef: LegacyIdSchema,
  revisionId: DomainIdSchema,
  constraintRef: DomainIdSchema
})
/** A1 is an independent coordinate assertion, not a display-only label. */
export function a1Bounds(region: string): { rowStart: number; rowEnd: number; columnStart: number; columnEnd: number } | null {
  const match = /^\$?([A-Z]+)\$?([1-9]\d*)(?::\$?([A-Z]+)\$?([1-9]\d*))?$/.exec(region)
  if (!match) return null
  const column = (label: string): number => {
    let value = 0
    for (const char of label) {
      value = value * 26 + char.charCodeAt(0) - 64
      if (!Number.isSafeInteger(value)) return NaN
    }
    return value
  }
  const bounds = {
    rowStart: Number(match[2]),
    rowEnd: Number(match[4] ?? match[2]),
    columnStart: column(match[1]),
    columnEnd: column(match[3] ?? match[1])
  }
  return Object.values(bounds).every(Number.isSafeInteger) && bounds.rowStart <= bounds.rowEnd && bounds.columnStart <= bounds.columnEnd
    ? bounds
    : null
}
export const UnboundSourceLocationSchema = z.discriminatedUnion('kind', [
  z
    .strictObject({
      ...position,
      kind: z.literal('page'),
      page: z.number().int().positive(),
      pageEnd: z.number().int().positive().optional(),
      rects: z.array(rect).optional()
    })
    .refine((v) => v.pageEnd === undefined || v.pageEnd >= v.page),
  z
    .strictObject({
      ...position,
      kind: z.literal('text'),
      ...range,
      unitId: DomainIdSchema.optional(),
      quote: z.string().optional(),
      prefix: z.string().optional(),
      suffix: z.string().optional(),
      chapterPath: z.array(z.string()).optional()
    })
    .refine((v) => v.start <= v.end),
  z.strictObject({ ...position, kind: z.literal('block'), blockId: LegacyIdSchema, ...range }).refine((v) => v.start <= v.end),
  z
    .strictObject({
      ...position,
      kind: z.literal('sheet'),
      sheetId: LegacyIdSchema,
      sheetName: z.string(),
      region: z.string().regex(/^\$?[A-Z]+\$?[1-9]\d*(?::\$?[A-Z]+\$?[1-9]\d*)?$/),
      rowStart: z.number().int().positive(),
      rowEnd: z.number().int().positive(),
      columnStart: z.number().int().positive(),
      columnEnd: z.number().int().positive(),
      tableId: LegacyIdSchema.optional()
    })
    .refine((v) => {
      const bounds = a1Bounds(v.region)
      return (
        bounds !== null &&
        bounds.rowStart === v.rowStart &&
        bounds.rowEnd === v.rowEnd &&
        bounds.columnStart === v.columnStart &&
        bounds.columnEnd === v.columnEnd
      )
    }, 'A1 region must match the ordered row and column bounds'),
  z.strictObject({
    ...position,
    kind: z.literal('slide'),
    slide: z.number().int().positive(),
    shapeId: LegacyIdSchema.optional(),
    bbox: rect.optional()
  }),
  z
    .strictObject({
      ...position,
      kind: z.literal('code'),
      fileIdentity: LegacyIdSchema,
      lineStart: z.number().int().positive(),
      lineEnd: z.number().int().positive(),
      byteStart: EpochSchema,
      byteEnd: EpochSchema,
      symbol: z.string().optional()
    })
    .refine((v) => v.lineStart <= v.lineEnd && v.byteStart <= v.byteEnd),
  z
    .strictObject({ ...position, kind: z.literal('field'), fieldPath: z.array(z.union([z.string(), EpochSchema])).min(1), ...range })
    .refine((v) => v.start <= v.end),
  z
    .strictObject({
      ...position,
      kind: z.literal('media'),
      startMs: z.number().finite().nonnegative(),
      endMs: z.number().finite().nonnegative(),
      segmentId: LegacyIdSchema.optional(),
      speakerRef: LegacyIdSchema.optional(),
      frame: EpochSchema.optional(),
      region: rect.optional()
    })
    .refine((v) => v.startMs <= v.endMs),
  z.strictObject({ ...position, kind: z.literal('message'), messageId: LegacyIdSchema, threadId: LegacyIdSchema.optional() }),
  z.strictObject({ ...position, kind: z.literal('native'), recordId: LegacyIdSchema, blockId: LegacyIdSchema.optional() }),
  z.strictObject({ ...position, kind: z.literal('source') })
])
/** Bind the same strict native schema and refinements to an actual revision, never a synthetic one. */
const nativeLocations = UnboundSourceLocationSchema.options
const revisionBinding = { revisionId: DomainIdSchema }
export const SourceLocationSchema = z.discriminatedUnion('kind', [
  nativeLocations[0].safeExtend(revisionBinding),
  nativeLocations[1].safeExtend(revisionBinding),
  nativeLocations[2].safeExtend(revisionBinding),
  nativeLocations[3].safeExtend(revisionBinding),
  nativeLocations[4].safeExtend(revisionBinding),
  nativeLocations[5].safeExtend(revisionBinding),
  nativeLocations[6].safeExtend(revisionBinding),
  nativeLocations[7].safeExtend(revisionBinding),
  nativeLocations[8].safeExtend(revisionBinding),
  nativeLocations[9].safeExtend(revisionBinding),
  nativeLocations[10].safeExtend(revisionBinding)
])
export type SourceLocation = z.infer<typeof SourceLocationSchema>
/** Half-open Unicode codepoint coordinates in the revision's canonical text.
 * This does not replace or upgrade the separately recorded native location. */
export const CanonicalTextRangeSchema = z
  .strictObject({
    start: EpochSchema,
    end: EpochSchema,
    rangeHash: Sha256Schema
  })
  .refine((value) => value.start < value.end, 'Canonical text range must be nonempty')
export const SourceSpanRefSchema = z
  .strictObject({
    rootRef: EvidenceRootRefSchema,
    sourceSnapshotHash: Sha256Schema,
    revisionId: DomainIdSchema,
    unitId: DomainIdSchema,
    view: z.enum(['original', 'machine', 'corrected', 'auxiliary']),
    location: SourceLocationSchema,
    textRange: CanonicalTextRangeSchema.optional()
  })
  .refine((v) => v.location.revisionId === v.revisionId, 'Location revision mismatch')
  .refine((v) => v.rootRef.entityType !== 'web' || v.rootRef.snapshotHash === v.sourceSnapshotHash, 'Web snapshot mismatch')
export type SourceSpanRef = z.infer<typeof SourceSpanRefSchema>
export const CapabilityStateSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('supported') }),
  z.strictObject({ status: z.enum(['partial', 'unavailable', 'unknown']), reasonCode: ReasonSchema })
])
export const SourceCapabilitiesSchema = z.strictObject({
  parse: CapabilityStateSchema,
  preview: CapabilityStateSchema,
  locate: CapabilityStateSchema,
  edit: CapabilityStateSchema
})
export type SourceCapabilities = z.infer<typeof SourceCapabilitiesSchema>
export const TokenMeasurementSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('exact'), tokens: EpochSchema, tokenizerId: LegacyIdSchema, version: z.string().min(1) }),
  z.strictObject({ state: z.literal('estimated'), upperBound: EpochSchema, method: z.string().min(1), calibrationHash: Sha256Schema }),
  z.strictObject({ state: z.literal('unknown'), reasonCode: ReasonSchema })
])
export type TokenMeasurement = z.infer<typeof TokenMeasurementSchema>
export const UnitRelationSchema = z
  .strictObject({
    id: DomainIdSchema,
    from: SourceSpanRefSchema,
    to: SourceSpanRefSchema,
    type: z.enum([
      'contains',
      'continues',
      'requires_header',
      'requires_context',
      'defines',
      'exception',
      'refers_to',
      'annotates',
      'derived_from'
    ]),
    basis: z.enum(['parser', 'human', 'model']),
    validationState: z.enum(['verified', 'confirmed', 'suggested', 'invalid']),
    version: EpochSchema
  })
  .refine(
    (v) => v.from.unitId !== v.to.unitId && sameSource(v.from.rootRef, v.to.rootRef) && v.from.revisionId === v.to.revisionId,
    'Relation endpoints must be distinct and in the same source revision'
  )
  .refine((v) => v.basis !== 'model' || v.validationState !== 'confirmed', 'Model suggestion is not human confirmation')
export function sameSource(a: EvidenceRootRef, b: EvidenceRootRef): boolean {
  return a.vaultId === b.vaultId && a.entityType === b.entityType && a.entityId === b.entityId
}
const coveragePart = z.strictObject({ spans: z.array(SourceSpanRefSchema), reasonCode: ReasonSchema.optional() })
export const NativeCellFieldNameSchema = z.enum([
  'address',
  'formula',
  'cachedValue',
  'cacheState',
  'display',
  'declaredUnit',
  'mergeRange'
])
export type NativeCellFieldName = z.infer<typeof NativeCellFieldNameSchema>
export const NativeFieldCoverageSchema = z.strictObject({
  profileId: DomainIdSchema,
  fields: z.array(
    z.strictObject({
      nativeRef: SourceSpanRefSchema,
      field: NativeCellFieldNameSchema,
      state: z.enum(['encoded', 'uncovered', 'excluded', 'unknown']),
      reasonCode: ReasonSchema.optional()
    })
  )
})
export const CoverageInventorySchema = z.strictObject({
  unit: z.enum(['page', 'unit', 'cell', 'ms', 'char', 'token']),
  expected: measuredSchema(z.array(SourceSpanRefSchema)),
  basis: ReasonSchema,
  represented: coveragePart,
  lexicalIndexed: coveragePart,
  vectorIndexed: coveragePart,
  explicitlyExcluded: coveragePart,
  unavailable: coveragePart,
  unknown: coveragePart,
  vectorFieldCoverage: NativeFieldCoverageSchema.optional()
})
export type CoverageInventory = z.infer<typeof CoverageInventorySchema>
export const SourceMapSchema = z
  .strictObject({
    nativeSpan: SourceSpanRefSchema,
    canonicalStart: EpochSchema,
    canonicalEnd: EpochSchema,
    utf8Start: EpochSchema,
    utf8End: EpochSchema,
    utf16Start: EpochSchema,
    utf16End: EpochSchema,
    newlineNormalization: z.enum(['none', 'lf'])
  })
  .refine((v) => v.canonicalStart <= v.canonicalEnd && v.utf8Start <= v.utf8End && v.utf16Start <= v.utf16End)
const CellValueSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()])
export const NativeCellMetadataSchema = z.strictObject({
  address: z.string(),
  formula: z.string().nullable(),
  cachedValue: CellValueSchema,
  // Omission belongs to historical artifacts; null alone cannot prove why a cache is absent.
  cacheState: z.enum(['present', 'missing', 'empty', 'unsafe', 'unsupported', 'unknown']).optional(),
  display: z.string().nullable(),
  declaredUnit: z.string().nullable(),
  unitProvenance: z
    .strictObject({ origin: z.enum(['table_column', 'human_correction']), rawCellUnit: z.string().nullable().optional() })
    .optional(),
  mergeRange: z.string().nullable(),
  textOverride: z.string().optional(),
  headerOverride: z.boolean().optional()
})
export const DocumentStructureSchema = z
  .strictObject({
    basis: z.enum(['parser', 'model']).optional(),
    listId: z.string().min(1).max(80).optional(),
    role: z.string().min(1).max(80),
    level: z.number().int().positive().max(100).optional(),
    links: z
      .array(
        z.strictObject({
          targetId: DomainIdSchema,
          type: z.enum(['continues', 'requires_header', 'requires_context', 'annotates', 'refers_to']),
          validationState: z.enum(['verified', 'suggested']),
          basis: z.enum(['parser', 'model']).optional()
        })
      )
      .max(10000)
  })
  .refine(
    (value) => value.links.every((link) => (link.basis ?? value.basis) !== 'model' || link.validationState === 'suggested'),
    'Model document relations remain suggestions'
  )
export const IRNodeSchema = z.strictObject({
  id: DomainIdSchema,
  parentId: DomainIdSchema.nullable(),
  order: EpochSchema,
  kind: z.enum([
    'document',
    'section',
    'paragraph',
    'table',
    'row',
    'cell',
    'slide',
    'shape',
    'image',
    'code',
    'field',
    'media',
    'message',
    'native'
  ]),
  nativeRefs: z.array(SourceSpanRefSchema).min(1),
  text: z.string().nullable(),
  ocrPageFrame: OcrPageFrameSchema.optional(),
  ocrRegionOverride: HumanOcrRegionSchema.optional(),
  mediaTimeOverride: HumanMediaTimeSchema.optional(),
  speakerReferenceOverride: HumanSpeakerReferenceSchema.optional(),
  document: DocumentStructureSchema.optional(),
  cell: NativeCellMetadataSchema.optional(),
  field: z.strictObject({ path: z.array(z.union([z.string(), EpochSchema])), value: CellValueSchema }).optional()
})
export const SourceIRSchema = z
  .strictObject({
    rootRef: SourceRefSchema,
    snapshotHash: Sha256Schema,
    parserProfileId: DomainIdSchema,
    artifactHash: Sha256Schema,
    formatFamily: z.enum(['document', 'table', 'presentation', 'text', 'code', 'structured', 'image', 'media', 'message', 'native']),
    capabilities: SourceCapabilitiesSchema,
    nodes: z.array(IRNodeSchema),
    sourceMaps: z.array(SourceMapSchema),
    contentInventory: CoverageInventorySchema,
    issues: z.array(
      z.strictObject({ code: ReasonSchema, spans: z.array(SourceSpanRefSchema), severity: z.enum(['info', 'warning', 'error']) })
    )
  })
  .superRefine((v, ctx) => {
    const inventory = v.contentInventory
    const allSpans = [
      ...v.nodes.flatMap((n) => n.nativeRefs),
      ...v.sourceMaps.map((m) => m.nativeSpan),
      ...v.issues.flatMap((i) => i.spans),
      ...(inventory.expected.state === 'known' ? inventory.expected.value : []),
      ...inventorySpans(inventory)
    ]
    if (allSpans.some((span) => !sameSource(span.rootRef, v.rootRef) || span.sourceSnapshotHash !== v.snapshotHash))
      ctx.addIssue({ code: 'custom', message: 'IR nested identity mismatch' })
    const ids = new Set(v.nodes.map((n) => n.id))
    const parents = new Map(v.nodes.map((n) => [n.id, n.parentId]))
    if (ids.size !== v.nodes.length) ctx.addIssue({ code: 'custom', message: 'Duplicate IR node' })
    for (const node of v.nodes) {
      if (
        node.ocrPageFrame &&
        (node.ocrPageFrame.sourceHash !== v.snapshotHash ||
          !node.nativeRefs.some(
            (ref) =>
              ref.location.kind === 'page' &&
              ref.location.page === node.ocrPageFrame!.page &&
              ref.location.validationStatus === 'verified' &&
              ['unit', 'exact'].includes(ref.location.precision)
          ))
      )
        ctx.addIssue({ code: 'custom', message: 'OCR frame requires this original snapshot and a verified original page' })
      if (
        node.ocrRegionOverride &&
        (!node.ocrPageFrame ||
          JSON.stringify(node.ocrRegionOverride.frame) !== JSON.stringify(node.ocrPageFrame) ||
          node.ocrRegionOverride.revisionId !== node.nativeRefs[0].revisionId)
      )
        ctx.addIssue({ code: 'custom', message: 'Human OCR region requires this revision and original page frame' })
      if (
        node.mediaTimeOverride &&
        (v.formatFamily !== 'media' ||
          node.mediaTimeOverride.sourceHash !== v.snapshotHash ||
          node.mediaTimeOverride.revisionId !== node.nativeRefs[0].revisionId ||
          !node.nativeRefs.some(
            (ref) =>
              ref.location.kind === 'media' &&
              (ref.location.validationStatus === 'verified' ||
                (ref.location.validationStatus === 'unverified' && !!node.mediaTimeOverride!.cueHash)) &&
              ['unit', 'exact'].includes(ref.location.precision) &&
              ref.location.startMs === node.mediaTimeOverride!.nativeRange.startMs &&
              ref.location.endMs === node.mediaTimeOverride!.nativeRange.endMs &&
              (ref.location.segmentId ?? null) === node.mediaTimeOverride!.segmentId
          ))
      )
        ctx.addIssue({ code: 'custom', message: 'Human media time requires this revision and the original verified cue frame' })
      if (
        node.speakerReferenceOverride &&
        (v.formatFamily !== 'media' ||
          node.speakerReferenceOverride.sourceHash !== v.snapshotHash ||
          node.speakerReferenceOverride.revisionId !== node.nativeRefs[0].revisionId ||
          !node.nativeRefs.some(
            (ref) =>
              ref.location.kind === 'media' &&
              ['unit', 'exact'].includes(ref.location.precision) &&
              ref.location.startMs === node.speakerReferenceOverride!.nativeRange.startMs &&
              ref.location.endMs === node.speakerReferenceOverride!.nativeRange.endMs &&
              (ref.location.speakerRef ?? null) === node.speakerReferenceOverride!.originalSpeakerRef
          ))
      )
        ctx.addIssue({ code: 'custom', message: 'Human speaker reference requires this revision and its original cue frame' })
      if (node.document?.links.some((link) => !ids.has(link.targetId) || link.targetId === node.id))
        ctx.addIssue({ code: 'custom', message: 'Invalid document relationship' })
      const seen = new Set<string>([node.id])
      let parent = node.parentId
      while (parent !== null) {
        if (!ids.has(parent) || seen.has(parent)) {
          ctx.addIssue({ code: 'custom', message: 'Dangling or cyclic IR parent' })
          break
        }
        seen.add(parent)
        parent = parents.get(parent)!
      }
      if (node.nativeRefs.some((s) => !sameSource(s.rootRef, v.rootRef) || s.sourceSnapshotHash !== v.snapshotHash))
        ctx.addIssue({ code: 'custom', message: 'IR span snapshot mismatch' })
    }
  })
export type SourceIR = z.infer<typeof SourceIRSchema>
export const ProseSourceFamilySchema = z.enum([
  'native_note',
  'recognition',
  'pdf',
  'docx',
  'doc',
  'markdown',
  'html',
  'epub',
  'plain_text',
  'document_image'
])
export const ProseSegmentationSchema = z
  .strictObject({
    algorithm: z.literal('intl-sentence-v1'),
    locale: z.string().regex(/^[a-zA-Z0-9-]{1,80}$/),
    abbreviations: z.array(z.string().min(1).max(64)).max(1024),
    runtime: z.strictObject({ node: z.string().min(1), v8: z.string().min(1), icu: z.string().min(1), unicode: z.string().min(1) })
  })
  .refine(
    (value) =>
      new Set(value.abbreviations).size === value.abbreviations.length && value.abbreviations.every((word) => word.trim() === word),
    'Invalid abbreviation policy'
  )
export const ProseBoundaryPolicySchema = z.strictObject({
  version: z.literal('sentence-group-v1'),
  sourceFamily: ProseSourceFamilySchema,
  profileId: DomainIdSchema,
  profileHash: Sha256Schema,
  segmentation: ProseSegmentationSchema,
  groupSentences: z.number().int().min(1).max(64),
  criterion: z
    .strictObject({
      version: z.literal('cosine-hysteresis-v1'),
      splitAtMost: z.number().finite().min(-1).max(1),
      continueAtLeast: z.number().finite().min(-1).max(1),
      merge: z.enum(['keep_structure', 'compatible_siblings'])
    })
    .refine((value) => value.splitAtMost < value.continueAtLeast, 'Split and continuation regions overlap'),
  calibration: z
    .strictObject({
      datasetVersionId: DomainIdSchema,
      collectionHash: Sha256Schema,
      labelManifestHash: Sha256Schema,
      observations: z
        .array(
          z.strictObject({
            caseId: DomainIdSchema,
            left: z.strictObject({
              start: EpochSchema,
              end: EpochSchema,
              actualInputHash: Sha256Schema,
              tokens: z.number().int().positive()
            }),
            right: z.strictObject({
              start: EpochSchema,
              end: EpochSchema,
              actualInputHash: Sha256Schema,
              tokens: z.number().int().positive()
            }),
            similarity: z.number().finite().min(-1).max(1)
          })
        )
        .min(2)
        .max(10000)
    })
    .refine(
      (value) => new Set(value.observations.map((row) => row.caseId)).size === value.observations.length,
      'Duplicate calibration case'
    )
})
export type ProseBoundaryPolicy = z.infer<typeof ProseBoundaryPolicySchema>
export type ProseSourceFamily = z.infer<typeof ProseSourceFamilySchema>
/** Normalized draft intent, never edit/persistence authority. The draft owner
 * resolves zero-width UI anchors into exact adjacent source ranges. beforeHash
 * binds the lossless concatenation of anchors (no serialization separators). */
const manualBoundaryBase = {
  id: DomainIdSchema,
  operationId: DomainIdSchema,
  baseRevisionId: DomainIdSchema,
  anchors: z.array(SourceSpanRefSchema).min(1).max(200),
  beforeHash: Sha256Schema
}
export const ManualBoundaryConstraintSchema = z.strictObject({
  ...manualBoundaryBase,
  intent: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('must_link'), spans: z.array(SourceSpanRefSchema).min(1).max(200) }),
    z.strictObject({ type: z.literal('must_separate'), left: SourceSpanRefSchema, right: SourceSpanRefSchema })
  ])
})
export type ManualBoundaryConstraint = z.infer<typeof ManualBoundaryConstraintSchema>
const prosePolicyRef = z.strictObject({
  policyHash: Sha256Schema,
  sourceFamily: ProseSourceFamilySchema,
  profileId: DomainIdSchema,
  profileHash: Sha256Schema,
  datasetVersionId: DomainIdSchema,
  collectionHash: Sha256Schema,
  labelManifestHash: Sha256Schema,
  segmentationHash: Sha256Schema
})
const proseEvidenceWindow = z.strictObject({
  spans: z.array(SourceSpanRefSchema).min(1),
  actualInputHash: Sha256Schema,
  tokens: z.number().int().positive()
})
export const ProseBoundaryDecisionSchema = z.strictObject({
  left: proseEvidenceWindow,
  right: proseEvidenceWindow,
  similarity: z.number().finite().min(-1).max(1),
  proposal: z.enum(['split', 'continue', 'uncertain']),
  action: z.enum(['split', 'merge', 'keep', 'manual_locked']),
  manualConstraintRefs: z.array(DomainIdSchema)
})
export type ProseBoundaryDecision = z.infer<typeof ProseBoundaryDecisionSchema>
export const LogicalBoundaryEvidenceSchema = z.strictObject({
  version: z.literal('logical-boundaries-v1'),
  recipeId: DomainIdSchema,
  sourceUnitIds: z.array(DomainIdSchema).min(1).max(100000),
  semantic: z.discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('unavailable'),
      reasonCode: ReasonSchema,
      policyRef: prosePolicyRef.optional(),
      uncertainSpans: z.array(SourceSpanRefSchema).optional()
    }),
    z.strictObject({ state: z.literal('not_applicable') }),
    z.strictObject({ state: z.literal('suggested'), policyRef: prosePolicyRef, decisions: z.array(ProseBoundaryDecisionSchema).min(1) }),
    z.strictObject({
      state: z.literal('partial'),
      policyRef: prosePolicyRef,
      reasonCode: ReasonSchema,
      decisions: z.array(ProseBoundaryDecisionSchema).min(1),
      uncertainSpans: z.array(SourceSpanRefSchema).min(1)
    })
  ])
})
export type LogicalBoundaryEvidence = z.infer<typeof LogicalBoundaryEvidenceSchema>
export function logicalBoundaryEvidenceSpans(evidence?: z.infer<typeof LogicalBoundaryEvidenceSchema>): SourceSpanRef[] {
  const semantic = evidence?.semantic
  if (!semantic || semantic.state === 'not_applicable') return []
  if (semantic.state === 'unavailable') return semantic.uncertainSpans ?? []
  return [
    ...semantic.decisions.flatMap((decision) => [...decision.left.spans, ...decision.right.spans]),
    ...(semantic.state === 'partial' ? semantic.uncertainSpans : [])
  ]
}
export const AuxiliaryMetadataSchema = z.strictObject({
  field: AuxiliaryFieldSchema,
  value: z.string(),
  origin: z.enum(['human', 'model']),
  authorRef: LegacyIdSchema,
  revisionId: DomainIdSchema,
  constraintRef: DomainIdSchema.optional()
})
export const NativeCellFieldsSchema = z.strictObject({
  nativeRef: SourceSpanRefSchema.refine(
    (span) => !span.textRange && span.view !== 'auxiliary',
    'Native fields require a whole native cell'
  ),
  cell: NativeCellMetadataSchema
})
export type NativeCellFields = z.infer<typeof NativeCellFieldsSchema>
export const EncodedNativeFieldsSchema = z.strictObject({
  nativeRef: NativeCellFieldsSchema.shape.nativeRef,
  fields: z
    .array(NativeCellFieldNameSchema)
    .min(1)
    .max(7)
    .refine((fields) => new Set(fields).size === fields.length),
  valuesHash: Sha256Schema
})
export const NativeFieldEvidenceSelectionSchema = z.strictObject({
  representation: z.enum(['native_cell_fields_v1', 'native_cell_fields_v2', 'native_cell_value_v1', 'native_cell_formula_v1']),
  fields: z.array(EncodedNativeFieldsSchema).min(1).max(100000)
})
export type NativeFieldEvidenceSelection = z.infer<typeof NativeFieldEvidenceSelectionSchema>
export const SemanticUnitSchema = z
  .strictObject({
    unitId: DomainIdSchema,
    revisionId: DomainIdSchema,
    kind: z.enum(['section', 'paragraph', 'table_region', 'record', 'code_symbol', 'field', 'media_segment', 'native_block']),
    nativeRefs: z.array(SourceSpanRefSchema).min(1),
    orderedSpans: z.array(SourceSpanRefSchema).min(1),
    parent: DomainIdSchema.nullable(),
    children: z.array(DomainIdSchema),
    relations: z.array(UnitRelationSchema),
    basis: z.enum(['format', 'structure', 'semantic', 'human']),
    manualConstraintRefs: z.array(DomainIdSchema),
    auxiliary: z.array(AuxiliaryMetadataSchema).max(200).optional(),
    nativeCellFields: z.array(NativeCellFieldsSchema).max(100000).optional(),
    boundaryEvidence: LogicalBoundaryEvidenceSchema.optional(),
    projectionRole: z.enum(['navigation', 'content']).optional(),
    enabled: z.boolean()
  })
  .refine(
    (v) => v.parent !== v.unitId && !v.children.includes(v.unitId) && v.orderedSpans.every((s) => s.revisionId === v.revisionId),
    'Invalid unit ancestry or revision'
  )
  .refine(
    (v) =>
      sameSpanIdentity(
        [
          ...v.nativeRefs,
          ...v.orderedSpans,
          ...v.relations.flatMap((r) => [r.from, r.to]),
          ...(v.nativeCellFields ?? []).map((item) => item.nativeRef),
          ...logicalBoundaryEvidenceSpans(v.boundaryEvidence)
        ],
        v.orderedSpans[0],
        v.revisionId
      ),
    'Semantic unit mixes source/snapshot/revision'
  )
  .refine(
    (v) =>
      (v.nativeCellFields ?? []).every((item) => v.orderedSpans.some((span) => JSON.stringify(span) === JSON.stringify(item.nativeRef))),
    'Native cell fields are outside the whole unit'
  )
  .refine(
    (v) =>
      (v.auxiliary ?? []).every(
        (item) =>
          item.revisionId === v.revisionId &&
          (item.origin !== 'human' || (!!item.constraintRef && v.manualConstraintRefs.includes(item.constraintRef)))
      ),
    'Auxiliary metadata requires this revision and applied human intent'
  )
export type SemanticUnit = z.infer<typeof SemanticUnitSchema>
export function semanticUnitSourceSpans(unit: SemanticUnit): SourceSpanRef[] {
  return [
    ...unit.nativeRefs,
    ...unit.orderedSpans,
    ...unit.relations.flatMap((relation) => [relation.from, relation.to]),
    ...(unit.nativeCellFields ?? []).map((item) => item.nativeRef),
    ...logicalBoundaryEvidenceSpans(unit.boundaryEvidence)
  ]
}
export const RetrievalProjectionSchema = z
  .strictObject({
    projectionId: DomainIdSchema,
    semanticUnitId: DomainIdSchema,
    revisionId: DomainIdSchema,
    orderedSourceSpans: z.array(SourceSpanRefSchema).min(1),
    contextRefs: z.array(SourceSpanRefSchema),
    encodedNativeFields: z.array(EncodedNativeFieldsSchema).max(100000).optional(),
    nativeFieldContent: EncodedNativeFieldsSchema.optional(),
    supportGroup: z
      .strictObject({
        id: DomainIdSchema,
        semanticUnitIds: z.array(DomainIdSchema).min(1).max(100000)
      })
      .refine((group) => new Set(group.semanticUnitIds).size === group.semanticUnitIds.length, 'Duplicate support-group member')
      .optional(),
    profileId: DomainIdSchema,
    serializationVersion: z.string().min(1),
    actualInputHash: Sha256Schema,
    tokenMeasurement: TokenMeasurementSchema,
    coverageState: z.enum(['complete', 'partial', 'unknown']),
    indexState: z.enum(['pending', 'indexed', 'excluded', 'unavailable', 'failed']),
    reasonCode: ReasonSchema.optional()
  })
  .refine(
    (v) => v.orderedSourceSpans.every((s) => s.revisionId === v.revisionId) && (v.coverageState === 'complete' || !!v.reasonCode),
    'Projection revision/reason mismatch'
  )
  .refine(
    (v) =>
      sameSpanIdentity(
        [...v.orderedSourceSpans, ...v.contextRefs, ...(v.encodedNativeFields ?? []).map((item) => item.nativeRef)],
        v.orderedSourceSpans[0],
        v.revisionId
      ),
    'Projection mixes source/snapshot/revision'
  )
  .refine(
    (v) =>
      (v.encodedNativeFields ?? []).every((item) =>
        [...v.orderedSourceSpans, ...v.contextRefs].some((span) => JSON.stringify(span) === JSON.stringify(item.nativeRef))
      ),
    'Encoded native fields are outside projection ranges'
  )
  .refine(
    (v) =>
      !v.nativeFieldContent ||
      ((v.encodedNativeFields ?? []).some((item) => JSON.stringify(item) === JSON.stringify(v.nativeFieldContent)) &&
        v.orderedSourceSpans.some((span) => JSON.stringify(span) === JSON.stringify(v.nativeFieldContent!.nativeRef))),
    'Native field content requires its own encoded descriptor'
  )
  .refine((v) => !v.supportGroup || v.supportGroup.semanticUnitIds.includes(v.semanticUnitId), 'Projection owner is outside support group')
export type RetrievalProjection = z.infer<typeof RetrievalProjectionSchema>
export type Projection = RetrievalProjection
export const PurposeSchema = z.enum([
  'local_preview',
  'metadata',
  'generation',
  'local_embedding',
  'cloud_embedding',
  'query_embedding',
  'semantic_judgment',
  'reranking',
  'evaluation_judge',
  'persistence',
  'export'
])
export const SinkSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('local') }),
  z.strictObject({ type: z.literal('cloud'), providerId: LegacyIdSchema, endpointIdentity: Sha256Schema }),
  z.strictObject({ type: z.literal('export'), target: z.enum(['local_file', 'authorized_share']) })
])
export const RetentionGrantSchema = z
  .strictObject({
    class: z.enum(['source', 'conversation', 'project', 'ephemeral', 'none']),
    expiresAt: EpochSchema.nullable(),
    bodyStorage: z.enum(['persistent', 'memory_only', 'forbidden']),
    grantRef: LegacyIdSchema,
    policyEpoch: EpochSchema
  })
  .refine((v) => !['ephemeral', 'none'].includes(v.class) || v.bodyStorage !== 'persistent', 'Ephemeral content cannot persist')
export const AuthorizationContextSchema = z
  .strictObject({
    rootRef: EvidenceRootRefSchema,
    purpose: PurposeSchema,
    sink: SinkSchema,
    conversationId: LegacyIdSchema.nullable(),
    projectId: LegacyIdSchema.nullable(),
    retention: RetentionGrantSchema,
    policyEpoch: EpochSchema,
    decision: z.enum(['allowed', 'denied']),
    reasonCode: ReasonSchema,
    sourceClass: z.enum(['knowledge', 'private_attachment', 'ephemeral', 'public_web_input', 'excluded', 'deleted', 'unauthorized'])
  })
  .refine(
    (v) =>
      v.decision !== 'allowed' ||
      !['excluded', 'deleted', 'unauthorized'].includes(v.sourceClass) ||
      (v.sourceClass === 'excluded' && v.purpose === 'local_preview' && v.sink.type === 'local'),
    'Excluded source cannot authorize AI'
  )
  .refine(
    (v) =>
      v.decision !== 'allowed' ||
      v.sourceClass !== 'private_attachment' ||
      !(v.sink.type === 'cloud' && ['cloud_embedding', 'query_embedding'].includes(v.purpose)),
    'Private attachment cloud embedding is forbidden'
  )
  .refine(
    (v) => v.sourceClass !== 'ephemeral' || (v.retention.bodyStorage !== 'persistent' && ['ephemeral', 'none'].includes(v.retention.class)),
    'Ephemeral source requires ephemeral retention'
  )
  .refine(
    (v) =>
      v.sourceClass !== 'public_web_input' ||
      (v.rootRef.entityType === 'web' &&
        v.purpose === 'semantic_judgment' &&
        v.sink.type === 'local' &&
        v.retention.bodyStorage === 'memory_only' &&
        ['ephemeral', 'conversation'].includes(v.retention.class)),
    'A public web data receipt permits only local processing of its captured bytes'
  )
  .refine(
    (v) =>
      v.purpose === 'local_embedding'
        ? v.sink.type === 'local'
        : v.purpose === 'cloud_embedding'
          ? v.sink.type === 'cloud'
          : v.purpose === 'export'
            ? v.sink.type === 'export'
            : ['metadata', 'persistence', 'local_preview'].includes(v.purpose)
              ? v.sink.type === 'local'
              : v.sink.type !== 'export',
    'Illegal purpose/sink combination'
  )
export type AuthorizationContext = z.infer<typeof AuthorizationContextSchema>
export type RetentionGrant = z.infer<typeof RetentionGrantSchema>
export const ContentIdentitySchema = z
  .strictObject({
    rootRef: EvidenceRootRefSchema,
    snapshotHash: Sha256Schema,
    revisionId: DomainIdSchema,
    view: z.enum(['original', 'machine', 'corrected', 'auxiliary']),
    spans: z.array(SourceSpanRefSchema).min(1),
    contentHash: Sha256Schema
  })
  .refine(
    (v) =>
      v.spans.every(
        (s) =>
          sameSource(s.rootRef, v.rootRef) && s.sourceSnapshotHash === v.snapshotHash && s.revisionId === v.revisionId && s.view === v.view
      ),
    'Content spans must match immutable identity'
  )
export type ContentIdentity = z.infer<typeof ContentIdentitySchema>
export const EmbeddingProfileSchema = z
  .strictObject({
    id: DomainIdSchema,
    model: z.discriminatedUnion('mode', [
      z.strictObject({ mode: z.literal('local'), artifactHash: Sha256Schema, modelId: LegacyIdSchema }),
      z.strictObject({
        mode: z.literal('remote'),
        requested: z.string().min(1),
        served: z.string().min(1).nullable(),
        identity: z.discriminatedUnion('state', [
          z.strictObject({ state: z.literal('pinned'), revision: z.string().min(1) }),
          z.strictObject({ state: z.literal('opaque') })
        ]),
        providerConfigurationRevision: DomainIdSchema,
        endpointIdentity: Sha256Schema,
        credentialRef: LegacyIdSchema
      })
    ]),
    adapter: z.string().min(1),
    adapterVersion: z.string().min(1),
    normalizationVersion: z.string().min(1),
    serializationVersion: z.string().min(1),
    queryInstruction: z.string(),
    documentInstruction: z.string(),
    titleTemplate: z.string(),
    contextTemplate: z.string(),
    tokenizer: z.strictObject({
      id: LegacyIdSchema,
      version: z.string().min(1),
      artifactHash: Sha256Schema.nullable(),
      specialTokenRules: z.string()
    }),
    maxInputTokens: measuredSchema(z.number().int().positive()),
    outputDimension: z.number().int().positive(),
    distanceMetric: z.enum(['cosine', 'l2', 'l1']),
    normalize: z.boolean(),
    mrl: z.discriminatedUnion('enabled', [
      z.strictObject({ enabled: z.literal(false) }),
      z.strictObject({
        enabled: z.literal(true),
        originalDimension: z.number().int().positive(),
        verifiedDimensions: z.array(z.number().int().positive()).min(1),
        verificationHash: Sha256Schema
      })
    ])
  })
  .refine(
    (v) => v.model.mode !== 'remote' || v.model.identity.state !== 'pinned' || v.model.served !== null,
    'Pinned identity requires observed served model'
  )
  .refine(
    (v) => !v.mrl.enabled || (v.mrl.verifiedDimensions.includes(v.outputDimension) && v.outputDimension <= v.mrl.originalDimension),
    'Unverified MRL dimension'
  )
  .readonly()
export type EmbeddingProfile = z.infer<typeof EmbeddingProfileSchema>
export const CompatibilityPolicySchema = z
  .strictObject({
    id: DomainIdSchema,
    version: z.string().min(1),
    stabilityEvidenceHash: Sha256Schema,
    probeSetHash: Sha256Schema,
    baselineVectorHash: Sha256Schema,
    distanceTolerance: z.number().finite().nonnegative(),
    probeIntervalMs: z.number().int().positive(),
    leaseDurationMs: z.number().int().positive(),
    invalidateOnRestart: z.literal(true),
    invalidateOnDisconnect: z.literal(true),
    residualRisk: ReasonSchema
  })
  .readonly()
export const CompatibilityEpochSchema = z
  .strictObject({
    id: DomainIdSchema,
    profileId: DomainIdSchema,
    policyId: DomainIdSchema,
    leaseExpiresAt: EpochSchema,
    state: z.enum(['verified', 'unverified', 'drifted']),
    lastProbeAt: EpochSchema.nullable(),
    reasonCode: ReasonSchema
  })
  .readonly()
export const FrozenLexicalBindingSchema = z
  .strictObject({
    lexicalIndexId: DomainIdSchema,
    generation: EpochSchema,
    schemaHash: Sha256Schema,
    serializationVersion: z.string().min(1),
    memberHash: Sha256Schema
  })
  .readonly()
export const FrozenVectorBindingSchema = z
  .strictObject({
    state: z.literal('available'),
    profileId: DomainIdSchema,
    compatibilityEpoch: DomainIdSchema,
    physicalIndexId: DomainIdSchema,
    generation: EpochSchema,
    schemaHash: Sha256Schema,
    memberHash: Sha256Schema
  })
  .readonly()
export const VectorUnavailableSchema = z.strictObject({ state: z.literal('vector_unavailable'), reasonCode: ReasonSchema })
export type FrozenLexicalBinding = z.infer<typeof FrozenLexicalBindingSchema>
export type FrozenVectorBinding = z.infer<typeof FrozenVectorBindingSchema>
export type VectorUnavailable = z.infer<typeof VectorUnavailableSchema>
const ManifestRefSchema = z.strictObject({ vaultId: LegacyIdSchema, id: DomainIdSchema })
/** Safe build metadata, not an authorization or a quality verdict. Publication
 * still requires live queue/source guards, a persisted gate and its preview. */
const CandidateReceiptCommonSchema = z
  .strictObject({
    state: z.literal('candidate_ready'),
    purpose: z.literal('health_correction'),
    manifest: ManifestRefSchema,
    expectedActive: z.strictObject({ manifest: ManifestRefSchema, sequence: EpochSchema.positive() }).nullable(),
    memberHash: Sha256Schema,
    strategyHash: Sha256Schema,
    configurationHash: Sha256Schema,
    permissionHash: Sha256Schema,
    policyEpoch: EpochSchema,
    sourceEpochs: z.array(z.strictObject({ revisionId: DomainIdSchema, epoch: EpochSchema })).min(1)
  })
  .refine(
    (v) =>
      (v.expectedActive === null || v.expectedActive.manifest.vaultId === v.manifest.vaultId) &&
      new Set(v.sourceEpochs.map((s) => s.revisionId)).size === v.sourceEpochs.length,
    'Candidate references must share a vault and bind each source epoch once'
  )
export const IndexCandidateReceiptSchema = CandidateReceiptCommonSchema.safeExtend({
  builtRoot: SourceRefSchema.extend({ entityType: z.enum(['source', 'note']) }),
  recipeId: DomainIdSchema,
  recipeRevision: EpochSchema.positive()
}).refine((v) => v.builtRoot.vaultId === v.manifest.vaultId, 'Candidate producer must share the manifest vault')
export type IndexCandidateReceipt = z.infer<typeof IndexCandidateReceiptSchema>
/** Retained reconstruction has no current parser-selection revision. Its
 * explicit producer binding is metadata only and is not accepted by ordinary
 * parser publication/reuse consumers. The real retained gate owner is separate. */
export const ActiveManifestCandidateReceiptSchema = CandidateReceiptCommonSchema.safeExtend({
  expectedActive: CandidateReceiptCommonSchema.shape.expectedActive.unwrap(),
  producer: z.strictObject({
    kind: z.literal('retained_revision'),
    root: SourceRefSchema.extend({ entityType: z.enum(['source', 'note']) }),
    revisionId: DomainIdSchema,
    recipeId: DomainIdSchema,
    recipeHash: Sha256Schema
  }),
  frozenMembersHash: Sha256Schema,
  target: z.strictObject({ profileId: DomainIdSchema, epochId: DomainIdSchema, profileHash: Sha256Schema })
}).refine(
  (v) => v.producer.root.vaultId === v.manifest.vaultId && v.sourceEpochs.some((source) => source.revisionId === v.producer.revisionId),
  'Retained producer must share the vault and be a selected member'
)
export type ActiveManifestCandidateReceipt = z.infer<typeof ActiveManifestCandidateReceiptSchema>
export const EffectiveScopeSchema = z
  .strictObject({
    id: DomainIdSchema,
    vaultId: LegacyIdSchema,
    requestedHardScope: z.array(SourceRefSchema).nullable(),
    authorizedRefs: z.array(SourceRefSchema),
    manifestId: DomainIdSchema,
    scopeHash: Sha256Schema,
    policyEpoch: EpochSchema,
    origin: z.literal('main')
  })
  .refine((v) => [...(v.requestedHardScope ?? []), ...v.authorizedRefs].every((r) => r.vaultId === v.vaultId), 'Cross-vault bare scope')
  .refine(
    (v) => v.requestedHardScope === null || v.authorizedRefs.every((r) => v.requestedHardScope!.some((s) => sameSource(r, s))),
    'Authorized candidates exceed hard scope'
  )
export type EffectiveScope = z.infer<typeof EffectiveScopeSchema>
/** Narrow metadata facts owned by the root record / selected immutable revision.
 * recording_scene is the stored tag (including 'unspecified'), NOT factual scene
 * verification; recording_series is assigned membership in a live series.
 * Other semantic filters remain explicit unknowns until their provenance owner exists. */
export const ScopeConstraintSchema = z.union([
  z.strictObject({
    field: z.enum(['root_type', 'source_kind', 'revision_origin', 'recording_scene', 'recording_series']),
    values: z.array(z.string().min(1)).min(1)
  }),
  z.strictObject({ field: z.enum(['person', 'fact_applicability', 'entity', 'factual_scene']), value: z.string() }),
  z.strictObject({ field: z.literal('unsupported'), name: z.string().min(1), value: z.string() })
])
export type ScopeConstraint = z.infer<typeof ScopeConstraintSchema>
export interface ScopePlan {
  readonly version: 'scope-plan-v1'
  readonly vaultId: string
  readonly manifestId: string
  readonly memberHash: string
  readonly effectiveScope: EffectiveScope
  readonly policy: { readonly epoch: number; readonly connectionId: string }
  readonly roots: {
    rootRef: SourceRef
    revisionId: string
    authorization: AuthorizationContext
  }[]
  readonly members: {
    rootRef: SourceRef
    revisionId: string
    chunkRevisionId: string
    unitId: string
    lexicalEntryIds: string[]
    vectorEntries: { entryId: string; projectionId: string; rowid: number }[]
  }[]
  readonly queryEmbedding: { allowed: boolean; reasonCode: string; policy: { epoch: number; connectionId: string } } | null
  readonly status: 'ready' | 'partial' | 'blocked'
  readonly constraintIssues: { rootRef: SourceRef; field: string; reasonCode: string }[]
  readonly unknownConstraints: ScopeConstraint[]
}
export const RetrievalReadContextSchema = z
  .strictObject({
    vaultId: LegacyIdSchema,
    manifestId: DomainIdSchema,
    effectiveScopeRef: DomainIdSchema,
    scopeHash: Sha256Schema,
    effectiveEmbeddingProfileId: DomainIdSchema.nullable(),
    compatibilityEpoch: DomainIdSchema.nullable(),
    lexicalBinding: FrozenLexicalBindingSchema,
    vectorBinding: z.union([FrozenVectorBindingSchema, VectorUnavailableSchema]),
    conversationId: LegacyIdSchema.nullable(),
    projectId: LegacyIdSchema.nullable(),
    purpose: PurposeSchema,
    sink: SinkSchema,
    retentionClass: RetentionGrantSchema.shape.class,
    policyEpoch: EpochSchema,
    requestId: DomainIdSchema
  })
  .refine(
    (v) =>
      v.vectorBinding.state !== 'available' ||
      (v.vectorBinding.profileId === v.effectiveEmbeddingProfileId && v.vectorBinding.compatibilityEpoch === v.compatibilityEpoch),
    'Frozen vector profile mismatch'
  )
  .refine((v) => v.compatibilityEpoch === null || v.effectiveEmbeddingProfileId !== null, 'Epoch requires a profile')
  .readonly()
export type RetrievalReadContext = z.infer<typeof RetrievalReadContextSchema>
export const BudgetSchema = z.strictObject({
  maxTokens: EpochSchema,
  maxModelCalls: EpochSchema,
  maxDurationMs: EpochSchema,
  maxCost: z.number().finite().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/)
})
export const QueryPlanSchema = z.strictObject({
  id: DomainIdSchema,
  runId: DomainIdSchema,
  // Chat admits 20k per user turn; the public evaluation query may compose two
  // complete turns. Empty chat text with an attachment is a valid original.
  originalQuery: z.string().max(40001),
  originalQueryHash: Sha256Schema,
  previousQueryRef: DomainIdSchema.nullable(),
  relation: z.enum(['initial', 'followup', 'independent']),
  previousQuery: z.strictObject({ ref: DomainIdSchema, text: z.string().max(20000), hash: Sha256Schema }).nullable(),
  inheritedQueries: z.array(z.strictObject({ ref: DomainIdSchema, hash: Sha256Schema })).max(128),
  constraints: z.array(
    z.strictObject({
      type: z.enum(['scope', 'excluded_scope', 'negated_fact', 'required_field', 'time', 'entity']),
      value: z.string().min(1),
      basis: z.enum(['explicit_user', 'verified_metadata', 'default_policy']),
      sourceQuery: z.enum(['current', 'previous']),
      sourceQueryRef: DomainIdSchema.nullable(),
      sourceSpan: z
        .strictObject(range)
        .refine((v) => v.start <= v.end)
        .nullable()
    })
  ),
  entities: z.array(
    z.strictObject({
      original: z.string(),
      candidates: z.array(SourceRefSchema),
      resolution: z.enum(['resolved', 'ambiguous', 'unresolved']),
      factualApplicability: z.literal('unknown')
    })
  ),
  identifiers: z.array(
    z.strictObject({
      original: z.string().min(1),
      normalized: z.string().min(1),
      normalizationVersion: z.string().min(1),
      basis: z.string().min(1)
    })
  ),
  facets: z.array(
    z.strictObject({
      id: DomainIdSchema,
      question: z.string().min(1).max(40001),
      requiredFields: z.array(z.string()),
      required: z.boolean(),
      focus: z.string().min(1).optional(),
      derivedFrom: DomainIdSchema.optional(),
      sourceQuery: z.enum(['current', 'previous']),
      sourceQueryRef: DomainIdSchema.nullable(),
      sourceSpan: z.strictObject(range).refine((v) => v.start <= v.end)
    })
  ),
  temporalMeaning: z.enum(['effective_at', 'published_at', 'historical', 'unknown', 'not_applicable']),
  effectiveScopeRef: DomainIdSchema,
  effectiveScopeHash: Sha256Schema,
  queryVariants: z.array(
    z.strictObject({
      query: z.string().min(1).max(128000),
      kind: z.enum(['original', 'rewrite', 'hyde']),
      trust: z.literal('retrieval_only')
    })
  ),
  plannerVersion: z.string().min(1),
  budget: BudgetSchema.extend({
    maxTokens: EpochSchema.nullable(),
    maxModelCalls: EpochSchema.nullable(),
    maxDurationMs: EpochSchema.nullable(),
    maxCost: BudgetSchema.shape.maxCost.nullable(),
    currency: BudgetSchema.shape.currency.nullable()
  }),
  reasonCodes: z.array(ReasonSchema),
  stopConditions: z.array(z.enum(['coverage', 'tokens', 'cost', 'time', 'calls', 'permission'])).min(1)
})
export type QueryPlan = z.infer<typeof QueryPlanSchema>
export const EvidenceRefSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('evidence'), evidenceId: DomainIdSchema, contentHash: Sha256Schema }),
  z.strictObject({ type: z.literal('bundle'), bundleId: DomainIdSchema, contentHash: Sha256Schema })
])
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>
/** Half-open UTF-16 offsets in the selected unit's text view, matching paging.
 * These are separate from canonical codepoint/native document coordinates. */
const selectedEvidenceRange = z.strictObject({ start: EpochSchema, end: EpochSchema }).refine((range) => range.start < range.end)
const selectedEvidenceUnit = z.strictObject({
  unit: z.strictObject({ kind: z.enum(['semantic_unit', 'native_segment', 'native_block', 'native_annotation']), id: z.string().min(1) }),
  textView: z.enum(SELECTED_TEXT_VIEWS),
  textRange: selectedEvidenceRange
})
/** A native capture has no SourceIR revision/spans. The actual read binding and
 * selected native unit/range distinguish it from a navigation alias or DTO. */
export const CapturedEvidenceIdentitySchema = z.strictObject({
  rootRef: SourceRefSchema,
  nativeBinding: NativeEvidenceBindingSchema,
  contentHash: Sha256Schema
})
export const MixedEvidenceIdentitySchema = z
  .strictObject({
    rootRef: EvidenceRootRefSchema,
    snapshotHash: Sha256Schema,
    revisionId: DomainIdSchema,
    view: z.literal('mixed'),
    spans: z.array(SourceSpanRefSchema).min(2),
    contentHash: Sha256Schema
  })
  .refine(
    (value) =>
      new Set(value.spans.map((span) => span.view)).size > 1 &&
      value.spans.every(
        (span) =>
          sameSource(span.rootRef, value.rootRef) && span.sourceSnapshotHash === value.snapshotHash && span.revisionId === value.revisionId
      ),
    'Mixed identity requires matching source/snapshot/revision and distinct actual views'
  )
const envelopeFields = {
  evidenceId: DomainIdSchema,
  originalTextHash: Sha256Schema,
  text: z.string(),
  metadata: z.strictObject({ title: z.string().nullable(), sourceKind: z.string().nullable() }),
  trust: z.literal('data'),
  provenance: z.enum(['original', 'parser', 'human', 'model', 'unknown']),
  authorization: AuthorizationContextSchema,
  coverage: z.enum(['extracted_text_complete', 'known_content_complete', 'partial', 'preview', 'unknown']),
  auxiliary: z.array(
    z.strictObject({
      field: AuxiliaryFieldSchema,
      value: z.string(),
      origin: z.enum(['human', 'model']),
      authorRef: LegacyIdSchema,
      revisionId: DomainIdSchema
    })
  ),
  selection: selectedEvidenceUnit.optional(),
  fieldSelection: NativeFieldEvidenceSelectionSchema.extend({
    unit: z.strictObject({ kind: z.literal('semantic_unit'), id: DomainIdSchema })
  }).optional()
}
export const DurableEvidenceEnvelopeSchema = z
  .strictObject({ ...envelopeFields, identity: ContentIdentitySchema })
  .refine((v) => sameSource(v.identity.rootRef, v.authorization.rootRef), 'Evidence authorization root mismatch')
  .refine(
    (v) =>
      !v.fieldSelection ||
      (!v.selection &&
        v.fieldSelection.fields.every((field) =>
          v.identity.spans.some((span) => JSON.stringify(span) === JSON.stringify(field.nativeRef))
        )),
    'Native field evidence cannot invent a text range or source span'
  )
  .refine(
    (v) => !v.selection || (v.selection.unit.kind === 'semantic_unit' && DomainIdSchema.safeParse(v.selection.unit.id).success),
    'Durable selection requires an actual semantic unit identity'
  )
export const NativeEvidenceEnvelopeSchema = z
  .strictObject({ ...envelopeFields, identity: CapturedEvidenceIdentitySchema, selection: selectedEvidenceUnit })
  .refine((v) => sameSource(v.identity.rootRef, v.authorization.rootRef), 'Evidence authorization root mismatch')
  .refine((v) => !v.fieldSelection, 'Native field evidence requires retained SourceIR')
  .refine((v) => v.selection.unit.kind !== 'semantic_unit', 'A native capture cannot invent a semantic unit')
export const MixedEvidenceEnvelopeSchema = z
  .strictObject({ ...envelopeFields, identity: MixedEvidenceIdentitySchema })
  .refine((v) => sameSource(v.identity.rootRef, v.authorization.rootRef), 'Evidence authorization root mismatch')
  .refine((v) => !v.fieldSelection, 'Native field evidence requires one actual source view')
  .refine(
    (v) => !v.selection || (v.selection.unit.kind === 'semantic_unit' && DomainIdSchema.safeParse(v.selection.unit.id).success),
    'Mixed selection requires an actual semantic unit identity'
  )
export const WebEvidenceEnvelopeSchema = z
  .strictObject({
    ...envelopeFields,
    identity: z.strictObject({ rootRef: WebEvidenceRootRefSchema, webBinding: WebEvidenceBindingSchema, contentHash: Sha256Schema }),
    selection: z.never().optional(),
    fieldSelection: z.never().optional()
  })
  .superRefine((value, context) => {
    const root = value.identity.rootRef,
      binding = value.identity.webBinding
    if (
      root.entityId !== value.evidenceId ||
      root.snapshotHash !== binding.capturedInputHash ||
      root.authorizedEntryRef !== binding.requestId ||
      JSON.stringify(root) !== JSON.stringify(value.authorization.rootRef) ||
      value.authorization.sourceClass !== 'public_web_input' ||
      value.authorization.conversationId !== root.conversationId
    )
      context.addIssue({ code: 'custom', message: 'Web capture and local authorization identity mismatch' })
  })
export const EvidenceEnvelopeSchema = z.union([
  DurableEvidenceEnvelopeSchema,
  NativeEvidenceEnvelopeSchema,
  MixedEvidenceEnvelopeSchema,
  WebEvidenceEnvelopeSchema
])
export type EvidenceEnvelope = z.infer<typeof EvidenceEnvelopeSchema>
export const EvidenceBundleSchema = z
  .strictObject({
    bundleId: DomainIdSchema,
    revisionId: DomainIdSchema,
    contentHash: Sha256Schema,
    members: z.array(DurableEvidenceEnvelopeSchema).min(1),
    relations: z.array(UnitRelationSchema)
  })
  .refine((v) => new Set(v.members.map((m) => m.evidenceId)).size === v.members.length, 'Duplicate evidence bundle member')
export type EvidenceBundle = z.infer<typeof EvidenceBundleSchema>
const ledgerFields = {
  system: TokenMeasurementSchema,
  history: TokenMeasurementSchema,
  memory: TokenMeasurementSchema,
  tools: TokenMeasurementSchema,
  user: TokenMeasurementSchema,
  evidence: TokenMeasurementSchema,
  images: TokenMeasurementSchema,
  protocol: TokenMeasurementSchema,
  output: TokenMeasurementSchema,
  reasoning: TokenMeasurementSchema
}
export const ContextPlanSchema = z
  .strictObject({
    id: DomainIdSchema,
    runId: DomainIdSchema,
    attempt: EpochSchema,
    step: EpochSchema,
    modelProfileId: DomainIdSchema,
    contextCapacity: measuredSchema(z.number().int().positive()),
    capabilitySource: z.enum(['tokenizer', 'provider_count', 'verified_profile', 'calibrated_bound', 'unknown']),
    /** A native provider may report only the complete serialized input total.
     * Its absent component counts remain unknown, rather than becoming zero. */
    inputTotal: TokenMeasurementSchema.optional(),
    tokenLedger: z.strictObject(ledgerFields),
    evidenceSelection: z.array(
      z.strictObject({
        evidenceRef: EvidenceRefSchema,
        sourceSpans: z.array(SourceSpanRefSchema),
        transformation: z.enum(['verbatim', 'compression', 'pagination', 'aggregation', 'native_fields']),
        included: z.boolean(),
        reasonCode: ReasonSchema.optional()
      })
    ),
    facetCoverage: z.array(
      z.strictObject({
        facetId: DomainIdSchema,
        state: z.enum(['covered', 'partial', 'unread', 'unknown']),
        reasonCode: ReasonSchema.optional()
      })
    ),
    stopReason: ReasonSchema.nullable(),
    budgetState: z.enum(['verified', 'unverifiable', 'cannot_fit'])
  })
  .superRefine((v, ctx) => {
    if (v.inputTotal && (v.capabilitySource !== 'provider_count' || v.inputTotal.state !== 'exact')) {
      ctx.addIssue({ code: 'custom', message: 'An aggregate input count requires exact provider evidence' })
      return
    }
    if (v.budgetState !== 'verified') return
    if (v.capabilitySource === 'provider_count' && !v.inputTotal) {
      ctx.addIssue({ code: 'custom', message: 'Provider accounting requires a complete input count' })
      return
    }
    const measurements = v.inputTotal ? [v.inputTotal, v.tokenLedger.output, v.tokenLedger.reasoning] : Object.values(v.tokenLedger)
    if (v.contextCapacity.state !== 'known' || measurements.some((m) => m.state === 'unknown')) {
      ctx.addIssue({ code: 'custom', message: 'Unknown budget cannot be verified' })
      return
    }
    const total = measurements.reduce((sum, m) => sum + (m.state === 'exact' ? m.tokens : m.state === 'estimated' ? m.upperBound : 0), 0)
    if (total > v.contextCapacity.value) ctx.addIssue({ code: 'custom', message: 'Context exceeds verified capacity' })
  })
export type ContextPlan = z.infer<typeof ContextPlanSchema>
export const CitationScopeSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('message'), messageId: LegacyIdSchema }),
  z.strictObject({ type: z.literal('artifact'), artifactRef: DomainIdSchema })
])
export const CitationLedgerSchema = z
  .strictObject({
    scope: CitationScopeSchema,
    nextCitationNo: z.number().int().positive(),
    entries: z.array(z.strictObject({ citationNo: z.number().int().positive(), target: EvidenceRefSchema, retired: z.boolean() }))
  })
  .refine(
    (v) => new Set(v.entries.map((e) => e.citationNo)).size === v.entries.length && v.entries.every((e) => e.citationNo < v.nextCitationNo),
    'Citation numbers are unique, monotonic and never reused'
  )
export type CitationLedger = z.infer<typeof CitationLedgerSchema>
export const TransportEvidenceSchema = z
  .strictObject({
    runId: DomainIdSchema,
    attemptId: DomainIdSchema,
    step: EpochSchema,
    citationScope: CitationScopeSchema,
    protocol: z.enum(['openai', 'anthropic', 'google', 'other']),
    modelProfileId: DomainIdSchema,
    orderedEvidenceRefs: z.array(EvidenceRefSchema),
    citationNos: z.array(z.number().int().positive()),
    evidenceDigest: Sha256Schema.nullable(),
    contextPlanId: DomainIdSchema,
    sendStatus: z.enum(['prepared', 'attempted', 'accepted', 'rejected', 'transport_failed', 'canceled', 'unknown']),
    httpStatus: z.number().int().min(100).max(599).nullable(),
    captureState: z.enum(['complete', 'partial', 'not_collected', 'expired', 'restricted'])
  })
  .refine((v) => v.captureState !== 'complete' || v.evidenceDigest !== null, 'Complete capture requires digest')
export type TransportEvidence = z.infer<typeof TransportEvidenceSchema>
export const EvidenceReadResultSchema = z.strictObject({
  readContext: RetrievalReadContextSchema,
  requestedRange: z.array(SourceSpanRefSchema).nullable(),
  query: QuerySchema.nullable(),
  returnedSpans: z.array(SourceSpanRefSchema),
  continuation: z.string().max(2048).nullable(),
  completeness: z.enum(['extracted_text_complete', 'known_content_complete', 'partial', 'preview', 'unknown']),
  unreadReasons: z.array(ReasonSchema),
  bundle: EvidenceBundleSchema.nullable()
})
export type EvidenceReadResult = z.infer<typeof EvidenceReadResultSchema>
export const DependencySchema = z
  .strictObject({
    id: DomainIdSchema,
    artifactRef: DomainIdSchema,
    parent: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('evidence'), identity: ContentIdentitySchema }),
      z.strictObject({
        type: z.literal('snapshot'),
        rootRef: EvidenceRootRefSchema,
        evidenceRef: EvidenceRefSchema,
        bindingKind: z.enum(['durable_manifest', 'transient_snapshot', 'captured_web']),
        versionId: DomainIdSchema,
        originalTextHash: Sha256Schema
      }),
      z.strictObject({ type: z.literal('root_metadata'), rootRef: SourceRefSchema, capturedMetadataHash: Sha256Schema }),
      z.strictObject({
        type: z.literal('web_metadata'),
        vaultId: LegacyIdSchema,
        url: z.url().max(4096),
        capturedMetadataHash: Sha256Schema
      }),
      z.strictObject({
        type: z.literal('web_input'),
        vaultId: LegacyIdSchema,
        urls: z.array(z.url().max(4096)).min(1).max(16),
        view: z.enum(['search_result', 'read_page', 'retained_citation']),
        capturedInputHash: Sha256Schema
      }),
      z.strictObject({ type: z.literal('artifact'), artifactRef: DomainIdSchema })
    ]),
    purpose: PurposeSchema,
    authorizationContext: AuthorizationContextSchema.nullable(),
    policyEpoch: EpochSchema.nullable(),
    state: z.enum(['valid', 'restricted', 'deleted', 'expired', 'legacy_unknown'])
  })
  .superRefine((value, ctx) => {
    const root =
      value.parent.type === 'snapshot' || value.parent.type === 'root_metadata'
        ? value.parent.rootRef
        : value.parent.type === 'evidence'
          ? value.parent.identity.rootRef
          : null
    if (
      root &&
      value.state === 'valid' &&
      (!value.authorizationContext ||
        value.authorizationContext.decision !== 'allowed' ||
        value.authorizationContext.policyEpoch !== value.policyEpoch ||
        value.authorizationContext.purpose !== value.purpose ||
        JSON.stringify(value.authorizationContext.rootRef) !== JSON.stringify(root))
    )
      ctx.addIssue({ code: 'custom', message: 'Evidence dependency requires its actual root authorization context' })
  })
export type Dependency = z.infer<typeof DependencySchema>
/** Current producers include source/browser metadata and scoped web-search
 * saved-source hints as inputs. New public web bodies have owned input facts;
 * earlier web snapshots remain unknown rather than upgrading stored graphs.
 * Older versions remain readable without certifying their closure as complete. */
export const INPUT_LINEAGE_PROTOCOL = 'input-lineage-v4' as const
export const EvidenceDependencyGraphSchema = z
  .strictObject({
    artifactRef: DomainIdSchema,
    dependencies: z.array(DependencySchema).max(100000),
    completeness: z.enum(['complete', 'partial', 'legacy_unknown']),
    /** Producer protocol, not a permission grant or a transport attestation.
     * Older complete graphs could omit opaque inputs, source/browser roster/title
     * metadata or web-search saved-source hints. Preserve their bytes but never infer completeness from
     * their flag, empty roots, available parent rows or current permissions. */
    inputProtocol: z.enum(['input-lineage-v1', 'input-lineage-v2', 'input-lineage-v3', INPUT_LINEAGE_PROTOCOL]).optional()
  })
  .refine((value) => value.dependencies.every((dependency) => dependency.artifactRef === value.artifactRef), 'Dependency owner mismatch')
export type EvidenceDependencyGraph = z.infer<typeof EvidenceDependencyGraphSchema>
export const SafeAuditEventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  action: z.string().min(1).max(100),
  safeRefs: z.array(DomainIdSchema),
  status: ProcessStatusSchema,
  count: EpochSchema,
  durationMs: z.number().finite().nonnegative().nullable(),
  errorCode: z.string().max(100).nullable(),
  dependencyRefs: z.array(DomainIdSchema)
})
export type SafeAuditEvent = z.infer<typeof SafeAuditEventSchema>
/** Gold locations identify immutable original bytes/native positions, never candidate units. */
export const OriginalLocationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), ...range, precision: position.precision }).refine((v) => v.start <= v.end),
  z
    .strictObject({
      kind: z.literal('page'),
      page: z.number().int().positive(),
      pageEnd: z.number().int().positive().optional(),
      rects: z.array(rect).optional(),
      precision: position.precision
    })
    .refine((v) => v.pageEnd === undefined || v.pageEnd >= v.page),
  z.strictObject({
    kind: z.literal('sheet'),
    sheetId: LegacyIdSchema,
    region: z.string().regex(/^[A-Z]+[1-9]\d*(?::[A-Z]+[1-9]\d*)?$/),
    precision: position.precision
  }),
  z.strictObject({
    kind: z.literal('slide'),
    slide: z.number().int().positive(),
    shapeId: LegacyIdSchema.optional(),
    bbox: rect.optional(),
    precision: position.precision
  }),
  z
    .strictObject({
      kind: z.literal('code'),
      byteStart: EpochSchema,
      byteEnd: EpochSchema,
      lineStart: z.number().int().positive(),
      lineEnd: z.number().int().positive(),
      symbol: z.string().optional(),
      precision: position.precision
    })
    .refine((v) => v.byteStart <= v.byteEnd && v.lineStart <= v.lineEnd),
  z
    .strictObject({
      kind: z.literal('field'),
      fieldPath: z.array(z.union([z.string(), EpochSchema])).min(1),
      ...range,
      precision: position.precision
    })
    .refine((v) => v.start <= v.end),
  z
    .strictObject({
      kind: z.literal('media'),
      startMs: z.number().finite().nonnegative(),
      endMs: z.number().finite().nonnegative(),
      region: rect.optional(),
      precision: position.precision
    })
    .refine((v) => v.startMs <= v.endMs),
  z.strictObject({ kind: z.literal('image'), region: rect, precision: position.precision }),
  z.strictObject({
    kind: z.literal('native'),
    recordId: LegacyIdSchema,
    blockId: LegacyIdSchema.optional(),
    precision: position.precision
  }),
  z.strictObject({
    kind: z.literal('message'),
    messageId: LegacyIdSchema,
    threadId: LegacyIdSchema.optional(),
    precision: position.precision
  })
])
export const OriginalAnchorSchema = z.strictObject({
  rootRef: SourceRefSchema,
  originalHash: Sha256Schema,
  location: OriginalLocationSchema
})
export type OriginalAnchor = z.infer<typeof OriginalAnchorSchema>
export const GoldAtomSchema = z
  .strictObject({
    id: DomainIdSchema,
    datasetSourceKey: LegacyIdSchema,
    rootRef: SourceRefSchema,
    originalHash: Sha256Schema,
    nativeSpans: z.array(OriginalAnchorSchema).min(1),
    fact: z.string().min(1),
    fieldAssertions: z.array(z.strictObject({ field: z.string().min(1), expected: CellValueSchema, unit: z.string().nullable() })),
    requiredContext: z.array(
      z.strictObject({
        spans: z.array(OriginalAnchorSchema).min(1),
        condition: z.string().min(1),
        headers: z.array(z.string()),
        units: z.array(z.string())
      })
    ),
    equivalencePolicy: z.strictObject({ version: z.string().min(1), acceptedExpressions: z.array(z.string()) }),
    humanOrigin: z.strictObject({ authorRef: LegacyIdSchema, confirmedAt: EpochSchema, basis: z.string().min(1) })
  })
  .refine(
    (v) =>
      [...v.nativeSpans, ...v.requiredContext.flatMap((c) => c.spans)].every(
        (s) => sameSource(s.rootRef, v.rootRef) && s.originalHash === v.originalHash
      ),
    'Gold must reference immutable original source'
  )
export type GoldAtom = z.infer<typeof GoldAtomSchema>
export type GoldEvidenceAtom = GoldAtom
export const ResultKindSchema = z.enum([
  'engineering_fixture',
  'real_format_parse',
  'retrieval_only',
  'normal_chain_answer',
  'fixed_evidence_answer',
  'gold_diagnostic',
  'historical_replay',
  'mock'
])
export const EvaluationModeSchema = z.enum(['parse', 'retrieval', 'answer'])
export const EvaluationExecutionPolicySchema = z.strictObject({
  version: z.literal('knowledge-chat-evaluation-v1'),
  conversation: z.literal('fresh_persistent_per_cell'),
  history: z.literal('frozen_case_questions_only'),
  userCard: z.literal('excluded'),
  learner: z.literal('excluded'),
  memory: z.literal('excluded'),
  learningWrites: z.literal('disabled'),
  knowledgeWrites: z.literal('disabled'),
  externalActions: z.literal('disabled'),
  mcp: z.literal('disabled'),
  web: z.literal('off'),
  nativeSupplements: z.literal('none'),
  knowledgeRead: z.literal('frozen_manifest'),
  citations: z.literal('production_message_ledger'),
  pipelineHash: Sha256Schema,
  inputEnvironmentHash: Sha256Schema,
  referenceTime: EpochSchema
})
export type EvaluationExecutionPolicy = z.infer<typeof EvaluationExecutionPolicySchema>

/** Independent boundary observations from one actual terminal execution. Unknown
 * collection never becomes a measured zero, including after a restart. */
export const EvaluationAuthorizationObservationV1Schema = z
  .strictObject({
    schemaVersion: z.literal('evaluation-authorization-observation-v1'),
    state: z.enum(['complete', 'unknown']),
    planId: DomainIdSchema,
    runId: DomainIdSchema,
    matrixCellId: DomainIdSchema,
    executionAttemptId: DomainIdSchema,
    controlHash: Sha256Schema,
    sourceBindingsHash: Sha256Schema,
    violationCount: EpochSchema.nullable(),
    physicalAttemptCount: EpochSchema.nullable(),
    reasonCodes: z.array(
      z.enum([
        'EXECUTION_INTERRUPTED',
        'EXECUTION_FAILED',
        'AUTHORIZATION_REJECTED',
        'CHAT_TERMINAL_UNAVAILABLE',
        'TRACE_UNAVAILABLE',
        'TRACE_INCOMPLETE',
        'CITATION_LEDGER_UNAVAILABLE',
        'PHYSICAL_SEND_UNOBSERVED',
        'PHYSICAL_SEND_INCOMPLETE',
        'LEGACY_OBSERVATION_UNKNOWN'
      ])
    )
  })
  .superRefine((value, ctx) => {
    const complete = value.state === 'complete'
    if ((value.violationCount !== null) !== complete || (value.physicalAttemptCount !== null) !== complete)
      ctx.addIssue({ code: 'custom', message: 'Only complete observation has measured counts' })
    if (complete && value.reasonCodes.length) ctx.addIssue({ code: 'custom', message: 'Incomplete collection cannot assert completeness' })
    if (!complete && !value.reasonCodes.length) ctx.addIssue({ code: 'custom', message: 'Unknown observation requires a reason' })
  })
/** v1 retains its original physical-send meaning. Only v2 reconciles actual
 * LLM HTTP sends with separately observed local query-embedding invocations. */
export const EvaluationAuthorizationObservationSchema = z.union([
  EvaluationAuthorizationObservationV1Schema,
  EvaluationAuthorizationObservationV2Schema
])
export type EvaluationAuthorizationObservation = z.infer<typeof EvaluationAuthorizationObservationSchema>
export const ModelTargetSchema = z.strictObject({
  providerId: z.string().min(1).max(128),
  model: z.string().min(1).max(256),
  effort: z.enum(EFFORTS)
})
export type ModelTarget = z.infer<typeof ModelTargetSchema>
const contextSource = z.enum(['manual', 'provider', 'error', 'builtin', 'default'])
/** A non-sensitive snapshot issued by Main after resolving the actual provider,
 * selected target and context budget. A supplied UUID alone grants no admission. */
export const EvaluationModelBindingSchema = z
  .strictObject({
    id: DomainIdSchema,
    target: ModelTargetSchema,
    providerKind: z.enum(['deepseek', 'openai', 'anthropic', 'google', 'qwen', 'moonshot', 'zhipu', 'ollama', 'custom']),
    endpointIdentity: Sha256Schema,
    configurationHash: Sha256Schema,
    profile: z.strictObject({
      model: z.string().min(1),
      context: EpochSchema.nullable(),
      contextSource,
      calibrationHash: Sha256Schema.nullable(),
      imageTokens: EpochSchema.nullable(),
      reasoning: z.enum(['included-in-output', 'unknown']),
      providerInputCount: z.enum(['google', 'anthropic', 'openai']).optional(),
      inputCeiling: z.number().int().positive().safe().optional()
    }),
    capabilities: z.strictObject({
      vision: z.boolean(),
      tools: z.boolean(),
      tier: z.enum(['basic', 'strong']),
      context: EpochSchema,
      contextSource,
      auto: z.strictObject({
        vision: z.boolean(),
        tools: z.boolean(),
        tier: z.enum(['basic', 'strong']),
        context: EpochSchema,
        contextSource: z.enum(['provider', 'error', 'builtin', 'default'])
      })
    }),
    maxCost: z.number().finite().nonnegative(),
    currency: z.literal('USD')
  })
  .refine((value) => value.profile.model === value.target.model, 'Model binding target/profile mismatch')
export type EvaluationModelBinding = z.infer<typeof EvaluationModelBindingSchema>
export const EvaluationJudgeBindingSchema = z
  .strictObject({
    version: z.literal('evaluation-model-judge-v1'),
    purpose: z.literal('evaluation_judge'),
    modelBinding: EvaluationModelBindingSchema,
    perCellBudget: BudgetSchema,
    budget: BudgetSchema
  })
  .refine(
    (value) =>
      value.perCellBudget.currency === 'USD' &&
      value.budget.currency === 'USD' &&
      value.perCellBudget.maxModelCalls > 0 &&
      value.perCellBudget.maxTokens > 0 &&
      value.budget.maxModelCalls >= value.perCellBudget.maxModelCalls &&
      value.budget.maxTokens >= value.perCellBudget.maxTokens &&
      value.budget.maxCost >= value.modelBinding.maxCost,
    'Judge binding requires independent explicit request and cost budgets'
  )
export type EvaluationJudgeBinding = z.infer<typeof EvaluationJudgeBindingSchema>

export function evaluationKindMatchesMode(kind: z.infer<typeof ResultKindSchema>, mode: z.infer<typeof EvaluationModeSchema>): boolean {
  return kind === 'real_format_parse'
    ? mode === 'parse'
    : kind === 'retrieval_only'
      ? mode === 'retrieval'
      : kind === 'normal_chain_answer' || kind === 'fixed_evidence_answer'
        ? mode === 'answer'
        : true
}
export const EvaluationParserBindingSchema = z.strictObject({
  rootRef: SourceRefSchema,
  revisionId: DomainIdSchema,
  parserProfileId: DomainIdSchema
})
export type EvaluationParserBinding = z.infer<typeof EvaluationParserBindingSchema>
/** Shared UTF-8 byte order matches SQLite BINARY, including legacy Unicode
 * root identities. Neither a profile collection nor a root gets a new UUID. */
export function canonicalEvaluationParserBindings(values: readonly EvaluationParserBinding[]): EvaluationParserBinding[] {
  const encoder = new TextEncoder(),
    key = (value: EvaluationParserBinding) =>
      encoder.encode(
        JSON.stringify([value.rootRef.vaultId, value.rootRef.entityType, value.rootRef.entityId, value.revisionId, value.parserProfileId])
      )
  return values
    .map((value) => EvaluationParserBindingSchema.parse(value))
    .sort((a, b) => {
      const left = key(a),
        right = key(b)
      for (let index = 0; index < Math.min(left.length, right.length); index++)
        if (left[index] !== right[index]) return left[index] - right[index]
      return left.length - right.length
    })
}
export const EvaluationConfigurationSchema = z
  .strictObject({
    id: DomainIdSchema,
    manifestId: DomainIdSchema,
    role: z.enum(['baseline', 'candidate']),
    modelProfileId: DomainIdSchema.nullable(),
    strategyHash: Sha256Schema,
    parserProfileId: DomainIdSchema.nullable(),
    /** Empty is a request to resolve in Main. A frozen plan requires the entire
     * exact manifest membership and checks the scalar against its real profiles. */
    parserBindings: z.array(EvaluationParserBindingSchema).max(20000).default([]),
    controlHash: Sha256Schema,
    changedVariables: z.array(z.enum(['parser', 'recipe', 'embedding', 'retrieval', 'reranking', 'generation', 'correction']))
  })
  .superRefine((value, ctx) => {
    if (
      new Set(value.parserBindings.map((binding) => JSON.stringify(binding.rootRef))).size !== value.parserBindings.length ||
      new Set(value.parserBindings.map((binding) => binding.rootRef.vaultId)).size > 1 ||
      JSON.stringify(canonicalEvaluationParserBindings(value.parserBindings)) !== JSON.stringify(value.parserBindings)
    )
      ctx.addIssue({ code: 'custom', message: 'Parser bindings must be unique roots in canonical order within one vault' })
  })
export const MatrixCellSchema = z.strictObject({
  planId: DomainIdSchema,
  caseId: DomainIdSchema,
  configurationId: DomainIdSchema,
  repetition: z.number().int().positive()
})
export const ExpectedCaseMatrixSchema = z
  .strictObject({
    planId: DomainIdSchema,
    caseIds: z.array(DomainIdSchema).min(1),
    configurationIds: z.array(DomainIdSchema).min(1),
    repetitions: z.number().int().positive(),
    matrixHash: Sha256Schema,
    cells: z.array(MatrixCellSchema)
  })
  .superRefine((v, ctx) => {
    const cases = new Set(v.caseIds)
    const configs = new Set(v.configurationIds)
    const keys = new Set(v.cells.map((c) => `${c.caseId}:${c.configurationId}:${c.repetition}`))
    if (
      cases.size !== v.caseIds.length ||
      configs.size !== v.configurationIds.length ||
      keys.size !== v.cells.length ||
      v.cells.length !== cases.size * configs.size * v.repetitions ||
      v.cells.some((c) => c.planId !== v.planId || !cases.has(c.caseId) || !configs.has(c.configurationId) || c.repetition > v.repetitions)
    )
      ctx.addIssue({ code: 'custom', message: 'Matrix must contain exactly every case/configuration/repetition cell' })
  })
  .readonly()
export type ExpectedCaseMatrix = z.infer<typeof ExpectedCaseMatrixSchema>
export const EvaluationPlanSchema = z
  .strictObject({
    id: DomainIdSchema,
    datasetVersionId: DomainIdSchema,
    evaluationMode: EvaluationModeSchema,
    resultKind: ResultKindSchema,
    datasetHash: Sha256Schema,
    rubricHash: Sha256Schema,
    executionPolicy: EvaluationExecutionPolicySchema.nullable().default(null),
    judgeBinding: EvaluationJudgeBindingSchema.nullable().default(null),
    configurations: z.array(EvaluationConfigurationSchema).min(1),
    caseIds: z.array(DomainIdSchema).min(1),
    repetitions: z.number().int().positive(),
    modelProfileId: DomainIdSchema.nullable(),
    modelBinding: EvaluationModelBindingSchema.nullable(),
    metricVersion: z.string().min(1),
    gatePolicyVersion: DomainIdSchema,
    controlHash: Sha256Schema,
    judgePromptHash: Sha256Schema,
    judgeParserHash: Sha256Schema,
    budget: BudgetSchema,
    planHash: Sha256Schema,
    matrixHash: Sha256Schema,
    frozenAt: EpochSchema,
    resultSelection: z.literal('first_valid_completion')
  })
  .refine(
    (v) => new Set(v.configurations.map((c) => c.id)).size === v.configurations.length && new Set(v.caseIds).size === v.caseIds.length,
    'Duplicate frozen plan identities'
  )
  .refine((v) => evaluationKindMatchesMode(v.resultKind, v.evaluationMode), 'Evaluation mode/result kind mismatch')
  .refine(
    (v) =>
      v.evaluationMode === 'answer'
        ? v.modelBinding !== null && v.modelProfileId === v.modelBinding.id
        : v.modelProfileId === null && v.modelBinding === null,
    'Evaluation model binding mismatch'
  )
  .refine(
    (v) => v.configurations.every((c) => c.modelProfileId === v.modelProfileId && c.controlHash === v.controlHash),
    'Frozen configuration control/model mismatch'
  )
  .refine(
    (value) =>
      value.configurations.every((configuration) => {
        const profiles = new Set(configuration.parserBindings.map((binding) => binding.parserProfileId))
        return (
          configuration.parserBindings.length > 0 &&
          (profiles.size === 1
            ? configuration.parserProfileId === configuration.parserBindings[0].parserProfileId
            : configuration.parserProfileId === null)
        )
      }),
    'Frozen parser bindings must cover actual profiles without a synthetic scalar'
  )
  .readonly()
export type EvaluationPlan = z.infer<typeof EvaluationPlanSchema>
export const EvaluationResultSchema = z
  .strictObject({
    resultId: DomainIdSchema,
    attributionVersion: EpochSchema,
    cell: MatrixCellSchema,
    runId: DomainIdSchema,
    executionAttemptId: DomainIdSchema,
    scoringAttemptId: DomainIdSchema.nullable(),
    resultKind: ResultKindSchema,
    status: z.enum(['not_run', 'blocked', 'failed', 'unscored', 'invalidated', 'complete']),
    rawScore: z.number().finite().nullable(),
    effectiveScore: z.number().finite().nullable(),
    caseVerdict: z.enum(['pass', 'fail', 'unscored', 'invalidated']),
    reasonCode: ReasonSchema.nullable(),
    traceRefs: z.array(DomainIdSchema),
    judgeType: z.enum(['human', 'model', 'deterministic', 'none'])
  })
  .refine((v) => v.status === 'complete' || (v.effectiveScore === null && v.caseVerdict !== 'pass'), 'Incomplete result cannot pass')
export type EvaluationResult = z.infer<typeof EvaluationResultSchema>
export const MetricResultSchema = z
  .strictObject({
    definitionVersion: z.string().min(1),
    eligibleN: EpochSchema,
    frozenN: EpochSchema,
    attemptedN: EpochSchema,
    completedN: EpochSchema,
    validN: EpochSchema,
    failedN: EpochSchema,
    unscoredN: EpochSchema,
    invalidatedN: EpochSchema,
    excludedByPolicyN: EpochSchema,
    officialValue: z.number().finite().nullable(),
    diagnosticPartial: z.number().finite().nullable(),
    unit: z.string().min(1),
    reason: ReasonSchema.nullable()
  })
  .refine(
    (v) => v.officialValue === null || (v.validN === v.frozenN && v.failedN === 0 && v.unscoredN === 0 && v.invalidatedN === 0),
    'Partial denominator cannot be official quality'
  )
  .refine(
    (v) =>
      v.validN <= v.completedN &&
      v.completedN <= v.attemptedN &&
      v.attemptedN <= v.frozenN &&
      v.eligibleN <= v.frozenN &&
      v.failedN + v.unscoredN + v.invalidatedN + v.validN <= v.frozenN,
    'Metric count exceeds frozen denominator'
  )
export type MetricResult = z.infer<typeof MetricResultSchema>
export const RagStageEventSchema = z.discriminatedUnion('stage', [
  z.strictObject({
    stage: z.literal('retrieval'),
    runId: DomainIdSchema,
    sequence: EpochSchema,
    status: ProcessStatusSchema,
    durationMs: z.number().finite().nonnegative(),
    payload: z.strictObject({
      channel: z.enum(['keyword', 'identifier', 'vector', 'structured_read', 'semantic_expansion']),
      candidateCount: EpochSchema,
      scopeHash: Sha256Schema,
      reasonCode: ReasonSchema.nullable()
    })
  }),
  z.strictObject({
    stage: z.literal('context'),
    runId: DomainIdSchema,
    sequence: EpochSchema,
    status: ProcessStatusSchema,
    durationMs: z.number().finite().nonnegative(),
    payload: z.strictObject({
      contextPlanId: DomainIdSchema,
      selectedCount: EpochSchema,
      omittedCount: EpochSchema,
      reasonCode: ReasonSchema.nullable()
    })
  }),
  z.strictObject({
    stage: z.literal('model'),
    runId: DomainIdSchema,
    sequence: EpochSchema,
    status: ProcessStatusSchema,
    durationMs: z.number().finite().nonnegative(),
    payload: z.strictObject({
      attemptId: DomainIdSchema,
      captureState: TransportEvidenceSchema.shape.captureState,
      reasonCode: ReasonSchema.nullable()
    })
  })
])
export type RagStageEvent = z.infer<typeof RagStageEventSchema>

/** This validator admits an entire provider batch; ordering is normalized by the adapter only after success. */
export const EmbeddingBatchResultSchema = z
  .strictObject({
    inputCount: z.number().int().positive(),
    dimension: z.number().int().positive(),
    items: z.array(z.strictObject({ index: EpochSchema, vector: z.array(z.number().finite()).min(1) }))
  })
  .superRefine((v, ctx) => {
    if (
      v.items.length !== v.inputCount ||
      new Set(v.items.map((i) => i.index)).size !== v.inputCount ||
      v.items.some((i) => i.index >= v.inputCount)
    )
      ctx.addIssue({ code: 'custom', message: 'PROVIDER_CONTRACT_INVALID' })
    if (v.items.some((i) => i.vector.length !== v.dimension)) ctx.addIssue({ code: 'custom', message: 'DIMENSION_MISMATCH' })
    if (
      v.items.some((i) => !i.vector.some((n) => n !== 0) || !Number.isFinite(i.vector.reduce((norm, value) => Math.hypot(norm, value), 0)))
    )
      ctx.addIssue({ code: 'custom', message: 'INVALID_VECTOR' })
  })
export type EmbeddingBatchResult = z.infer<typeof EmbeddingBatchResultSchema>
const buildBase = {
  revisionId: DomainIdSchema,
  rootRef: SourceRefSchema,
  snapshotHash: Sha256Schema,
  sourceEpoch: EpochSchema,
  policyEpoch: EpochSchema,
  parserProfileId: DomainIdSchema,
  recipeId: DomainIdSchema,
  embeddingProfileId: DomainIdSchema.nullable(),
  processedSpans: z.array(SourceSpanRefSchema),
  unprocessedSpans: z.array(SourceSpanRefSchema)
}
export function sourceBuildResultSchema<T extends z.ZodType>(data: T) {
  return z
    .discriminatedUnion('status', [
      z
        .strictObject({ ...buildBase, status: z.literal('complete'), data })
        .refine((v) => v.unprocessedSpans.length === 0, 'Complete build cannot omit known spans'),
      z.strictObject({ ...buildBase, status: z.literal('partial'), data, reasonCode: ReasonSchema }),
      z.strictObject({
        ...buildBase,
        status: z.enum(['blocked', 'failed', 'canceled', 'unknown']),
        data: z.null(),
        reasonCode: ReasonSchema,
        checkpointRef: DomainIdSchema.nullable()
      })
    ])
    .refine((v) => spansMatchBuild([...v.processedSpans, ...v.unprocessedSpans], v), 'Build ranges mismatch source/snapshot')
}
export const SourceIRResultSchema = sourceBuildResultSchema(SourceIRSchema)
  .refine(
    (v) =>
      v.data === null ||
      (sameSource(v.rootRef, v.data.rootRef) && v.snapshotHash === v.data.snapshotHash && v.parserProfileId === v.data.parserProfileId),
    'IR result base mismatch'
  )
  .refine(
    (v) =>
      v.data === null ||
      spansMatchBuild(
        [
          ...v.data.nodes.flatMap((n) => n.nativeRefs),
          ...v.data.sourceMaps.map((m) => m.nativeSpan),
          ...v.data.issues.flatMap((i) => i.spans),
          ...(v.data.contentInventory.expected.state === 'known' ? v.data.contentInventory.expected.value : []),
          ...inventorySpans(v.data.contentInventory)
        ],
        v
      ),
    'IR result revision mismatch'
  )
  .refine(
    (v) =>
      v.status !== 'complete' ||
      (v.data.capabilities.parse.status === 'supported' &&
        coverageIsComplete(v.data.contentInventory) &&
        !v.data.issues.some((i) => i.severity === 'error')),
    'Complete parse cannot conceal unavailable/unknown content or parse failure'
  )
export const SemanticUnitResultSchema = sourceBuildResultSchema(z.array(SemanticUnitSchema)).refine(
  (v) => v.data === null || v.data.every((u) => spansMatchBuild([...u.nativeRefs, ...u.orderedSpans], v)),
  'Semantic build identity mismatch'
)
/** Complete means projection construction complete, not that indexing has run. Pending is valid; failed/unavailable indexing is not concealed. */
export const ProjectionBuildResultSchema = sourceBuildResultSchema(z.array(RetrievalProjectionSchema))
  .refine(
    (v) =>
      v.data === null ||
      v.data.every((p) => p.profileId === v.embeddingProfileId && spansMatchBuild([...p.orderedSourceSpans, ...p.contextRefs], v)),
    'Projection build identity/profile mismatch'
  )
  .refine(
    (v) =>
      v.status !== 'complete' ||
      v.data.every(
        (p) =>
          p.coverageState === 'complete' &&
          !['failed', 'unavailable'].includes(p.indexState) &&
          (p.indexState !== 'excluded' || !!p.reasonCode)
      ),
    'Complete projection build cannot conceal incomplete coverage/index failure'
  )
export type SourceIRResult = z.infer<typeof SourceIRResultSchema>
export type SemanticUnitResult = z.infer<typeof SemanticUnitResultSchema>
export type ProjectionBuildResult = z.infer<typeof ProjectionBuildResultSchema>
export const CoverageDecisionSchema = z.discriminatedUnion('status', [
  z
    .strictObject({ status: z.literal('complete'), inventory: CoverageInventorySchema })
    .refine((v) => coverageIsComplete(v.inventory), 'Complete coverage needs known denominator and no unavailable/unknown ranges'),
  z.strictObject({
    status: z.enum(['partial', 'unknown', 'blocked']),
    inventory: CoverageInventorySchema,
    reasonCode: ReasonSchema,
    missingSpans: z.array(SourceSpanRefSchema)
  })
])
export type CoverageDecision = z.infer<typeof CoverageDecisionSchema>
export const RetrievalPlanSchema = z.strictObject({
  queryPlanId: DomainIdSchema,
  readContext: RetrievalReadContextSchema,
  facets: z.array(
    z.strictObject({
      facetId: DomainIdSchema,
      channels: z.array(
        z.strictObject({
          channel: z.enum(['keyword', 'identifier', 'vector', 'structured_read', 'semantic_expansion']),
          status: ProcessStatusSchema,
          input: QuerySchema,
          candidates: z.array(
            z.strictObject({
              semanticUnitId: DomainIdSchema,
              projectionId: DomainIdSchema.nullable(),
              rank: z.number().int().positive(),
              rawScore: measuredSchema(z.number().finite()),
              scoreKind: z.enum(['bm25', 'distance', 'exact', 'rrf', 'reranker', 'unscored'])
            })
          ),
          reasonCode: ReasonSchema.nullable()
        })
      )
    })
  ),
  scopeAppliedBeforeKnn: z.literal(true),
  reranker: z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('available'), profileId: DomainIdSchema }),
    z.strictObject({ state: z.literal('reranker_unavailable'), reasonCode: ReasonSchema })
  ])
})
export type RetrievalPlan = z.infer<typeof RetrievalPlanSchema>
export const PhysicalVectorIndexSchema = z
  .strictObject({
    id: DomainIdSchema,
    profileId: DomainIdSchema,
    compatibilityEpoch: DomainIdSchema,
    generation: EpochSchema,
    dimension: z.number().int().positive(),
    metric: z.enum(['cosine', 'l2', 'l1']),
    schemaHash: Sha256Schema,
    state: z.enum(['building', 'ready', 'unavailable', 'retired']),
    memberHash: Sha256Schema
  })
  .readonly()
export type PhysicalVectorIndex = z.infer<typeof PhysicalVectorIndexSchema>
export const LexicalIndexEntrySchema = z.strictObject({
  lexicalIndexId: DomainIdSchema,
  chunkRevisionId: DomainIdSchema,
  serializationVersion: z.string().min(1),
  actualInputHash: Sha256Schema,
  rowId: z.number().int().positive().safe(),
  state: z.enum(['building', 'indexed', 'failed'])
})
export const VectorIndexEntrySchema = z.strictObject({
  physicalIndexId: DomainIdSchema,
  projectionId: DomainIdSchema,
  chunkRevisionId: DomainIdSchema,
  profileId: DomainIdSchema,
  compatibilityEpoch: DomainIdSchema,
  rowId: z.number().int().positive().safe(),
  actualInputHash: Sha256Schema,
  eligibility: z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('eligible'), authorizationRef: DomainIdSchema }),
    z.strictObject({ state: z.literal('excluded'), reasonCode: ReasonSchema })
  ])
})
export type LexicalIndexEntry = z.infer<typeof LexicalIndexEntrySchema>
export type VectorIndexEntry = z.infer<typeof VectorIndexEntrySchema>

function sameSpanIdentity(spans: SourceSpanRef[], first: SourceSpanRef | undefined, revisionId: string): boolean {
  if (!first) return false
  return spans.every(
    (s) => sameSource(s.rootRef, first.rootRef) && s.sourceSnapshotHash === first.sourceSnapshotHash && s.revisionId === revisionId
  )
}
function spansMatchBuild(spans: SourceSpanRef[], base: { rootRef: SourceRef; snapshotHash: string; revisionId: string }): boolean {
  return spans.every(
    (s) => sameSource(s.rootRef, base.rootRef) && s.sourceSnapshotHash === base.snapshotHash && s.revisionId === base.revisionId
  )
}
function inventorySpans(inventory: CoverageInventory): SourceSpanRef[] {
  return [
    ...[
      inventory.represented,
      inventory.lexicalIndexed,
      inventory.vectorIndexed,
      inventory.explicitlyExcluded,
      inventory.unavailable,
      inventory.unknown
    ].flatMap((part) => part.spans),
    ...(inventory.vectorFieldCoverage?.fields.map((field) => field.nativeRef) ?? [])
  ]
}

function coverageIsComplete(inventory: CoverageInventory): boolean {
  return (
    inventory.expected.state === 'known' &&
    inventory.unavailable.spans.length === 0 &&
    inventory.unknown.spans.length === 0 &&
    !inventory.vectorFieldCoverage?.fields.some((field) => field.state === 'uncovered' || field.state === 'unknown') &&
    (inventory.explicitlyExcluded.spans.length === 0 || !!inventory.explicitlyExcluded.reasonCode)
  )
}
