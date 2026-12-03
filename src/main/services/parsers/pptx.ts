import {
  elements,
  readXml,
  relationshipPath,
  xmlText,
  officeSnapshot,
  officeRelationships,
  officeAttr,
  officeLocalName,
  officeDescendants,
  type OfficeElement,
  type OfficeSnapshot,
  type Xml
} from './ooxml'
import { readFile } from 'node:fs/promises'
import {
  createNativeArtifact,
  nativeParseResult,
  type NativeNode,
  type NativeLocation,
  type NativeParseOptions,
  type NativeParseResult
} from './nativeDocument'
import type { SegmentInput } from '../segments'
import { normalizeExtracted } from '../../lib/textNormalize'

function shapes(root: unknown): Xml[] {
  return elements(root).flatMap((value) => [
    ...(value.txBody ? [value] : []),
    ...Object.entries(value)
      .filter(([k]) => k !== 'txBody' && !k.startsWith('@_'))
      .flatMap(([, child]) => shapes(child))
  ])
}
const paragraphs = (shape: Xml): string =>
  elements((shape.txBody as Xml | undefined)?.p)
    .map(xmlText)
    .filter((t) => t.trim())
    .join('\n')
const placeholder = (shape: Xml): string =>
  String((((shape.nvSpPr as Xml | undefined)?.nvPr as Xml | undefined)?.ph as Xml | undefined)?.['@_type'] ?? '')

export async function parsePptx(path: string): Promise<SegmentInput[]>
export async function parsePptx(path: string, options: NativeParseOptions): Promise<{ segments: SegmentInput[] } & NativeParseResult>
export async function parsePptx(
  path: string,
  options?: NativeParseOptions
): Promise<SegmentInput[] | ({ segments: SegmentInput[] } & NativeParseResult)> {
  const bytes = await readFile(path),
    snapshot = await officeSnapshot(bytes, Boolean(options)),
    zip = snapshot.zip
  const fallback = Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
    .sort((a, b) => Number(/slide(\d+)/.exec(a)![1]) - Number(/slide(\d+)/.exec(b)![1]))
  const order = presentationOrder(snapshot)
  const slides = order ?? fallback
  if (!slides.length) throw new Error('Invalid pptx presentation')
  const output: SegmentInput[] = []
  for (const [i, slide] of (options?.documentStructure ? [] : slides).entries()) {
    const all = shapes(await readXml(zip, slide)),
      titles = all.filter((s) => ['title', 'ctrTitle'].includes(placeholder(s))).map(paragraphs),
      body = all.filter((s) => !['title', 'ctrTitle', 'sldNum'].includes(placeholder(s))).map(paragraphs)
    const rels = elements(
      ((await readXml(zip, slide.replace('slides/', 'slides/_rels/') + '.rels')).Relationships as Xml | undefined)?.Relationship
    )
    const notes = rels.find((r) => String(r['@_Type']).endsWith('/notesSlide') && r['@_TargetMode'] !== 'External')
    const noteText = notes
      ? shapes(await readXml(zip, relationshipPath(slide, notes['@_Target'])))
          .filter((s) => !['sldImg', 'sldNum', 'dt', 'ftr', 'hdr'].includes(placeholder(s)))
          .map(paragraphs)
          .filter(Boolean)
          .join('\n')
      : ''
    const text = [
      `第 ${i + 1} 页`,
      ...titles.filter(Boolean).map((t) => `## ${t}`),
      ...body.filter(Boolean),
      ...(noteText ? [`讲者备注：${noteText}`] : [])
    ].join('\n')
    output.push({
      kind: 'slide',
      heading: normalizeExtracted(titles.filter(Boolean).join(' › ')).slice(0, 120),
      text: normalizeExtracted(text),
      locator: { page: i + 1, value: `page=${i + 1}` }
    })
  }
  if (!options) return output
  const nodes = presentationNodes(snapshot, slides, order !== null, Boolean(options.documentStructure))
  if (options.documentStructure)
    for (const node of nodes) {
      node.document ??= {
        role:
          node.kind === 'slide' ? 'slide' : node.text !== null ? 'text_run' : node.location.kind === 'field' ? 'speaker_notes' : node.kind,
        links:
          node.parent && node.location.kind === 'field'
            ? [{ target: node.parent, type: 'requires_context', validationState: 'verified' }]
            : []
      }
    }
  const artifact = createNativeArtifact(
    'pptx',
    bytes,
    options.documentStructure
      ? { name: 'jiwei-document-structure', version: 'structure-v1' }
      : { name: 'jiwei-ooxml', version: 'native-v1' },
    nodes,
    {
      parts: snapshot.parts,
      slideParts: slides,
      presentationOrder: order !== null,
      coordinates: 'DrawingML EMU local coordinate frames; group/rotation transforms retained only in original XML'
    }
  )
  return { segments: output, ...nativeParseResult(artifact, options) }
}

function presentationOrder(snapshot: OfficeSnapshot): string[] | null {
  const roots = snapshot.trees.get('ppt/presentation.xml')
  if (!roots) return null
  const rels = officeRelationships(snapshot, 'ppt/presentation.xml')
  const ids = new Set<string>(),
    parts = new Set<string>()
  return roots
    .flatMap((root) => officeDescendants(root, 'sldId'))
    .map((node) => {
      // Namespaces matter: id is the presentation ID; r:id is the relationship ID.
      const id = Object.entries(node.attrs).find(([key]) => /^@_[^:]+:id$/.test(key))?.[1]
      if (!id || ids.has(id)) throw new Error('PPTX_SLIDE_IDENTITY_AMBIGUOUS')
      ids.add(id)
      const matches = rels.filter((r) => officeAttr(r, 'Id') === id)
      if (
        matches.length !== 1 ||
        officeAttr(matches[0], 'TargetMode') === 'External' ||
        !officeAttr(matches[0], 'Type')?.endsWith('/slide')
      )
        throw new Error('PPTX_SLIDE_RELATIONSHIP_INVALID')
      const path = relationshipPath('ppt/presentation.xml', officeAttr(matches[0], 'Target'))
      if (!snapshot.trees.has(path) || parts.has(path)) throw new Error('PPTX_SLIDE_PART_INVALID')
      parts.add(path)
      return path
    })
}
function presentationNodes(snapshot: OfficeSnapshot, slides: string[], ordered: boolean, structure = false): NativeNode[] {
  const nodes: NativeNode[] = []
  for (const [index, part] of slides.entries()) {
    const rootKey = part
    const base: NativeLocation = ordered
      ? { kind: 'slide', slide: index + 1, precision: 'unit', validationStatus: 'verified' }
      : { kind: 'source', precision: 'unknown', validationStatus: 'unverified' }
    nodes.push({
      key: rootKey,
      parent: null,
      kind: 'slide',
      text: null,
      location: base,
      issues: ['PPTX_VISUAL_COVERAGE_NOT_MEASURED', ...(!ordered ? ['PPTX_PRESENTATION_ORDER_UNAVAILABLE'] : [])]
    })
    const seen = new Set<string>()
    const walk = (
      node: OfficeElement,
      nativePart: string,
      parent: string,
      grouped: boolean,
      inherited: NativeLocation,
      notes: boolean
    ): void => {
      const name = officeLocalName(node)
      if (name === '#text') return
      const isShape = ['sp', 'pic', 'graphicFrame', 'grpSp', 'cxnSp'].includes(name)
      const isText = name === 't' || (notes && name === 'text')
      let location = inherited,
        nextParent = parent
      const issues: string[] = []
      if (isShape) {
        const key = `${nativePart}#${JSON.stringify(node.path)}`
        const ownProperties = node.children.find((child) => /^nv(?:Sp|Pic|GraphicFrame|GrpSp|CxnSp)Pr$/.test(officeLocalName(child)))
        const id = ownProperties ? officeDescendants(ownProperties, 'cNvPr').map((c) => officeAttr(c, 'id'))[0] : undefined
        const domain = `${nativePart}#${id}`
        if (id && seen.has(domain)) throw new Error('PPTX_SHAPE_IDENTITY_AMBIGUOUS')
        if (id) seen.add(domain)
        if (!id || id.length > 64) issues.push('PPTX_SHAPE_ID_UNAVAILABLE')
        if (notes)
          location = {
            kind: 'field',
            fieldPath: [nativePart, ...node.path],
            start: 0,
            end: 0,
            precision: 'unit',
            validationStatus: 'verified'
          }
        else if (ordered) location = { ...base, ...(id && id.length <= 64 ? { shapeId: id } : {}) } as NativeLocation
        if (!notes && ordered && id && id.length <= 64 && name !== 'grpSp') {
          const properties = node.children.find((c) => officeLocalName(c) === 'spPr')
          const xfrm = properties ? officeDescendants(properties, 'xfrm')[0] : node.children.find((c) => officeLocalName(c) === 'xfrm')
          const off = xfrm?.children.find((c) => officeLocalName(c) === 'off'),
            ext = xfrm?.children.find((c) => officeLocalName(c) === 'ext')
          const nums = [
            off && officeAttr(off, 'x'),
            off && officeAttr(off, 'y'),
            ext && officeAttr(ext, 'cx'),
            ext && officeAttr(ext, 'cy')
          ]
          const values = nums.map((n) => (n === undefined || n === '' ? NaN : Number(n)))
          const rotation = xfrm && officeAttr(xfrm, 'rot')
          if (
            !grouped &&
            values.every((n) => Number.isFinite(n) && n >= 0) &&
            (!rotation || Number(rotation) === 0) &&
            !officeAttr(xfrm!, 'flipH') &&
            !officeAttr(xfrm!, 'flipV') &&
            location.kind === 'slide'
          )
            location = {
              ...location,
              bbox: { x: values[0], y: values[1], width: values[2], height: values[3], coordinateSystem: 'original' }
            }
          else issues.push('PPTX_SHAPE_GEOMETRY_UNRELIABLE')
        }
        const unavailable = ['pic', 'graphicFrame'].includes(name)
        if (unavailable) issues.push(name === 'pic' ? 'PPTX_PICTURE_NOT_INTERPRETED' : 'PPTX_GRAPHIC_DATA_NOT_INTERPRETED')
        nodes.push({
          key,
          parent,
          kind: name === 'pic' ? 'image' : 'shape',
          text: null,
          location,
          issues,
          ...(unavailable ? { unavailable: true } : {})
        })
        nextParent = key
        if (structure) {
          const type = ownProperties
            ? officeDescendants(ownProperties, 'ph')
                .map((item) => officeAttr(item, 'type'))
                .find(Boolean)
            : undefined
          nodes.at(-1)!.document = {
            role: notes ? 'speaker_notes' : ['title', 'ctrTitle'].includes(type ?? '') ? 'title' : name === 'pic' ? 'picture' : 'shape',
            links: notes ? [{ target: rootKey, type: 'requires_context', validationState: 'verified' }] : []
          }
        }
      } else if (structure && ['tbl', 'tr', 'tc', 'p'].includes(name)) {
        const key = `${nativePart}#${JSON.stringify(node.path)}`
        nodes.push({
          key,
          parent,
          kind: name === 'tbl' ? 'table' : name === 'tr' ? 'row' : name === 'tc' ? 'cell' : 'paragraph',
          text: null,
          location,
          issues: [],
          document: { role: name === 'tbl' ? 'table' : name === 'tc' ? 'table_cell' : name === 'p' ? 'paragraph' : 'row', links: [] }
        })
        nextParent = key
      } else if (isText) {
        const key = `${nativePart}#${JSON.stringify(node.path)}`
        if (notes)
          location = {
            kind: 'field',
            fieldPath: [nativePart, ...node.path],
            start: 0,
            end: [...node.text].length,
            precision: 'unit',
            validationStatus: 'verified'
          }
        nodes.push({ key, parent, kind: 'field', text: node.text, location, issues: [] })
        return
      }
      for (const child of node.children) walk(child, nativePart, nextParent, grouped || name === 'grpSp', location, notes)
    }
    for (const root of snapshot.trees.get(part) ?? []) walk(root, part, rootKey, false, base, false)
    for (const rel of officeRelationships(snapshot, part)) {
      const type = officeAttr(rel, 'Type')?.split('/').at(-1)
      if (!['notesSlide', 'comments'].includes(type ?? '')) continue
      if (officeAttr(rel, 'TargetMode') === 'External') {
        nodes.find((n) => n.key === rootKey)!.issues.push('PPTX_EXTERNAL_NOTES_OR_COMMENTS')
        continue
      }
      const target = relationshipPath(part, officeAttr(rel, 'Target'))
      const roots = snapshot.trees.get(target)
      if (!roots) {
        nodes.find((n) => n.key === rootKey)!.issues.push('PPTX_MISSING_NOTES_OR_COMMENTS')
        continue
      }
      if (type === 'comments') nodes.find((n) => n.key === rootKey)!.issues.push('PPTX_COMMENT_ASSOCIATION_NOT_INTERPRETED')
      for (const root of roots) walk(root, target, rootKey, false, base, true)
    }
  }
  return nodes
}
