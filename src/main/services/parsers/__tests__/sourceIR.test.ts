import { expect, it, vi } from 'vitest'
import { gzipSync } from 'node:zlib'
import { createDoclingArtifact, documentSourceIR } from '../sourceIR'
import { nativeHash, readNativeArtifact, type NativeDocumentArtifact } from '../nativeDocument'

const source = Buffer.from('SOURCE_IR_EQUIVALENCE_FIXTURE_BYTES'),
  context = {
    rootRef: { vaultId: 'fixture-vault', entityType: 'source' as const, entityId: 'fixture-source' },
    snapshotHash: nativeHash(source),
    revisionId: '01900000-0000-7000-8000-000000000001',
    parserProfileId: '01900000-0000-7000-8000-000000000002'
  }
type Provenance = ReturnType<typeof provenance>
type Item = {
  self_ref: string
  label?: string
  text?: string
  orig?: string
  prov?: Provenance[]
  data?: {
    num_rows: number
    num_cols: number
    table_cells: {
      text: string
      start_row_offset_idx: number
      end_row_offset_idx: number
      start_col_offset_idx: number
      end_col_offset_idx: number
      row_header?: boolean
      column_header?: boolean
    }[]
  }
}
type Page = ReturnType<typeof page>
function provenance(text: string, pageNo = 1, x = 10, y = 20, width = 100, height = 10) {
  return {
    page_no: pageNo,
    charspan: [0, [...text].length] as [number, number],
    bbox: { l: x, t: y, r: x + width, b: y + height, coord_origin: 'TOPLEFT' as 'TOPLEFT' | 'BOTTOMLEFT' }
  }
}
function line(text: string, index: number, x = 10, y = 20, width = 100, height = 10) {
  return {
    index,
    text,
    rect: {
      r_x0: x,
      r_y0: y,
      r_x1: x + width,
      r_y1: y,
      r_x2: x + width,
      r_y2: y + height,
      r_x3: x,
      r_y3: y + height,
      coord_origin: 'TOPLEFT' as 'TOPLEFT' | 'BOTTOMLEFT'
    }
  }
}
function page(pageNo: number, cells: ReturnType<typeof line>[]) {
  return { page_no: pageNo, size: { width: 1000, height: 1000 }, parsed_page: { textline_cells: cells } }
}
function packet(items: Item[], pages: Page[], available = pages.map(() => true)) {
  const document = {
    schema_name: 'DoclingDocument',
    version: '1',
    body: { self_ref: '#/body', children: items.map((item) => ({ cref: item.self_ref })) },
    furniture: { self_ref: '#/furniture' },
    groups: [],
    texts: items.filter((item) => !item.data).map((item) => ({ ...item, parent: { cref: '#/body' } })),
    tables: items.filter((item) => item.data).map((item) => ({ ...item, parent: { cref: '#/body' } })),
    pictures: [],
    pages: Object.fromEntries(pages.map((value) => [String(value.page_no), { page_no: value.page_no, size: value.size }])),
    opaqueUpstreamMetadata: { preserved: 'all upstream bytes survive unchanged' }
  }
  return Buffer.from(
    JSON.stringify({
      format: 'docling-native-v2',
      documentJson: JSON.stringify(document),
      inputPageCount: pages.length,
      pagesJson: pages.map((value) => JSON.stringify(value)),
      inputPageFrames: {
        version: 1,
        sourceHash: context.snapshotHash,
        pageCount: pages.length,
        pages: pages
          .map((value, index) =>
            available[index]
              ? {
                  page: value.page_no,
                  status: 'captured',
                  size: value.size,
                  raster: { width: 100, height: 100, rgbSha256: 'a'.repeat(64) }
                }
              : { page: value.page_no, status: 'unavailable', reasonCode: 'NATIVE_PAGE_FRAME_UNAVAILABLE' }
          )
          .sort((left, right) => left.page - right.page)
      }
    })
  )
}
function occurrences() {
  const original = 'Unique \t甲😀',
    repeated = 'DUP',
    items: Item[] = [
      {
        self_ref: '#/texts/0',
        label: 'paragraph',
        text: 'different display text',
        orig: original,
        prov: [provenance(original), provenance(original)]
      },
      { self_ref: '#/texts/1', label: 'paragraph', text: original, prov: [provenance(original, 2)] },
      { self_ref: '#/texts/2', label: 'paragraph', text: repeated, prov: [provenance(repeated, 1, 130, 40, 40)] },
      { self_ref: '#/texts/3', label: 'paragraph', text: repeated, prov: [provenance(repeated, 1, 130, 40, 40)] },
      { self_ref: '#/texts/4', label: 'formula', text: 'a+b', prov: [provenance('a+b', 1, -2)] },
      { self_ref: '#/pictures/0', label: 'picture' }
    ],
    first = [
      line('Unique甲😀', 9),
      line(original, 2),
      line('Unique甲😀', 8, 250),
      line('Unique甲😀', 1, 250),
      line('Unique甲😀', 4, 250),
      line(repeated, 12, 130, 40, 40),
      line(' \n\t', 13),
      line('Unique甲😀', 14, 12),
      line('outside', 15, -4)
    ]
  return packet(items, [page(1, first), page(2, [line('Unique甲😀', 0)])], [true, false])
}

it('preserves the original Docling page frame for human OCR regions without verifying the model bbox', () => {
  const text = 'Human region source',
    items = [{ self_ref: '#/texts/0', label: 'paragraph', text, prov: [provenance(text)] }],
    pages = [page(1, [line(text, 0)])],
    artifact = createDoclingArtifact('image', source, packet(items, pages)),
    ir = documentSourceIR(artifact, context),
    node = ir.nodes.find((node) => node.text === text)!
  expect(node.ocrPageFrame).toEqual({
    version: 1,
    sourceHash: context.snapshotHash,
    page: 1,
    renderer: 'docling-input-page-v1',
    sourceFormat: 'image',
    size: pages[0].size,
    raster: { width: 100, height: 100, rgbSha256: 'a'.repeat(64) }
  })
  expect(
    node.nativeRefs
      .filter((ref) => ref.location.kind === 'page' && ref.location.rects?.length)
      .every((ref) => ref.location.validationStatus === 'unverified')
  ).toBe(true)
  const unavailable = documentSourceIR(createDoclingArtifact('image', source, packet(items, pages, [false])), context)
  expect(unavailable.nodes.find((node) => node.text === text)?.ocrPageFrame).toBeUndefined()
  const inaccurate = documentSourceIR(
    createDoclingArtifact('image', source, packet([{ ...items[0], prov: [provenance(text, 1, -2)] }], pages)),
    context
  )
  expect(inaccurate.nodes.find((node) => node.text === text)?.ocrPageFrame).toEqual(node.ocrPageFrame)
})
function tables() {
  const table = (key: string, prov: Provenance[]): Item => ({
    self_ref: key,
    label: 'table',
    text: 'table summary',
    prov,
    data: {
      num_rows: 3,
      num_cols: 3,
      table_cells: [
        {
          text: 'all columns',
          start_row_offset_idx: 0,
          end_row_offset_idx: 1,
          start_col_offset_idx: 0,
          end_col_offset_idx: 3,
          column_header: true
        },
        {
          text: 'row owner',
          start_row_offset_idx: 1,
          end_row_offset_idx: 3,
          start_col_offset_idx: 0,
          end_col_offset_idx: 1,
          row_header: true
        },
        { text: 'narrow', start_row_offset_idx: 1, end_row_offset_idx: 2, start_col_offset_idx: 1, end_col_offset_idx: 2 },
        { text: 'narrow', start_row_offset_idx: 2, end_row_offset_idx: 3, start_col_offset_idx: 1, end_col_offset_idx: 3 }
      ]
    }
  })
  return packet(
    [
      table('#/tables/0', [provenance('table summary', 1, 10, 20, 500, 100), provenance('table summary', 1, 10, 20, 500, 100)]),
      table('#/tables/1', [provenance('table summary', 1), provenance('table summary', 2)])
    ],
    [page(1, [line('narrow', 5, 10, 20, 40)]), page(2, [])]
  )
}
function unicode() {
  const text = 'A😀\r\n𝄞e\u0301\ud800',
    first = provenance(text),
    bottom = provenance(text, 1, 20, 980, 100, -10)
  bottom.bbox.coord_origin = 'BOTTOMLEFT'
  return packet(
    [{ self_ref: '#/texts/0', label: 'paragraph', text: 'not original', orig: text, prov: [first, bottom] }],
    [page(1, [line(text, 0)])]
  )
}
function irHash(artifact: NativeDocumentArtifact) {
  const ir = documentSourceIR(artifact, context),
    ids = new Map(ir.nodes.map((node, index) => [node.id, `node-${index}`]))
  // Keep the pre-optimization gold for every pre-existing IR field. The new
  // additive original-frame receipt is asserted independently above.
  return nativeHash(
    Buffer.from(
      JSON.stringify(ir, (key, value: unknown) =>
        key === 'ocrPageFrame' ? undefined : typeof value === 'string' ? (ids.get(value) ?? value) : value
      )
    )
  )
}
// Frozen against the unchanged adapter before the workload optimization.
const compatibility: Record<string, { artifact: string; ir: string }> = {
  occurrences: {
    artifact: 'a18f73c1fab2ad15b5d2526f2f6f623ae186f272a1fa8fb9975e5fee59d4a02f',
    ir: 'ab60bf125e455c9135108a3392d278d76d56cbd9cdb68feb2582ee7bf54afdc5'
  },
  tables: {
    artifact: '9d76a112590077b48702d1f80b6268914826474187de835160cc4740bc3dac3c',
    ir: '124a5622f5faa6e1267081d9602a3f7ad2a2701145bb2330a4e7947e72fc8a38'
  },
  unicode: {
    artifact: '535125cb25e26a599186f9e6ac2637c615512216a9e01620b42a9e934c7e27ef',
    ir: '398811fff9a33f624a589a92d9ac0d7db6531cda2fa4ea8f752f4bf9308bc529'
  }
}
it.each([
  ['occurrences', occurrences],
  ['tables', tables],
  ['unicode', unicode]
] as const)('preserves every artifact byte and all normalized SourceIR values for %s', (name, fixture) => {
  const artifact = createDoclingArtifact('pdf', source, fixture()),
    actual = { artifact: artifact.hash, ir: irHash(artifact) }
  expect(actual).toEqual(compatibility[name])
})

it('keeps incremental evidence, duplicate graph occurrences, page identity, strict geometry and native insertion order', () => {
  const artifact = createDoclingArtifact('pdf', source, occurrences()),
    nodes = readNativeArtifact(artifact).nodes,
    evidence = nodes.filter((node) => node.document?.role === 'native_text_evidence')
  expect(evidence.map((node) => node.key)).toEqual([
    'page/1/cell/9',
    'page/1/cell/2',
    'page/1/cell/8',
    'page/1/cell/1',
    'page/1/cell/4',
    'page/1/cell/12',
    'page/1/cell/14',
    'page/1/cell/15',
    'page/2/cell/0'
  ])
  expect(evidence.map((node) => node.document!.links.map((link) => link.target))).toEqual([
    ['#/texts/0'],
    [],
    [],
    ['page/1/cell/8'],
    [],
    [],
    [],
    [],
    ['#/texts/1']
  ])
  expect(nodes.find((node) => node.key === '#/pictures/0')).toMatchObject({ unavailable: true, text: null })
  expect(evidence.find((node) => node.key === 'page/1/cell/15')!.location).toMatchObject({ precision: 'unknown' })
  expect(evidence.at(-1)!.locations).toBeUndefined()
})

it('does not give a narrow native line a table-region geometry or lose merged row/column header relationships', () => {
  const nodes = readNativeArtifact(createDoclingArtifact('pdf', source, tables())).nodes
  expect(nodes.find((node) => node.key === 'page/1/cell/5')!.document!.links).toEqual([])
  for (const key of ['#/tables/0', '#/tables/1']) {
    expect(nodes.find((node) => node.key === key + '/cell/2')!.document!.links.map((link) => link.target)).toEqual([
      key + '/cell/0',
      key + '/cell/1'
    ])
    expect(nodes.find((node) => node.key === key + '/cell/3')!.document!.links.map((link) => link.target)).toEqual([
      key + '/cell/0',
      key + '/cell/1'
    ])
  }
  expect(nodes.find((node) => node.key === '#/tables/0/cell/2')!.locations).toHaveLength(2)
  expect(nodes.find((node) => node.key === '#/tables/1/cell/2')!.locations).toBeUndefined()
})

it('keeps supplied page traversal order and one candidate per node when its provenance spans several pages', () => {
  const text = 'Shared 😀 occurrence',
    input = packet(
      [{ self_ref: '#/texts/0', label: 'paragraph', text, prov: [provenance(text, 1), provenance(text, 2), provenance(text, 2)] }],
      [page(2, [line(text, 7)]), page(1, [line(text, 3)])]
    ),
    evidence = readNativeArtifact(createDoclingArtifact('pdf', source, input)).nodes.filter(
      (node) => node.document?.role === 'native_text_evidence'
    )
  expect(evidence.map((node) => node.key)).toEqual(['page/2/cell/7', 'page/1/cell/3'])
  expect(evidence.map((node) => node.document!.links.map((link) => link.target))).toEqual([['#/texts/0'], ['#/texts/0']])
})

it('indexes a page-native cell by its original text while retaining whitespace and original spelling in the node', () => {
  const original = 'Original\t甲😀',
    native = Object.assign(line('different display text', 4), { orig: original }),
    input = packet(
      [{ self_ref: '#/texts/0', label: 'paragraph', text: 'Original 甲😀', prov: [provenance('Original 甲😀')] }],
      [page(1, [native])]
    ),
    evidence = readNativeArtifact(createDoclingArtifact('pdf', source, input)).nodes.find(
      (node) => node.document?.role === 'native_text_evidence'
    )!
  expect(evidence.text).toBe(original)
  expect(evidence.document!.links.map((link) => link.target)).toEqual(['#/texts/0'])
})

it.each(['😀', 'A😀e\u0301', '\ud800X'])('keeps codepoint rather than UTF-16 provenance bounds for %j', (text) => {
  const prov = provenance(text),
    item = {
      self_ref: '#/texts/0',
      label: 'paragraph',
      orig: text,
      text: 'long fallback that cannot widen original provenance',
      prov: [prov]
    }
  expect(() => createDoclingArtifact('pdf', source, packet([item], [page(1, [])]))).not.toThrow()
  prov.charspan[1]++
  expect(() => createDoclingArtifact('pdf', source, packet([item], [page(1, [])]))).toThrow('DOCLING_PROVENANCE_INVALID')
})

it('preserves complete compressed upstream bytes and the same expanded payload identity', () => {
  const raw = occurrences(),
    compressed = gzipSync(raw),
    result = readNativeArtifact(createDoclingArtifact('pdf', source, compressed))
  expect(result.raw).toMatchObject({
    artifactBytes: compressed,
    artifactHash: nativeHash(compressed),
    expandedArtifactHash: nativeHash(raw),
    expandedArtifactBytes: raw.length
  })
})

function measure(input: Uint8Array) {
  const normalize = vi.spyOn(String.prototype, 'replace'),
    filters = vi.spyOn(Array.prototype, 'filter'),
    iterators = vi.spyOn(String.prototype, Symbol.iterator),
    maps = vi.spyOn(Array.prototype, 'map')
  try {
    const artifact = createDoclingArtifact('pdf', source, input),
      replacements = normalize.mock.calls.slice() as unknown as [unknown, unknown][],
      filterReceivers = filters.mock.contexts.slice() as unknown[],
      iteratorReceivers = iterators.mock.contexts.slice() as unknown[],
      mapReceivers = maps.mock.contexts.slice() as unknown[]
    return {
      artifact,
      normalizations: replacements.filter(
        ([pattern, replacement]) => pattern instanceof RegExp && pattern.source === '\\s+' && pattern.flags === 'g' && replacement === ''
      ).length,
      fullNodeScans: filterReceivers.filter((value) => Array.isArray(value) && value[0]?.key === 'document').length,
      stringPasses: (text: string) => iteratorReceivers.filter((value) => String(value) === text).length,
      provenancePasses: mapReceivers.filter(
        (value) =>
          Array.isArray(value) &&
          value.length &&
          value.every((entry) => entry && typeof entry === 'object' && 'page_no' in entry && 'charspan' in entry && 'bbox' in entry)
      ).length
    }
  } finally {
    maps.mockRestore()
    iterators.mockRestore()
    filters.mockRestore()
    normalize.mockRestore()
  }
}

it.each([16, 64])('normalizes each original and incoming line once and avoids growing whole-node scans (%i lines)', (count) => {
  const items = Array.from({ length: count }, (_, index) => {
      const text = `line-${index} 甲😀`
      return { self_ref: '#/texts/' + index, label: 'paragraph', text, prov: [provenance(text, 1, 10, index * 12)] }
    }),
    input = packet(items, [
      page(
        1,
        items.map((item, index) => line(item.text, index, 10, index * 12))
      )
    ]),
    work = measure(input)
  expect({ fullNodeScans: work.fullNodeScans, normalizations: work.normalizations }).toEqual({
    fullNodeScans: 0,
    normalizations: 2 * count
  })
})

it('counts one item text once when several provenance anchors validate the same Unicode string', () => {
  const text = '甲😀'.repeat(128),
    input = packet(
      [{ self_ref: '#/texts/0', label: 'paragraph', text, prov: Array.from({ length: 8 }, () => provenance(text)) }],
      [page(1, [])]
    ),
    work = measure(input)
  expect(work.stringPasses(text)).toBeLessThanOrEqual(1)
})

it('computes table-invariant page membership once instead of once per cell', () => {
  const text = 'table',
    table: Item = {
      self_ref: '#/tables/0',
      label: 'table',
      prov: Array.from({ length: 4 }, () => provenance(text)),
      data: {
        num_rows: 32,
        num_cols: 1,
        table_cells: Array.from({ length: 32 }, (_, index) => ({
          text: 'cell-' + index,
          start_row_offset_idx: index,
          end_row_offset_idx: index + 1,
          start_col_offset_idx: 0,
          end_col_offset_idx: 1
        }))
      }
    },
    work = measure(packet([table], [page(1, [])]))
  expect(work.provenancePasses).toBeLessThanOrEqual(3)
})
