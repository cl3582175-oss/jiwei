import { describe, expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { createDoclingArtifact, documentSourceIR } from '../../main/services/parsers/sourceIR'
import { deriveDocumentUnits } from '../../main/services/parsers/documentUnits'
import { createNativeArtifact, nativeHash, readNativeArtifact } from '../../main/services/parsers/nativeDocument'
import { combineOfficeDocumentArtifacts } from '../../main/services/parsers/documentPipeline'

const source = Buffer.from('%PDF-generated-source-grounded-protocol-fixture')
const context = () => ({
  rootRef: { vaultId: 'fixture', entityType: 'source' as const, entityId: 'document' },
  snapshotHash: nativeHash(source),
  parserProfileId: uuidv7(),
  revisionId: uuidv7()
})
const ref = (key: string) => ({ cref: key })
const prov = (page: number, start: number, end: number) => ({
  page_no: page,
  charspan: [start, end],
  bbox: { l: 10, t: 80, r: 90, b: 60, coord_origin: 'BOTTOMLEFT' }
})
// Engineering fixture: explicit parser graph, NOT a claim of model quality.
function document() {
  return {
    schema_name: 'DoclingDocument',
    version: '1.10.0',
    name: 'generated',
    body: { self_ref: '#/body', children: [ref('#/texts/0'), ref('#/groups/0'), ref('#/tables/0'), ref('#/texts/3')] },
    furniture: { self_ref: '#/furniture', children: [] },
    groups: [{ self_ref: '#/groups/0', parent: ref('#/body'), label: 'list', children: [ref('#/texts/1'), ref('#/texts/2')] }],
    texts: [
      { self_ref: '#/texts/0', parent: ref('#/body'), label: 'section_header', level: 1, text: 'Safety', prov: [prov(1, 0, 6)] },
      {
        self_ref: '#/texts/1',
        parent: ref('#/groups/0'),
        label: 'list_item',
        text: 'Retain the complete clause across pages.',
        prov: [prov(1, 0, 20), prov(2, 20, 39)]
      },
      { self_ref: '#/texts/2', parent: ref('#/groups/0'), label: 'list_item', text: 'Inspect the interlock.', prov: [prov(2, 0, 22)] },
      { self_ref: '#/texts/3', parent: ref('#/body'), label: 'caption', text: 'Table A. Limits', prov: [prov(2, 0, 15)] }
    ],
    tables: [
      {
        self_ref: '#/tables/0',
        parent: ref('#/body'),
        label: 'table',
        captions: [ref('#/texts/3')],
        footnotes: [],
        prov: [prov(2, 0, 0)],
        data: {
          num_rows: 2,
          num_cols: 2,
          table_cells: [
            {
              text: 'Mode',
              start_row_offset_idx: 0,
              end_row_offset_idx: 1,
              start_col_offset_idx: 0,
              end_col_offset_idx: 1,
              column_header: true
            },
            {
              text: 'Limit',
              start_row_offset_idx: 0,
              end_row_offset_idx: 1,
              start_col_offset_idx: 1,
              end_col_offset_idx: 2,
              column_header: true
            },
            {
              text: 'Safe',
              start_row_offset_idx: 1,
              end_row_offset_idx: 2,
              start_col_offset_idx: 0,
              end_col_offset_idx: 1,
              column_header: false
            },
            {
              text: '12',
              start_row_offset_idx: 1,
              end_row_offset_idx: 2,
              start_col_offset_idx: 1,
              end_col_offset_idx: 2,
              column_header: false
            }
          ]
        }
      }
    ],
    pictures: [],
    pages: { '1': { page_no: 1, size: { width: 100, height: 100 } }, '2': { page_no: 2, size: { width: 100, height: 100 } } }
  }
}
const convert = (value = document()) => {
  const raw = Buffer.from(JSON.stringify(value)),
    artifact = createDoclingArtifact('pdf', source, raw)
  return { raw, artifact, ir: documentSourceIR(artifact, context()) }
}
describe('document semantic adapter', () => {
  it('keeps unverified Docling locations separate from verified native identities in a combined Office graph', () => {
    const native = createNativeArtifact(
        'docx',
        source,
        { name: 'jiwei-document-structure', version: 'structure-v1' },
        [
          {
            key: 'root',
            parent: null,
            kind: 'document',
            text: null,
            location: { kind: 'source', precision: 'source', validationStatus: 'verified' },
            issues: [],
            document: { role: 'document', links: [] }
          },
          {
            key: 'native-text',
            parent: 'root',
            kind: 'paragraph',
            text: 'Native XML evidence',
            location: {
              kind: 'field',
              fieldPath: ['word/document.xml', 'w:p', 0],
              start: 0,
              end: 19,
              precision: 'unit',
              validationStatus: 'verified'
            },
            issues: [],
            document: { role: 'paragraph', links: [] }
          }
        ],
        {}
      ),
      upstream = createDoclingArtifact('docx', source, Buffer.from(JSON.stringify(document()))),
      combined = combineOfficeDocumentArtifacts(source, native, upstream),
      ir = documentSourceIR(combined, context())
    expect(
      ir.nodes
        .find((node) => node.text === 'Native XML evidence')!
        .nativeRefs.some((ref) => ref.location.kind === 'native' && ref.location.validationStatus === 'verified')
    ).toBe(true)
    const inferred = ir.nodes.find((node) => node.text === 'Retain the complete clause across pages.')!
    expect(inferred.nativeRefs.every((ref) => ref.location.kind === 'page' && ref.location.validationStatus === 'unverified')).toBe(true)
    expect(ir.issues.some((issue) => issue.code === 'DOCUMENT_CROSS_ENGINE_CORRESPONDENCE_UNVERIFIED')).toBe(true)
  })

  it('retains a complete lossless compressed Docling artifact with its original decoded identity', () => {
    const raw = Buffer.from(JSON.stringify(document())),
      compressed = gzipSync(raw),
      artifact = createDoclingArtifact('pdf', source, compressed),
      preserved = readNativeArtifact(artifact).raw as {
        artifactBytes: Uint8Array
        artifactHash: string
        expandedArtifactHash: string
        expandedArtifactBytes: number
      }
    expect(preserved.artifactBytes).toEqual(compressed)
    expect(preserved.artifactHash).toBe(nativeHash(compressed))
    expect(preserved.expandedArtifactHash).toBe(nativeHash(raw))
    expect(preserved.expandedArtifactBytes).toBe(raw.length)
    expect(gunzipSync(preserved.artifactBytes)).toEqual(raw)
    const ir = documentSourceIR(artifact, context())
    expect(
      ir.nodes
        .find((n) => n.text === 'Retain the complete clause across pages.')!
        .nativeRefs.map((s) => (s.location.kind === 'page' ? s.location.page : null))
    ).toEqual([1, 2])
  })
  it('bounds expansion of compressed artifacts before decoding source objects', () => {
    const bomb = gzipSync(Buffer.alloc(128 * 1024 * 1024 + 1, 65), { level: 1 })
    expect(() => createDoclingArtifact('pdf', source, bomb)).toThrow('DOCLING_ARTIFACT_DECODE_LIMIT')
  })
  it('retains the actual upstream bytes and multiple page provenance without splitting a clause', () => {
    const { raw, artifact, ir } = convert()
    expect(readNativeArtifact(artifact).raw).toMatchObject({ artifactBytes: raw, artifactHash: nativeHash(raw) })
    const clause = ir.nodes.find((n) => n.text === 'Retain the complete clause across pages.')!
    expect(clause.nativeRefs.map((s) => (s.location.kind === 'page' ? s.location.page : null))).toEqual([1, 2])
    expect(clause.nativeRefs[0].location).toMatchObject({ rects: [{ x: 10, y: 20, width: 80, height: 20 }] })
    const units = deriveDocumentUnits(ir)
    expect(units.filter((u) => u.orderedSpans.some((s) => s.unitId === clause.id))).toHaveLength(1)
    expect(units.find((u) => u.unitId === clause.id)?.orderedSpans).toHaveLength(2)
  })
  it('preserves list hierarchy, table regions and explicit caption relationships', () => {
    const { ir } = convert(),
      units = deriveDocumentUnits(ir)
    const table = units.find((u) => u.kind === 'table_region')!
    expect(table).toBeDefined()
    expect(table.relations.some((r) => r.type === 'requires_context' && r.basis === 'model' && r.validationState === 'suggested')).toBe(
      true
    )
    const list = ir.nodes.find((n) => n.document?.role === 'list')!
    expect(units.find((u) => u.unitId === list.id)?.children).toHaveLength(2)
    expect(ir.nodes.filter((n) => n.document?.role === 'table_cell').map((n) => n.text)).toEqual(['Mode', 'Limit', 'Safe', '12'])
    expect(table.relations.filter((r) => r.basis === 'model').every((r) => r.validationState === 'suggested')).toBe(true)
    expect(ir.contentInventory.expected.state).toBe('unknown')
    expect(ir.capabilities.parse.status).toBe('partial')
  })
  it('keeps list markers and validates upstream charspans against orig rather than normalized text', () => {
    const value = document()
    Object.assign(value.texts[2], { orig: '2. Inspect the interlock.', prov: [prov(2, 0, 24)] })
    const { ir } = convert(value)
    expect(ir.nodes.some((n) => n.text === '2. Inspect the interlock.')).toBe(true)
  })
  it('rejects duplicate/dangling graph identity instead of losing source items', () => {
    const broken = document()
    broken.body.children.push(ref('#/texts/99'))
    expect(() => convert(broken)).toThrow('DOCLING_GRAPH_INVALID')
    const duplicate = document()
    duplicate.texts.push(duplicate.texts[0])
    expect(() => convert(duplicate)).toThrow('DOCLING_GRAPH_INVALID')
  })
  it('keeps orphan items visible as uncertain and never upgrades absent coordinates', () => {
    const value = document()
    value.texts.push({ ...value.texts[2], self_ref: '#/texts/4', text: 'Unlinked content', prov: [] })
    const { ir } = convert(value)
    const item = ir.nodes.find((n) => n.text === 'Unlinked content')!
    expect(item.nativeRefs[0].location.precision).toBe('unknown')
    expect(ir.issues.some((i) => i.code === 'DOCLING_UNLINKED_ITEM')).toBe(true)
  })
  it('retains repeated page-native occurrences and short substrings independently of broad table regions', () => {
    const value = document()
    value.tables[0].data.table_cells[3].text = '3120'
    const cell = (index: number, x: number) => ({
      index,
      text: '12',
      orig: '12',
      rect: { r_x0: x, r_y0: 20, r_x1: x + 8, r_y1: 20, r_x2: x + 8, r_y2: 28, r_x3: x, r_y3: 28, coord_origin: 'TOPLEFT' }
    })
    const raw = Buffer.from(
      JSON.stringify({
        format: 'docling-native-v1',
        documentJson: JSON.stringify(value),
        inputPageCount: 2,
        pagesJson: [
          JSON.stringify({ page_no: 1, size: { width: 100, height: 100 }, parsed_page: { textline_cells: [] } }),
          JSON.stringify({ page_no: 2, size: { width: 100, height: 100 }, parsed_page: { textline_cells: [cell(1, 20), cell(2, 60)] } })
        ]
      })
    )
    const artifact = createDoclingArtifact('pdf', source, raw),
      ir = documentSourceIR(artifact, context()),
      evidence = ir.nodes.filter((node) => node.document?.role === 'native_text_evidence')
    expect(evidence).toHaveLength(2)
    expect(evidence.map((node) => node.text)).toEqual(['12', '12'])
    expect(evidence.every((node) => node.document!.links.length === 0)).toBe(true)
    expect(evidence.every((node) => ir.contentInventory.unknown.spans.some((span) => span.unitId === node.id))).toBe(true)
    expect(deriveDocumentUnits(ir).some((unit) => evidence.some((node) => node.id === unit.unitId))).toBe(false)
  })
})
import { gzipSync, gunzipSync } from 'node:zlib'

function nativePagePacket() {
  const value = document()
  return {
    format: 'docling-native-v2',
    documentJson: JSON.stringify(value),
    inputPageCount: 2,
    pagesJson: [1, 2].map((page_no) => JSON.stringify({ page_no, size: { width: 100, height: 100 }, parsed_page: { textline_cells: [] } })),
    inputPageFrames: {
      version: 1,
      sourceHash: nativeHash(source),
      pageCount: 2,
      pages: [1, 2].map((page) => ({
        page,
        status: 'captured',
        size: { width: 100, height: 100 },
        raster: { width: 100, height: 100, rgbSha256: 'a'.repeat(64) }
      }))
    }
  }
}
it('uses native source-page frames only for page association and preserves unverified model geometry', () => {
  const packet = nativePagePacket(),
    bytes = Buffer.from(JSON.stringify(packet)),
    artifact = createDoclingArtifact('pdf', source, bytes),
    ir = documentSourceIR(artifact, context()),
    clause = ir.nodes.find((n) => n.text === 'Retain the complete clause across pages.')!
  expect(readNativeArtifact(artifact).engine.version).toBe('2.142.1/protocol-v2')
  expect(readNativeArtifact(artifact).raw).toMatchObject({ artifactBytes: bytes, inputPageFrames: packet.inputPageFrames })
  expect(
    clause.nativeRefs
      .filter((ref) => ref.location.kind === 'page' && ref.location.validationStatus === 'verified')
      .map((ref) => ref.location)
  ).toEqual([1, 2].map((page) => expect.objectContaining({ kind: 'page', page, precision: 'unit' })))
  expect(
    clause.nativeRefs
      .filter((ref) => ref.location.kind === 'page' && ref.location.rects?.length)
      .every((ref) => ref.location.validationStatus === 'unverified')
  ).toBe(true)
  expect(ir.contentInventory.expected.state).toBe('unknown')
  expect(ir.capabilities.parse.status).toBe('partial')
})
it('does not upgrade a mismatched or unavailable native frame and rejects ambiguous or foreign receipts', () => {
  const packet = nativePagePacket()
  packet.inputPageFrames.pages[0].size.width = 99
  const ir = documentSourceIR(createDoclingArtifact('pdf', source, Buffer.from(JSON.stringify(packet))), context())
  expect(ir.nodes.find((n) => n.text === 'Safety')!.nativeRefs.every((ref) => ref.location.validationStatus === 'unverified')).toBe(true)
  const unavailable = {
    ...nativePagePacket(),
    inputPageFrames: {
      version: 1,
      sourceHash: nativeHash(source),
      pageCount: null,
      pages: [],
      reasonCode: 'NATIVE_PAGE_FRAMES_UNAVAILABLE'
    }
  }
  expect(
    documentSourceIR(createDoclingArtifact('pdf', source, Buffer.from(JSON.stringify(unavailable))), context())
      .nodes.flatMap((n) => n.nativeRefs)
      .every((ref) => ref.location.validationStatus === 'unverified')
  ).toBe(true)
  const duplicate = nativePagePacket()
  duplicate.inputPageFrames.pages[1].page = 1
  expect(() => createDoclingArtifact('pdf', source, Buffer.from(JSON.stringify(duplicate)))).toThrow('DOCLING_ARTIFACT_INVALID')
  const foreign = nativePagePacket()
  foreign.inputPageFrames.sourceHash = 'b'.repeat(64)
  expect(() => createDoclingArtifact('pdf', source, Buffer.from(JSON.stringify(foreign)))).toThrow('DOCLING_ARTIFACT_INVALID')
})

it('does not assign a multi-page table cell to each page or mix a parsed page with a different native frame', () => {
  const packet = nativePagePacket(),
    value = document()
  value.tables[0].prov = [prov(1, 0, 0), prov(2, 0, 0)]
  packet.documentJson = JSON.stringify(value)
  packet.pagesJson[0] = JSON.stringify({
    page_no: 1,
    size: { width: 200, height: 100 },
    parsed_page: {
      textline_cells: [
        {
          index: 0,
          text: 'Native occurrence',
          rect: { r_x0: 10, r_y0: 20, r_x1: 20, r_y1: 20, r_x2: 20, r_y2: 30, r_x3: 10, r_y3: 30, coord_origin: 'TOPLEFT' }
        }
      ]
    }
  })
  const ir = documentSourceIR(createDoclingArtifact('pdf', source, Buffer.from(JSON.stringify(packet))), context())
  expect(
    ir.nodes
      .filter((node) => node.document?.role === 'table_cell')
      .flatMap((node) => node.nativeRefs)
      .every((ref) => ref.location.validationStatus === 'unverified')
  ).toBe(true)
  expect(
    ir.nodes.find((node) => node.text === 'Native occurrence')!.nativeRefs.every((ref) => ref.location.validationStatus === 'unverified')
  ).toBe(true)
})

it('retains separate graph-record identities for duplicate model and native views during same-artifact reparse', async () => {
  const packet = nativePagePacket()
  packet.pagesJson[0] = JSON.stringify({
    page_no: 1,
    size: { width: 100, height: 100 },
    parsed_page: {
      textline_cells: [
        {
          index: 0,
          text: 'Safety',
          rect: { r_x0: 10, r_y0: 20, r_x1: 90, r_y1: 20, r_x2: 90, r_y2: 40, r_x3: 10, r_y3: 40, coord_origin: 'TOPLEFT' }
        }
      ]
    }
  })
  const artifact = createDoclingArtifact('pdf', source, Buffer.from(JSON.stringify(packet))),
    old = documentSourceIR(artifact, context()),
    next = documentSourceIR(artifact, context()),
    oldNode = old.nodes.find((node) => node.text === 'Safety' && node.document?.role === 'section_header')!,
    selected = oldNode.nativeRefs.find((ref) => ref.location.validationStatus === 'verified')!,
    { createSourceTextMap } = await import('../../main/lib/sourceSpans'),
    { mapOverrideAnchor } = await import('../../main/services/knowledgeHealth/overrideAnchors'),
    anchor = { ...selected, textRange: createSourceTextMap(old).slice(oldNode.id, 0, 6).span.textRange },
    mapped = mapOverrideAnchor(old, next, anchor)
  expect(mapped.state).toBe('mapped')
  if (mapped.state !== 'mapped') throw new Error(mapped.reasonCode)
  expect(mapped.basis).toBe('same_artifact')
  expect(next.nodes.find((node) => node.id === mapped.candidate.unitId)?.document?.role).toBe('section_header')
  expect(selected.location.kind).toBe('native')
  expect(old.nodes.filter((node) => node.text === 'Safety')).toHaveLength(2)
  expect(
    old.nodes
      .filter((node) => node.text === 'Safety')
      .map((node) => node.nativeRefs.find((ref) => ref.location.kind === 'native')!.location)
  ).not.toEqual([selected.location, selected.location])
})
