import { z } from 'zod'
import { SourceIRSchema, type SourceIR } from '../../../shared/ragCore'
import { nativeText } from './nativeText'
import { originalTextInventory } from './documentCoverage'
import {
  readAndAdaptNativeDocument,
  createNativeArtifact,
  nativeHash,
  type NativeDocumentArtifact,
  type NativeIRContext,
  type NativeLocation,
  type NativeNode
} from './nativeDocument'

const reference = z.object({ cref: z.string().min(1).max(2000) })
const itemSchema = z
  .object({
    self_ref: z.string().min(1).max(2000),
    parent: reference.nullish(),
    children: z.array(reference).max(100000).optional(),
    label: z.string().max(80).optional(),
    text: z.string().optional(),
    orig: z.string().optional(),
    level: z.number().int().positive().max(100).optional(),
    prov: z
      .array(
        z.object({
          page_no: z.number().int().positive(),
          charspan: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
          bbox: z.object({
            l: z.number().finite(),
            t: z.number().finite(),
            r: z.number().finite(),
            b: z.number().finite(),
            coord_origin: z.enum(['TOPLEFT', 'BOTTOMLEFT'])
          })
        })
      )
      .max(10000)
      .optional(),
    captions: z.array(reference).optional(),
    footnotes: z.array(reference).optional(),
    references: z.array(reference).optional(),
    data: z
      .object({
        num_rows: z.number().int().nonnegative().max(100000),
        num_cols: z.number().int().nonnegative().max(100000),
        table_cells: z
          .array(
            z
              .object({
                text: z.string(),
                start_row_offset_idx: z.number().int().nonnegative(),
                end_row_offset_idx: z.number().int().positive(),
                start_col_offset_idx: z.number().int().nonnegative(),
                end_col_offset_idx: z.number().int().positive(),
                column_header: z.boolean().optional(),
                row_header: z.boolean().optional()
              })
              .passthrough()
          )
          .max(100000)
      })
      .passthrough()
      .optional()
  })
  .passthrough()
const docSchema = z
  .object({
    schema_name: z.literal('DoclingDocument'),
    version: z.string().max(40),
    body: itemSchema,
    furniture: itemSchema,
    groups: z.array(itemSchema),
    texts: z.array(itemSchema),
    pictures: z.array(itemSchema),
    tables: z.array(itemSchema),
    key_value_items: z.array(itemSchema).optional(),
    form_items: z.array(itemSchema).optional(),
    pages: z.record(
      z.string(),
      z
        .object({
          page_no: z.number().int().positive(),
          size: z.object({ width: z.number().positive().finite(), height: z.number().positive().finite() })
        })
        .passthrough()
    )
  })
  .passthrough()
const unknown: NativeLocation = { kind: 'source', precision: 'unknown', validationStatus: 'unverified' }
const pageSize = z.object({ width: z.number().finite().positive(), height: z.number().finite().positive() })
const nativePageFramesSchema = z
  .strictObject({
    version: z.literal(1),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    pageCount: z.number().int().nonnegative().max(100000).nullable(),
    reasonCode: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]+$/)
      .optional(),
    pages: z
      .array(
        z.discriminatedUnion('status', [
          z.strictObject({
            page: z.number().int().positive(),
            status: z.literal('captured'),
            size: pageSize,
            raster: z.strictObject({
              width: z.number().int().positive().max(4096),
              height: z.number().int().positive().max(4096),
              rgbSha256: z.string().regex(/^[a-f0-9]{64}$/)
            })
          }),
          z.strictObject({
            page: z.number().int().positive(),
            status: z.literal('unavailable'),
            reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]+$/)
          })
        ])
      )
      .max(100000)
  })
  .refine((frames) =>
    frames.pageCount === null
      ? frames.pages.length === 0 && !!frames.reasonCode
      : frames.pages.length === frames.pageCount && frames.pages.every((page, index) => page.page === index + 1)
  )
const knownRoles = new Set([
  'unspecified',
  'section',
  'section_header',
  'title',
  'text',
  'paragraph',
  'list',
  'ordered_list',
  'list_item',
  'table',
  'picture',
  'caption',
  'footnote',
  'page_header',
  'page_footer',
  'code',
  'formula',
  'checkbox_selected',
  'checkbox_unselected',
  'key_value_area',
  'form_area',
  'inline',
  'chapter'
])

/** Preserve upstream bytes, not a JSON re-serialization. No authority/persistence is granted here. */
export function createDoclingArtifact(
  format: NativeDocumentArtifact['format'],
  source: Uint8Array,
  artifactBytes: Uint8Array
): NativeDocumentArtifact {
  if (!['pdf', 'docx', 'pptx', 'image', 'md', 'html'].includes(format) || artifactBytes.length > 40 * 1024 * 1024)
    throw new Error('DOCLING_ARTIFACT_LIMIT')
  const compressed = artifactBytes[0] === 0x1f && artifactBytes[1] === 0x8b
  let decoded: Uint8Array = artifactBytes
  if (compressed) {
    try {
      decoded = gunzipSync(artifactBytes, { maxOutputLength: 128 * 1024 * 1024 })
    } catch (error) {
      throw new Error(
        (error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? 'DOCLING_ARTIFACT_DECODE_LIMIT' : 'DOCLING_ARTIFACT_INVALID',
        { cause: error }
      )
    }
  }
  let doc: z.infer<typeof docSchema>,
    pages: unknown[] = [],
    inputPageFrames: z.infer<typeof nativePageFramesSchema> | undefined
  try {
    const upstream = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded))
    if (upstream.format === 'docling-native-v1' || upstream.format === 'docling-native-v2') {
      const envelope = z
        .strictObject({
          format: z.enum(['docling-native-v1', 'docling-native-v2']),
          documentJson: z.string(),
          inputPageCount: z.number().int().nonnegative(),
          pagesJson: z.array(z.string()).max(100000),
          inputPageFrames: nativePageFramesSchema.optional()
        })
        .parse(upstream)
      doc = docSchema.parse(JSON.parse(envelope.documentJson))
      pages = envelope.pagesJson.map((page) => JSON.parse(page))
      if (envelope.format === 'docling-native-v2') {
        inputPageFrames = nativePageFramesSchema.parse(envelope.inputPageFrames)
        if (
          inputPageFrames.sourceHash !== nativeHash(source) ||
          (inputPageFrames.pageCount !== null && inputPageFrames.pageCount !== envelope.inputPageCount)
        )
          throw new Error('DOCLING_NATIVE_FRAME_IDENTITY_MISMATCH')
      } else if (envelope.inputPageFrames) throw new Error('DOCLING_NATIVE_FRAME_VERSION_MISMATCH')
      if (
        ['pdf', 'image'].includes(format) &&
        (envelope.inputPageCount !== pages.length || Object.keys(doc.pages).length !== envelope.inputPageCount)
      )
        throw new Error('DOCLING_PAGE_INVENTORY_MISMATCH')
    } else doc = docSchema.parse(upstream)
  } catch {
    throw new Error('DOCLING_ARTIFACT_INVALID')
  }
  const relationBasis = ['pdf', 'image'].includes(format) ? ('model' as const) : ('parser' as const)
  const items = [
    doc.body,
    doc.furniture,
    ...doc.groups,
    ...doc.texts,
    ...doc.pictures,
    ...doc.tables,
    ...(doc.key_value_items ?? []),
    ...(doc.form_items ?? [])
  ]
  if (items.length > 100000) throw new Error('DOCLING_NODE_LIMIT')
  const byKey = new Map(items.map((item) => [item.self_ref, item]))
  if (byKey.size !== items.length) throw new Error('DOCLING_GRAPH_INVALID')
  for (const item of items) {
    if (item.parent && !byKey.has(item.parent.cref)) throw new Error('DOCLING_GRAPH_INVALID')
    const children = item.children ?? []
    if (new Set(children.map((c) => c.cref)).size !== children.length) throw new Error('DOCLING_GRAPH_INVALID')
    for (const child of children)
      if (!byKey.has(child.cref) || byKey.get(child.cref)!.parent?.cref !== item.self_ref) throw new Error('DOCLING_GRAPH_INVALID')
    for (const target of [...(item.captions ?? []), ...(item.footnotes ?? []), ...(item.references ?? [])])
      if (!byKey.has(target.cref) || target.cref === item.self_ref) throw new Error('DOCLING_GRAPH_INVALID')
  }
  const nodes: NativeNode[] = [
    {
      key: 'document',
      parent: null,
      kind: 'document',
      text: null,
      location: unknown,
      issues: [],
      document: { role: 'document', links: [] }
    }
  ]
  const seen = new Set<string>(),
    active = new Set<string>()
  const verifiedPage = (number: number): NativeLocation | null => {
    if (!['pdf', 'image'].includes(format)) return null
    const frame = inputPageFrames?.pages[number - 1],
      page = doc.pages[String(number)]
    return frame?.status === 'captured' &&
      frame.page === number &&
      page?.page_no === number &&
      Math.abs(page.size.width - frame.size.width) <= 0.01 &&
      Math.abs(page.size.height - frame.size.height) <= 0.01
      ? { kind: 'page', page: number, precision: 'unit', validationStatus: 'verified' }
      : null
  }
  const locations = (item: z.infer<typeof itemSchema>): NativeLocation[] => {
    const text = item.orig ?? item.text
    let codePoints: number | undefined
    return [
      ...(item.prov ?? []).map((prov): NativeLocation => {
        const page = doc.pages[String(prov.page_no)],
          b = prov.bbox
        if (
          !page ||
          page.page_no !== prov.page_no ||
          prov.charspan[0] > prov.charspan[1] ||
          (text !== undefined && prov.charspan[1] > (codePoints ??= [...text].length))
        )
          throw new Error('DOCLING_PROVENANCE_INVALID')
        const y = b.coord_origin === 'BOTTOMLEFT' ? page.size.height - b.t : b.t,
          height = b.coord_origin === 'BOTTOMLEFT' ? b.t - b.b : b.b - b.t
        if (b.l < 0 || y < 0 || b.r < b.l || height < 0 || b.r > page.size.width + 0.01 || y + height > page.size.height + 0.01)
          return { kind: 'page', page: prov.page_no, precision: 'unknown', validationStatus: 'unverified' }
        return {
          kind: 'page',
          page: prov.page_no,
          rects: [{ x: b.l, y, width: b.r - b.l, height, coordinateSystem: 'original' }],
          precision: 'unit',
          validationStatus: 'unverified'
        }
      }),
      ...[...new Set((item.prov ?? []).map((prov) => prov.page_no))].flatMap((number) => {
        const page = verifiedPage(number)
        return page ? [page] : []
      })
    ]
  }
  const visit = (key: string, parent: string, orphan = false, depth = 0): void => {
    if (depth > 128 || active.has(key) || seen.has(key)) throw new Error('DOCLING_GRAPH_INVALID')
    active.add(key)
    seen.add(key)
    const item = byKey.get(key)!,
      role = item.label ?? 'unspecified',
      locs = locations(item)
    const structural = key === doc.body.self_ref || key === doc.furniture.self_ref || (item.children?.length ?? 0) > 0 || role === 'table'
    const issues = [
      ...(role === 'picture'
        ? ['DOCUMENT_PICTURE_CONTENT_UNAVAILABLE']
        : role === 'formula'
          ? ['DOCUMENT_FORMULA_SEMANTICS_UNVERIFIED']
          : []),
      ...(orphan ? ['DOCLING_UNLINKED_ITEM'] : []),
      ...(!knownRoles.has(role) ? ['DOCLING_LABEL_UNKNOWN'] : []),
      ...(!locs.length && !structural ? ['DOCLING_POSITION_UNKNOWN'] : [])
    ]
    const node: NativeNode = {
      key,
      parent,
      ...(role === 'picture' ? { unavailable: true } : {}),
      kind: role === 'table' ? 'table' : role === 'picture' ? 'image' : structural ? 'section' : role === 'code' ? 'code' : 'paragraph',
      text: structural ? null : (item.orig ?? item.text ?? null),
      location: locs[0] ?? unknown,
      ...(locs.length ? { locations: locs } : {}),
      issues,
      document: {
        role,
        ...(item.level ? { level: item.level } : {}),
        links: [
          ...(item.captions ?? []).map((r) => ({
            target: r.cref,
            type: 'requires_context' as const,
            validationState: 'suggested' as const,
            basis: relationBasis
          })),
          ...(item.footnotes ?? []).map((r) => ({
            target: r.cref,
            type: 'requires_context' as const,
            validationState: 'suggested' as const,
            basis: relationBasis
          })),
          ...(item.references ?? []).map((r) => ({
            target: r.cref,
            type: 'refers_to' as const,
            validationState: 'suggested' as const,
            basis: relationBasis
          }))
        ]
      }
    }
    nodes.push(node)
    if (structural && item.text !== undefined)
      nodes.push({
        key: key + '/text',
        parent: key,
        kind: 'paragraph',
        text: item.orig ?? item.text,
        location: locs[0] ?? unknown,
        ...(locs.length ? { locations: locs } : {}),
        issues: [],
        document: { role: 'text', links: [] }
      })
    if (item.data) {
      const cells = item.data.table_cells
      const headers = cells.map((cell, i) => ({ cell, i })).filter(({ cell }) => cell.column_header || cell.row_header),
        tableLocations =
          new Set((item.prov ?? []).map((prov) => prov.page_no)).size === 1 && locs.some((loc) => loc.validationStatus === 'verified')
            ? [locs[0], ...locs.filter((loc) => loc.validationStatus === 'verified')]
            : null
      cells.forEach((cell, i) => {
        if (
          cell.start_row_offset_idx >= cell.end_row_offset_idx ||
          cell.end_row_offset_idx > item.data!.num_rows ||
          cell.start_col_offset_idx >= cell.end_col_offset_idx ||
          cell.end_col_offset_idx > item.data!.num_cols
        )
          throw new Error('DOCLING_TABLE_INVALID')
        nodes.push({
          key: key + '/cell/' + i,
          parent: key,
          kind: 'cell',
          text: cell.text,
          location: locs[0] ?? unknown,
          // A single-page table gives a page association, never cell geometry.
          // A table spanning several pages cannot assign each cell to one page.
          ...(tableLocations ? { locations: [...tableLocations] } : {}),
          issues: ['DOCLING_CELL_POSITION_IS_TABLE_REGION'],
          document: {
            role: 'table_cell',
            links: headers
              .filter(
                (h) =>
                  h.i !== i &&
                  ((h.cell.column_header &&
                    h.cell.start_col_offset_idx < cell.end_col_offset_idx &&
                    h.cell.end_col_offset_idx > cell.start_col_offset_idx) ||
                    (h.cell.row_header &&
                      h.cell.start_row_offset_idx < cell.end_row_offset_idx &&
                      h.cell.end_row_offset_idx > cell.start_row_offset_idx))
              )
              .map((h) => ({ target: key + '/cell/' + h.i, type: 'requires_header', validationState: 'suggested', basis: relationBasis }))
          }
        })
      })
    }
    for (const child of item.children ?? []) visit(child.cref, key, orphan, depth + 1)
    active.delete(key)
  }
  visit(doc.body.self_ref, 'document')
  visit(doc.furniture.self_ref, 'document')
  for (const item of items) if (!seen.has(item.self_ref)) visit(item.self_ref, 'document', true)
  const nodeMap = new Map(nodes.map((node) => [node.key, node]))
  for (const item of items)
    for (const reference of [...(item.captions ?? []), ...(item.footnotes ?? [])])
      nodeMap
        .get(reference.cref)
        ?.document?.links.push({ target: item.self_ref, type: 'annotates', validationState: 'suggested', basis: relationBasis })
  for (const node of nodes) if (node.document) node.document.basis = relationBasis
  const textCell = z
    .object({
      index: z.number().int().nonnegative(),
      text: z.string(),
      orig: z.string().optional(),
      rect: z.object({
        r_x0: z.number().finite(),
        r_y0: z.number().finite(),
        r_x1: z.number().finite(),
        r_y1: z.number().finite(),
        r_x2: z.number().finite(),
        r_y2: z.number().finite(),
        r_x3: z.number().finite(),
        r_y3: z.number().finite(),
        coord_origin: z.enum(['TOPLEFT', 'BOTTOMLEFT'])
      })
    })
    .passthrough()
  const normalize = (text: string) => text.replace(/\s+/g, ''),
    pageTextNodes = new Map<number, Map<string, NativeNode[]>>()
  const indexPageText = (node: NativeNode, normalized?: string): void => {
    if (node.text === null) return
    const pageNumbers = new Set<number>()
    for (const loc of node.locations ?? [node.location]) if (loc.kind === 'page') pageNumbers.add(loc.page)
    if (!pageNumbers.size) return
    const text = normalized ?? normalize(node.text)
    for (const page of pageNumbers) {
      const byText = pageTextNodes.get(page) ?? new Map<string, NativeNode[]>(),
        bucket = byText.get(text) ?? []
      bucket.push(node)
      byText.set(text, bucket)
      pageTextNodes.set(page, byText)
    }
  }
  let pageTextIndexed = false
  for (const value of pages) {
    const page = z
      .object({
        page_no: z.number().int().positive(),
        size: z.object({ width: z.number().finite().positive(), height: z.number().finite().positive() }).nullable(),
        parsed_page: z
          .object({ textline_cells: z.array(textCell).max(100000) })
          .passthrough()
          .nullable()
      })
      .passthrough()
      .parse(value)
    if (!page.size) continue
    const key = 'page/' + page.page_no
    const pageLocation: NativeLocation = { kind: 'page', page: page.page_no, precision: 'unit', validationStatus: 'unverified' }
    nodes.push({
      key,
      parent: 'document',
      kind: 'section',
      text: null,
      location: verifiedPage(page.page_no) ?? pageLocation,
      issues: ['PAGE_VISUAL_COVERAGE_UNVERIFIED'],
      document: { role: 'page_inventory', links: [] }
    })
    for (const cell of page.parsed_page?.textline_cells ?? []) {
      const text = cell.orig ?? cell.text
      if (!text.trim()) continue
      if (!pageTextIndexed) {
        // Index existing occurrences once, only when a native text query needs
        // them. Several locations on one page still represent one candidate.
        for (const node of nodes) indexPageText(node)
        pageTextIndexed = true
      }
      const r = cell.rect,
        xs = [r.r_x0, r.r_x1, r.r_x2, r.r_x3],
        ys = [r.r_y0, r.r_y1, r.r_y2, r.r_y3],
        x = Math.min(...xs),
        y = r.coord_origin === 'BOTTOMLEFT' ? page.size.height - Math.max(...ys) : Math.min(...ys),
        width = Math.max(...xs) - x,
        height = Math.max(...ys) - Math.min(...ys)
      // Every page-native occurrence survives independently. Equal text inside a
      // broad table box is not proof that this particular occurrence is represented.
      const normalizedText = normalize(text),
        matches = (pageTextNodes.get(page.page_no)?.get(normalizedText) ?? []).filter((node) =>
          (node.locations ?? [node.location]).some(
            (loc) =>
              loc.kind === 'page' &&
              loc.page === page.page_no &&
              loc.rects?.some(
                (box) =>
                  Math.abs(box.x - x) < 2 && Math.abs(box.y - y) < 2 && Math.abs(box.width - width) < 2 && Math.abs(box.height - height) < 2
              )
          )
        )
      const valid = x >= 0 && y >= 0 && x + width <= page.size.width + 0.01 && y + height <= page.size.height + 0.01
      const evidence: NativeNode = {
        key: key + '/cell/' + cell.index,
        parent: key,
        kind: 'paragraph',
        text,
        location: valid
          ? { ...pageLocation, rects: [{ x, y, width, height, coordinateSystem: 'original' }] }
          : { ...pageLocation, precision: 'unknown' },
        ...(verifiedPage(page.page_no) &&
        doc.pages[String(page.page_no)] &&
        Math.abs(doc.pages[String(page.page_no)].size.width - page.size.width) <= 0.01 &&
        Math.abs(doc.pages[String(page.page_no)].size.height - page.size.height) <= 0.01
          ? {
              locations: [
                valid
                  ? { ...pageLocation, rects: [{ x, y, width, height, coordinateSystem: 'original' as const }] }
                  : { ...pageLocation, precision: 'unknown' as const },
                verifiedPage(page.page_no)!
              ]
            }
          : {}),
        issues: ['DOCLING_PAGE_TEXT_OCCURRENCE_MAPPING_UNVERIFIED', 'DOCLING_READING_ORDER_UNVERIFIED'],
        document: {
          role: 'native_text_evidence',
          basis: 'parser',
          links: matches.length === 1 ? [{ target: matches[0].key, type: 'refers_to', basis: 'parser', validationState: 'suggested' }] : []
        }
      }
      nodes.push(evidence)
      // Earlier page-native occurrences participate in later uniqueness
      // decisions exactly as they did in the growing full-node traversal.
      indexPageText(evidence, normalizedText)
    }
  }
  return createNativeArtifact(
    format,
    source,
    { name: 'docling', version: inputPageFrames ? '2.142.1/protocol-v2' : '2.142.1/protocol-v1' },
    nodes,
    {
      artifactBytes: Buffer.from(artifactBytes),
      artifactHash: nativeHash(artifactBytes),
      ...(inputPageFrames ? { inputPageFrames } : {}),
      ...(compressed
        ? { artifactSerialization: 'gzip-json-v1', expandedArtifactHash: nativeHash(decoded), expandedArtifactBytes: decoded.length }
        : {}),
      inventory: { items: items.length, pages: Object.keys(doc.pages).length },
      coverage: 'upstream-graph-not-independent-source-inventory'
    }
  )
}
export function documentSourceIR(artifact: NativeDocumentArtifact, context: NativeIRContext): SourceIR {
  const { payload, sourceIR: ir } = readAndAdaptNativeDocument(artifact, context, { documentStructure: true })
  if (payload.version !== 'native-document-v3') throw new Error('DOCUMENT_STRUCTURE_REQUIRED')
  if (payload.engine.name === 'docling' && ['pdf', 'image'].includes(payload.format)) {
    const records: SourceIR['nodes'][number]['nativeRefs'] = []
    for (const [index, node] of ir.nodes.entries()) {
      const page = node.nativeRefs.findIndex((ref) => ref.location.kind === 'page' && ref.location.validationStatus === 'verified')
      if (node.text === null || page < 0) continue
      // Two graph records can quote the same physical occurrence. Preserve
      // their separate immutable artifact identities, not a page-only address.
      // The record changes with artifact bytes and cannot identify a business
      // object across source updates; geometry and semantics remain separate.
      const ref = {
        ...node.nativeRefs[0],
        location: {
          kind: 'native' as const,
          recordId: nativeHash(Buffer.from(JSON.stringify(['docling-record-v1', artifact.hash, payload.nodes[index].key]))),
          precision: 'unit' as const,
          validationStatus: 'verified' as const,
          revisionId: context.revisionId
        }
      }
      node.nativeRefs.splice(page, 0, ref)
      ir.contentInventory.represented.spans.push(ref)
      records.push(ref)
    }
    if (records.length) ir.issues.push({ code: 'DOCLING_GRAPH_RECORD_IDENTITY_ONLY', severity: 'info', spans: records })
    const frames = z.object({ inputPageFrames: nativePageFramesSchema.optional() }).parse(payload.raw).inputPageFrames
    if (frames && frames.sourceHash !== context.snapshotHash) throw new Error('DOCLING_NATIVE_FRAME_IDENTITY_MISMATCH')
    for (const node of ir.nodes) {
      if (node.text === null) continue
      const pages = [
        ...new Set(
          node.nativeRefs.flatMap((ref) =>
            ref.location.kind === 'page' && ref.location.validationStatus === 'verified' ? [ref.location.page] : []
          )
        )
      ]
      if (pages.length !== 1) continue
      const frame = frames?.pages[pages[0] - 1]
      if (frame?.status !== 'captured') continue
      node.ocrPageFrame = {
        version: 1,
        sourceHash: frames!.sourceHash,
        page: pages[0],
        renderer: 'docling-input-page-v1',
        sourceFormat: payload.format as 'pdf' | 'image',
        size: frame.size,
        raster: frame.raster
      }
    }
  }
  if (payload.engine.name === 'jiwei-document-structure') {
    const composite = z.object({ pipeline: z.string().optional() }).parse(payload.raw).pipeline === 'ooxml-and-docling-v1',
      byId = new Map(ir.nodes.map((node) => [node.id, node])),
      notesOwners = new Map<string, Extract<NativeLocation, { kind: 'slide' }>>(),
      encoding = ['md', 'txt'].includes(payload.format)
        ? z.object({ encoding: z.object({ sourceBytes: z.instanceof(Uint8Array) }).optional() }).parse(payload.raw).encoding
        : undefined,
      source = encoding ? nativeText(encoding.sourceBytes) : null,
      offsets = [0]
    if (encoding && nativeHash(encoding.sourceBytes) !== context.snapshotHash) throw new Error('DOCUMENT_TEXT_SOURCE_MISMATCH')
    if (source) {
      let offset = 0
      for (const char of source.text) {
        offset += char.length
        offsets.push(offset)
      }
    }
    for (const [index, node] of ir.nodes.entries()) {
      const original = payload.nodes[index]
      if (original.unavailable || (composite && !original.key.startsWith('native:'))) continue
      const addLocation = (location: NativeLocation) => {
        const ref = { ...node.nativeRefs[0], location: { ...location, revisionId: context.revisionId } }
        node.nativeRefs.push(ref)
        ir.contentInventory.represented.spans.push(ref)
      }
      if (payload.format === 'pptx') {
        let owner = node.parentId ? notesOwners.get(node.parentId) : undefined
        if (node.document?.role === 'speaker_notes') {
          const roots = node.document.links.flatMap((link) => {
            const target = byId.get(link.targetId)
            if (
              link.type !== 'requires_context' ||
              link.validationState !== 'verified' ||
              target?.kind !== 'slide' ||
              target.parentId !== null
            )
              return []
            return target.nativeRefs.flatMap((ref) =>
              ref.location.kind === 'slide' &&
              ref.location.validationStatus === 'verified' &&
              ['unit', 'exact'].includes(ref.location.precision)
                ? [ref.location]
                : []
            )
          })
          owner = roots.length === 1 ? roots[0] : undefined
        }
        if (owner) {
          notesOwners.set(node.id, owner)
          // The notes relationship identifies its owning slide, never an
          // on-canvas shape or a slide-local geometry for the notes text.
          if (!node.nativeRefs.some((ref) => ref.location.kind === 'slide'))
            addLocation({ kind: 'slide', slide: owner.slide, precision: 'unit', validationStatus: 'verified' })
        }
      }
      // The real native parser graph owns this block identity. Its unknown
      // geometry remains a separate location; this is never a visual claim.
      if (!node.nativeRefs.some((ref) => ref.location.kind === 'native'))
        addLocation({
          kind: 'native',
          recordId: nativeHash(Buffer.from('document-node:' + original.key)),
          precision: 'unit',
          validationStatus: 'verified'
        })
      if (source && node.kind === 'code' && node.text !== null) {
        const location = node.nativeRefs.find(
          (ref) => ref.location.kind === 'text' && ref.location.validationStatus === 'verified'
        )?.location
        if (location?.kind !== 'text') continue
        const start = offsets[location.start],
          end = offsets[location.end]
        if (start === undefined || end === undefined || source.text.slice(start, end).replace(/\r\n?/g, '\n') !== node.text) continue
        const range = source.range(start, end)
        if (range.bytePrecision === 'exact')
          addLocation({
            kind: 'code',
            fileIdentity: context.snapshotHash,
            lineStart: range.lineStart,
            lineEnd: range.lineEnd,
            byteStart: range.byteStart!,
            byteEnd: range.byteEnd!,
            precision: 'unit',
            validationStatus: 'verified'
          })
      }
    }
    if (source) ir.contentInventory = originalTextInventory(ir, source.text, offsets)
  }
  ir.formatFamily = payload.format === 'pptx' ? 'presentation' : payload.format === 'image' ? 'image' : 'document'
  ir.capabilities.parse = { status: 'partial', reasonCode: 'DOCUMENT_STRUCTURE_EXTRACTED_SOURCE_COVERAGE_UNVERIFIED' }
  if (ir.contentInventory.unit !== 'char')
    ir.contentInventory.basis =
      'Full upstream graph retained; original visual/native inventory not independently proved; leaf sourceMaps are unnormalized concatenation, not original byte offsets'
  if (!ir.nodes.some((n) => n.text?.trim()))
    ir.issues.push({ code: 'DOCUMENT_EMPTY_OR_UNREADABLE', spans: ir.nodes[0]?.nativeRefs ?? [], severity: 'warning' })
  return SourceIRSchema.parse(ir)
}
import { gunzipSync } from 'node:zlib'
