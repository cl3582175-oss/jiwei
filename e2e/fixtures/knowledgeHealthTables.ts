import JSZip from 'jszip'

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships'
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`

/** Generated valid OOXML engineering input, never a human quality gold set. */
export async function tableProjectionWorkbook(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${[1, 2].map((i) => `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/tables/table${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>`).join('')}</Types>`
  )
  zip.file(
    '_rels/.rels',
    `<Relationships xmlns="${relationships}"><Relationship Id="book" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  )
  zip.file(
    'xl/workbook.xml',
    `<workbook xmlns="${main}" xmlns:r="${office}"><sheets><sheet name="Measures" sheetId="1" r:id="one"/><sheet name="Second" sheetId="2" r:id="two"/></sheets></workbook>`
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<Relationships xmlns="${relationships}"><Relationship Id="one" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="two" Type="${office}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<worksheet xmlns="${main}" xmlns:r="${office}"><sheetData><row r="1">${cell('A1', 'Item')}${cell('B1', 'Quantity (kg)')}${cell('C1', 'Cached total')}${cell('D1', 'Cache absent')}</row><row r="2">${cell('A2', 'FIRST_TABLE_FACT')}<c r="B2"><v>0</v></c><c r="C2"><f>B2+1</f><v>1</v></c><c r="D2"><f>1/0</f></c></row><row r="3"><c r="B3"><v>12</v></c><c r="C3"><f>B3*2</f><v>24</v></c>${cell('D3', 'MIDDLE_TABLE_FACT')}</row><row r="4">${cell('A4', 'LAST_TABLE_FACT')}<c r="B4"><v>3</v></c><c r="C4"><f>B4*2</f><v>6</v></c><c r="D4" t="b"><v>0</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="A2:A3"/></mergeCells><tableParts count="1"><tablePart r:id="table"/></tableParts></worksheet>`
  )
  zip.file(
    'xl/worksheets/sheet2.xml',
    `<worksheet xmlns="${main}" xmlns:r="${office}"><sheetData><row r="1">${cell('A1', 'Code')}${cell('B1', 'Note')}</row><row r="2">${cell('A2', 'SECOND_SHEET_FACT')}${cell('B2', 'Unicode😀中')}</row></sheetData><tableParts count="1"><tablePart r:id="table"/></tableParts></worksheet>`
  )
  for (const [index, name, ref, columns] of [
    [1, 'Measures', 'A1:D4', ['Item', 'Quantity (kg)', 'Cached total', 'Cache absent']],
    [2, 'Notes', 'A1:B2', ['Code', 'Note']]
  ] as const) {
    zip.file(
      `xl/worksheets/_rels/sheet${index}.xml.rels`,
      `<Relationships xmlns="${relationships}"><Relationship Id="table" Type="${office}/table" Target="../tables/table${index}.xml"/></Relationships>`
    )
    zip.file(
      `xl/tables/table${index}.xml`,
      `<table xmlns="${main}" id="${index}" name="${name}" displayName="${name}" ref="${ref}" headerRowCount="1"><tableColumns count="${columns.length}">${columns.map((name, i) => `<tableColumn id="${i + 1}" name="${name}"/>`).join('')}</tableColumns></table>`
    )
  }
  return zip.generateAsync({ type: 'nodebuffer' })
}

export function lateProjectionCsv(): string {
  return (
    '\ufeffName,Amount,Notes\r\n' +
    Array.from(
      { length: 260 },
      (_, i) => `${i === 259 ? 'LAST_CSV_FACT' : `ROW_${i + 1}`},${i + 1},"${i === 259 ? 'LAST_LINE_A😀\r\nLAST_LINE_B' : 'ordinary'}"\r\n`
    ).join('')
  )
}
export function wideProjectionCsv(): string {
  return (
    Array.from({ length: 300 }, (_, i) => `Column_${i + 1}`).join(',') +
    '\r\n' +
    Array.from(
      { length: 300 },
      (_, i) => `${i === 0 ? 'FIRST_WIDE_FACT' : i === 299 ? 'LAST_WIDE_FACT' : `FIELD_${i + 1}`}${'完整条件😀。'.repeat(12)}`
    ).join(',') +
    '\r\n'
  )
}
