import { z } from 'zod'
import type { SourceIR, SourceSpanRef } from '@shared/ragCore'
import { readNativeArtifact } from '../parsers/nativeDocument'
import { payloadHash } from '../../db/derivedPayloads'

// Consumer projection of the existing native CST packet, not a second parser
// or an execution receipt. The original producer validates grammar/points.
const index = z.number().int().nonnegative().safe()
const syntaxSchema = z.object({
  format: z.literal('tree-sitter-native-v1'),
  sourceHash: z.string(),
  sourceBytes: index,
  parserBytes: index,
  bomBytes: z.union([z.literal(0), z.literal(3)]),
  language: z.enum(['python', 'javascript', 'typescript', 'tsx']),
  hasError: z.boolean(),
  nodes: z
    .array(
      z.object({
        index,
        parent: index.nullable(),
        order: index,
        field: z.string().nullable(),
        type: z.string(),
        startByte: index,
        endByte: index,
        childCount: index,
        error: z.boolean(),
        missing: z.boolean(),
        hasError: z.boolean()
      })
    )
    .min(1)
    .max(90000)
})
const namedScopes = new Set([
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
  'enum_declaration',
  'internal_module',
  'module_declaration',
  'namespace_declaration'
])
const wrappers = new Set([
  'export_statement',
  'expression_statement',
  'decorated_definition',
  'lexical_declaration',
  'variable_declaration',
  'variable_declarator'
])
const bodies = new Set(['block', 'statement_block', 'class_body', 'interface_body', 'enum_body'])
const names = new Set(['identifier', 'property_identifier', 'private_property_identifier', 'type_identifier', 'nested_identifier'])

/** Cross-snapshot code identity requires the actual immutable artifact's full
 * lexical ancestry. SourceIR intentionally omits some scopes (e.g. namespace),
 * so its short display symbol alone is insufficient. Unknown/anonymous scope
 * fails closed; no source code is executed or sent to a model. */
export function codeAnchorScopes(ir: SourceIR, bytes?: Uint8Array): (span: SourceSpanRef) => string | null {
  if (!bytes || ir.formatFamily !== 'code' || payloadHash(bytes) !== ir.artifactHash) return () => null
  try {
    const artifact = readNativeArtifact({
        version: 'native-input-v2',
        format: 'code',
        sourceHash: ir.snapshotHash,
        hash: ir.artifactHash,
        bytes
      }),
      raw = z.object({ sourceBytes: z.instanceof(Uint8Array), syntax: syntaxSchema }).parse(artifact.raw),
      syntax = raw.syntax,
      source = Buffer.from(raw.sourceBytes).subarray(syntax.bomBytes)
    if (
      artifact.format !== 'code' ||
      artifact.sourceHash !== ir.snapshotHash ||
      payloadHash(raw.sourceBytes) !== ir.snapshotHash ||
      syntax.sourceHash !== ir.snapshotHash ||
      syntax.sourceBytes !== raw.sourceBytes.length ||
      syntax.parserBytes !== source.length ||
      syntax.hasError ||
      (syntax.bomBytes === 3 &&
        !Buffer.from(raw.sourceBytes)
          .subarray(0, 3)
          .equals(Buffer.from([0xef, 0xbb, 0xbf])))
    )
      return () => null
    type Node = (typeof syntax.nodes)[number]
    const children = new Map<number, Node[]>(),
      decoder = new TextDecoder('utf-8', { fatal: true })
    for (const [position, node] of syntax.nodes.entries()) {
      if (
        node.index !== position ||
        node.endByte < node.startByte ||
        node.endByte > source.length ||
        (position === 0 ? node.parent !== null : node.parent === null || node.parent >= position)
      )
        return () => null
      if (node.parent !== null) {
        const parent = syntax.nodes[node.parent],
          group = children.get(parent.index) ?? []
        if (node.startByte < parent.startByte || node.endByte > parent.endByte || node.order !== group.length) return () => null
        group.push(node)
        children.set(parent.index, group)
      }
    }
    const root = syntax.nodes[0]
    if (
      !['program', 'module'].includes(root.type) ||
      root.startByte !== 0 ||
      root.endByte !== source.length ||
      syntax.nodes.some((node) => node.childCount !== (children.get(node.index)?.length ?? 0))
    )
      return () => null
    let work = 0,
      exhausted = false
    const text = (node: Node) => decoder.decode(source.subarray(node.startByte, node.endByte)),
      name = (node: Node): string | null => {
        let values = (children.get(node.index) ?? []).filter((child) => child.field === 'name')
        if (!values.length && node.parent !== null && node.field === 'value' && syntax.nodes[node.parent].type === 'variable_declarator')
          values = (children.get(node.parent) ?? []).filter((child) => child.field === 'name')
        return values.length === 1 && names.has(values[0].type) && !values[0].hasError && !values[0].missing ? text(values[0]) : null
      },
      qualified = (node: Node): string | null => {
        const result: [string, string][] = []
        let current: Node = node
        while (current.parent !== null) {
          if (++work > 4_000_000) {
            exhausted = true
            return null
          }
          if (current.hasError || current.error || current.missing) return null
          if (namedScopes.has(current.type) || current.type === 'variable_declarator') {
            const identity = name(current)
            if (!identity) return null
            result.unshift([current.type, identity])
          } else if (bodies.has(current.type)) {
            if (!namedScopes.has(syntax.nodes[current.parent].type)) return null
          } else if (!wrappers.has(current.type)) return null
          current = syntax.nodes[current.parent]
        }
        return JSON.stringify([syntax.language, result])
      },
      locations = new Map<string, Set<string>>()
    const add = (node: Node, symbol: string, end: number, role: string, key: string) => {
      const identity = JSON.stringify([node.startByte + syntax.bomBytes, end + syntax.bomBytes, symbol]),
        values = locations.get(identity) ?? new Set<string>()
      values.add(JSON.stringify([key, role]))
      locations.set(identity, values)
    }
    for (const node of syntax.nodes)
      if (namedScopes.has(node.type)) {
        const symbol = name(node),
          key = qualified(node)
        if (!symbol || !key) continue
        add(node, symbol, node.endByte, 'whole', key)
        const body = (children.get(node.index) ?? []).filter((child) => child.field === 'body')
        if (body.length === 1 && body[0].startByte > node.startByte) add(node, symbol, body[0].startByte, 'header', key)
      }
    // Partial indexing must not turn an omitted competing identity into a
    // supposedly unique candidate when the bounded proof budget is exhausted.
    if (exhausted) return () => null
    return (span) => {
      const location = span.location
      if (location.kind !== 'code' || location.fileIdentity !== ir.snapshotHash || !location.symbol) return null
      const values = locations.get(JSON.stringify([location.byteStart, location.byteEnd, location.symbol]))
      return values?.size === 1 ? JSON.stringify(['code_scope', [...values][0], span.view]) : null
    }
  } catch {
    return () => null
  }
}
