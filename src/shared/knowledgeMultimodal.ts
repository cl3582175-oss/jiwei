import { z } from 'zod'
import {
  DomainIdSchema,
  SourceRefSchema,
  SourceSpanRefSchema,
  Sha256Schema,
  ReasonSchema,
  measuredSchema,
  NativeCellMetadataSchema,
  OcrPageFrameSchema,
  HumanOcrRegionSchema,
  HumanMediaTimeSchema,
  HumanSpeakerReferenceSchema,
  sameSource
} from './ragCore'
import { PersonReferenceChoiceSchema, PersonReferenceReadabilitySchema } from './personReference'
import { AuxiliaryFieldSchema } from './auxiliaryFields'

export const MultimodalKindSchema = z.enum(['image', 'formula', 'speaker', 'transcript', 'time_range', 'keyframe', 'description'])
export type MultimodalKind = z.infer<typeof MultimodalKindSchema>
export const MultimodalReadInputSchema = z.strictObject({
  ref: SourceRefSchema,
  revisionId: DomainIdSchema,
  kinds: z.array(MultimodalKindSchema).min(1).max(7).optional(),
  cursor: z.string().min(1).max(200).optional(),
  pageSize: z.number().int().min(1).max(50).optional()
})
export type MultimodalReadInput = z.infer<typeof MultimodalReadInputSchema>
export const MultimodalEditOperationSchema = z.enum([
  'text_correct',
  'aux_edit',
  'ocr_region',
  'table_correct',
  'media_time',
  'speaker_reference'
])
const humanFields = {
  humanTime: HumanMediaTimeSchema.nullable(),
  humanSpeaker: HumanSpeakerReferenceSchema.nullable(),
  speakerReadability: PersonReferenceReadabilitySchema
}
export const MultimodalEditTargetSchema = z
  .strictObject({
    ref: SourceRefSchema,
    revisionId: DomainIdSchema,
    nodeId: DomainIdSchema,
    anchor: SourceSpanRefSchema,
    beforeHash: Sha256Schema,
    operation: MultimodalEditOperationSchema,
    mediaRef: SourceSpanRefSchema.nullable(),
    ...humanFields,
    operations: z.array(MultimodalEditOperationSchema).min(1).max(6)
  })
  .refine(
    (value) =>
      value.operations.includes(value.operation) &&
      (!value.operations.some((operation) => ['media_time', 'speaker_reference'].includes(operation)) ||
        (value.mediaRef?.location.kind === 'media' && !value.mediaRef.textRange)),
    'Selected operation requires its actual editable native target'
  )
export type MultimodalEditTarget = z.infer<typeof MultimodalEditTargetSchema>
export const MultimodalRecordSchema = z.strictObject({
  nodeId: DomainIdSchema,
  kinds: z.array(MultimodalKindSchema).min(1).max(7),
  basis: z.enum(['direct', 'extracted', 'model', 'human_revision', 'unknown']),
  speakerBasis: z.enum(['source', 'model', 'unknown']).nullable(),
  structureBasis: z.enum(['parser', 'model', 'unknown']).nullable(),
  text: z.string().max(1000000).nullable(),
  nativeRefs: z.array(SourceSpanRefSchema).min(1).max(200),
  navigation: SourceSpanRefSchema.nullable(),
  edit: MultimodalEditTargetSchema.nullable(),
  cell: NativeCellMetadataSchema.nullable(),
  pageFrame: OcrPageFrameSchema.nullable(),
  humanRegion: HumanOcrRegionSchema.nullable(),
  ...humanFields,
  auxiliary: z
    .array(
      z.strictObject({
        field: AuxiliaryFieldSchema,
        value: z.string().max(1000000),
        origin: z.enum(['human', 'model'])
      })
    )
    .max(200),
  reasonCodes: z.array(ReasonSchema).max(64)
})
export type MultimodalRecord = z.infer<typeof MultimodalRecordSchema>
export const MultimodalSummarySchema = z.strictObject({
  kind: MultimodalKindSchema,
  state: z.enum(['observed', 'unavailable', 'not_collected', 'unknown']),
  /** Counts actual recorded results, never pixels, words, speakers or content coverage. */
  recordCount: measuredSchema(z.number().int().nonnegative().safe()),
  /** Cached output and parser metadata are not proof an engine is installed. */
  engineState: z.literal('not_checked'),
  reasonCodes: z.array(ReasonSchema).min(1).max(16)
})
const common = {
  ref: SourceRefSchema,
  revisionId: DomainIdSchema,
  summaries: z.array(MultimodalSummarySchema).length(7),
  coverage: z.literal('recorded_results_only'),
  reasonCodes: z.array(ReasonSchema).min(1).max(64)
}
export const MultimodalVerificationSchema = z
  .discriminatedUnion('state', [
    z.strictObject({
      ...common,
      state: z.literal('available'),
      snapshotHash: Sha256Schema,
      parser: z.strictObject({ profileId: DomainIdSchema, engine: z.string().min(1).max(200), version: z.string().min(1).max(200) }),
      records: z.array(MultimodalRecordSchema).max(50),
      nextCursor: z.string().min(1).max(200).nullable(),
      total: measuredSchema(z.number().int().nonnegative().safe())
    }),
    z.strictObject({
      ...common,
      state: z.enum(['restricted', 'unavailable']),
      snapshotHash: z.null(),
      parser: z.null(),
      records: z.array(z.never()).max(0),
      nextCursor: z.null(),
      total: z.strictObject({ state: z.literal('unknown'), value: z.null(), reasonCode: ReasonSchema })
    })
  ])
  .superRefine((value, ctx) => {
    if (value.state !== 'available') {
      if (value.summaries.some((summary) => summary.state === 'observed' || summary.recordCount.state !== 'unknown'))
        ctx.addIssue({ code: 'custom', message: 'An unavailable result cannot disclose retained record counts' })
      return
    }
    for (const record of value.records) {
      const refs = [
        ...record.nativeRefs,
        ...(record.navigation ? [record.navigation] : []),
        ...(record.edit ? [record.edit.anchor, ...(record.edit.mediaRef ? [record.edit.mediaRef] : [])] : [])
      ]
      if (
        refs.some(
          (span) =>
            span.rootRef.vaultId !== value.ref.vaultId ||
            span.rootRef.entityType !== value.ref.entityType ||
            span.rootRef.entityId !== value.ref.entityId ||
            span.revisionId !== value.revisionId ||
            span.unitId !== record.nodeId ||
            span.sourceSnapshotHash !== value.snapshotHash
        )
      )
        ctx.addIssue({ code: 'custom', message: 'Multimodal record cannot substitute another source or version' })
      if (
        record.edit &&
        (record.edit.nodeId !== record.nodeId ||
          record.edit.revisionId !== value.revisionId ||
          record.edit.ref.vaultId !== value.ref.vaultId ||
          record.edit.ref.entityType !== value.ref.entityType ||
          record.edit.ref.entityId !== value.ref.entityId)
      )
        ctx.addIssue({ code: 'custom', message: 'Edit target must retain the selected source and node' })
      if (record.edit?.mediaRef && !record.nativeRefs.some((span) => JSON.stringify(span) === JSON.stringify(record.edit!.mediaRef)))
        ctx.addIssue({ code: 'custom', message: 'Media edit target must retain an exact native cue from this record' })
      if (record.pageFrame && record.pageFrame.sourceHash !== value.snapshotHash)
        ctx.addIssue({ code: 'custom', message: 'Original page frame must retain the selected snapshot' })
      if (
        record.humanRegion &&
        (record.humanRegion.revisionId !== value.revisionId ||
          !record.pageFrame ||
          JSON.stringify(record.humanRegion.frame) !== JSON.stringify(record.pageFrame))
      )
        ctx.addIssue({ code: 'custom', message: 'Human region must retain this revision and original frame' })
      for (const overlay of [record.humanTime, record.humanSpeaker])
        if (overlay && (overlay.revisionId !== value.revisionId || overlay.sourceHash !== value.snapshotHash))
          ctx.addIssue({ code: 'custom', message: 'Human media overlay must retain this source snapshot and revision' })
      if ((record.humanSpeaker?.reference.kind === 'person') === (record.speakerReadability.state === 'not_applicable'))
        ctx.addIssue({ code: 'custom', message: 'Person readability belongs only to an actual opaque person reference' })
      if (
        record.edit &&
        (JSON.stringify(record.edit.humanTime) !== JSON.stringify(record.humanTime) ||
          JSON.stringify(record.edit.humanSpeaker) !== JSON.stringify(record.humanSpeaker) ||
          JSON.stringify(record.edit.speakerReadability) !== JSON.stringify(record.speakerReadability))
      )
        ctx.addIssue({ code: 'custom', message: 'Edit target must retain current human overlays and readability' })
    }
  })
export type MultimodalVerification = z.infer<typeof MultimodalVerificationSchema>

export const SpeakerReferenceChoicesInputSchema = z
  .strictObject({ ref: SourceRefSchema, revisionId: DomainIdSchema, mediaRef: SourceSpanRefSchema })
  .refine(
    (value) =>
      sameSource(value.ref, value.mediaRef.rootRef) &&
      value.revisionId === value.mediaRef.revisionId &&
      value.mediaRef.location.kind === 'media' &&
      !value.mediaRef.textRange,
    'Picker requires this exact whole native cue'
  )
export type SpeakerReferenceChoicesInput = z.infer<typeof SpeakerReferenceChoicesInputSchema>
export const SpeakerReferenceChoicesSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('available'),
    ref: SourceRefSchema,
    revisionId: DomainIdSchema,
    nodeId: DomainIdSchema,
    choices: z.array(PersonReferenceChoiceSchema).max(10000),
    reasonCodes: z.array(ReasonSchema).min(1).max(16)
  }),
  z.strictObject({
    state: z.enum(['restricted', 'unavailable']),
    ref: SourceRefSchema,
    revisionId: DomainIdSchema,
    nodeId: DomainIdSchema,
    choices: z.array(z.never()).max(0),
    reasonCodes: z.array(ReasonSchema).min(1).max(16)
  })
])
export type SpeakerReferenceChoices = z.infer<typeof SpeakerReferenceChoicesSchema>
