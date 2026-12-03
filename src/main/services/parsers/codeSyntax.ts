import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { SourceIR, SemanticUnit, SourceSpanRef } from '../../../shared/ragCore'
import { nativeHash, type NativeIRContext } from './nativeDocument'
import { nativeText } from './nativeText'
import { CODE_CORE_VERSION, CODE_LANGUAGES, CODE_GRAMMARS, CODE_LANGUAGE_BY_EXTENSION } from './codeGrammar'

const epoch = z.number().int().nonnegative()
const point = z.tuple([epoch, epoch])
const nodeSchema = z.strictObject({
  index: epoch,
  parent: epoch.nullable(),
  order: epoch,
  field: z.string().min(1).max(128).nullable(),
  type: z.string().min(1).max(256),
  named: z.boolean(),
  missing: z.boolean(),
  error: z.boolean(),
  hasError: z.boolean(),
  startByte: epoch,
  endByte: epoch,
  startPoint: point,
  endPoint: point,
  childCount: epoch
})
export const CodeSyntaxSchema = z.strictObject({
  format: z.literal('tree-sitter-native-v1'),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  sourceBytes: epoch,
  parserBytes: epoch,
  bomBytes: z.union([z.literal(0), z.literal(3)]),
  language: z.enum(CODE_LANGUAGES),
  grammar: z.strictObject({ name: z.string().min(1), version: z.string().min(1), coreVersion: z.literal(CODE_CORE_VERSION) }),
  hasError: z.boolean(),
  nodes: z.array(nodeSchema).min(1).max(90000)
})
type Cst = z.infer<typeof nodeSchema>
type Node = SourceIR['nodes'][number]
const symbols = new Set([
  'function_definition',
  'class_definition',
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'generator_function',
  'arrow_function',
  'class_declaration',
  'class_expression',
  'method_definition',
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration'
])
const structural = new Set([
  'block',
  'statement_block',
  'class_body',
  'interface_body',
  'enum_body',
  'lexical_declaration',
  'variable_declaration',
  'variable_declarator',
  'decorated_definition',
  'decorator'
])

/** Pure CST adaptation. A valid content-bound packet is not an execution receipt or a persistence grant. */
export function deriveCodeSyntax(
  ir: SourceIR,
  input: unknown,
  bytes: Uint8Array,
  extension: string,
  context: NativeIRContext
): SemanticUnit[] {
  const syntax = CodeSyntaxSchema.parse(input),
    decoded = nativeText(bytes),
    expected = CODE_GRAMMARS[syntax.language]
  if (
    CODE_LANGUAGE_BY_EXTENSION[extension.toLowerCase()] !== syntax.language ||
    syntax.grammar.name !== expected[0] ||
    syntax.grammar.version !== expected[1]
  )
    throw new Error('NATIVE_CST_GRAMMAR_MISMATCH')
  if (
    syntax.sourceHash !== context.snapshotHash ||
    syntax.sourceHash !== nativeHash(bytes) ||
    syntax.sourceBytes !== bytes.length ||
    syntax.bomBytes !== decoded.metadata.bomBytes ||
    syntax.parserBytes !== bytes.length - syntax.bomBytes ||
    decoded.metadata.byteMapping !== 'ORIGINAL_BYTES_ROUNDTRIP_VERIFIED'
  )
    throw new Error('NATIVE_CST_SOURCE_BINDING_INVALID')
  if (ir.nodes.length !== 1 || ir.nodes[0].text !== decoded.text) throw new Error('NATIVE_CST_SOURCE_BINDING_INVALID')
  const childNodes = new Map<number, Cst[]>(),
    source = Buffer.from(bytes).subarray(syntax.bomBytes),
    lineStarts = [0]
  for (let index = 0; index < source.length; index++) if (source[index] === 10) lineStarts.push(index + 1)
  const validPoint = (offset: number, p: [number, number]): boolean => {
    let low = 0,
      high = lineStarts.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (lineStarts[middle] <= offset) low = middle + 1
      else high = middle
    }
    return p[0] === low - 1 && p[1] === offset - lineStarts[low - 1]
  }
  const utf16 = new Map<number, number>([[0, 0]])
  let offset = 0,
    length = 0
  for (const character of decoded.text) {
    offset += Buffer.byteLength(character)
    length += character.length
    utf16.set(offset, length)
  }
  for (const [index, node] of syntax.nodes.entries()) {
    if (
      node.index !== index ||
      node.endByte < node.startByte ||
      node.endByte > syntax.parserBytes ||
      !utf16.has(node.startByte) ||
      !utf16.has(node.endByte) ||
      !validPoint(node.startByte, node.startPoint) ||
      !validPoint(node.endByte, node.endPoint) ||
      (index === 0 ? node.parent !== null || node.order !== 0 : node.parent === null || node.parent >= index)
    )
      throw new Error('NATIVE_CST_RANGE_INVALID')
    if (node.parent !== null) {
      const parent = syntax.nodes[node.parent]
      if (node.startByte < parent.startByte || node.endByte > parent.endByte) throw new Error('NATIVE_CST_RANGE_INVALID')
      const group = childNodes.get(node.parent) ?? []
      if (node.order !== group.length) throw new Error('NATIVE_CST_CHILDREN_INVALID')
      group.push(node)
      childNodes.set(node.parent, group)
    }
  }
  const root = syntax.nodes[0]
  if (
    (root.type !== (syntax.language === 'python' ? 'module' : 'program') &&
      !(root.type === 'ERROR' && root.error && root.hasError && syntax.hasError)) ||
    syntax.nodes[0].hasError !== syntax.hasError ||
    syntax.nodes.some((node) => node.childCount !== (childNodes.get(node.index)?.length ?? 0))
  )
    throw new Error('NATIVE_CST_CHILDREN_INVALID')
  const textOf = (node: Pick<Cst, 'startByte' | 'endByte'>): string =>
    decoded.text.slice(utf16.get(node.startByte)!, utf16.get(node.endByte)!)
  const first = ir.nodes[0],
    units: SemanticUnit[] = [],
    unitMap = new Map<string, SemanticUnit>(),
    depth = new Map<string, number>([[first.id, 0]])
  const selectedParent = new Map<number, string>([[0, first.id]]),
    inheritedHeader = new Map<number, Node>(),
    comments = new Map<number, Node[]>()
  let retainedText = 0
  const addUnit = (node: Node, kind: SemanticUnit['kind'], parent: string | null): SemanticUnit => {
    const item: SemanticUnit = {
      unitId: node.id,
      revisionId: context.revisionId,
      kind,
      nativeRefs: node.nativeRefs,
      orderedSpans: [node.nativeRefs[0]],
      parent,
      children: [],
      relations: [],
      basis: 'structure',
      manualConstraintRefs: [],
      enabled: true
    }
    units.push(item)
    unitMap.set(item.unitId, item)
    return item
  }
  const relate = (from: SemanticUnit, to: Node, verified: boolean): void => {
    if (from.unitId === to.id || from.relations.some((relation) => relation.to.unitId === to.id)) return
    from.relations.push({
      id: uuidv7(),
      from: from.nativeRefs[0],
      to: to.nativeRefs[0],
      type: 'requires_context',
      basis: 'parser',
      validationState: verified ? 'verified' : 'suggested',
      version: 1
    })
  }
  const issue = (code: string, node: Node): void => {
    ir.issues.push({ code, spans: node.nativeRefs, severity: 'warning' })
    ir.contentInventory.unknown.spans.push(...node.nativeRefs)
  }
  const addNode = (cst: Cst, parent: string, range: Pick<Cst, 'startByte' | 'endByte'> = cst, symbol?: string, pointer = true): Node => {
    const text = textOf(range),
      start = utf16.get(range.startByte)!,
      end = utf16.get(range.endByte)!,
      position = decoded.range(start, end),
      id = uuidv7()
    retainedText += Buffer.byteLength(text)
    const level = (depth.get(parent) ?? 0) + 1
    if (retainedText > 16 * 1024 * 1024 || ir.nodes.length >= 100000 || level > 128) throw new Error('NATIVE_CST_STRUCTURE_LIMIT')
    const codeRef: SourceSpanRef = {
      rootRef: context.rootRef,
      sourceSnapshotHash: context.snapshotHash,
      revisionId: context.revisionId,
      unitId: id,
      view: 'machine',
      location: {
        kind: 'code',
        fileIdentity: context.snapshotHash,
        lineStart: position.lineStart,
        lineEnd: position.lineEnd,
        byteStart: position.byteStart!,
        byteEnd: position.byteEnd!,
        ...(symbol ? { symbol } : {}),
        precision: 'unit',
        validationStatus: cst.hasError ? 'unverified' : 'verified',
        revisionId: context.revisionId
      }
    }
    const refs = [codeRef]
    if (pointer)
      refs.push({
        ...codeRef,
        location: {
          kind: 'native',
          recordId: `cst:${cst.index}`,
          precision: 'unit',
          validationStatus: 'verified',
          revisionId: context.revisionId
        }
      })
    const node: Node = { id, parentId: parent, order: ir.nodes.length, kind: 'code', nativeRefs: refs, text }
    ir.nodes.push(node)
    depth.set(id, level)
    ir.contentInventory.represented.spans.push(...refs)
    const previous = ir.sourceMaps.at(-1)
    ir.sourceMaps.push({
      nativeSpan: codeRef,
      canonicalStart: previous?.canonicalEnd ?? 0,
      canonicalEnd: (previous?.canonicalEnd ?? 0) + [...text].length,
      utf8Start: previous?.utf8End ?? 0,
      utf8End: (previous?.utf8End ?? 0) + Buffer.byteLength(text),
      utf16Start: previous?.utf16End ?? 0,
      utf16End: (previous?.utf16End ?? 0) + text.length,
      newlineNormalization: 'none'
    })
    return node
  }
  const sourceUnit = addUnit(first, 'section', null)
  for (const node of syntax.nodes.slice(1)) {
    const parent = selectedParent.get(node.parent!)!,
      priorHeader = inheritedHeader.get(node.parent!)
    selectedParent.set(node.index, parent)
    if (priorHeader) inheritedHeader.set(node.index, priorHeader)
    const symbolic = symbols.has(node.type),
      comment = node.type === 'comment',
      interesting = symbolic || comment || structural.has(node.type) || node.type.endsWith('_statement') || node.error || node.missing
    const pendingComments = comments.get(node.parent!) ?? []
    if (!interesting) {
      if (node.named) comments.delete(node.parent!)
      continue
    }
    const actualChildren = childNodes.get(node.index) ?? [],
      name = actualChildren.find((child) => child.field === 'name')
    const binding =
      symbolic && !name && node.field === 'value' && syntax.nodes[node.parent!].type === 'variable_declarator'
        ? childNodes.get(node.parent!)?.find((child) => child.field === 'name' && child.type === 'identifier')
        : undefined
    const symbol = symbolic && (name ?? binding) ? textOf((name ?? binding)!) : undefined
    const irNode = addNode(node, parent, node, symbol),
      item = addUnit(irNode, symbolic ? 'code_symbol' : 'native_block', parent)
    selectedParent.set(node.index, irNode.id)
    if (priorHeader) relate(item, priorHeader, priorHeader.nativeRefs[0].location.validationStatus === 'verified' && !node.hasError)
    if (comment) {
      pendingComments.push(irNode)
      comments.set(node.parent!, pendingComments)
    } else {
      for (const previous of pendingComments) relate(item, previous, false)
      comments.delete(node.parent!)
    }
    if (node.error || node.missing) issue('CST_SYNTAX_ERROR', irNode)
    const body =
      actualChildren.find((child) => child.field === 'body') ??
      actualChildren.find((child) => ['declaration', 'definition', 'value'].includes(child.field ?? '') && symbols.has(child.type))
    if (body && body.startByte > node.startByte) {
      const header = addNode(node, irNode.id, { startByte: node.startByte, endByte: body.startByte }, symbol, false),
        headerUnit = addUnit(header, 'field', irNode.id)
      if (priorHeader) relate(headerUnit, priorHeader, priorHeader.nativeRefs[0].location.validationStatus === 'verified' && !node.hasError)
      for (const previous of pendingComments) if (!comment) relate(headerUnit, previous, false)
      inheritedHeader.set(node.index, header)
    }
  }
  for (const unit of units) if (unit.parent) unitMap.get(unit.parent)!.children.push(unit.unitId)
  // The complete source remains the lexical/navigation representation. Actual
  // top-level CST units own physical content, including standalone comments.
  if (units.length > 1) sourceUnit.projectionRole = 'navigation'
  ir.issues = ir.issues.filter((entry) => entry.code !== 'SYNTAX_UNAVAILABLE')
  if (syntax.hasError) issue('CST_SYNTAX_ERRORS_PRESENT', first)
  ir.capabilities.parse = {
    status: 'partial',
    reasonCode: syntax.hasError ? 'CST_SYNTAX_ERRORS_SOURCE_COVERAGE_UNMEASURED' : 'CST_STRUCTURE_ONLY_SEMANTIC_COVERAGE_UNMEASURED'
  }
  ir.contentInventory.basis +=
    '; scoped cst:n identities and original UTF8 byte/source-line ranges; canonical maps concatenate overlapping node/header text, not original-byte offsets; no data-flow or semantic completeness assertion'
  return units
}
