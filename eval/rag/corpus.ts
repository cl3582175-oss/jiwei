// 评测样本库：全部为自制虚构内容。纯文本格式原样导入；PDF / DOCX / XLSX 由 corpus/render 下的原稿在运行时生成；
// 康奈尔笔记由 corpus/notes 下的 JSON 生成文档，经 window.jiwei.notes 写入。
import JSZip from 'jszip'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { ElectronApplication } from '@playwright/test'
import type { DocJSON, DocNode } from '../../src/shared/types'

export const CORPUS_DIR = resolve(__dirname, 'corpus')

export interface CornellNoteSpec {
  title: string
  rows: { cue: string; body: string }[]
  summary: string
}

export interface CorpusFile {
  kind: 'file'
  /** 导入后的文件名，也是金标准里的来源名 */
  name: string
  format: string
  path: string
  /** 原稿纯文本，只用于核对金标准片段确实存在 */
  text: string
}
export interface CorpusNote {
  kind: 'note'
  name: string
  format: 'cornell-note'
  doc: DocJSON
  text: string
}
export type CorpusEntry = CorpusFile | CorpusNote

const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const html = xml
const packageNs = 'http://schemas.openxmlformats.org/package/2006/relationships'
const officeNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const sheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const wordNs = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const FIXED_DATE = new Date('2026-01-01T00:00:00Z')

async function archive(parts: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip()
  for (const [name, body] of Object.entries(parts)) zip.file(name, body, { date: FIXED_DATE, createFolders: false })
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

type Block = { type: 'heading'; level: number; text: string } | { type: 'paragraph'; text: string } | { type: 'table'; rows: string[][] }

/** 原稿是极简 Markdown：# 标题、段落、| 表格 |。 */
export function parseDraft(source: string): Block[] {
  const blocks: Block[] = []
  let table: string[][] | null = null
  for (const raw of source.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('|')) {
      const cells = line
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim())
      if (cells.every((cell) => /^-+$/.test(cell))) continue
      table ??= []
      table.push(cells)
      continue
    }
    if (table) {
      blocks.push({ type: 'table', rows: table })
      table = null
    }
    if (!line) continue
    const heading = /^(#+)\s+(.*)$/.exec(line)
    blocks.push(heading ? { type: 'heading', level: heading[1].length, text: heading[2] } : { type: 'paragraph', text: line })
  }
  if (table) blocks.push({ type: 'table', rows: table })
  return blocks
}

const blocksText = (blocks: Block[]) =>
  blocks.map((block) => (block.type === 'table' ? block.rows.map((row) => row.join(' ')).join('\n') : block.text)).join('\n')

function draftHtml(title: string, blocks: Block[]): string {
  const body = blocks
    .map((block) => {
      if (block.type === 'heading') return `<h${block.level}>${html(block.text)}</h${block.level}>`
      if (block.type === 'paragraph') return `<p>${html(block.text)}</p>`
      return `<table>${block.rows.map((row) => `<tr>${row.map((cell) => `<td>${html(cell)}</td>`).join('')}</tr>`).join('')}</table>`
    })
    .join('\n')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${html(title)}</title><style>
body{font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",sans-serif;font-size:12pt;line-height:1.6;margin:0}
h1{font-size:20pt}h2{font-size:15pt;margin-top:18pt}table{border-collapse:collapse}td{border:1px solid #888;padding:4px 8px}
</style></head><body>${body}</body></html>`
}

/** 用 Electron 自带的 Chromium 打印成有文字层的 PDF，中文字体由系统提供，无需额外依赖。 */
async function renderPdf(app: ElectronApplication, page: string): Promise<Buffer> {
  const base64 = await app.evaluate(async ({ BrowserWindow }, content) => {
    const window = new BrowserWindow({ show: false, webPreferences: { javascript: false } })
    try {
      await window.loadURL('data:text/html;charset=utf-8;base64,' + Buffer.from(content, 'utf8').toString('base64'))
      const pdf = await window.webContents.printToPDF({ pageSize: 'A4', printBackground: false })
      return Buffer.from(pdf).toString('base64')
    } finally {
      window.destroy()
    }
  }, page)
  return Buffer.from(base64, 'base64')
}

function renderDocx(blocks: Block[]): Promise<Buffer> {
  const run = (text: string, bold = false) =>
    `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${xml(text)}</w:t></w:r>`
  const paragraph = (text: string, style?: string) =>
    `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${run(text, !!style)}</w:p>`
  const body = blocks
    .map((block) => {
      if (block.type === 'heading') return paragraph(block.text, `Heading${block.level}`)
      if (block.type === 'paragraph') return paragraph(block.text)
      const columns = block.rows[0]?.length ?? 1
      return `<w:tbl><w:tblPr/><w:tblGrid>${'<w:gridCol w:w="2400"/>'.repeat(columns)}</w:tblGrid>${block.rows
        .map((row) => `<w:tr>${row.map((cell) => `<w:tc>${paragraph(cell)}</w:tc>`).join('')}</w:tr>`)
        .join('')}</w:tbl>`
    })
    .join('')
  const styles = [1, 2, 3]
    .map(
      (level) =>
        `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:pPr><w:outlineLvl w:val="${level - 1}"/></w:pPr></w:style>`
    )
    .join('')
  return archive({
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    '_rels/.rels': `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${officeNs}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${officeNs}/styles" Target="styles.xml"/></Relationships>`,
    'word/styles.xml': `<w:styles xmlns:w="${wordNs}">${styles}</w:styles>`,
    'word/document.xml': `<w:document xmlns:w="${wordNs}"><w:body>${body}</w:body></w:document>`
  })
}

function columnName(index: number): string {
  let name = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name
  return name
}

function renderXlsx(sheetName: string, rows: string[][]): Promise<Buffer> {
  const cell = (ref: string, value: string) =>
    /^-?\d+(\.\d+)?$/.test(value) ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`
  const sheetRows = rows
    .map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cell(`${columnName(c)}${r + 1}`, value)).join('')}</row>`)
    .join('')
  const last = `${columnName(Math.max(...rows.map((row) => row.length)) - 1)}${rows.length}`
  return archive({
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels': `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${officeNs}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${sheetNs}" xmlns:r="${officeNs}"><sheets><sheet name="${xml(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageNs}"><Relationship Id="rId1" Type="${officeNs}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${sheetNs}"><dimension ref="A1:${last}"/><sheetData>${sheetRows}</sheetData></worksheet>`
  })
}

const paragraph = (text: string): DocNode => ({ type: 'paragraph', content: [{ type: 'text', text }] })

export function cornellDoc(spec: CornellNoteSpec): DocJSON {
  return {
    type: 'doc',
    content: [
      ...spec.rows.map((row): DocNode => ({
        type: 'cornellRow',
        content: [
          { type: 'cornellCue', content: [paragraph(row.cue)] },
          { type: 'cornellBody', content: [paragraph(row.body)] }
        ]
      })),
      { type: 'cornellSummary', content: [paragraph(spec.summary)] }
    ]
  } as DocJSON
}

/** 不启动应用即可读取的原稿纯文本（用于核对题集）。 */
export async function corpusTexts(): Promise<Map<string, string>> {
  const texts = new Map<string, string>()
  for (const name of await readdir(join(CORPUS_DIR, 'files'))) texts.set(name, await readFile(join(CORPUS_DIR, 'files', name), 'utf8'))
  for (const draft of await readdir(join(CORPUS_DIR, 'render'))) {
    const name = draft.replace(/\.(md|tsv)$/, ''),
      source = await readFile(join(CORPUS_DIR, 'render', draft), 'utf8')
    texts.set(name, draft.endsWith('.tsv') ? source.replaceAll('\t', ' ') : blocksText(parseDraft(source)))
  }
  for (const file of await readdir(join(CORPUS_DIR, 'notes'))) {
    const spec = JSON.parse(await readFile(join(CORPUS_DIR, 'notes', file), 'utf8')) as CornellNoteSpec
    texts.set(spec.title, [...spec.rows.flatMap((row) => [row.cue, row.body]), spec.summary].join('\n'))
  }
  return texts
}

/** 在 output 目录生成全部待导入文件；PDF 需要已启动的应用来打印。 */
export async function materializeCorpus(output: string, app: ElectronApplication): Promise<CorpusEntry[]> {
  await mkdir(output, { recursive: true })
  const texts = await corpusTexts()
  const entries: CorpusEntry[] = []
  for (const name of (await readdir(join(CORPUS_DIR, 'files'))).sort()) {
    const path = join(output, name)
    await copyFile(join(CORPUS_DIR, 'files', name), path)
    entries.push({ kind: 'file', name, format: name.split('.').pop()!, path, text: texts.get(name)! })
  }
  for (const draft of (await readdir(join(CORPUS_DIR, 'render'))).sort()) {
    const name = draft.replace(/\.(md|tsv)$/, ''),
      format = name.split('.').pop()!,
      source = await readFile(join(CORPUS_DIR, 'render', draft), 'utf8'),
      path = join(output, name)
    let bytes: Buffer
    if (format === 'xlsx')
      bytes = await renderXlsx(
        name.replace(/\.xlsx$/, ''),
        source
          .trimEnd()
          .split('\n')
          .map((line) => line.split('\t'))
      )
    else {
      const blocks = parseDraft(source),
        title = blocks.find((block) => block.type === 'heading')?.text ?? name
      if (format === 'pdf') bytes = await renderPdf(app, draftHtml(title, blocks))
      else if (format === 'docx') bytes = await renderDocx(blocks)
      else throw new Error(`Unsupported render draft: ${draft}`)
    }
    await writeFile(path, bytes)
    entries.push({ kind: 'file', name, format, path, text: texts.get(name)! })
  }
  for (const file of (await readdir(join(CORPUS_DIR, 'notes'))).sort()) {
    const spec = JSON.parse(await readFile(join(CORPUS_DIR, 'notes', file), 'utf8')) as CornellNoteSpec
    entries.push({ kind: 'note', name: spec.title, format: 'cornell-note', doc: cornellDoc(spec), text: texts.get(spec.title)! })
  }
  return entries
}
