import { isAlias, isMap, isNode, isScalar, isSeq, parseAllDocuments, type Node } from 'yaml'
import yamlPackage from 'yaml/package.json'
import { createRequire } from 'node:module'
import { orderedOfficeXml, type OfficeElement } from './ooxml'
import { createNativeArtifact, type NativeDocumentArtifact, type NativeNode } from './nativeDocument'
import { nativeText } from './nativeText'
import { nativeDecimal } from './nativeValue'

// fast-xml-parser does not export its package metadata; its installed entry resolves the package owner.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const require = createRequire(import.meta.url)
const xmlVersion = JSON.parse(readFileSync(join(dirname(require.resolve('fast-xml-parser')), '../package.json'), 'utf8')).version as string

const supportedTags = new Set([
  'tag:yaml.org,2002:str',
  'tag:yaml.org,2002:int',
  'tag:yaml.org,2002:float',
  'tag:yaml.org,2002:bool',
  'tag:yaml.org,2002:null',
  'tag:yaml.org,2002:map',
  'tag:yaml.org,2002:seq'
])
const unsupportedTag = (node: Node | null): boolean => Boolean(node && 'tag' in node && node.tag && !supportedTags.has(node.tag))
/** The same lossless-value criterion governs scalar facts and mapping-key identity. */
function nativeScalar(node: unknown): { value: string | number | boolean | null } | null {
  if (!isScalar(node)) return null
  const value = node.value
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return { value }
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
    (nativeDecimal(node.source ?? '') !== null || /^[-+]?0[ox][0-9a-f]+$/i.test(node.source ?? ''))
  )
    return { value }
  return null
}

/** No object conversion: duplicate mapping pairs and unresolved aliases remain separate native occurrences. */
export function nativeFields(bytes: Uint8Array, format: 'json' | 'xml' | 'yaml'): NativeDocumentArtifact {
  const decoded = nativeText(bytes),
    nodes: NativeNode[] = [],
    facts: unknown[] = []
  let retainedLexicalBytes = 0
  const add = (node: NativeNode, fact: unknown): void => {
    if (nodes.length >= 100_000) throw new Error('NATIVE_FIELD_NODE_LIMIT')
    nodes.push(node)
    facts.push(fact)
  }
  add(
    {
      key: 'source',
      parent: null,
      kind: 'document',
      text: null,
      location: { kind: 'source', precision: 'source', validationStatus: 'verified' },
      issues: []
    },
    { state: 'source' }
  )
  if (format === 'xml') {
    const tree = orderedOfficeXml(decoded.text, true)
    const walk = (element: OfficeElement, parent: string, path: (string | number)[]): void => {
      const key = `field:${nodes.length}`,
        fieldPath = [...path, element.name]
      const scalar = element.name === '#text'
      add(
        {
          key,
          parent,
          kind: 'field',
          text: scalar ? element.text : null,
          location: { kind: 'native', recordId: key, precision: 'unit', validationStatus: 'verified' },
          ...(scalar ? { field: { path: fieldPath, value: element.text } } : {}),
          issues: ['XML_SOURCE_OFFSETS_UNAVAILABLE']
        },
        {
          state: scalar ? 'scalar' : 'element',
          path: fieldPath,
          nativePath: element.path,
          name: element.name,
          attrs: element.attrs,
          sourceRange: null
        }
      )
      for (const [attr, value] of Object.entries(element.attrs)) {
        const attributePath = [...fieldPath, attr]
        add(
          {
            key: `field:${nodes.length}`,
            parent: key,
            kind: 'field',
            text: value,
            field: { path: attributePath, value },
            location: { kind: 'native', recordId: `field:${nodes.length}`, precision: 'unit', validationStatus: 'verified' },
            issues: ['XML_SOURCE_OFFSETS_UNAVAILABLE']
          },
          { state: 'attribute', path: attributePath, sourceRange: null }
        )
      }
      element.children.forEach((child, i) => walk(child, key, [...fieldPath, i]))
    }
    tree.forEach((node, i) => walk(node, 'source', [i]))
    return createNativeArtifact(format, bytes, { name: 'fast-xml-parser+jiwei-ordered-xml', version: `${xmlVersion}/native-v2` }, nodes, {
      ...decoded.metadata,
      text: decoded.text,
      tree,
      facts
    })
  }
  if (format === 'json') {
    try {
      JSON.parse(decoded.text)
    } catch {
      throw new Error('NATIVE_JSON_INVALID')
    }
  }
  const documents = parseAllDocuments(decoded.text, {
    keepSourceTokens: true,
    uniqueKeys: false,
    schema: format === 'json' ? 'json' : 'core',
    customTags: []
  })
  if (documents.some((doc) => doc.errors.length)) throw new Error('NATIVE_STRUCTURED_SYNTAX_INVALID')
  const walk = (
    input: unknown,
    parent: string,
    path: (string | number)[],
    depth: number,
    ancestors: Set<string>,
    extraIssues: string[] = []
  ): void => {
    if (depth > 100) throw new Error('NATIVE_FIELD_DEPTH_LIMIT')
    const node = input as Node | null,
      key = `field:${nodes.length}`
    const range = node?.range ? decoded.range(node.range[0], node.range[1]) : null
    const issues = [...extraIssues]
    let state = 'missing',
      value: string | number | boolean | null = null,
      scalar = false
    if (isAlias(node)) {
      state = ancestors.has(node.source) ? 'alias-cycle-unresolved' : 'alias-unresolved'
      issues.push(ancestors.has(node.source) ? 'ALIAS_CYCLE_UNRESOLVED' : 'ALIAS_UNRESOLVED')
    } else if (isScalar(node)) {
      state = node.value === null ? 'null' : 'scalar'
      const fact = nativeScalar(node)
      if (fact) {
        scalar = true
        value = fact.value
      } else {
        state = 'unsafe-scalar'
        issues.push('FIELD_VALUE_UNREPRESENTABLE')
      }
    } else if (isMap(node)) state = 'object'
    else if (isSeq(node)) state = 'array'
    if (unsupportedTag(node)) {
      state = 'unsupported-tag'
      scalar = false
      issues.push('CUSTOM_TAG_NOT_EXECUTED')
    }
    if (!range) issues.push('FIELD_RANGE_UNAVAILABLE')
    const lexical = node?.range ? decoded.text.slice(node.range[0], node.range[1]) : null
    retainedLexicalBytes += lexical === null ? 0 : Buffer.byteLength(lexical)
    if (retainedLexicalBytes > 16 * 1024 * 1024) throw new Error('NATIVE_FIELD_TEXT_LIMIT')
    add(
      {
        key,
        parent,
        kind: 'field',
        text: scalar ? lexical : null,
        location: range
          ? {
              kind: 'field',
              fieldPath: path,
              start: range.codepointStart,
              end: range.codepointEnd,
              precision: 'unit',
              validationStatus: 'verified'
            }
          : { kind: 'native', recordId: key, precision: 'unit', validationStatus: 'verified' },
        ...(scalar ? { field: { path, value } } : {}),
        issues
      },
      {
        state,
        path,
        range,
        lexical,
        tag: node && 'tag' in node ? (node.tag ?? null) : null,
        anchor: node && 'anchor' in node ? (node.anchor ?? null) : null,
        alias: isAlias(node) ? node.source : null
      }
    )
    const next = new Set(ancestors)
    if (node && 'anchor' in node && node.anchor) next.add(node.anchor)
    if (isMap(node)) {
      const occurrences = new Map<string, number>()
      for (const [i, pair] of node.items.entries()) {
        const keyNode = isNode(pair.key) ? pair.key : null
        const scalarKey = nativeScalar(keyNode)
        const keyType = isScalar(keyNode)
          ? keyNode.value === null
            ? 'null'
            : typeof keyNode.value
          : isAlias(keyNode)
            ? 'alias'
            : isMap(keyNode)
              ? 'map'
              : isSeq(keyNode)
                ? 'sequence'
                : 'missing'
        const keyState = unsupportedTag(keyNode)
          ? 'unsupported-tag'
          : isAlias(keyNode)
            ? 'unresolved-alias'
            : isScalar(keyNode)
              ? scalarKey
                ? 'known'
                : 'unrepresentable'
              : keyNode
                ? 'complex'
                : 'missing'
        const known = keyState === 'known' && scalarKey !== null
        // Unknown keys use a native mapping-entry ordinal, never an invented or rounded field name.
        const name = known ? String(scalarKey.value) : i
        const identity = known ? `${keyType}:${JSON.stringify(scalarKey.value)}` : null
        const count = identity === null ? null : (occurrences.get(identity) ?? 0)
        if (identity !== null) occurrences.set(identity, count! + 1)
        const keyIssues = known ? [] : ['FIELD_KEY_IDENTITY_UNKNOWN', ...(!isScalar(keyNode) ? ['COMPLEX_FIELD_KEY'] : [])]
        const duplicateIssues = count !== null && count > 0 ? ['DUPLICATE_FIELD_KEY'] : []
        const keyIdentity = {
          state: keyState,
          equality: known ? 'typed-scalar' : 'unknown',
          pathBasis: known ? 'native-key' : 'mapping-entry-ordinal',
          type: keyType,
          lexical: keyNode?.range ? decoded.text.slice(keyNode.range[0], keyNode.range[1]) : null,
          tag: keyNode && 'tag' in keyNode ? (keyNode.tag ?? null) : null
        }
        // Pair and key identities are not collapsed even if equal field paths repeat.
        const pairKey = `pair:${nodes.length}`
        add(
          {
            key: pairKey,
            parent: key,
            kind: 'field',
            text: null,
            location: { kind: 'native', recordId: pairKey, precision: 'unit', validationStatus: 'verified' },
            issues: [...duplicateIssues, ...keyIssues]
          },
          { state: 'pair', path: [...path, name], occurrence: count, order: i, keyIdentity }
        )
        walk(pair.key, pairKey, [...path, name, '$key'], depth + 1, next, keyIssues)
        walk(pair.value, pairKey, [...path, name], depth + 1, next, [...duplicateIssues, ...keyIssues])
      }
    } else if (isSeq(node)) node.items.forEach((item, i) => walk(item, key, [...path, i], depth + 1, next))
  }
  documents.forEach((doc, i) =>
    walk(
      doc.contents,
      'source',
      ['$', i],
      0,
      new Set(),
      doc.warnings.map((w) => `YAML_${w.code}`)
    )
  )
  return createNativeArtifact(
    format,
    bytes,
    { name: format === 'json' ? 'JSON.parse+yaml' : 'yaml', version: `${yamlPackage.version}/native-v2` },
    nodes,
    { ...decoded.metadata, text: decoded.text, facts }
  )
}
