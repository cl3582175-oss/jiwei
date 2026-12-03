import { z } from 'zod'
import { ID_TYPES } from '../../../shared/docSchema'
import { EMBED_KINDS, embedText } from '../../../shared/embeds'
import type { DocNode } from '../../../shared/types'
import { SourceSelectorSchema } from '../../../shared/sourceTarget'
import { readRecognitionInputFrame } from '../../../shared/recognitionFrame'
import { SourceIRSchema } from '../../../shared/ragCore'
import { decodeNoteState } from '../../lib/noteStateCodec'
import { imageAssetId } from '../../lib/noteImageText'
import {
  createNativeArtifact,
  createNativeSnapshotArtifact,
  NativeIRContextSchema,
  nativeAnnotationKey,
  nativeHash,
  readNativeArtifact,
  type NativeDocumentArtifact,
  type NativeIRContext,
  type NativeLocation,
  type NativeNode
} from './nativeDocument'
import { nativeSemanticUnits, type NativeSemanticStructure } from './nativeSemantic'

const annotationSchema = z.strictObject({
  id: z.string().min(1).max(2000),
  targetType: z.enum(['note', 'source']),
  targetId: z.string().min(1).max(2000),
  selector: z.unknown(),
  motivation: z.enum(['highlighting', 'commenting', 'questioning', 'bookmarking', 'drawing']),
  body: z.string().nullable(),
  color: z.string().nullable().optional(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite()
})
const supplementsSchema = z.strictObject({
  annotations: z.array(annotationSchema).max(100000).default([]),
  recognizedTexts: z
    .array(
      z.strictObject({
        assetId: z.string().regex(/^[a-f0-9]{64}$/),
        text: z.string(),
        engine: z.string().optional(),
        updatedAt: z.number().finite().optional()
      })
    )
    .max(100000)
    .default([])
})

/** Exact original Yjs bytes plus separately supplied source-bound observations; never a process or DB grant. */
export function createNativeNoteArtifact(noteId: string, state: Uint8Array, input: unknown = {}) {
  z.string().min(1).max(2000).parse(noteId)
  if (state.length > 64 * 1024 * 1024) throw new Error('NATIVE_NOTE_RESOURCE_LIMIT')
  const { doc, embeds } = decodeNoteState(state),
    supplements = supplementsSchema.parse(input)
  const counts = new Map<string, number>(),
    assets = new Set<string>()
  let visited = 0
  const pending = [{ node: doc as DocNode, depth: 0 }]
  while (pending.length) {
    const { node, depth } = pending.pop()!
    if (++visited > 100000 || depth > 128) throw new Error('NATIVE_NOTE_RESOURCE_LIMIT')
    const id = node.attrs?.id
    if (typeof id === 'string' && id) counts.set(id, (counts.get(id) ?? 0) + 1)
    const asset = imageAssetId(node)
    if (asset) assets.add(asset)
    for (const child of node.content ?? []) pending.push({ node: child, depth: depth + 1 })
  }
  if (
    supplements.annotations.some((item) => item.targetType !== 'note' || item.targetId !== noteId) ||
    supplements.recognizedTexts.some((item) => !assets.has(item.assetId))
  )
    throw new Error('NATIVE_SUPPLEMENT_OUTSIDE_SOURCE')
  for (const rows of [supplements.annotations, supplements.recognizedTexts]) {
    const ids = rows.map((row) => ('id' in row ? row.id : row.assetId))
    if (new Set(ids).size !== ids.length) throw new Error('NATIVE_SUPPLEMENT_IDENTITY_AMBIGUOUS')
  }
  const nodes: NativeNode[] = [],
    structure: NativeSemanticStructure = { units: [], links: [] },
    blockKeys = new Map<string, string>(),
    imageKeys = new Map<string, string[]>()
  const nativeRoles: Record<string, NonNullable<NativeSemanticStructure['units'][number]['nativeRole']>> = {
    paragraph: 'paragraph',
    heading: 'section_header',
    listItem: 'list_item',
    taskItem: 'list_item',
    bulletList: 'list_container',
    orderedList: 'list_container',
    taskList: 'list_container',
    table: 'table',
    tableRow: 'table_row',
    tableCell: 'table_cell',
    tableHeader: 'table_header',
    codeBlock: 'code_block',
    blockquote: 'block_quote'
  }
  const append = (
    node: NativeNode,
    kind: NativeSemanticStructure['units'][number]['kind'],
    nativeRole?: NativeSemanticStructure['units'][number]['nativeRole']
  ) => {
    if (nodes.length >= 100000) throw new Error('NATIVE_NOTE_RESOURCE_LIMIT')
    nodes.push(node)
    structure.units.push({ key: node.key, kind, ...(nativeRole ? { nativeRole } : {}) })
  }
  const walk = (node: DocNode, path: string, parent: string | null, inheritedBlock?: string): void => {
    const key = 'yjs:' + path,
      id = typeof node.attrs?.id === 'string' && node.attrs.id ? node.attrs.id : undefined,
      unique = id && id.length <= 64 && counts.get(id) === 1 ? id : undefined,
      block = unique ?? inheritedBlock,
      issues: string[] = []
    if (id && id.length > 64) issues.push('YJS_STABLE_BLOCK_ID_INVALID')
    else if (id && !unique) issues.push('YJS_STABLE_BLOCK_ID_AMBIGUOUS')
    if (!id && ID_TYPES.includes(node.type ?? '')) issues.push('YJS_STABLE_BLOCK_ID_UNAVAILABLE')
    let text: string | null = node.type === 'text' ? (node.text ?? '') : node.type === 'hardBreak' ? '\n' : null
    if (node.type === 'inlineMath' || node.type === 'blockMath') text = String(node.attrs?.latex ?? '')
    if (node.type === 'embed') {
      const embedded = id ? embeds[id] : undefined
      if (embedded?.kind && Object.hasOwn(EMBED_KINDS, embedded.kind)) {
        try {
          if (EMBED_KINDS[embedded.kind].validate(embedded.data)) text = embedText(embedded.kind, embedded.data)
          else issues.push('NATIVE_EMBED_TEXT_UNAVAILABLE')
        } catch {
          issues.push('NATIVE_EMBED_TEXT_UNAVAILABLE')
        }
      } else issues.push('NATIVE_EMBED_TEXT_UNAVAILABLE')
    }
    const asset = imageAssetId(node)
    if (node.type === 'image') {
      issues.push('NATIVE_IMAGE_CONTENT_REQUIRES_SEPARATE_EVIDENCE')
      if (asset) {
        const rows = imageKeys.get(asset) ?? []
        rows.push(key)
        imageKeys.set(asset, rows)
      }
    }
    append(
      {
        key,
        parent,
        kind:
          node.type === 'image'
            ? 'image'
            : node.type === 'table'
              ? 'table'
              : node.type === 'tableRow'
                ? 'row'
                : ['tableCell', 'tableHeader'].includes(node.type ?? '')
                  ? 'cell'
                  : node.type === 'codeBlock'
                    ? 'code'
                    : node.type === 'paragraph'
                      ? 'paragraph'
                      : 'native',
        text,
        view: 'original',
        issues,
        location: {
          kind: 'native',
          recordId: nativeHash(Buffer.from(key)),
          ...(block ? { blockId: block } : {}),
          precision: 'unit',
          validationStatus: id && !unique ? 'unverified' : 'verified'
        },
        ...(node.type === 'image' || issues.includes('NATIVE_EMBED_TEXT_UNAVAILABLE') ? { unavailable: true } : {})
      },
      ['cornellRow', 'tableRow'].includes(node.type ?? '')
        ? 'record'
        : node.type === 'table'
          ? 'table_region'
          : ['tableCell', 'tableHeader'].includes(node.type ?? '')
            ? 'field'
            : node.type === 'codeBlock'
              ? 'code_symbol'
              : ['paragraph', 'cornellCue'].includes(node.type ?? '')
                ? 'paragraph'
                : text === null
                  ? 'section'
                  : 'native_block',
      Object.hasOwn(nativeRoles, node.type ?? '') ? nativeRoles[node.type!] : undefined
    )
    if (unique) blockKeys.set(unique, key)
    const descendantsStart = nodes.length
    for (const [index, child] of (node.content ?? []).entries()) walk(child, path + '.' + index, key, block)
    if (node.type === 'cornellRow') {
      const cues = (node.content ?? []).flatMap((child, index) => (child.type === 'cornellCue' ? [index] : [])),
        bodies = (node.content ?? []).filter((child) => child.type === 'cornellBody')
      if (cues.length !== 1 || bodies.length !== 1) issues.push('CORNELL_CUE_MAPPING_UNRESOLVED')
      else {
        const cueKey = `yjs:${path}.${cues[0]}`
        // Empty cue columns carry no required textual context. Do not invent
        // a heading or make the complete body vector-unavailable for that.
        if (nodes.slice(descendantsStart).some((node) => node.key.startsWith(cueKey + '.') && node.text !== null && node.text !== ''))
          structure.links.push({ from: key, to: cueKey, type: 'requires_context', basis: 'parser', validationState: 'verified' })
      }
    }
  }
  walk(doc as DocNode, '0', null)
  for (const item of supplements.annotations) {
    const key = nativeAnnotationKey(item.id),
      selector = SourceSelectorSchema.safeParse(item.selector),
      target = selector.success && selector.data.ownerId ? blockKeys.get(selector.data.ownerId) : undefined
    append(
      {
        key,
        parent: 'yjs:0',
        kind: 'native',
        text: item.body,
        view: 'auxiliary',
        location: { kind: 'native', recordId: nativeHash(Buffer.from(key)), precision: 'unit', validationStatus: 'verified' },
        issues: target ? [] : ['ANNOTATION_ANCHOR_UNRESOLVED']
      },
      'native_block'
    )
    if (target) structure.links.push({ from: key, to: target, type: 'annotates', basis: 'parser', validationState: 'verified' })
  }
  for (const item of supplements.recognizedTexts) {
    const key = 'image-text:' + item.assetId
    append(
      {
        key,
        parent: 'yjs:0',
        kind: 'native',
        text: item.text,
        view: 'machine',
        location: { kind: 'native', recordId: nativeHash(Buffer.from(key)), precision: 'unit', validationStatus: 'unverified' },
        issues: ['IMAGE_TEXT_ALIGNMENT_AND_PROVENANCE_UNVERIFIED']
      },
      'native_block'
    )
    for (const image of imageKeys.get(item.assetId) ?? [])
      structure.links.push({ from: key, to: image, type: 'derived_from', basis: 'parser', validationState: 'verified' })
  }
  return createNativeArtifact('native', state, { name: 'jiwei-native-input', version: 'native-v2' }, nodes, {
    kind: 'note',
    noteId,
    state,
    doc,
    embeds,
    supplements,
    structure,
    basis: 'Actual Yjs tree occurrences and separately captured supplements; no synthetic stable IDs or shared fact ownership'
  })
}

const recognitionPageSchema = z.strictObject({
  sourceId: z.string().min(1).max(64).optional(),
  page: z.number().int().positive(),
  need: z.enum(['scan', 'table', 'figure']),
  status: z.enum(['pending', 'done', 'failed', 'skipped']),
  engine: z.string().nullable(),
  text: z.string().nullable(),
  blocks: z.string().nullable(),
  inputFrame: z.string().nullish(),
  error: z.string().nullable().optional(),
  updatedAt: z.number().finite()
})
const groundBlockSchema = z
  .strictObject({
    label: z.string().max(80),
    text: z.string(),
    box: z.tuple([z.number().min(0).max(1000), z.number().min(0).max(1000), z.number().min(0).max(1000), z.number().min(0).max(1000)])
  })
  .refine((value) => value.box[0] <= value.box[2] && value.box[1] <= value.box[3])

/** Preserve the existing recognition owner's rows, before legacy text merge/windowing. No OCR invocation or persistence grant. */
export function createRecognitionArtifact(sourceId: string, source: Uint8Array, input: unknown) {
  return createRecognitionSnapshotArtifact(sourceId, nativeHash(source), input)
}
/** Digest comes from the actual opened-source owner; data binding is not a process grant. */
export function createRecognitionSnapshotArtifact(sourceId: string, snapshotHash: string, input: unknown) {
  z.string().min(1).max(64).parse(sourceId)
  const observed = z
    .strictObject({ pages: z.array(recognitionPageSchema).max(90000), annotations: z.array(annotationSchema).max(100000).default([]) })
    .parse(input)
  if (
    observed.pages.some((row) => row.sourceId !== undefined && row.sourceId !== sourceId) ||
    observed.annotations.some((item) => item.targetType !== 'source' || item.targetId !== sourceId)
  )
    throw new Error('NATIVE_SUPPLEMENT_OUTSIDE_SOURCE')
  const identities = observed.pages.map((row) => `${row.page}:${row.need}`)
  if (
    new Set(identities).size !== identities.length ||
    new Set(observed.annotations.map((item) => item.id)).size !== observed.annotations.length
  )
    throw new Error('NATIVE_NODE_IDENTITY_AMBIGUOUS')
  const nodes: NativeNode[] = [],
    structure: NativeSemanticStructure = { units: [], links: [] },
    pageKeys = new Map<number, string[]>()
  const append = (node: NativeNode, kind: NativeSemanticStructure['units'][number]['kind']) => {
    if (nodes.length >= 100000) throw new Error('NATIVE_OCR_RESOURCE_LIMIT')
    nodes.push(node)
    structure.units.push({ key: node.key, kind })
  }
  append(
    {
      key: 'ocr',
      parent: null,
      kind: 'native',
      text: null,
      view: 'machine',
      location: { kind: 'source', precision: 'source', validationStatus: 'verified' },
      issues: ['OCR_SOURCE_COVERAGE_UNMEASURED']
    },
    'section'
  )
  for (const row of observed.pages) {
    const key = `page:${row.page}:${row.need}`,
      observationIdentity = nativeHash(Buffer.from(JSON.stringify({ sourceId, row }))),
      issues: string[] = []
    const pageLocation: NativeLocation = { kind: 'page', page: row.page, precision: 'unit', validationStatus: 'unverified' }
    const inputFrame = row.status === 'done' ? readRecognitionInputFrame(row.inputFrame, snapshotHash, row.page) : null,
      verifiedPage: NativeLocation | null = inputFrame
        ? { kind: 'page', page: row.page, precision: 'unit', validationStatus: 'verified' }
        : null
    if (!inputFrame) issues.push('OCR_INPUT_PAGE_FRAME_UNVERIFIED')
    const recordLocation = (part: string): NativeLocation => ({
      kind: 'native',
      recordId: nativeHash(Buffer.from(observationIdentity + ':' + part)),
      precision: 'unit',
      validationStatus: 'verified'
    })
    if (row.status !== 'done') issues.push('OCR_PAGE_' + row.status.toUpperCase())
    const view = row.need === 'figure' ? 'auxiliary' : 'machine'
    if (row.need === 'figure') issues.push('MODEL_FIGURE_DESCRIPTION_UNVERIFIED')
    let blocks: z.infer<typeof groundBlockSchema>[] = []
    if (row.blocks !== null) {
      try {
        const result = z.array(groundBlockSchema).max(90000).safeParse(JSON.parse(row.blocks))
        if (result.success) blocks = result.data
        else issues.push('OCR_GROUNDING_INVALID')
      } catch {
        issues.push('OCR_GROUNDING_INVALID')
      }
    }
    if (row.status === 'done' && !row.text && !blocks.length) issues.push('OCR_TEXT_UNAVAILABLE')
    const group = pageKeys.get(row.page) ?? []
    group.push(key)
    pageKeys.set(row.page, group)
    append(
      {
        key,
        parent: 'ocr',
        kind: 'native',
        text: null,
        view,
        issues,
        location: verifiedPage ?? pageLocation,
        unavailable: ['failed', 'skipped'].includes(row.status) || issues.includes('OCR_TEXT_UNAVAILABLE')
      },
      'section'
    )
    if (row.text !== null)
      append(
        {
          key: key + ':text',
          parent: key,
          kind: row.need === 'table' ? 'table' : 'paragraph',
          text: row.text,
          view,
          location: pageLocation,
          // This identifies the captured cache record, not a verified pixel or
          // page position. Changed engine/cache data receives another identity.
          locations: [pageLocation, recordLocation('text'), ...(verifiedPage ? [verifiedPage] : [])],
          issues: ['OCR_CACHED_TEXT_IS_DERIVED_EVIDENCE', ...(row.need === 'figure' ? ['MODEL_FIGURE_DESCRIPTION_UNVERIFIED'] : [])]
        },
        row.need === 'table' ? 'table_region' : 'paragraph'
      )
    for (const [index, block] of blocks.entries()) {
      const [left, top, right, bottom] = block.box,
        inferred = row.need === 'figure' || /^(?:figure|picture|image|chart)$/i.test(block.label)
      const location: NativeLocation = {
        ...pageLocation,
        rects: [
          {
            x: left / 1000,
            y: top / 1000,
            width: Math.min(1 - left / 1000, (right - left) / 1000),
            height: Math.min(1 - top / 1000, (bottom - top) / 1000),
            coordinateSystem: 'normalized'
          }
        ]
      }
      append(
        {
          key: key + ':ground:' + index,
          parent: key,
          kind: block.label === 'table' ? 'table' : 'paragraph',
          text: block.text,
          view: inferred ? 'auxiliary' : 'machine',
          location,
          locations: [location, recordLocation('ground:' + index), ...(verifiedPage ? [verifiedPage] : [])],
          issues: ['MODEL_GROUNDING_UNVERIFIED', ...(inferred ? ['MODEL_FIGURE_DESCRIPTION_UNVERIFIED'] : [])]
        },
        block.label === 'table' ? 'table_region' : 'paragraph'
      )
    }
  }
  for (const item of observed.annotations) {
    const key = nativeAnnotationKey(item.id),
      parsed = SourceSelectorSchema.safeParse(item.selector),
      targets = parsed.success && parsed.data.page ? (pageKeys.get(parsed.data.page) ?? []) : []
    append(
      {
        key,
        parent: 'ocr',
        kind: 'native',
        text: item.body,
        view: 'auxiliary',
        location: { kind: 'native', recordId: nativeHash(Buffer.from(key)), precision: 'unit', validationStatus: 'verified' },
        issues: targets.length === 1 ? [] : ['ANNOTATION_ANCHOR_UNRESOLVED']
      },
      'native_block'
    )
    if (targets.length === 1)
      structure.links.push({ from: key, to: targets[0], type: 'annotates', basis: 'parser', validationState: 'verified' })
  }
  return createNativeSnapshotArtifact('native', snapshotHash, { name: 'jiwei-native-input', version: 'native-v3' }, nodes, {
    kind: 'ocr',
    sourceId,
    pages: observed.pages,
    annotations: observed.annotations,
    structure,
    basis:
      'Actual recognition cache observations are derived evidence; parallel cached/ground text and model boxes are not pixel or semantic completeness assertions'
  })
}

export function buildNativeUnits(artifact: NativeDocumentArtifact, context: NativeIRContext) {
  if (artifact.format !== 'native') throw new Error('NATIVE_CONTENT_FORMAT_REQUIRED')
  const payload = readNativeArtifact(artifact),
    raw = z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('note'), noteId: z.string() }),
        z.object({ kind: z.literal('ocr'), sourceId: z.string(), pages: z.array(recognitionPageSchema).max(90000).optional() })
      ])
      .parse(payload.raw)
  if (
    raw.kind === 'note'
      ? context.rootRef.entityType !== 'note' || context.rootRef.entityId !== raw.noteId
      : context.rootRef.entityType !== 'source' || context.rootRef.entityId !== raw.sourceId
  )
    throw new Error('NATIVE_SOURCE_ROOT_MISMATCH')
  const result = nativeSemanticUnits(artifact, context)
  if (raw.kind !== 'ocr') return result
  const frames = new Map(
    (raw.pages ?? [])
      .filter((row) => row.status === 'done')
      .map((row) => [`${row.page}:${row.need}`, readRecognitionInputFrame(row.inputFrame, context.snapshotHash, row.page)])
  )
  for (const [index, node] of result.sourceIR.nodes.entries()) {
    if (node.text === null) continue
    const key = /^page:(\d+):(scan|table|figure)(?::(?:text|ground:\d+))?$/.exec(payload.nodes[index].key),
      frame = key ? frames.get(`${key[1]}:${key[2]}`) : null
    if (
      frame &&
      node.nativeRefs.some(
        (ref) => ref.location.kind === 'page' && ref.location.page === frame.page && ref.location.validationStatus === 'verified'
      )
    )
      node.ocrPageFrame = frame
  }
  return { ...result, sourceIR: SourceIRSchema.parse(result.sourceIR) }
}

/** Pure utility-worker entry. The caller's content context carries no grant. */
export function parseNativeUnitInput(input: unknown) {
  const request = z
    .strictObject({
      snapshot: z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('note'),
          noteId: z.string().min(1).max(64),
          state: z.instanceof(Uint8Array).refine((value) => value.byteLength <= 64 * 1024 * 1024),
          supplements: supplementsSchema
        }),
        z.strictObject({
          kind: z.literal('recognition'),
          sourceId: z.string().min(1).max(64),
          observations: z.strictObject({
            pages: z.array(recognitionPageSchema).max(90000),
            annotations: z.array(annotationSchema).max(100000)
          })
        })
      ]),
      sourceIRContext: NativeIRContextSchema
    })
    .parse(input)
  const snapshot = request.snapshot,
    artifact =
      snapshot.kind === 'note'
        ? createNativeNoteArtifact(snapshot.noteId, snapshot.state, snapshot.supplements)
        : createRecognitionSnapshotArtifact(snapshot.sourceId, request.sourceIRContext.snapshotHash, snapshot.observations)
  return { nativeArtifact: artifact, ...buildNativeUnits(artifact, request.sourceIRContext) }
}
