import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  SourceIRSchema,
  SemanticUnitSchema,
  SourceIRResultSchema,
  SemanticUnitResultSchema,
  type SourceIR,
  type SemanticUnit,
  type SourceSpanRef
} from '../../../shared/ragCore'
import type { DocumentBinding } from './documentProtocol'
import {
  adaptNativeDocument,
  readNativeArtifact,
  nativeHash,
  NativeIRContextSchema,
  type NativeDocumentArtifact,
  type NativeIRContext,
  type NativeParseOptions,
  type NativeParseResult
} from './nativeDocument'
import { nativeText } from './nativeText'
import { CodeSyntaxSchema, deriveCodeSyntax } from './codeSyntax'

type Node = SourceIR['nodes'][number]
/** Account only the complete literal code occurrence retained by this owner.
 * Native/CST aliases keep their own coordinates; a character denominator is
 * neither syntax support nor proof of indexing, model input or semantics. */
function accountOriginalCodeText(ir: SourceIR, decoded: ReturnType<typeof nativeText>): void {
  const root = ir.nodes.find((node) => node.parentId === null),
    range = decoded.range(0, decoded.text.length),
    ref = root?.nativeRefs.find((span) => span.location.kind === 'code'),
    location = ref?.location
  if (
    !root ||
    !ref ||
    location?.kind !== 'code' ||
    decoded.metadata.byteMapping !== 'ORIGINAL_BYTES_ROUNDTRIP_VERIFIED' ||
    root.text !== decoded.text ||
    location.fileIdentity !== ir.snapshotHash ||
    location.validationStatus !== 'verified' ||
    !['exact', 'unit'].includes(location.precision) ||
    range.bytePrecision !== 'exact' ||
    location.byteStart !== range.byteStart ||
    location.byteEnd !== range.byteEnd ||
    location.lineStart !== range.lineStart ||
    location.lineEnd !== range.lineEnd ||
    ir.contentInventory.unavailable.spans.some((span) => span.unitId === root.id)
  )
    return
  const original: SourceSpanRef = {
    ...ref,
    view: 'original',
    location: {
      kind: 'text',
      start: 0,
      end: range.codepointEnd,
      precision: 'exact',
      validationStatus: 'verified',
      revisionId: ref.revisionId
    }
  }
  ir.contentInventory = {
    unit: 'char',
    expected: { state: 'known', value: [original], unit: 'char' },
    basis:
      'original-occurrences-v1: hash-bound complete decoded code characters and exact full-source native range; literal retention only, syntax, indexing, model input and whole-source semantic completeness unproved',
    represented: { spans: [original] },
    lexicalIndexed: { spans: [] },
    vectorIndexed: { spans: [] },
    explicitlyExcluded: { spans: [] },
    unavailable: { spans: [] },
    unknown: { spans: [] }
  }
}
const factSchema = z.object({
  state: z.enum([
    'source',
    'scalar',
    'null',
    'object',
    'array',
    'pair',
    'element',
    'attribute',
    'missing',
    'alias-unresolved',
    'alias-cycle-unresolved',
    'unsafe-scalar',
    'unsupported-tag'
  ]),
  nativePath: z
    .array(z.union([z.string(), z.number().int().nonnegative()]))
    .min(1)
    .optional(),
  keyIdentity: z.object({ state: z.string() }).optional()
})
export function validateCodeOptions(options: NativeParseOptions): void {
  if (options.codeStructure === undefined) return
  if (
    options.codeStructure !== true ||
    options.nativeArtifact !== true ||
    options.tableStructure !== undefined ||
    options.documentStructure !== undefined ||
    options.mediaStructure !== undefined
  )
    throw new Error('NATIVE_PROTOCOL_OPTIONS_INVALID')
  if (!options.sourceIRContext) throw new Error('NATIVE_CODE_CONTEXT_REQUIRED')
  NativeIRContextSchema.parse(options.sourceIRContext)
}
export function codeParseResult(artifact: NativeDocumentArtifact, options: NativeParseOptions): NativeParseResult {
  validateCodeOptions(options)
  if (!options.codeStructure || !options.sourceIRContext) throw new Error('NATIVE_CODE_CONTEXT_REQUIRED')
  return { nativeArtifact: artifact, ...buildCodeUnits(artifact, options.sourceIRContext) }
}

/** Canonical transient results for the fixed child; the guarded consumer owns persistence. */
export function buildCodeResults(artifact: NativeDocumentArtifact, binding: DocumentBinding) {
  const { sourceIR: ir, semanticUnits: units } = buildCodeUnits(artifact, {
    rootRef: binding.rootRef,
    snapshotHash: binding.snapshotHash,
    parserProfileId: binding.parserProfileId,
    revisionId: binding.revisionId
  })
  const ranges = {
    processedSpans: ir.contentInventory.represented.spans,
    unprocessedSpans: [...ir.contentInventory.unavailable.spans, ...ir.contentInventory.unknown.spans]
  }
  return {
    sourceIR: SourceIRResultSchema.parse({
      ...binding,
      ...ranges,
      status: 'partial',
      data: ir,
      reasonCode: 'CODE_SOURCE_COVERAGE_UNVERIFIED'
    }),
    semanticUnits: SemanticUnitResultSchema.parse({
      ...binding,
      ...ranges,
      status: 'partial',
      data: units,
      reasonCode: 'CODE_SOURCE_COVERAGE_UNVERIFIED'
    })
  }
}

/** Field occurrences and original event ranges. Content context never authorizes a process or persistence. */
export function buildCodeUnits(
  artifact: NativeDocumentArtifact,
  context: NativeIRContext
): { sourceIR: SourceIR; semanticUnits: SemanticUnit[] } {
  const payload = readNativeArtifact(artifact)
  if (!['code', 'json', 'xml', 'yaml'].includes(payload.format)) throw new Error('NATIVE_CODE_FORMAT_REQUIRED')
  const ir = adaptNativeDocument(artifact, context),
    nodes = [...ir.nodes],
    units: SemanticUnit[] = []
  const children = new Map<string, Node[]>()
  for (const node of nodes)
    if (node.parentId) {
      const group = children.get(node.parentId) ?? []
      group.push(node)
      children.set(node.parentId, group)
    }
  let operations = 0
  const tick = (): void => {
    if (++operations > 4_000_000) throw new Error('NATIVE_CODE_STRUCTURE_LIMIT')
  }
  const add = (
    node: Node,
    kind: SemanticUnit['kind'],
    ordered: SourceSpanRef[] = node.nativeRefs,
    parent = node.parentId
  ): SemanticUnit => {
    const result: SemanticUnit = {
      unitId: node.id,
      revisionId: context.revisionId,
      kind,
      nativeRefs: node.nativeRefs,
      orderedSpans: ordered,
      parent,
      children: [],
      relations: [],
      basis: 'structure',
      manualConstraintRefs: [],
      enabled: true
    }
    units.push(result)
    return result
  }
  const issue = (code: string, refs: SourceSpanRef[]): void => {
    ir.issues.push({ code, spans: refs, severity: 'warning' })
    ir.contentInventory.unknown.spans.push(...refs)
  }
  if (payload.format !== 'code') {
    const raw = z.object({ facts: z.array(factSchema).max(100000) }).parse(payload.raw)
    if (raw.facts.length !== nodes.length) throw new Error('NATIVE_FIELD_FACTS_MISMATCH')
    const facts = new Map(nodes.map((node, index) => [node.id, raw.facts[index]]))
    if (payload.format === 'xml')
      for (const node of nodes) {
        const fact = facts.get(node.id)!,
          parentPath = node.parentId ? facts.get(node.parentId)?.nativePath : undefined,
          attribute = node.field?.path.at(-1),
          path =
            fact.nativePath ??
            (fact.state === 'attribute' && parentPath && typeof attribute === 'string' ? [...parentPath, attribute] : undefined)
        if (!path) continue
        // The immutable XML artifact already owns these ordered tree paths.
        // Keep its existing record identity and add field-local decoded-text
        // positions; no original XML byte or lexical-character offset is implied.
        const field: SourceSpanRef = {
          ...node.nativeRefs[0],
          location: {
            kind: 'field',
            fieldPath: path,
            start: 0,
            end: [...(node.text ?? '')].length,
            precision: 'unit',
            validationStatus: 'verified',
            revisionId: context.revisionId
          }
        }
        node.nativeRefs.push(field)
        ir.contentInventory.represented.spans.push(field)
      }
    const terminals = (root: Node): SourceSpanRef[] => {
      const result = [...root.nativeRefs],
        pending = [...(children.get(root.id) ?? [])].reverse()
      while (pending.length) {
        tick()
        const child = pending.pop()!,
          group = children.get(child.id)
        if (group?.length) for (let i = group.length - 1; i >= 0; i--) pending.push(group[i])
        else result.push(...child.nativeRefs)
      }
      return result
    }
    for (const node of nodes) {
      tick()
      const fact = facts.get(node.id)!,
        parentFact = node.parentId ? facts.get(node.parentId) : undefined
      const record =
        (fact.state === 'object' && parentFact?.state === 'array') ||
        (fact.state === 'element' &&
          (children.get(node.id) ?? []).some((child) => ['element', 'attribute'].includes(facts.get(child.id)!.state)))
      const unknown = ['missing', 'alias-unresolved', 'alias-cycle-unresolved', 'unsafe-scalar', 'unsupported-tag'].includes(fact.state)
      const item = add(
        node,
        fact.state === 'source' ? 'section' : record ? 'record' : unknown ? 'native_block' : 'field',
        record ? terminals(node) : node.nativeRefs
      )
      // Values depend on their actual key occurrence; duplicate/unknown keys are never collapsed.
      if (parentFact?.state === 'pair') {
        const key = children.get(node.parentId!)?.[0]
        if (key && key.id !== node.id)
          item.relations.push({
            id: uuidv7(),
            from: node.nativeRefs[0],
            to: key.nativeRefs[0],
            type: 'requires_context',
            basis: 'parser',
            validationState: parentFact.keyIdentity?.state === 'known' ? 'verified' : 'suggested',
            version: 1
          })
      }
    }
    ir.capabilities.parse = { status: 'partial', reasonCode: 'STRUCTURED_FIELD_RECORDS_WHOLE_SOURCE_COVERAGE_UNMEASURED' }
    ir.contentInventory.basis +=
      '; field records preserve native key/value occurrences and unresolved facts, no business-key or full semantic coverage assertion'
  } else {
    const raw = z
      .object({
        text: z.string(),
        extension: z.string(),
        sourceBytes: z.instanceof(Uint8Array),
        syntax: z.union([z.literal('unavailable'), CodeSyntaxSchema])
      })
      .parse(payload.raw)
    if (nativeHash(raw.sourceBytes) !== payload.sourceHash || nodes.length !== 1 || nodes[0].text !== raw.text)
      throw new Error('NATIVE_CODE_INPUT_BINDING_INVALID')
    const decoded = nativeText(raw.sourceBytes)
    if (decoded.text !== raw.text) throw new Error('NATIVE_CODE_INPUT_BINDING_INVALID')
    if (raw.syntax !== 'unavailable') {
      const semanticUnits = deriveCodeSyntax(ir, raw.syntax, raw.sourceBytes, raw.extension, context)
      accountOriginalCodeText(ir, decoded)
      return { sourceIR: SourceIRSchema.parse(ir), semanticUnits: semanticUnits.map((unit) => SemanticUnitSchema.parse(unit)) }
    }
    const eventPattern =
      /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?[ \t]+(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\b/gm
    const starts = raw.extension.toLowerCase() === 'log' ? [...raw.text.matchAll(eventPattern)].map((match) => match.index) : []
    if (starts.length) {
      const root = add(nodes[0], 'section', nodes[0].nativeRefs, null)
      root.projectionRole = 'navigation'
      const boundaries = starts[0] === 0 ? starts : [0, ...starts]
      for (let index = 0; index < boundaries.length; index++) {
        tick()
        const start = boundaries[index],
          end = boundaries[index + 1] ?? raw.text.length,
          text = raw.text.slice(start, end),
          range = decoded.range(start, end),
          id = uuidv7()
        const ref: SourceSpanRef = {
          rootRef: context.rootRef,
          sourceSnapshotHash: context.snapshotHash,
          revisionId: context.revisionId,
          unitId: id,
          view: 'machine',
          location:
            range.bytePrecision === 'exact'
              ? {
                  kind: 'code',
                  fileIdentity: payload.sourceHash,
                  lineStart: range.lineStart,
                  lineEnd: range.lineEnd,
                  byteStart: range.byteStart!,
                  byteEnd: range.byteEnd!,
                  symbol: 'log_event',
                  precision: 'unit',
                  validationStatus: 'verified',
                  revisionId: context.revisionId
                }
              : {
                  kind: 'native',
                  recordId: `log:${index}`,
                  precision: 'unit',
                  validationStatus: 'verified',
                  revisionId: context.revisionId
                }
        }
        const characterRef: SourceSpanRef = {
          ...ref,
          location: {
            kind: 'text',
            start: range.codepointStart,
            end: range.codepointEnd,
            precision: 'exact',
            validationStatus: 'verified',
            revisionId: context.revisionId
          }
        }
        const refs = [ref, characterRef],
          node: Node = { id, parentId: nodes[0].id, order: ir.nodes.length, kind: 'code', nativeRefs: refs, text }
        ir.nodes.push(node)
        ir.contentInventory.represented.spans.push(...refs)
        const previous = ir.sourceMaps.at(-1)
        ir.sourceMaps.push({
          nativeSpan: ref,
          canonicalStart: previous?.canonicalEnd ?? 0,
          canonicalEnd: (previous?.canonicalEnd ?? 0) + [...text].length,
          utf8Start: previous?.utf8End ?? 0,
          utf8End: (previous?.utf8End ?? 0) + Buffer.byteLength(text),
          utf16Start: previous?.utf16End ?? 0,
          utf16End: (previous?.utf16End ?? 0) + text.length,
          newlineNormalization: 'none'
        })
        add(node, start === 0 && starts[0] !== 0 ? 'native_block' : 'record', refs, root.unitId)
      }
      issue('LOG_EVENT_BOUNDARIES_INFERRED', nodes[0].nativeRefs)
      ir.capabilities.parse = { status: 'partial', reasonCode: 'LOG_EVENTS_ONLY_SEMANTIC_COVERAGE_UNMEASURED' }
      ir.contentInventory.basis +=
        '; log events use observed timestamp/level headers and keep complete multiline tails; extra sourceMaps concatenate event text, not original-byte offsets'
    } else {
      add(nodes[0], 'native_block', nodes[0].nativeRefs, null)
      if (raw.extension.toLowerCase() === 'log') issue('LOG_EVENT_BOUNDARIES_UNKNOWN', nodes[0].nativeRefs)
      ir.capabilities.parse = { status: 'partial', reasonCode: 'SYNTAX_ENGINE_NOT_RUN' }
    }
    accountOriginalCodeText(ir, decoded)
  }
  const byId = new Map(units.map((unit) => [unit.unitId, unit]))
  for (const unit of units) if (unit.parent) byId.get(unit.parent)!.children.push(unit.unitId)
  return { sourceIR: SourceIRSchema.parse(ir), semanticUnits: units.map((unit) => SemanticUnitSchema.parse(unit)) }
}
