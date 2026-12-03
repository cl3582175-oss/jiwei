import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  DomainIdSchema,
  IRNodeSchema,
  UnboundSourceLocationSchema,
  Sha256Schema,
  SourceIRSchema,
  SourceLocationSchema,
  SourceRefSchema,
  type SourceIR,
  type SourceLocation,
  type SourceSpanRef,
  type SemanticUnit
} from '../../../shared/ragCore'

/** Transport only. Content binding is NOT a job lease, a profile registration or permission to persist. */
export const NativeIRContextSchema = z.strictObject({
  rootRef: SourceRefSchema,
  snapshotHash: Sha256Schema,
  parserProfileId: DomainIdSchema,
  revisionId: DomainIdSchema
})
export type NativeIRContext = z.infer<typeof NativeIRContextSchema>
export interface NativeParseOptions {
  nativeArtifact: true
  documentStructure?: true
  tableStructure?: true
  codeStructure?: true
  mediaStructure?: true
  sourceIRContext?: NativeIRContext
}
export interface NativeDocumentArtifact {
  version: 'native-document-v1' | 'native-input-v2' | 'native-document-v3' | 'native-input-v3'
  format:
    | 'pdf'
    | 'docx'
    | 'pptx'
    | 'xlsx'
    | 'csv'
    | 'code'
    | 'json'
    | 'xml'
    | 'yaml'
    | 'image'
    | 'md'
    | 'txt'
    | 'html'
    | 'epub'
    | 'doc'
    | 'native'
    | 'media'
  sourceHash: string
  hash: string
  bytes: Uint8Array
}
export type NativeLocation = SourceLocation extends infer L ? (L extends SourceLocation ? Omit<L, 'revisionId'> : never) : never
export interface NativeNode {
  key: string
  parent: string | null
  kind: SourceIR['nodes'][number]['kind']
  text: string | null
  view?: 'original' | 'machine' | 'auxiliary'
  location: NativeLocation
  locations?: NativeLocation[]
  document?: {
    basis?: 'parser' | 'model'
    listId?: string
    role: string
    level?: number
    links: {
      target: string
      type: 'continues' | 'requires_header' | 'requires_context' | 'annotates' | 'refers_to'
      validationState: 'verified' | 'suggested'
      basis?: 'parser' | 'model'
    }[]
  }
  issues: string[]
  cell?: SourceIR['nodes'][number]['cell']
  field?: SourceIR['nodes'][number]['field']
  unavailable?: boolean
}
export interface NativeDocumentPayload {
  version: NativeDocumentArtifact['version']
  format: NativeDocumentArtifact['format']
  sourceHash: string
  engine: { name: string; version: string }
  textBasis: 'unnormalized-leaf-text-concatenation-v1'
  nodes: NativeNode[]
  raw: unknown
}
export interface NativeParseResult {
  nativeArtifact: NativeDocumentArtifact
  sourceIR?: SourceIR
  semanticUnits?: SemanticUnit[]
  legacyExtraction?: { status: 'failed'; reasonCode: 'MAMMOTH_EXTRACTION_FAILED' }
}
export const nativeHash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
export const nativeAnnotationKey = (id: string): string => 'annotation:' + id
const MAX_ARTIFACT = 64 * 1024 * 1024
const MAX_NODES = 100_000
const payloadSchema = z.strictObject({
  version: z.enum(['native-document-v1', 'native-input-v2', 'native-document-v3', 'native-input-v3']),
  format: z.enum([
    'pdf',
    'docx',
    'pptx',
    'xlsx',
    'csv',
    'code',
    'json',
    'xml',
    'yaml',
    'image',
    'md',
    'txt',
    'html',
    'epub',
    'doc',
    'native',
    'media'
  ]),
  sourceHash: Sha256Schema,
  engine: z.strictObject({ name: z.string().min(1), version: z.string().min(1) }),
  textBasis: z.literal('unnormalized-leaf-text-concatenation-v1'),
  nodes: z
    .array(
      z.strictObject({
        key: z.string().min(1).max(2000),
        parent: z.string().min(1).max(2000).nullable(),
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
        text: z.string().nullable(),
        view: z.enum(['original', 'machine', 'auxiliary']).optional(),
        location: UnboundSourceLocationSchema,
        locations: z.array(UnboundSourceLocationSchema).min(1).max(10000).optional(),
        document: z
          .strictObject({
            basis: z.enum(['parser', 'model']).optional(),
            listId: z.string().min(1).max(80).optional(),
            role: z.string().min(1).max(80),
            level: z.number().int().positive().max(100).optional(),
            links: z
              .array(
                z.strictObject({
                  target: z.string().min(1).max(2000),
                  type: z.enum(['continues', 'requires_header', 'requires_context', 'annotates', 'refers_to']),
                  validationState: z.enum(['verified', 'suggested']),
                  basis: z.enum(['parser', 'model']).optional()
                })
              )
              .max(10000)
          })
          .optional(),
        cell: IRNodeSchema.shape.cell,
        field: IRNodeSchema.shape.field,
        issues: z.array(z.string().min(1).max(2000)),
        unavailable: z.boolean().optional()
      })
    )
    .max(MAX_NODES),
  raw: z.unknown()
})
/** Tagged raw values preserve object keys/order, undefined, negative zero and typed bytes without sentinel collisions. */
type EncodingBudget = { bytes: number; exact?: boolean }
function charge(budget: EncodingBudget, bytes: number): void {
  budget.bytes += bytes
  if (budget.bytes > MAX_ARTIFACT) throw new Error('NATIVE_ARTIFACT_TOO_LARGE')
}
function encodedScalar<T>(value: T, budget: EncodingBudget): T {
  if (budget.exact) charge(budget, Buffer.byteLength(JSON.stringify(value)))
  return value
}
function encodeRaw(value: unknown, seen = new Set<object>(), depth = 0, budget: EncodingBudget = { bytes: 0 }): unknown {
  // Arbitrary raw values keep their existing conservative allocation guard.
  // Schema-validated native nodes account for their actual tagged JSON bytes.
  if (!budget.exact) charge(budget, typeof value === 'string' ? Buffer.byteLength(value) * 6 + 2 : 48)
  if (depth > 128) throw new Error('NATIVE_ARTIFACT_DEPTH_LIMIT')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return encodedScalar(value, budget)
  if (typeof value === 'number')
    return encodedScalar(
      Number.isFinite(value) && !Object.is(value, -0) ? value : { type: 'number', value: Object.is(value, -0) ? '-0' : String(value) },
      budget
    )
  if (value === undefined) return encodedScalar({ type: 'undefined' }, budget)
  if (typeof value !== 'object' || seen.has(value)) throw new Error('NATIVE_ARTIFACT_VALUE_UNSUPPORTED')
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    charge(
      budget,
      Math.ceil(value.byteLength / 3) * 4 +
        (budget.exact
          ? Buffer.byteLength(
              JSON.stringify({ type: 'bytes', kind: value instanceof ArrayBuffer ? 'ArrayBuffer' : value.constructor.name, value: '' })
            )
          : 0)
    )
  }
  if (ArrayBuffer.isView(value))
    return {
      type: 'bytes',
      kind: value.constructor.name,
      value: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')
    }
  if (value instanceof ArrayBuffer) return { type: 'bytes', kind: 'ArrayBuffer', value: Buffer.from(value).toString('base64') }
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    throw new Error('NATIVE_ARTIFACT_VALUE_UNSUPPORTED')
  seen.add(value)
  if (budget.exact)
    charge(
      budget,
      Buffer.byteLength(JSON.stringify({ type: Array.isArray(value) ? 'array' : 'object', value: [] })) +
        Math.max(0, (Array.isArray(value) ? value.length : Object.keys(value).length) - 1)
    )
  const result = Array.isArray(value)
    ? { type: 'array', value: value.map((v) => encodeRaw(v, seen, depth + 1, budget)) }
    : {
        type: 'object',
        value: Object.entries(value).map(([k, v]) => {
          charge(budget, budget.exact ? Buffer.byteLength(JSON.stringify(k)) + 3 : Buffer.byteLength(k) * 6 + 2)
          return [k, encodeRaw(v, seen, depth + 1, budget)]
        })
      }
  seen.delete(value)
  return result
}
function decodeRaw(input: unknown, depth = 0): unknown {
  if (depth > 128) throw new Error('NATIVE_ARTIFACT_DEPTH_LIMIT')
  if (input === null || ['string', 'boolean', 'number'].includes(typeof input)) return input
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('NATIVE_RAW_ENCODING_INVALID')
  const node = input as { type: string; value?: unknown; kind?: string }
  if (node.type === 'undefined') return undefined
  if (node.type === 'number' && ['NaN', 'Infinity', '-Infinity', '-0'].includes(String(node.value))) return Number(node.value)
  if (node.type === 'array' && Array.isArray(node.value)) return node.value.map((v) => decodeRaw(v, depth + 1))
  if (node.type === 'object' && Array.isArray(node.value)) {
    const entries = node.value as unknown[]
    if (entries.some((v) => !Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string')) throw new Error('NATIVE_RAW_ENCODING_INVALID')
    if (new Set(entries.map((v) => (v as unknown[])[0])).size !== entries.length) throw new Error('NATIVE_RAW_ENCODING_INVALID')
    return Object.fromEntries((entries as [string, unknown][]).map(([key, value]) => [key, decodeRaw(value, depth + 1)]))
  }
  if (node.type === 'bytes' && typeof node.value === 'string') {
    const bytes = Buffer.from(node.value, 'base64')
    if (bytes.toString('base64') !== node.value) throw new Error('NATIVE_RAW_ENCODING_INVALID')
    const buffer = Uint8Array.from(bytes).buffer
    if (node.kind === 'Buffer') return Buffer.from(buffer)
    if (node.kind === 'ArrayBuffer') return buffer
    const constructors: Record<string, new (buffer: ArrayBuffer) => ArrayBufferView> = {
      Uint8Array,
      Uint8ClampedArray,
      Int8Array,
      Uint16Array,
      Int16Array,
      Uint32Array,
      Int32Array,
      Float32Array,
      Float64Array,
      DataView
    }
    const ctor = node.kind && Object.hasOwn(constructors, node.kind) ? constructors[node.kind] : undefined
    if (ctor) return new ctor(buffer)
  }
  throw new Error('NATIVE_RAW_ENCODING_INVALID')
}
function rejectNativeRevision(nodes: unknown): void {
  if (
    Array.isArray(nodes) &&
    nodes.some(
      (node) => node && typeof node === 'object' && node.location && typeof node.location === 'object' && 'revisionId' in node.location
    )
  )
    throw new Error('NATIVE_LOCATION_BINDING_FORBIDDEN')
}
function validateNativePayload(payload: NativeDocumentPayload): void {
  const document = ['pdf', 'docx', 'pptx'].includes(payload.format)
  const structuredDocument = ['docling', 'jiwei-document-structure'].includes(payload.engine.name)
  const nativeV3 = payload.format === 'native' && payload.engine.name === 'jiwei-native-input' && payload.engine.version === 'native-v3'
  if (
    payload.version !==
    (structuredDocument ? 'native-document-v3' : document ? 'native-document-v1' : nativeV3 ? 'native-input-v3' : 'native-input-v2')
  )
    throw new Error('NATIVE_VERSION_FORMAT_MISMATCH')
  const names = {
    pdf: 'pdfjs-dist',
    docx: 'mammoth+jiwei-ooxml',
    pptx: 'jiwei-ooxml',
    xlsx: 'jiwei-ooxml',
    csv: 'jiwei-csv',
    code: 'jiwei-code-input',
    json: 'JSON.parse+yaml',
    yaml: 'yaml',
    xml: 'fast-xml-parser+jiwei-ordered-xml',
    native: 'jiwei-native-input',
    media: 'jiwei-media-input'
  }
  const version =
    payload.format === 'pdf'
      ? /^\d+\.\d+\.\d+$/
      : payload.format === 'docx'
        ? /^\d+\.\d+\.\d+\/native-v1$/
        : payload.format === 'pptx'
          ? /^native-v1$/
          : ['json', 'xml', 'yaml'].includes(payload.format)
            ? /^\d+\.\d+\.\d+\/native-v2$/
            : nativeV3
              ? /^native-v3$/
              : /^native-v2$/
  if (
    structuredDocument
      ? !['pdf', 'docx', 'pptx', 'image', 'md', 'txt', 'html', 'epub', 'doc'].includes(payload.format) ||
        (payload.engine.name === 'docling'
          ? !/^2\.142\.1\/protocol-v[12]$/.test(payload.engine.version)
          : payload.engine.version !== 'structure-v1')
      : payload.engine.name !== names[payload.format as keyof typeof names] || !version.test(payload.engine.version)
  )
    throw new Error('NATIVE_ENGINE_IDENTITY_INVALID')
  const nodes = new Map(payload.nodes.map((node) => [node.key, node]))
  if (nodes.size !== payload.nodes.length) throw new Error('NATIVE_NODE_IDENTITY_AMBIGUOUS')
  // Parents must precede children, enforcing acyclic native traversal without an O(n²) walk.
  const seen = new Set<string>()
  for (const node of payload.nodes) {
    if (node.view !== undefined && !['native', 'media'].includes(payload.format)) throw new Error('NATIVE_VIEW_FORMAT_MISMATCH')
    UnboundSourceLocationSchema.parse(node.location)
    for (const location of node.locations ?? []) UnboundSourceLocationSchema.parse(location)
    if ((!structuredDocument && !nativeV3 && node.locations) || (!structuredDocument && node.document))
      throw new Error('NATIVE_VERSION_METADATA_MISMATCH')
    if (node.document?.links.some((link) => (link.basis ?? node.document?.basis) === 'model' && link.validationState !== 'suggested'))
      throw new Error('NATIVE_MODEL_RELATION_UNVERIFIED')
    if (node.document?.links.some((link) => !nodes.has(link.target) || link.target === node.key)) throw new Error('NATIVE_RELATION_INVALID')
    const allowed =
      payload.format === 'xlsx' || payload.format === 'csv'
        ? ['sheet', 'native', 'source']
        : payload.format === 'code'
          ? ['code', 'source']
          : ['json', 'xml', 'yaml'].includes(payload.format)
            ? ['field', 'source', 'native']
            : payload.format === 'native'
              ? ['native', 'block', 'page', 'source']
              : payload.format === 'media'
                ? ['media', 'native', 'source']
                : null
    if (allowed && [node.location, ...(node.locations ?? [])].some((location) => !allowed.includes(location.kind)))
      throw new Error('NATIVE_LOCATION_FORMAT_MISMATCH')
    if (node.cell && !['xlsx', 'csv'].includes(payload.format)) throw new Error('NATIVE_CELL_FORMAT_MISMATCH')
    if (node.field && !['json', 'xml', 'yaml'].includes(payload.format)) throw new Error('NATIVE_FIELD_FORMAT_MISMATCH')
    if ('revisionId' in node.location) throw new Error('NATIVE_LOCATION_BINDING_FORBIDDEN')
    if (node.parent !== null && (!seen.has(node.parent) || nodes.get(node.parent)?.text !== null)) throw new Error('NATIVE_PARENT_INVALID')
    seen.add(node.key)
  }
}
export function createNativeArtifact(
  format: NativeDocumentArtifact['format'],
  source: Uint8Array,
  engine: NativeDocumentPayload['engine'],
  nodes: NativeNode[],
  raw: unknown
): NativeDocumentArtifact {
  return createNativeArtifactWithHash(format, nativeHash(source), engine, nodes, raw)
}
/** Content binding for owners that independently hash a full media/native source stream.
 * A digest is not a process, job or persistence authority. Older families still require bytes. */
export function createNativeSnapshotArtifact(
  format: 'native' | 'media',
  sourceHash: string,
  engine: NativeDocumentPayload['engine'],
  nodes: NativeNode[],
  raw: unknown
): NativeDocumentArtifact {
  if (!['native', 'media'].includes(format)) throw new Error('NATIVE_SNAPSHOT_FORMAT_REQUIRED')
  return createNativeArtifactWithHash(format, sourceHash, engine, nodes, raw)
}
function createNativeArtifactWithHash(
  format: NativeDocumentArtifact['format'],
  sourceHash: string,
  engine: NativeDocumentPayload['engine'],
  nodes: NativeNode[],
  raw: unknown
): NativeDocumentArtifact {
  Sha256Schema.parse(sourceHash)
  if (nodes.length > MAX_NODES || nodes.reduce((sum, node) => sum + (node.text?.length ?? 0) + node.key.length, 0) > MAX_ARTIFACT / 2)
    throw new Error('NATIVE_ARTIFACT_TOO_LARGE')
  const payload: NativeDocumentPayload = {
    version: ['docling', 'jiwei-document-structure'].includes(engine.name)
      ? 'native-document-v3'
      : ['pdf', 'docx', 'pptx'].includes(format)
        ? 'native-document-v1'
        : format === 'native' && engine.name === 'jiwei-native-input' && engine.version === 'native-v3'
          ? 'native-input-v3'
          : 'native-input-v2',
    format,
    sourceHash,
    engine,
    textBasis: 'unnormalized-leaf-text-concatenation-v1',
    nodes,
    raw
  }
  rejectNativeRevision(payload.nodes)
  payloadSchema.parse(payload)
  validateNativePayload(payload)
  const encoded = {
    ...payload,
    ...(payload.version !== 'native-document-v1' ? { nodes: encodeRaw(nodes, new Set(), 0, { bytes: 0, exact: true }) } : {}),
    raw: encodeRaw(raw)
  }
  const serialized = JSON.stringify(encoded)
  if (serialized.length > MAX_ARTIFACT) throw new Error('NATIVE_ARTIFACT_TOO_LARGE')
  const bytes = Buffer.from(serialized, 'utf8')
  if (bytes.length > MAX_ARTIFACT) throw new Error('NATIVE_ARTIFACT_TOO_LARGE')
  return { version: payload.version, format, sourceHash, hash: nativeHash(bytes), bytes }
}
export function readNativeArtifact(artifact: NativeDocumentArtifact): NativeDocumentPayload {
  if (
    !['native-document-v1', 'native-input-v2', 'native-document-v3', 'native-input-v3'].includes(artifact.version) ||
    !(artifact.bytes instanceof Uint8Array) ||
    artifact.bytes.length > MAX_ARTIFACT
  )
    throw new Error('NATIVE_ARTIFACT_INVALID')
  if (nativeHash(artifact.bytes) !== artifact.hash) throw new Error('NATIVE_ARTIFACT_HASH_MISMATCH')
  const encoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(artifact.bytes))
  const nodes = encoded.version !== 'native-document-v1' ? decodeRaw(encoded.nodes) : encoded.nodes
  rejectNativeRevision(nodes)
  const payload = payloadSchema.parse({ ...encoded, nodes })
  if (payload.version !== artifact.version || payload.sourceHash !== artifact.sourceHash || payload.format !== artifact.format)
    throw new Error('NATIVE_ARTIFACT_IDENTITY_MISMATCH')
  const decoded = { ...payload, raw: decodeRaw(payload.raw) } as NativeDocumentPayload
  validateNativePayload(decoded)
  return decoded
}
/** Fresh source representation only; T035 must independently re-attest real owner receipts before guarded persistence. */
export function adaptNativeDocument(artifact: NativeDocumentArtifact, input: NativeIRContext): SourceIR {
  const context = NativeIRContextSchema.parse(input),
    payload = readNativeArtifact(artifact)
  return adaptValidatedNativeDocument(artifact, context, payload)
}

/** One synchronous read/validation for callers that need both the payload and
 * its IR. No externally decoded payload or prior-call cache can certify bytes.
 * Document structure is checked before interpreting the supplied IR context. */
export function readAndAdaptNativeDocument(
  artifact: NativeDocumentArtifact,
  input: NativeIRContext,
  options: { documentStructure?: true } = {}
): { payload: NativeDocumentPayload; sourceIR: SourceIR } {
  const payload = readNativeArtifact(artifact)
  if (options.documentStructure && payload.version !== 'native-document-v3') throw new Error('DOCUMENT_STRUCTURE_REQUIRED')
  return { payload, sourceIR: adaptValidatedNativeDocument(artifact, NativeIRContextSchema.parse(input), payload) }
}

function adaptValidatedNativeDocument(
  artifact: NativeDocumentArtifact,
  context: NativeIRContext,
  payload: NativeDocumentPayload
): SourceIR {
  if (context.snapshotHash !== payload.sourceHash) throw new Error('NATIVE_SOURCE_HASH_MISMATCH')
  const ids = new Map(payload.nodes.map((node) => [node.key, uuidv7()]))
  if (ids.size !== payload.nodes.length) throw new Error('NATIVE_NODE_IDENTITY_AMBIGUOUS')
  const nodeSpans: SourceSpanRef[][] = payload.nodes.map((node) =>
    (node.locations ?? [node.location]).map((location) => ({
      rootRef: context.rootRef,
      sourceSnapshotHash: context.snapshotHash,
      revisionId: context.revisionId,
      unitId: ids.get(node.key)!,
      view: node.view ?? 'machine',
      location: SourceLocationSchema.parse({ ...location, revisionId: context.revisionId })
    }))
  )
  const spans = nodeSpans.map((refs) => refs[0])
  let cp = 0,
    utf8 = 0,
    utf16 = 0
  const sourceMaps: SourceIR['sourceMaps'] = []
  for (const [i, node] of payload.nodes.entries()) {
    if (node.text === null) continue
    const len = [...node.text].length,
      bytes = Buffer.byteLength(node.text)
    sourceMaps.push({
      nativeSpan: spans[i],
      canonicalStart: cp,
      canonicalEnd: cp + len,
      utf8Start: utf8,
      utf8End: utf8 + bytes,
      utf16Start: utf16,
      utf16End: utf16 + node.text.length,
      newlineNormalization: 'none'
    })
    cp += len
    utf8 += bytes
    utf16 += node.text.length
  }
  return SourceIRSchema.parse({
    rootRef: context.rootRef,
    snapshotHash: context.snapshotHash,
    parserProfileId: context.parserProfileId,
    artifactHash: artifact.hash,
    formatFamily:
      payload.format === 'pptx'
        ? 'presentation'
        : ['xlsx', 'csv'].includes(payload.format)
          ? 'table'
          : payload.format === 'code'
            ? 'code'
            : ['json', 'xml', 'yaml'].includes(payload.format)
              ? 'structured'
              : payload.format === 'native' || payload.format === 'media'
                ? payload.format
                : 'document',
    capabilities: {
      parse: { status: 'partial', reasonCode: 'NATIVE_EXTRACTION_ONLY_SEMANTIC_ENGINE_NOT_ADMITTED' },
      preview: { status: 'unknown', reasonCode: 'VIEWER_NOT_ATTESTED' },
      locate: spans.some((s) => s.location.precision === 'unit' || s.location.precision === 'exact')
        ? { status: 'partial', reasonCode: 'NATIVE_POSITIONS_ONLY_VIEWER_NOT_ATTESTED' }
        : { status: 'unavailable', reasonCode: 'NATIVE_POSITIONS_UNAVAILABLE' },
      edit: { status: 'unavailable', reasonCode: 'MACHINE_REPRESENTATION_IMMUTABLE' }
    },
    nodes: payload.nodes.map((node, i) => ({
      id: ids.get(node.key)!,
      parentId: node.parent === null ? null : (ids.get(node.parent) ?? node.parent),
      order: i,
      kind: node.kind,
      nativeRefs: nodeSpans[i],
      ...(node.document
        ? {
            document: {
              ...node.document,
              links: node.document.links.map(({ target, ...link }) => ({ ...link, targetId: ids.get(target)! }))
            }
          }
        : {}),
      text: node.text,
      ...(node.cell ? { cell: node.cell } : {}),
      ...(node.field ? { field: node.field } : {})
    })),
    sourceMaps,
    contentInventory: {
      unit: 'unit',
      expected: { state: 'unknown', value: null, reasonCode: 'WHOLE_DOCUMENT_VISUAL_COVERAGE_NOT_MEASURED' },
      basis:
        'Native extraction nodes only; sourceMaps concatenate unnormalized leaf text in node order; no semantic or visual completeness claim',
      represented: { spans: nodeSpans.flatMap((refs, i) => (payload.nodes[i].unavailable ? [] : refs)) },
      lexicalIndexed: { spans: [] },
      vectorIndexed: { spans: [] },
      explicitlyExcluded: { spans: [] },
      unavailable: {
        spans: nodeSpans.flatMap((refs, i) => (payload.nodes[i].unavailable ? refs : [])),
        reasonCode: 'NATIVE_CONTENT_NOT_EXTRACTED'
      },
      unknown: {
        spans: nodeSpans.flatMap((refs, i) => (payload.nodes[i].issues.length > 0 ? refs : [])),
        reasonCode: 'NATIVE_EXTRACTION_UNCERTAIN'
      }
    },
    issues: payload.nodes.flatMap((node, i) => node.issues.map((code) => ({ code, spans: nodeSpans[i], severity: 'warning' })))
  })
}
export function nativeParseResult(artifact: NativeDocumentArtifact, options: NativeParseOptions): NativeParseResult {
  if (options.tableStructure !== undefined) throw new Error('NATIVE_TABLE_OPTIONS_UNSUPPORTED')
  if (options.codeStructure !== undefined) throw new Error('NATIVE_CODE_OPTIONS_UNSUPPORTED')
  return {
    nativeArtifact: artifact,
    ...(options.sourceIRContext ? { sourceIR: adaptNativeDocument(artifact, options.sourceIRContext) } : {})
  }
}
