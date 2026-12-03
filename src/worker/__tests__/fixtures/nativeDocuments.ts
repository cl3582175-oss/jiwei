import JSZip from 'jszip'
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib'

export async function nativePdfFixture(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const page = doc.addPage([300, 400])
  // Deliberately content-stream ordered differently from geometric reading order.
  page.drawText('lower first', { x: 20, y: 100, size: 12, font })
  page.drawText('upper second', { x: 30, y: 300, size: 12, font })
  page.drawText('rotated', { x: 250, y: 100, size: 12, font, rotate: degrees(90) })
  return doc.save()
}

export async function nativeDocxFixture(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
  )
  zip.file(
    '_rels/.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
  )
  zip.file(
    'word/_rels/document.xml.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="fn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/><Relationship Id="cm" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>'
  )
  const p = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`
  zip.file(
    'word/document.xml',
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${p('First 😀')}<w:tbl><w:tr><w:tc>${p('Cell')}</w:tc></w:tr></w:tbl><w:p><w:r><w:t>After</w:t><w:footnoteReference w:id="2"/><w:commentReference w:id="7"/></w:r></w:p></w:body></w:document>`
  )
  zip.file(
    'word/footnotes.xml',
    `<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="2">${p('Footnote evidence')}</w:footnote></w:footnotes>`
  )
  zip.file(
    'word/comments.xml',
    `<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="7" w:author="Fixture">${p('Comment evidence')}</w:comment></w:comments>`
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}

export async function nativePptxFixture(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    'ppt/presentation.xml',
    '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="second"/><p:sldId id="257" r:id="first"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>'
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    '<Relationships><Relationship Id="second" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/><Relationship Id="first" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'
  )
  const shape = (id: number, text: string, rot = '') =>
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Shape ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm ${rot}><a:off x="914400" y="1828800"/><a:ext cx="2743200" cy="914400"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`
  const slide = (body: string) =>
    `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`
  zip.file(
    'ppt/slides/slide2.xml',
    slide(
      shape(5, 'Presented first') +
        '<p:pic><p:nvPicPr><p:cNvPr id="6" name="Unparsed picture"/></p:nvPicPr></p:pic>' +
        shape(7, 'Rotated shape', 'rot="5400000"')
    )
  )
  zip.file('ppt/slides/slide1.xml', slide(shape(8, 'Presented second')))
  zip.file(
    'ppt/slides/_rels/slide2.xml.rels',
    '<Relationships><Relationship Id="notes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide9.xml"/></Relationships>'
  )
  zip.file('ppt/notesSlides/notesSlide9.xml', slide(shape(5, 'Speaker evidence')))
  return zip.generateAsync({ type: 'nodebuffer' })
}
