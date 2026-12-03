import { z } from 'zod'
import { DomainIdSchema } from '../../../shared/ragCore'
import { NativeIRContextSchema } from './nativeDocument'
import { CODE_LANGUAGES, CODE_LANGUAGE_BY_EXTENSION } from './codeGrammar'

export const DOCUMENT_PROTOCOL = 'jiwei-document-worker-v2'
export const DOCUMENT_BODY_SCHEMA = 'shared-rag-core-document-v1'
// Complete IR may exceed the original file and compressed transport size. The
// fixed child and its parent must enforce the same finite expansion bound.
export const DOCUMENT_BODY_EXPANDED_LIMIT = 256 * 1024 * 1024
export const DocumentBindingSchema = NativeIRContextSchema.extend({
  sourceEpoch: z.number().int().nonnegative(),
  policyEpoch: z.number().int().nonnegative(),
  recipeId: DomainIdSchema,
  embeddingProfileId: z.null()
})
export type DocumentBinding = z.infer<typeof DocumentBindingSchema>
export const DocumentFileSchema = z.strictObject({
  bytes: z
    .number()
    .int()
    .positive()
    .max(64 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/)
})
/** Logical bodies retain their full JSON; only their bounded wire encoding may
 * be compressed. Expanded size/hash bind every byte independently of the wire. */
export const DocumentBodyFileSchema = DocumentFileSchema.extend({
  encoding: z.enum(['json-v1', 'gzip-json-v1']).optional(),
  expandedBytes: z.number().int().positive().max(DOCUMENT_BODY_EXPANDED_LIMIT).optional(),
  expandedSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
}).superRefine((value, ctx) => {
  const gzip = value.encoding === 'gzip-json-v1'
  if (
    gzip
      ? value.expandedBytes === undefined || value.expandedSha256 === undefined
      : value.expandedBytes !== undefined || value.expandedSha256 !== undefined
  )
    ctx.addIssue({ code: 'custom', message: 'DOCUMENT_BODY_ENCODING_INVALID' })
})
export type DocumentBodyDescriptor = z.infer<typeof DocumentBodyFileSchema>
export const DocumentOperationSchema = z.enum([
  'docling',
  'native-evidence',
  'native-semantic',
  'docling-semantic',
  'syntax',
  'code-semantic'
])
export type DocumentOperation = z.infer<typeof DocumentOperationSchema>
export const DocumentChildPhaseSchema = z.enum(['IMPORT', 'CONFIGURE', 'NATIVE_FRAMES', 'CONVERT', 'SERIALIZE', 'COMPRESS', 'WRITE'])
const measurement = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER)
export const DocumentPhaseSampleSchema = z.strictObject({
  phase: DocumentChildPhaseSchema,
  cpuSeconds: measurement.nullable(),
  elapsedMs: measurement.nullable(),
  maxRSSBytes: measurement.int().nullable()
})
export type DocumentPhaseSample = z.infer<typeof DocumentPhaseSampleSchema>
export const DocumentPhaseEventSchema = DocumentPhaseSampleSchema.extend({
  type: z.literal('phase'),
  protocol: z.literal(DOCUMENT_PROTOCOL),
  requestId: z.string().uuid(),
  operation: DocumentOperationSchema
})
const phasePaths: Record<DocumentOperation, readonly DocumentPhaseSample['phase'][]> = {
  docling: ['IMPORT', 'CONFIGURE', 'NATIVE_FRAMES', 'CONVERT', 'SERIALIZE', 'COMPRESS', 'WRITE'],
  syntax: ['IMPORT', 'CONFIGURE', 'CONVERT', 'SERIALIZE', 'WRITE'],
  'native-evidence': [],
  'native-semantic': [],
  'docling-semantic': [],
  'code-semantic': []
}

/** Each approved child has a finite path. Unknown counters remain unknown;
 * known counters cannot regress even across an intervening unknown sample. */
export function createDocumentPhaseTracker(requestId: string, operation: DocumentOperation) {
  let hello = false,
    closed = false
  const samples: DocumentPhaseSample[] = []
  const known: Omit<DocumentPhaseSample, 'phase'> = { cpuSeconds: null, elapsedMs: null, maxRSSBytes: null }
  const invalid = () => new Error('DOCUMENT_PROTOCOL_INVALID')
  return {
    hello() {
      if (hello || closed) throw invalid()
      hello = true
    },
    observe(value: unknown): void {
      const parsed = DocumentPhaseEventSchema.safeParse(value)
      if (!hello || closed || !parsed.success) throw invalid()
      const event = parsed.data
      if (event.requestId !== requestId || event.operation !== operation || event.phase !== phasePaths[operation][samples.length])
        throw invalid()
      const fields = ['cpuSeconds', 'elapsedMs', 'maxRSSBytes'] as const
      for (const field of fields) if (event[field] !== null && known[field] !== null && event[field] < known[field]) throw invalid()
      for (const field of fields) if (event[field] !== null) known[field] = event[field]
      const { phase, cpuSeconds, elapsedMs, maxRSSBytes } = event
      samples.push({ phase, cpuSeconds, elapsedMs, maxRSSBytes })
    },
    terminal() {
      if (!hello || closed || samples.length !== phasePaths[operation].length) throw invalid()
      closed = true
    },
    close() {
      closed = true
    },
    get samples(): DocumentPhaseSample[] {
      return samples.map((sample) => ({ ...sample }))
    },
    get lastObservedChildPhase(): DocumentPhaseSample['phase'] | null {
      return samples.at(-1)?.phase ?? null
    }
  }
}
export const DocumentRequestSchema = z
  .strictObject({
    protocol: z.literal(DOCUMENT_PROTOCOL),
    requestId: z.string().uuid(),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    binding: DocumentBindingSchema,
    profileHash: z.string().regex(/^[a-f0-9]{64}$/),
    inventoryHash: z.string().regex(/^[a-f0-9]{64}$/),
    format: z.enum(['pdf', 'image', 'md', 'html', 'epub', 'doc', 'docx', 'pptx', 'code', 'json', 'xml', 'yaml']),
    sourceExtension: z
      .string()
      .regex(/^[a-z0-9]{1,16}$/)
      .optional(),
    language: z.enum(CODE_LANGUAGES).optional(),
    syntaxUnavailableReason: z.enum(['SOURCE_ENCODING_UNAVAILABLE', 'EMPTY_INPUT']).optional(),
    sourceBytes: z
      .number()
      .int()
      .nonnegative()
      .max(64 * 1024 * 1024),
    parentPid: z.number().int().positive(),
    operation: DocumentOperationSchema,
    inputs: z.strictObject({ upstream: DocumentFileSchema.optional(), nativeArtifact: DocumentFileSchema.optional() }),
    budget: z.strictObject({
      cpuSeconds: z.number().finite().positive().max(1080),
      scratchBytes: z
        .number()
        .int()
        .positive()
        .max(256 * 1024 * 1024)
    })
  })
  .superRefine((value, ctx) => {
    const invalid = (): void => {
      ctx.addIssue({ code: 'custom', message: 'CODE_OPERATION_OPTIONS_INVALID' })
    }
    if (value.operation !== 'syntax' && value.operation !== 'code-semantic') {
      if (
        ['code', 'json', 'xml', 'yaml'].includes(value.format) ||
        value.sourceExtension !== undefined ||
        value.language !== undefined ||
        value.syntaxUnavailableReason !== undefined ||
        value.sourceBytes === 0
      )
        invalid()
      return
    }
    if (!value.sourceExtension || value.sourceBytes > 8 * 1024 * 1024 || value.inputs.nativeArtifact) {
      invalid()
      return
    }
    const grammar = CODE_LANGUAGE_BY_EXTENSION[value.sourceExtension],
      upstream = value.inputs.upstream
    if (value.operation === 'syntax') {
      if (
        value.format !== 'code' ||
        !grammar ||
        value.language !== grammar ||
        upstream ||
        value.syntaxUnavailableReason ||
        value.sourceBytes === 0
      )
        invalid()
      return
    }
    const structured: Record<string, string | undefined> = { json: 'json', xml: 'xml', yaml: 'yaml', yml: 'yaml' }
    if (value.format !== 'code') {
      if (structured[value.sourceExtension] !== value.format || value.language || upstream || value.syntaxUnavailableReason) invalid()
      return
    }
    if (structured[value.sourceExtension]) {
      invalid()
      return
    }
    if (!grammar) {
      if (value.language || upstream || value.syntaxUnavailableReason) invalid()
      return
    }
    if (value.language !== grammar || Boolean(upstream) === Boolean(value.syntaxUnavailableReason)) {
      invalid()
      return
    }
    if (
      (value.syntaxUnavailableReason === 'EMPTY_INPUT' && value.sourceBytes !== 0) ||
      (value.syntaxUnavailableReason === 'SOURCE_ENCODING_UNAVAILABLE' && value.sourceBytes === 0)
    )
      invalid()
  })
export const DocumentTerminalSchema = z.strictObject({
  type: z.literal('result'),
  protocol: z.literal(DOCUMENT_PROTOCOL),
  requestId: z.string().uuid(),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  profileHash: z.string().regex(/^[a-f0-9]{64}$/),
  inventoryHash: z.string().regex(/^[a-f0-9]{64}$/),
  binding: DocumentBindingSchema,
  operation: DocumentOperationSchema,
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
  artifactBytes: z
    .number()
    .int()
    .positive()
    .max(64 * 1024 * 1024),
  conversionStatus: z.enum(['success', 'partial_success']),
  maxRSSBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  // Measurements may truthfully exceed a limit. The supervisor enforces the
  // unchanged budget after validating this receipt, preserving the actual peak.
  cpuSeconds: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
  bodies: z
    .strictObject({
      schema: z.literal(DOCUMENT_BODY_SCHEMA),
      sourceIR: DocumentBodyFileSchema,
      semanticUnits: DocumentBodyFileSchema,
      nodes: z.number().int().nonnegative().max(100000),
      units: z.number().int().nonnegative().max(100000)
    })
    .optional()
})
