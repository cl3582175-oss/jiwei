import { convertToHtml } from 'mammoth'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { chunkBlocks, type ChunkOut } from '../main/lib/chunker'
import { htmlBlocks } from './htmlBlocks'
import {
  officeSnapshot,
  officeRelationships,
  officeAttr,
  officeLocalName,
  officeDescendants,
  relationshipPath,
  type OfficeElement
} from '../main/services/parsers/ooxml'
import {
  createNativeArtifact,
  nativeParseResult,
  type NativeNode,
  type NativeParseOptions,
  type NativeParseResult
} from '../main/services/parsers/nativeDocument'

export async function parseDocx(path: string): Promise<ChunkOut[]>
export async function parseDocx(path: string, options: NativeParseOptions): Promise<{ segments: ChunkOut[] } & NativeParseResult>
export async function parseDocx(
  path: string,
  options?: NativeParseOptions
): Promise<ChunkOut[] | ({ segments: ChunkOut[] } & NativeParseResult)> {
  const bytes = await readFile(path)
  // Validate the same captured bytes before handing them to Mammoth. No external file access.
  const snapshot = await officeSnapshot(bytes, Boolean(options))
  let converted: Awaited<ReturnType<typeof convertToHtml>> | undefined
  let legacyFailure: string | undefined
  try {
    if (!options?.documentStructure) converted = await convertToHtml({ buffer: bytes }, { externalFileAccess: false })
  } catch (error) {
    if (!options) throw error
    // Native OOXML remains useful even when the independent HTML projection fails.
    legacyFailure = error instanceof Error ? error.message : String(error)
  }
  const blocks = htmlBlocks(converted?.value ?? '')
  const segments = options?.documentStructure
    ? []
    : chunkBlocks(blocks, { locatorOf: (b) => ({ type: 'FragmentSelector', value: `block=${blocks.indexOf(b)}` }) })
  if (!options) return segments
  const nodes: NativeNode[] = []
  const noteTargets = new Map<string, string>(),
    noteLinks: { key: string; target: string }[] = []
  const main = officeRelationships(snapshot, '').find(
    (r) => officeAttr(r, 'Type')?.endsWith('/officeDocument') && officeAttr(r, 'TargetMode') !== 'External'
  )
  const part = main ? relationshipPath('_root', officeAttr(main, 'Target')) : 'word/document.xml'
  if (!snapshot.trees.has(part)) throw new Error('DOCX_MAIN_PART_MISSING')
  const relationships = officeRelationships(snapshot, part)
  const properties = (element: OfficeElement, ...path: string[]): OfficeElement[] =>
    path.reduce(
      (parents, name) => parents.flatMap((parent) => parent.children.filter((child) => officeLocalName(child) === name)),
      [element]
    )
  const styles = new Map<string, OfficeElement>()
  for (const rel of relationships.filter(
    (rel) => officeAttr(rel, 'Type')?.endsWith('/styles') && officeAttr(rel, 'TargetMode') !== 'External'
  ))
    for (const root of snapshot.trees.get(relationshipPath(part, officeAttr(rel, 'Target'))) ?? [])
      for (const style of officeDescendants(root, 'style')) {
        const id = officeAttr(style, 'styleId')
        if (id) {
          if (styles.has(id)) throw new Error('DOCX_STYLE_IDENTITY_AMBIGUOUS')
          styles.set(id, style)
        }
      }
  const outline = (id: string | undefined, seen = new Set<string>()): number | undefined => {
    if (!id || seen.has(id)) return
    seen.add(id)
    const style = styles.get(id)
    if (!style) return
    const value = properties(style, 'pPr', 'outlineLvl')
      .map((item) => officeAttr(item, 'val'))
      .find(Boolean)
    return value !== undefined
      ? Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) < 9
        ? Number(value) + 1
        : undefined
      : outline(
          properties(style, 'basedOn')
            .map((item) => officeAttr(item, 'val'))
            .find(Boolean),
          seen
        )
  }
  const kinds: Record<string, NativeNode['kind']> = {
    document: 'document',
    body: 'section',
    hdr: 'section',
    ftr: 'section',
    p: 'paragraph',
    tbl: 'table',
    tr: 'row',
    tc: 'cell',
    footnote: 'section',
    endnote: 'section',
    comment: 'section'
  }
  const unsupported = new Set(['drawing', 'pict', 'object', 'altChunk', 'oMath', 'oMathPara', 'instrText', 'fldSimple', 'del', 'moveFrom'])
  const visit = (element: OfficeElement, path: string, parent: string | null): void => {
    const name = officeLocalName(element)
    if (name === '#text') return
    const kind = kinds[name],
      isText = ['t', 'tab', 'br', 'cr'].includes(name),
      isReference = /^(?:footnote|endnote|comment)Reference$/.test(name)
    const key = `${path}#${JSON.stringify(element.path)}`
    if (['footnote', 'endnote', 'comment'].includes(name)) noteTargets.set(name + ':' + officeAttr(element, 'id'), key)
    if (isReference) noteLinks.push({ key, target: name.replace('Reference', '') + ':' + officeAttr(element, 'id') })
    const headingStyle =
      name === 'p'
        ? properties(element, 'pPr', 'pStyle')
            .map((s) => officeAttr(s, 'val'))
            .find(Boolean)
        : undefined
    const explicitOutline =
      name === 'p'
        ? properties(element, 'pPr', 'outlineLvl')
            .map((s) => officeAttr(s, 'val'))
            .find(Boolean)
        : undefined
    const headingLevel =
      explicitOutline !== undefined
        ? Number.isInteger(Number(explicitOutline)) && Number(explicitOutline) >= 0 && Number(explicitOutline) < 9
          ? Number(explicitOutline) + 1
          : undefined
        : (outline(headingStyle) ?? (headingStyle?.match(/^Heading([1-9])$/i) ? Number(headingStyle.match(/([1-9])$/)![1]) : undefined))
    const listed = name === 'p' && properties(element, 'pPr', 'numPr').length > 0
    const listId = listed
      ? properties(element, 'pPr', 'numPr', 'numId')
          .map((item) => officeAttr(item, 'val'))
          .find(Boolean)
      : undefined
    const listLevel = listed
      ? Number(
          properties(element, 'pPr', 'numPr', 'ilvl')
            .map((item) => officeAttr(item, 'val'))
            .find(Boolean) ?? 0
        ) + 1
      : undefined
    const headerRow =
      name === 'tr' &&
      properties(element, 'trPr', 'tblHeader').some((item) => !['0', 'false', 'off'].includes(officeAttr(item, 'val') ?? 'true'))
    const text = isText ? (name === 't' ? element.text : name === 'tab' ? '\t' : '\n') : null
    const keep = Boolean(kind || isText || isReference || unsupported.has(name))
    if (keep)
      nodes.push({
        key,
        parent,
        kind: kind ?? 'field',
        text,
        location: {
          kind: 'field',
          fieldPath: [path, ...element.path],
          start: 0,
          end: text === null ? 0 : [...text].length,
          precision: 'unit',
          validationStatus: 'verified'
        },
        ...(options.documentStructure
          ? {
              document: {
                role: isText
                  ? 'text_run'
                  : isReference
                    ? name.replace('Reference', '_reference')
                    : name === 'p'
                      ? headingLevel
                        ? 'section_header'
                        : listed
                          ? 'list_item'
                          : 'paragraph'
                      : name === 'tbl'
                        ? 'table'
                        : headerRow
                          ? 'table_header_row'
                          : name === 'tc'
                            ? 'table_cell'
                            : name === 'hdr'
                              ? 'header'
                              : name === 'ftr'
                                ? 'footer'
                                : name,
                ...((headingLevel ?? listLevel) && Number.isInteger(headingLevel ?? listLevel) && (headingLevel ?? listLevel)! <= 100
                  ? { level: headingLevel ?? listLevel }
                  : {}),
                ...(listId ? { listId } : {}),
                links: []
              }
            }
          : {}),
        issues: unsupported.has(name) ? [`DOCX_${name.toUpperCase()}_NOT_INTERPRETED`] : [],
        ...(unsupported.has(name) ? { unavailable: true } : {})
      })
    // Unsupported tracked/deleted/math/embedded content remains raw, never masquerades as visible text.
    if (unsupported.has(name)) return
    for (const child of element.children) visit(child, path, keep ? key : parent)
  }
  for (const root of snapshot.trees.get(part)!) visit(root, part, null)
  const refs = officeRelationships(snapshot, part)
  const availableNotes = new Map<string, Set<string>>()
  for (const type of ['footnotes', 'endnotes', 'comments']) {
    const matching = refs.filter((r) => officeAttr(r, 'Type')?.endsWith('/' + type))
    for (const rel of matching) {
      if (officeAttr(rel, 'TargetMode') === 'External') {
        nodes[0].issues.push('DOCX_EXTERNAL_' + type.toUpperCase())
        continue
      }
      const notePart = relationshipPath(part, officeAttr(rel, 'Target'))
      const roots = snapshot.trees.get(notePart)
      if (!roots) {
        nodes[0].issues.push('DOCX_MISSING_' + type.toUpperCase())
        continue
      }
      const seen = availableNotes.get(type) ?? new Set<string>()
      availableNotes.set(type, seen)
      for (const root of roots) {
        for (const note of officeDescendants(root, type === 'comments' ? 'comment' : type.slice(0, -1))) {
          const id = officeAttr(note, 'id')
          if (!id || seen.has(id)) throw new Error('DOCX_NOTE_IDENTITY_AMBIGUOUS')
          seen.add(id)
        }
        visit(root, notePart, nodes[0]?.key ?? null)
      }
    }
  }
  for (const root of snapshot.trees.get(part)!)
    for (const type of ['footnote', 'endnote', 'comment']) {
      for (const reference of officeDescendants(root, type + 'Reference')) {
        const id = officeAttr(reference, 'id')
        if (!id || !availableNotes.get(type + 's')?.has(id)) {
          const key = `${part}#${JSON.stringify(reference.path)}`
          const native = nodes.find((node) => node.key === key)!
          native.issues.push('DOCX_NOTE_REFERENCE_UNRESOLVED')
          native.unavailable = true
        }
      }
    }
  if (options.documentStructure)
    for (const reference of noteLinks) {
      const target = noteTargets.get(reference.target),
        node = nodes.find((n) => n.key === reference.key)
      if (target) node?.document?.links.push({ target, type: 'refers_to', validationState: 'verified' })
    }
  if (options.documentStructure) {
    for (const rel of relationships.filter(
      (rel) =>
        ['header', 'footer'].some((type) => officeAttr(rel, 'Type')?.endsWith('/' + type)) && officeAttr(rel, 'TargetMode') !== 'External'
    )) {
      const extraPart = relationshipPath(part, officeAttr(rel, 'Target'))
      for (const root of snapshot.trees.get(extraPart) ?? []) visit(root, extraPart, nodes[0].key)
      nodes[0].issues.push('DOCX_HEADER_FOOTER_SECTION_ASSOCIATION_UNVERIFIED')
    }
    const byKey = new Map(nodes.map((node) => [node.key, node])),
      headers = new Map<string, string[]>()
    for (const node of nodes)
      if (node.document?.role === 'table_header_row' && node.parent) {
        const items = headers.get(node.parent) ?? []
        items.push(node.key)
        headers.set(node.parent, items)
      }
    for (const node of nodes)
      if (node.kind === 'cell' && node.parent) {
        const row = byKey.get(node.parent)
        if (row?.parent && row.document?.role !== 'table_header_row')
          for (const header of headers.get(row.parent) ?? [])
            node.document?.links.push({ target: header, type: 'requires_header', validationState: 'verified' })
      }
  }
  nodes[0].issues.push('DOCX_PAGINATION_AND_VISUAL_DOMAINS_NOT_MEASURED')
  if (legacyFailure) nodes[0].issues.push('DOCX_MAMMOTH_EXTRACTION_FAILED')
  const version = (createRequire(import.meta.url)('mammoth/package.json') as { version: string }).version
  const artifact = createNativeArtifact(
    'docx',
    bytes,
    options.documentStructure
      ? { name: 'jiwei-document-structure', version: 'structure-v1' }
      : { name: 'mammoth+jiwei-ooxml', version: version + '/native-v1' },
    nodes,
    {
      parts: snapshot.parts,
      mammoth: { html: converted?.value ?? null, messages: converted?.messages ?? [], failure: legacyFailure ?? null },
      coordinates: 'OOXML part + ordered XML child path; no Word pagination'
    }
  )
  return {
    segments,
    ...nativeParseResult(artifact, options),
    ...(legacyFailure ? { legacyExtraction: { status: 'failed' as const, reasonCode: 'MAMMOTH_EXTRACTION_FAILED' as const } } : {})
  }
}
