import JSZip from 'jszip'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeScanPdf } from './makeScanPdf'
import { createCanvas } from '@napi-rs/canvas'

const exec = promisify(execFile)
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const packageNs = 'http://schemas.openxmlformats.org/package/2006/relationships'
const officeNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const sheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

async function archive(parts: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip()
  for (const [name, body] of Object.entries(parts)) zip.file(name, body, { date: new Date('2026-01-01T00:00:00Z'), createFolders: false })
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

// Fixed bitmap glyphs avoid installed-font differences in generated scan inputs.
function technicalScan(): Buffer {
  const glyphs: Record<string, string> = {
    A: '01110/10001/10001/11111/10001/10001/10001',
    B: '11110/10001/10001/11110/10001/10001/11110',
    C: '01111/10000/10000/10000/10000/10000/01111',
    D: '11110/10001/10001/10001/10001/10001/11110',
    E: '11111/10000/10000/11110/10000/10000/11111',
    G: '01111/10000/10000/10111/10001/10001/01111',
    H: '10001/10001/10001/11111/10001/10001/10001',
    I: '11111/00100/00100/00100/00100/00100/11111',
    J: '00111/00010/00010/00010/10010/10010/01100',
    L: '10000/10000/10000/10000/10000/10000/11111',
    N: '10001/11001/11001/10101/10011/10011/10001',
    O: '01110/10001/10001/10001/10001/10001/01110',
    Q: '01110/10001/10001/10001/10101/10010/01101',
    R: '11110/10001/10001/11110/10100/10010/10001',
    T: '11111/00100/00100/00100/00100/00100/00100',
    U: '10001/10001/10001/10001/10001/10001/01110',
    X: '10001/10001/01010/00100/01010/10001/10001',
    Y: '10001/10001/01010/00100/00100/00100/00100',
    '0': '01110/10001/10011/10101/11001/10001/01110',
    '1': '00100/01100/00100/00100/00100/00100/01110',
    '2': '01110/10001/00001/00010/00100/01000/11111',
    '3': '11110/00001/00001/01110/00001/00001/11110',
    '5': '11111/10000/10000/11110/00001/00001/11110',
    '-': '00000/00000/00000/11111/00000/00000/00000'
  }
  const canvas = createCanvas(1240, 1754),
    context = canvas.getContext('2d')
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, 1240, 1754)
  context.fillStyle = '#000000'
  const lines = ['GENERATED TECHNICAL TABLE', 'QUANTITY', 'XJ-TAIL-250 13', 'DO NOT RUN']
  lines.forEach((line, row) =>
    [...line].forEach((letter, column) => {
      if (letter === ' ') return
      if (!glyphs[letter]) throw new Error('Missing deterministic scan glyph')
      glyphs[letter].split('/').forEach((pixels, y) =>
        [...pixels].forEach((pixel, x) => {
          if (pixel === '1') context.fillRect(100 + column * 42 + x * 6, 200 + row * 90 + y * 6, 6, 6)
        })
      )
    })
  )
  return canvas.toBuffer('image/jpeg', 85)
}

/** Authored engineering inputs, not quality gold. No copied user content or provider access. */
export async function generateHealthFormats(directory: string, ffmpeg?: string) {
  const files: Record<string, string> = {}
  async function put(name: string, data: string | Buffer) {
    const path = join(directory, name)
    await writeFile(path, data)
    files[name] = path
  }
  const records = Array.from({ length: 299 }, (_, i) => ({
    id: i + 3 === 250 ? 'XJ-TAIL-250' : `XJ-${String(i + 1).padStart(3, '0')}`,
    quantity: i + 3 === 250 ? 13 : ((i + 3) % 17) + 1,
    approval: i + 3 === 250 ? '不需要审批' : '需要审批'
  }))
  const cell = (ref: string, value: string | number) =>
    typeof value === 'number' ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`
  const total = records.reduce((sum, row) => sum + row.quantity, 0)
  const rows = [
    '<row r="1">' + cell('A1', '设备验收·生成工程样本') + '</row>',
    '<row r="2">' + ['设备编号', '交付数量', '审批条件'].map((s, i) => cell(`${String.fromCharCode(65 + i)}2`, s)).join('') + '</row>',
    ...records.map(
      (r, i) => `<row r="${i + 3}">${cell(`A${i + 3}`, r.id)}${cell(`B${i + 3}`, r.quantity)}${cell(`C${i + 3}`, r.approval)}</row>`
    ),
    `<row r="302"><c r="B302"><f>SUM(B3:B301)</f><v>${total}</v></c></row>`,
    '<row r="303"><c r="B303"><f>NOW()</f></c></row>'
  ]
  await put(
    'boundary.xlsx',
    await archive({
      '[Content_Types].xml':
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
      '_rels/.rels': `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${officeNs}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      'xl/workbook.xml': `<workbook xmlns="${sheetNs}" xmlns:r="${officeNs}"><sheets><sheet name="设备验收" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${officeNs}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      'xl/worksheets/sheet1.xml': `<worksheet xmlns="${sheetNs}"><dimension ref="A1:C303"/><sheetData>${rows.join('')}</sheetData><mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells></worksheet>`
    })
  )
  const p = (text: string) => `<w:p><w:r><w:t>${xml(text)}</w:t></w:r></w:p>`
  await put(
    '中文表格.docx',
    await archive({
      '[Content_Types].xml':
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      '_rels/.rels': `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${officeNs}/officeDocument" Target="word/document.xml"/></Relationships>`,
      'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${p('设备验收：生成工程样本')}<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>${[
        ['设备编号', '交付数量'],
        ['XJ-TAIL-250', '13台']
      ]
        .map((row) => '<w:tr>' + row.map((v) => `<w:tc>${p(v)}</w:tc>`).join('') + '</w:tr>')
        .join('')}</w:tbl>${p('即使校验完成，安全联锁未恢复仍禁止试运行。')}</w:body></w:document>`
    })
  )
  await put(
    'boundary.csv',
    '\ufeff设备编号,数量,说明\r\n' +
      records.map((r, i) => `${r.id},${r.quantity},"${i === 9 ? '第一行\n第二行' : r.approval}"`).join('\r\n') +
      '\r\n'
  )
  await put('boundary-utf16.csv', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('设备编号,数量\r\nXJ-TAIL-250,13\r\n', 'utf16le')]))
  await put(
    'long.ts',
    'export function acceptance(id: string, checked: boolean) {\n let sum = 0\n' +
      Array.from({ length: 450 }, (_, i) => ` sum += ${i + 1}\n`).join('') +
      ' return checked && id === "XJ-TAIL-250" ? {state:"accepted",sum} : {state:"pending",sum}\n}\n'
  )
  await put(
    'long.py',
    'def acceptance(device_id: str, checked: bool):\n    total = 0\n' +
      Array.from({ length: 450 }, (_, i) => `    total += ${i + 1}\n`).join('') +
      '    return {"state": "accepted" if checked and device_id == "XJ-TAIL-250" else "pending", "total": total}\n'
  )
  await put(
    'nested.json',
    JSON.stringify(
      { origin: 'generated-engineering-fixture', records, exceptions: { 'XJ-TAIL-250': { requiresApproval: false } } },
      null,
      2
    )
  )
  await put('duplicate.json', '{"device":"XJ-017","quantity":1,"quantity":2}\n')
  await put('nested.xml', '<records unit="台"><record id="XJ-TAIL-250"><quantity>13</quantity></record></records>')
  await put('entity.xml', '<!DOCTYPE x [<!ENTITY leak SYSTEM "file:///RAG_FIXTURE_MUST_NOT_BE_READ">]><x>&leak;</x>')
  await put('nested.yaml', 'title: 设备验收\nrecords:\n  - id: XJ-TAIL-250\n    quantity: 13\n')
  await put('cycle.yaml', 'root: &root\n  child: *root\n')
  await put(
    'events.log',
    '2026-03-07T10:01:00Z ERROR device=XJ-TAIL-250 failed\nTraceback (most recent call last):\n  File "acceptance.py", line 9, in run\n    raise RuntimeError("interlock")\nRuntimeError: safety interlock not restored\n2026-03-07T10:02:00Z INFO recovery pending\n'
  )
  await put(
    'speech.srt',
    '1\n00:00:00,000 --> 00:00:00,500\n说话人甲：校验完成。\n\n2\n00:00:00,500 --> 00:00:01,000\n说话人乙：联锁未恢复禁止试运行。\n'
  )
  const scan = technicalScan()
  await put('scan.jpg', scan)
  await put(
    'scan.pdf',
    makeScanPdf(scan, {
      caption: 'Generated technical table (second page has text)',
      rows: [
        ['Device', 'Quantity'],
        ['XJ-TAIL-250', '13']
      ]
    })
  )
  // PCM tone is an audio-container boundary fixture, explicitly NOT a spoken transcription gold.
  const wav = Buffer.alloc(44 + 16000 * 2)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16000, 24)
  wav.writeUInt32LE(32000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(32000, 40)
  for (let i = 0; i < 16000; i++) wav.writeInt16LE(Math.round(3000 * Math.sin((2 * Math.PI * 440 * i) / 16000)), 44 + i * 2)
  await put('tone.wav', wav)
  let video: { state: string; reason?: string; version?: string } = {
    state: 'not_generated',
    reason: 'Set JIWEI_HEALTH_FFMPEG to an explicit test FFmpeg executable; no automatic download.'
  }
  if (ffmpeg) {
    const version = (await exec(ffmpeg, ['-version'])).stdout.split('\n')[0]
    const target = join(directory, 'synthetic.mp4')
    await exec(ffmpeg, [
      '-nostdin',
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=160x120:r=10:d=1',
      '-i',
      files['tone.wav'],
      '-map_metadata',
      '-1',
      '-c:v',
      'mpeg4',
      '-threads',
      '1',
      '-fflags',
      '+bitexact',
      '-flags:v',
      '+bitexact',
      '-c:a',
      'aac',
      '-flags:a',
      '+bitexact',
      '-shortest',
      target
    ])
    await exec(ffmpeg, ['-nostdin', '-v', 'error', '-i', target, '-f', 'null', '-'])
    files['synthetic.mp4'] = target
    video = { state: 'generated', version }
  }
  const manifest = {
    origin: 'generated-engineering-fixture',
    qualityGoldState: 'not_human_reviewed',
    scan: 'First PDF page is image-only ASCII engineering text, not Chinese OCR validation',
    audio: 'Synthetic tone, not speech',
    video,
    referenceAssertions: { sheetRows: 303, dataRecords: 299, cachedSum: total, tailCell: 'A250', tailId: 'XJ-TAIL-250', tailQuantity: 13 },
    files: await Promise.all(
      Object.entries(files).map(async ([name, path]) => {
        const bytes = await readFile(path)
        return { name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
      })
    )
  }
  await writeFile(join(directory, 'generated-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  return { files, manifest }
}
