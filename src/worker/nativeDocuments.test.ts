import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { parsePdf } from './parsers'
import { parseDocx } from './docx'
import { parsePptx } from '../main/services/parsers/pptx'
import { nativeDocxFixture, nativePdfFixture, nativePptxFixture } from './__tests__/fixtures/nativeDocuments'

const dirs: string[] = []
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
async function file(ext: string, bytes: Uint8Array): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'jiwei-native-document-'))
  dirs.push(dir)
  const path = join(dir, `source.${ext}`)
  await writeFile(path, bytes)
  return path
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

it('real PDF entry preserves text item content order and original transforms before legacy layout', async () => {
  const bytes = await nativePdfFixture(),
    path = await file('pdf', bytes)
  const result = await parsePdf(path, () => {}, { nativeArtifact: true })
  expect(result.nativeArtifact).toBeDefined()
  expect(result.nativeArtifact.sourceHash).toBe(hash(bytes))
  expect(result.nativeArtifact.hash).toBe(hash(result.nativeArtifact.bytes))
  const payload = readNativeArtifact(result.nativeArtifact) as ReturnType<typeof readNativeArtifact> & {
    raw: { pages: { textContent: { items: { str?: string; transform: number[] }[] }; view: number[] }[]; parts: Record<string, string> }
  }
  const items = payload.raw.pages[0].textContent.items.filter((i: { str?: string }) => i.str)
  expect(items.map((i) => i.str)).toEqual(['lower first', 'upper second', 'rotated'])
  expect(items[0].transform).toEqual([12, 0, 0, 12, 20, 100])
  expect(payload.raw.pages[0].view).toEqual([0, 0, 300, 400])
  expect(hash(await readFile(path))).toBe(hash(bytes))
})
it('real DOCX entry preserves interleaved OOXML structures and linked notes without HTML-based locations', async () => {
  const bytes = await nativeDocxFixture(),
    path = await file('docx', bytes)
  const result = await parseDocx(path, { nativeArtifact: true })
  expect(result.nativeArtifact).toBeDefined()
  const payload = readNativeArtifact(result.nativeArtifact) as ReturnType<typeof readNativeArtifact> & {
    raw: { pages: { textContent: { items: { str?: string; transform: number[] }[] }; view: number[] }[]; parts: Record<string, string> }
  }
  expect(payload.nodes.filter((n: { text: string | null }) => n.text).map((n) => n.text)).toEqual([
    'First 😀',
    'Cell',
    'After',
    'Footnote evidence',
    'Comment evidence'
  ])
  expect(payload.nodes.some((n: { kind: string }) => n.kind === 'table')).toBe(true)
  expect(payload.raw.parts['word/document.xml']).toBeDefined()
  expect(hash(await readFile(path))).toBe(hash(bytes))
})
it('real PPTX entry follows presentation relationships and preserves mixed shape order and notes', async () => {
  const bytes = await nativePptxFixture(),
    path = await file('pptx', bytes)
  const result = await parsePptx(path, { nativeArtifact: true })
  expect(result.nativeArtifact).toBeDefined()
  const payload = readNativeArtifact(result.nativeArtifact) as ReturnType<typeof readNativeArtifact> & {
    raw: { pages: { textContent: { items: { str?: string; transform: number[] }[] }; view: number[] }[]; parts: Record<string, string> }
  }
  expect(payload.nodes.filter((n: { text: string | null }) => n.text).map((n) => n.text)).toEqual([
    'Presented first',
    'Rotated shape',
    'Speaker evidence',
    'Presented second'
  ])
  expect(result.segments[0].text).toContain('Presented first')
  expect(hash(await readFile(path))).toBe(hash(bytes))
})

import JSZip from 'jszip'
import { v7 as uuidv7 } from 'uuid'
import {
  adaptNativeDocument,
  readNativeArtifact,
  type NativeDocumentArtifact,
  type NativeIRContext
} from '../main/services/parsers/nativeDocument'
const context = (bytes: Uint8Array): NativeIRContext => ({
  rootRef: { vaultId: 'test-vault', entityType: 'source', entityId: 'generated-source' },
  snapshotHash: hash(bytes),
  revisionId: uuidv7(),
  parserProfileId: uuidv7()
})

it('adapts real Word XML paths to fresh machine nodes and maps Unicode exactly once without legacy normalization', async () => {
  const bytes = await nativeDocxFixture(),
    path = await file('docx', bytes),
    binding = context(bytes)
  const result = await parseDocx(path, { nativeArtifact: true, sourceIRContext: binding })
  const ir = result.sourceIR!
  expect(ir.rootRef).toEqual(binding.rootRef)
  expect(ir.artifactHash).toBe(hash(result.nativeArtifact.bytes))
  expect(ir.artifactHash).not.toBe(hash(bytes))
  const first = ir.nodes.find((n) => n.text === 'First 😀')!
  expect(first.nativeRefs[0].location).toEqual({
    kind: 'field',
    fieldPath: ['word/document.xml', 'w:document', 0, 'w:body', 0, 'w:p', 0, 'w:r', 0, 'w:t', 0],
    start: 0,
    end: 7,
    precision: 'unit',
    validationStatus: 'verified',
    revisionId: binding.revisionId
  })
  expect(ir.sourceMaps[0]).toMatchObject({
    canonicalStart: 0,
    canonicalEnd: 7,
    utf8Start: 0,
    utf8End: 10,
    utf16Start: 0,
    utf16End: 8,
    newlineNormalization: 'none'
  })
  expect(
    ir.nodes
      .filter((n) => n.text !== null)
      .map((n) => n.text)
      .join('')
  ).toBe('First 😀CellAfterFootnote evidenceComment evidence')
  expect(ir.capabilities.locate).toEqual({ status: 'partial', reasonCode: 'NATIVE_POSITIONS_ONLY_VIEWER_NOT_ATTESTED' })
  expect(ir.capabilities.edit.status).toBe('unavailable')
  expect(ir.contentInventory.expected.state).toBe('unknown')
  const again = adaptNativeDocument(result.nativeArtifact, { ...binding, revisionId: uuidv7() })
  expect(again.nodes[0].id).not.toBe(ir.nodes[0].id)
  expect(first.nativeRefs[0].revisionId).toBe(binding.revisionId)
  expect(result.nativeArtifact.sourceHash).toBe(hash(await readFile(path)))
})

it('keeps valid PPT shape EMU coordinates and downgrades rotated and absent native identities', async () => {
  const bytes = await nativePptxFixture(),
    path = await file('pptx', bytes)
  const result = await parsePptx(path, { nativeArtifact: true, sourceIRContext: context(bytes) }),
    ir = result.sourceIR!
  expect(ir.nodes.find((n) => n.text === 'Presented first')!.nativeRefs[0].location).toMatchObject({
    kind: 'slide',
    slide: 1,
    shapeId: '5',
    bbox: { x: 914400, y: 1828800, width: 2743200, height: 914400, coordinateSystem: 'original' }
  })
  expect(ir.nodes.find((n) => n.text === 'Rotated shape')!.nativeRefs[0].location).not.toHaveProperty('bbox')
  expect(ir.nodes.find((n) => n.text === 'Speaker evidence')!.nativeRefs[0].location).toMatchObject({
    kind: 'field',
    fieldPath: expect.arrayContaining(['ppt/notesSlides/notesSlide9.xml'])
  })
  expect(ir.issues.map((issue) => issue.code)).toContain('PPTX_PICTURE_NOT_INTERPRETED')
  expect(ir.contentInventory.unavailable.spans).toHaveLength(1)
  const zip = await JSZip.loadAsync(bytes)
  zip.remove('ppt/presentation.xml')
  const missingBytes = await zip.generateAsync({ type: 'nodebuffer' })
  const missing = await parsePptx(await file('pptx', missingBytes), { nativeArtifact: true, sourceIRContext: context(missingBytes) })
  expect(missing.sourceIR!.nodes.find((n) => n.text === 'Presented first')!.nativeRefs[0].location).toMatchObject({
    kind: 'source',
    precision: 'unknown',
    validationStatus: 'unverified'
  })
  expect(missing.sourceIR!.issues.map((i) => i.code)).toContain('PPTX_PRESENTATION_ORDER_UNAVAILABLE')
})

it('PDF extraction stays partial with page precision and rotates no guessed rectangles into canonical locations', async () => {
  const bytes = await nativePdfFixture()
  const result = await parsePdf(await file('pdf', bytes), () => {}, { nativeArtifact: true, sourceIRContext: context(bytes) }),
    ir = result.sourceIR!
  expect(ir.nodes.find((n) => n.text === 'lower first')!.nativeRefs[0].location).toMatchObject({
    kind: 'page',
    page: 1,
    precision: 'unit',
    rects: [{ x: 20, y: 100, width: expect.any(Number), height: 12, coordinateSystem: 'original' }]
  })
  expect(ir.nodes.find((n) => n.text === 'rotated')!.nativeRefs[0].location).not.toHaveProperty('rects')
  expect(ir.issues.map((i) => i.code)).toContain('PDF_ITEM_GEOMETRY_UNRELIABLE')
  expect(ir.capabilities.parse.status).toBe('partial')
  expect(ir.contentInventory.expected.state).toBe('unknown')
})

it('rejects changed bytes, mismatched source binding, unknown protocols and extra authority-like context', async () => {
  const bytes = await nativeDocxFixture()
  const result = await parseDocx(await file('docx', bytes), { nativeArtifact: true }),
    artifact = result.nativeArtifact
  const tampered = { ...artifact, bytes: Uint8Array.from(artifact.bytes) }
  tampered.bytes[0] ^= 1
  expect(() => adaptNativeDocument(tampered, context(bytes))).toThrow('NATIVE_ARTIFACT_HASH_MISMATCH')
  expect(() => adaptNativeDocument(artifact, context(new Uint8Array([1])))).toThrow('NATIVE_SOURCE_HASH_MISMATCH')
  expect(() => readNativeArtifact({ ...artifact, version: 'unknown' } as unknown as NativeDocumentArtifact)).toThrow(
    'NATIVE_ARTIFACT_INVALID'
  )
  expect(() => adaptNativeDocument(artifact, { ...context(bytes), authorized: true } as NativeIRContext)).toThrow()
  expect(readNativeArtifact(artifact).format).toBe('docx')
})

it.each(['entity', 'traversal', 'malformed', 'external-file'])('safe OOXML owner rejects %s before document extraction', async (attack) => {
  const zip = await JSZip.loadAsync(await nativeDocxFixture())
  if (attack === 'entity') zip.file('word/document.xml', '<!DOCTYPE x [<!ENTITY evil SYSTEM "file:///private/never-read">]><x>&evil;</x>')
  if (attack === 'traversal') zip.file('../outside.xml', '<x/>')
  if (attack === 'malformed') zip.file('word/document.xml', '<w:document><w:body></w:document>')
  if (attack === 'external-file')
    zip.file(
      'word/_rels/document.xml.rels',
      '<Relationships><Relationship Id="bad" Type="image" Target="file:///private/never-read"/></Relationships>'
    )
  const bytes = await zip.generateAsync({ type: 'nodebuffer' }),
    path = await file('docx', bytes)
  await expect(parseDocx(path, { nativeArtifact: true })).rejects.toThrow()
  expect(hash(await readFile(path))).toBe(hash(bytes))
})

it('rejects ambiguous shape IDs inside one slide but accepts the same ID in distinct parts', async () => {
  const zip = await JSZip.loadAsync(await nativePptxFixture())
  const part = await zip.file('ppt/slides/slide2.xml')!.async('string')
  zip.file('ppt/slides/slide2.xml', part.replace('id="7"', 'id="5"'))
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  await expect(parsePptx(await file('pptx', bytes), { nativeArtifact: true })).rejects.toThrow('PPTX_SHAPE_IDENTITY_AMBIGUOUS')
})

it.each(['grouped', 'negative', 'missing-id'])('PPTX %s native geometry is never upgraded to a guessed box', async (variation) => {
  const zip = await JSZip.loadAsync(await nativePptxFixture())
  let xml = await zip.file('ppt/slides/slide1.xml')!.async('string')
  if (variation === 'grouped') xml = xml.replace('<p:spTree>', '<p:spTree><p:grpSp>').replace('</p:spTree>', '</p:grpSp></p:spTree>')
  if (variation === 'negative') xml = xml.replace('x="914400"', 'x="-914400"')
  if (variation === 'missing-id') xml = xml.replace('id="8"', '')
  zip.file('ppt/slides/slide1.xml', xml)
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  const result = await parsePptx(await file('pptx', bytes), { nativeArtifact: true, sourceIRContext: context(bytes) })
  const location = result.sourceIR!.nodes.find((n) => n.text === 'Presented second')!.nativeRefs[0].location
  expect(location).not.toHaveProperty('bbox')
  expect(
    result.sourceIR!.issues.some(
      (i) => i.code === (variation === 'missing-id' ? 'PPTX_SHAPE_ID_UNAVAILABLE' : 'PPTX_SHAPE_GEOMETRY_UNRELIABLE')
    )
  ).toBe(true)
})

it('native protocol preserves special raw values losslessly and rejects unsupported/cyclic/oversize values', async () => {
  const { createNativeArtifact } = await import('../main/services/parsers/nativeDocument')
  const input = {
    undefinedValue: undefined,
    negativeZero: -0,
    infinite: Infinity,
    bytes: new Uint8Array([0, 255]),
    sentinel: { type: 'undefined' }
  }
  const artifact = createNativeArtifact('pptx', new Uint8Array([1]), { name: 'jiwei-ooxml', version: 'native-v1' }, [], input)
  const raw = readNativeArtifact(artifact).raw as typeof input
  expect(raw).toEqual(input)
  expect(Object.is(raw.negativeZero, -0)).toBe(true)
  expect(Object.hasOwn(raw, 'undefinedValue')).toBe(true)
  expect(raw.bytes).toBeInstanceOf(Uint8Array)
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  expect(() => createNativeArtifact('pptx', new Uint8Array(), { name: 'jiwei-ooxml', version: 'native-v1' }, [], cyclic)).toThrow(
    'NATIVE_ARTIFACT_VALUE_UNSUPPORTED'
  )
  expect(() => createNativeArtifact('pptx', new Uint8Array(), { name: 'unknown', version: '1' }, [], {})).toThrow(
    'NATIVE_ENGINE_IDENTITY_INVALID'
  )
  expect(() =>
    createNativeArtifact('pptx', new Uint8Array(), { name: 'jiwei-ooxml', version: 'native-v1' }, [], 'x'.repeat(12 * 1024 * 1024))
  ).toThrow('NATIVE_ARTIFACT_TOO_LARGE')
})

it('accepts validated multilingual nodes whose actual encoding fits the unchanged artifact limit', async () => {
  const { createNativeArtifact } = await import('../main/services/parsers/nativeDocument'),
    text = '汉'.repeat(4 * 1024 * 1024),
    original = Buffer.from(text),
    artifact = createNativeArtifact(
      'code',
      original,
      { name: 'jiwei-code-input', version: 'native-v2' },
      [
        {
          key: 'complete',
          parent: null,
          kind: 'code',
          text,
          location: { kind: 'source', precision: 'unknown', validationStatus: 'unverified' },
          issues: []
        }
      ],
      {}
    )
  expect(artifact.bytes.length).toBeLessThan(16 * 1024 * 1024)
  expect(readNativeArtifact(artifact).nodes[0].text).toBe(text)
  expect(artifact.sourceHash).toBe(hash(original))
})

it('retains PPT comment text in its real package part and marks the unproven association', async () => {
  const zip = await JSZip.loadAsync(await nativePptxFixture())
  const rels = await zip.file('ppt/slides/_rels/slide2.xml.rels')!.async('string')
  zip.file(
    'ppt/slides/_rels/slide2.xml.rels',
    rels.replace(
      '</Relationships>',
      '<Relationship Id="comments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments/comment9.xml"/></Relationships>'
    )
  )
  zip.file(
    'ppt/comments/comment9.xml',
    '<p:cmLst xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cm authorId="0" idx="1"><p:pos x="10" y="20"/><p:text>Actual comment</p:text></p:cm></p:cmLst>'
  )
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  const result = await parsePptx(await file('pptx', bytes), { nativeArtifact: true, sourceIRContext: context(bytes) })
  expect(result.sourceIR!.nodes.find((n) => n.text === 'Actual comment')!.nativeRefs[0].location).toMatchObject({
    kind: 'field',
    fieldPath: expect.arrayContaining(['ppt/comments/comment9.xml'])
  })
})

it('missing referenced footnote is an explicit unavailable native range, not a silent complete extraction', async () => {
  const zip = await JSZip.loadAsync(await nativeDocxFixture())
  zip.remove('word/footnotes.xml')
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  const result = await parseDocx(await file('docx', bytes), { nativeArtifact: true, sourceIRContext: context(bytes) })
  expect(result.legacyExtraction).toEqual({ status: 'failed', reasonCode: 'MAMMOTH_EXTRACTION_FAILED' })
  expect(result.segments).toHaveLength(0)
  await expect(parseDocx(await file('docx', bytes))).rejects.toThrow()
  const issue = result.sourceIR!.issues.find((i) => i.code === 'DOCX_NOTE_REFERENCE_UNRESOLVED')
  expect(issue?.spans[0].location).toMatchObject({ kind: 'field', fieldPath: expect.arrayContaining(['w:footnoteReference']) })
  expect(result.sourceIR!.contentInventory.unavailable.spans).toContainEqual(issue?.spans[0])
})

it('hash-valid malformed transports cannot choose inherited constructors or inject revision identities', async () => {
  const bytes = await nativeDocxFixture()
  const { nativeArtifact } = await parseDocx(await file('docx', bytes), { nativeArtifact: true })
  const payload = JSON.parse(Buffer.from(nativeArtifact.bytes).toString('utf8'))
  const forge = (value: unknown): NativeDocumentArtifact => {
    const buffer = Buffer.from(JSON.stringify(value))
    return { ...nativeArtifact, bytes: buffer, hash: hash(buffer) }
  }
  expect(() => readNativeArtifact(forge({ ...payload, raw: { type: 'bytes', kind: 'constructor', value: '' } }))).toThrow(
    'NATIVE_RAW_ENCODING_INVALID'
  )
  payload.nodes[0].location.revisionId = uuidv7()
  expect(() => adaptNativeDocument(forge(payload), context(bytes))).toThrow('NATIVE_LOCATION_BINDING_FORBIDDEN')
})

it('native XML traversal limits do not narrow the legacy safety envelope', async () => {
  const { orderedOfficeXml } = await import('../main/services/parsers/ooxml')
  const xml = '<x>'.repeat(70) + 'deep text' + '</x>'.repeat(70)
  expect(() => orderedOfficeXml(xml, true)).toThrow('Office XML structure limit exceeded')
  expect(orderedOfficeXml(xml, false)[0].text).toBe('deep text')
})
