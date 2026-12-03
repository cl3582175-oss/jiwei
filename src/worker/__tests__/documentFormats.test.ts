import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import JSZip from 'jszip'
import { parseDocx } from '../docx'
import { parsePptx } from '../../main/services/parsers/pptx'
import { parseHtml, parseEpub } from '../documentFormats'
import { nativeDocxFixture, nativePptxFixture } from './fixtures/nativeDocuments'
import { documentTextArtifact } from '../../main/services/parsers/documentText'
import { documentSourceIR } from '../../main/services/parsers/sourceIR'
import { deriveDocumentUnits } from '../../main/services/parsers/documentUnits'
import { createLogicalContentLayout } from '../../main/lib/logicalContent'
import { nativeHash, readNativeArtifact, type NativeDocumentArtifact } from '../../main/services/parsers/nativeDocument'
import { readNativeOriginalWord } from '../../main/services/knowledgeHealth/nativeOriginalWord'
const dirs: string[] = []
async function file(ext: string, bytes: Uint8Array) {
  const dir = await mkdtemp(join(tmpdir(), 'jiwei-document-structure-'))
  dirs.push(dir)
  const path = join(dir, 'source.' + ext)
  await writeFile(path, bytes)
  return path
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
const ir = (artifact: NativeDocumentArtifact) =>
  documentSourceIR(artifact, {
    rootRef: { vaultId: 'test-vault', entityType: 'source', entityId: 'test-source' },
    snapshotHash: artifact.sourceHash,
    parserProfileId: uuidv7(),
    revisionId: uuidv7()
  })
it('groups native Word runs in source paragraphs and preserves actual note references', async () => {
  const bytes = await nativeDocxFixture(),
    path = await file('docx', bytes)
  const result = await parseDocx(path, { nativeArtifact: true, documentStructure: true }),
    source = ir(result.nativeArtifact),
    units = deriveDocumentUnits(source)
  const first = source.nodes.find((node) => node.text === 'First 😀')!,
    paragraph = units.find((unit) => unit.unitId === first.parentId)!
  expect(paragraph.orderedSpans.some((span) => span.unitId === first.id)).toBe(true)
  expect(units.some((unit) => unit.unitId === first.id)).toBe(false)
  const reference = source.nodes.find((node) => node.document?.role === 'footnote_reference' && node.document.links.length)!
  expect(reference.document!.links[0]).toMatchObject({ type: 'refers_to', validationState: 'verified' })
  expect(units.find((unit) => unit.unitId === reference.parentId)!.relations.some((rel) => rel.type === 'refers_to')).toBe(true)
  expect(result.segments).toEqual([])
  expect(readNativeArtifact(result.nativeArtifact).raw).toHaveProperty('parts')
})
it('locates the original Word row and runs using the saved package after a text correction', async () => {
  const path = await file('docx', await nativeDocxFixture())
  const { nativeArtifact } = await parseDocx(path, { nativeArtifact: true, documentStructure: true }),
    source = ir(nativeArtifact),
    cell = source.nodes.find((node) => node.text === 'Cell')!,
    row = source.nodes.find((node) => node.kind === 'row')!,
    revisionId = row.nativeRefs[0].revisionId
  cell.text = 'Human correction'
  const bytes = Buffer.from(nativeArtifact.bytes)
  const original = readNativeOriginalWord(source, bytes, revisionId)!
  expect(original.rows.map((item) => item.text)).toEqual(['First 😀', 'Cell', 'After', 'Footnote evidence', 'Comment evidence'])
  for (const node of [row, cell]) {
    const location = node.nativeRefs[0].location
    if (location.kind !== 'field') throw new Error('EXPECTED_WORD_FIELD')
    expect(original.rows.find(({ id }) => id === original.fieldRows[JSON.stringify(location.fieldPath)])?.text).toBe('Cell')
  }
  const tampered = Buffer.from(bytes.toString('utf8').replace('First 😀', 'Changed 😀'))
  expect(() => readNativeOriginalWord(source, tampered, revisionId)).toThrow('ARTIFACT_HASH_MISMATCH')
})
it('keeps repeated-header properties inside the owning nested Word table', async () => {
  const zip = await JSZip.loadAsync(await nativeDocxFixture())
  const p = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
  zip.file(
    'word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl>' +
      '<w:tr><w:tc>' +
      p('Outer first') +
      '<w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>' +
      p('Inner header') +
      '</w:tc></w:tr><w:tr><w:tc>' +
      p('Inner value') +
      '</w:tc></w:tr></w:tbl></w:tc><w:tc>' +
      p('Outer quantity') +
      '</w:tc></w:tr>' +
      '<w:tr><w:tc>' +
      p('Outer second') +
      '</w:tc></w:tr></w:tbl></w:body></w:document>'
  )
  const source = ir(
    (
      await parseDocx(await file('docx', await zip.generateAsync({ type: 'nodebuffer' })), {
        nativeArtifact: true,
        documentStructure: true
      })
    ).nativeArtifact
  )
  const ancestor = (text: string, kind: string) => {
    let node = source.nodes.find((node) => node.text === text)!
    while (node.kind !== kind) node = source.nodes.find((parent) => parent.id === node.parentId)!
    return node
  }
  expect(ancestor('Inner header', 'row').document?.role).toBe('table_header_row')
  expect(ancestor('Outer first', 'row').document?.role).toBe('tr')
  expect(ancestor('Outer second', 'cell').document?.links).toEqual([])
  expect(ancestor('Inner value', 'cell').document?.links.some((link) => link.type === 'requires_header')).toBe(true)
  const outer = ancestor('Outer first', 'row'),
    inner = ancestor('Inner value', 'row'),
    units = deriveDocumentUnits(source),
    layout = createLogicalContentLayout(source, units, outer.nativeRefs[0].revisionId)
  expect(units.find((unit) => unit.unitId === outer.id)?.kind).toBe('record')
  expect(layout.content(layout.bodies.get(outer.id)!)).toBe('Outer first\nOuter quantity')
  expect(layout.content(layout.bodies.get(inner.id)!)).toBe('Inner value')
})
it('keeps PowerPoint shape units and speaker-note relation to the actual slide', async () => {
  const bytes = await nativePptxFixture(),
    path = await file('pptx', bytes),
    result = await parsePptx(path, { nativeArtifact: true, documentStructure: true })
  const source = ir(result.nativeArtifact),
    units = deriveDocumentUnits(source),
    first = source.nodes.find((node) => node.text === 'Presented first')!
  expect(units.find((unit) => unit.unitId === first.parentId)!.orderedSpans.some((span) => span.unitId === first.id)).toBe(true)
  const notes = source.nodes.filter((node) => node.document?.role === 'speaker_notes')
  expect(notes.length).toBeGreaterThan(0)
  expect(
    notes.some((note) => note.document!.links.some((link) => source.nodes.find((node) => node.id === link.targetId)?.kind === 'slide'))
  ).toBe(true)
  expect(source.contentInventory.unavailable.spans.length).toBeGreaterThan(0)
})
it('retains HTML list nesting, caption direction and explicit header/anchor identities', async () => {
  const bytes = Buffer.from(
    '<html><body><h1 id="title">Safety</h1><ul><li>Outer<ul><li>Inner</li></ul></li></ul><table><caption>Limits</caption><tr><th id="h">Mode</th></tr><tr><td headers="h">Safe</td></tr></table><p>See <a href="#title">title</a>.</p><figure><img src="unread.png"><figcaption>Interlock</figcaption></figure></body></html>'
  )
  const result = await parseHtml(await file('html', bytes), { nativeArtifact: true }),
    source = ir(result.nativeArtifact)
  const inner = source.nodes.find((node) => node.text === 'Inner')!,
    list = source.nodes.find((node) => node.id === inner.parentId)!
  expect(list.document?.role).toBe('list')
  expect(source.nodes.find((node) => node.id === list.parentId)?.document?.role).toBe('list_item')
  const table = source.nodes.find((node) => node.kind === 'table')!,
    caption = source.nodes.find((node) => node.text === 'Limits')!
  expect(caption.document!.links).toContainEqual({ targetId: table.id, type: 'annotates', validationState: 'verified' })
  expect(source.nodes.find((node) => node.text === 'Safe')!.document!.links[0].type).toBe('requires_header')
  expect(source.contentInventory.unavailable.spans).toHaveLength(1)
})
it('does not verify duplicate HTML IDs and resolves an inline anchor to its containing source unit', async () => {
  const bytes = Buffer.from(
    '<p id="dup">A</p><p id="dup">B</p><p><a href="#dup">ambiguous</a></p><p>before<span id="inline">anchor</span></p><p><a href="#inline">after</a></p>'
  )
  const source = ir((await parseHtml(await file('html', bytes), { nativeArtifact: true })).nativeArtifact)
  expect(source.nodes.find((node) => node.text === 'ambiguous')!.document!.links).toEqual([])
  expect(source.nodes.find((node) => node.text === 'after')!.document!.links[0].type).toBe('refers_to')
  expect(source.issues.some((issue) => issue.code === 'HTML_ID_AMBIGUOUS')).toBe(true)
})
it('retains HTML block descendants and inline image inventory inside arbitrary containers without duplicating text', async () => {
  const bytes = Buffer.from(
    '<aside><h2>Nested heading</h2><p>First paragraph</p><p>Before <img src="missing.png"> after.</p></aside>' +
      '<blockquote><table><tr><td>Outer<table><tr><td>Inner</td></tr></table></td></tr></table></blockquote>'
  )
  const source = ir((await parseHtml(await file('html', bytes), { nativeArtifact: true })).nativeArtifact)
  expect(source.nodes.find((node) => node.text === 'Nested heading')?.document).toMatchObject({ role: 'section_header', level: 2 })
  expect(source.nodes.filter((node) => node.kind === 'table')).toHaveLength(2)
  expect(source.nodes.filter((node) => node.kind === 'image')).toHaveLength(1)
  expect(source.contentInventory.unavailable.spans).toHaveLength(1)
  expect(source.nodes.filter((node) => node.text !== null).map((node) => node.text)).toEqual([
    'Nested heading',
    'First paragraph',
    'Before ',
    ' after.',
    'Outer',
    'Inner'
  ])
})
it('retains long prose as its actual structural paragraph and uses source ranges without fixed windows', () => {
  const prose = 'Boundary belongs to this paragraph. '.repeat(800),
    bytes = Buffer.from('# Heading\n\n' + prose + '\n\n- First\n- Second\n')
  const source = ir(documentTextArtifact(bytes, 'md')),
    units = deriveDocumentUnits(source)
  expect(source.nodes.filter((node) => node.text === prose)).toHaveLength(1)
  expect(units.filter((unit) => unit.kind === 'paragraph')).toHaveLength(3)
  expect(source.snapshotHash).toBe(nativeHash(bytes))
})
it.each(['<table><tr><th colspan="2">Limits</th></tr><tr><td>Safe</td><td>12</td></tr></table>', '| Limits |\n| --- |\n| Safe | 12 |'])(
  'preserves wider body rows without fabricating a missing header identity: %s',
  (text) => {
    const source = ir(documentTextArtifact(Buffer.from(text), 'md'))
    expect(source.nodes.filter((node) => node.kind === 'cell').map((node) => node.text)).toEqual(['Limits', 'Safe', '12'])
    const extra = source.nodes.find((node) => node.text === '12')!
    expect(extra.document?.links.filter((link) => link.type === 'requires_header')).toEqual([])
    expect(source.issues.some((issue) => issue.code === 'DOCUMENT_TABLE_HEADER_MAPPING_UNVERIFIED')).toBe(true)
    expect(deriveDocumentUnits(source).some((unit) => unit.kind === 'table_region')).toBe(true)
  }
)
it('uses complete EPUB spine order and preserves unselected parts as explicit uncertainty', async () => {
  const zip = new JSZip()
  zip.file('mimetype', 'application/epub+zip')
  zip.file(
    'META-INF/container.xml',
    '<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
  )
  zip.file(
    'OEBPS/content.opf',
    '<package><manifest><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="extra" href="extra.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="b"/><itemref idref="a"/></spine></package>'
  )
  zip.file('OEBPS/a.xhtml', '<p>Second spine</p>')
  zip.file('OEBPS/b.xhtml', '<h1>First spine</h1>')
  zip.file('OEBPS/extra.xhtml', '<p>Not in spine</p>')
  const bytes = await zip.generateAsync({ type: 'nodebuffer' }),
    result = await parseEpub(await file('epub', bytes), () => {}, { nativeArtifact: true }),
    source = ir(result.nativeArtifact)
  expect(source.nodes.filter((node) => node.text).map((node) => node.text)).toEqual(['First spine', 'Second spine'])
  expect(source.contentInventory.expected.state).toBe('unknown')
  expect(source.issues.some((issue) => /NONSPINE/.test(issue.code))).toBe(true)
})

it('uses explicit Markdown list markers and indentation while retaining continuation and whitespace', () => {
  const bytes = Buffer.from('Paragraph before.  \n\n- Parent\n  - Child\n    continuation  \n- Next\n\nParagraph after.\n'),
    source = ir(documentTextArtifact(bytes, 'md'))
  const parent = source.nodes.find((node) => node.text === '- Parent')!,
    child = source.nodes.find((node) => node.text === '  - Child\n    continuation  ')!,
    next = source.nodes.find((node) => node.text === '- Next')!
  const parentItem = source.nodes.find((node) => node.id === parent.parentId)!,
    childItem = source.nodes.find((node) => node.id === child.parentId)!,
    nextItem = source.nodes.find((node) => node.id === next.parentId)!
  expect(childItem.parentId).toBe(parentItem.id)
  expect(nextItem.parentId).toBe(parentItem.parentId)
  expect(childItem.document?.level).toBe(2)
  expect(child.nativeRefs[0].location.precision).toBe('exact')
  expect(source.nodes.some((node) => node.text === 'Paragraph before.  ')).toBe(true)
})

it('resolves Word style outline and numbering hierarchy without joining distinct numbering identities', async () => {
  const zip = await JSZip.loadAsync(await nativeDocxFixture()),
    main = await zip.file('word/document.xml')!.async('string'),
    rels = await zip.file('word/_rels/document.xml.rels')!.async('string')
  const item = (text: string, id: string, level: number) =>
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${id}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
  zip.file(
    'word/_rels/document.xml.rels',
    rels.replace(
      '</Relationships>',
      '<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'
    )
  )
  zip.file(
    'word/styles.xml',
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:styleId="LocalHeading"><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style></w:styles>'
  )
  zip.file(
    'word/document.xml',
    main.replace(
      '</w:body>',
      '<w:p><w:pPr><w:pStyle w:val="LocalHeading"/></w:pPr><w:r><w:t>Local heading</w:t></w:r></w:p>' +
        item('Parent item', '4', 0) +
        item('Nested item', '4', 1) +
        item('Different list', '5', 1) +
        '</w:body>'
    )
  )
  const source = ir(
      (
        await parseDocx(await file('docx', await zip.generateAsync({ type: 'nodebuffer' })), {
          nativeArtifact: true,
          documentStructure: true
        })
      ).nativeArtifact
    ),
    units = deriveDocumentUnits(source)
  const paragraph = (text: string) => source.nodes.find((node) => node.id === source.nodes.find((node) => node.text === text)!.parentId)!
  expect(paragraph('Local heading').document).toMatchObject({ role: 'section_header', level: 2 })
  expect(units.find((unit) => unit.unitId === paragraph('Nested item').id)!.parent).toBe(paragraph('Parent item').id)
  expect(units.find((unit) => unit.unitId === paragraph('Different list').id)!.parent).not.toBe(paragraph('Parent item').id)
})
