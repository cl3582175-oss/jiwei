import { headingLevel, type DocBlock } from './docBlocks'
import { tableBlockFromHtml } from './tableBlocks'

const cells = (line: string): string[] => {
  const body = line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
  return body.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'))
}
const divider = (line: string): boolean => cells(line).every((c) => /^:?-{3,}:?$/.test(c))

/** 识别文字、Markdown 与 Word 纯文本的逐行结构；不执行或保留任意 HTML。 */
export type StructuredDocumentBlock = DocBlock & {
  listItems?: { text: string; indent: number }[]
  /** Literal prose boundaries in the newline-normalized input's UTF-16 space. */
  sourceRange?: { start: number; end: number }
}
export function structuredTextBlocks(text: string, options?: { documentStructure: true }): StructuredDocumentBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const lineStarts = [0]
  for (const line of lines) lineStarts.push(lineStarts.at(-1)! + line.length + 1)
  const out: StructuredDocumentBlock[] = []
  let pending: string[] = [],
    pendingStart = 0,
    pendingEnd = 0
  const flush = (): void => {
    if (pending.length)
      out.push({
        type: 'paragraph',
        text: pending.join('\n'),
        ...(options?.documentStructure
          ? { sourceRange: { start: lineStarts[pendingStart], end: lineStarts[pendingEnd] + lines[pendingEnd].length } }
          : {})
      })
    pending = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (options?.documentStructure && /^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])) {
      flush()
      const items: { text: string; indent: number }[] = []
      while (i < lines.length) {
        const marker = lines[i].match(/^(\s*)(?:[-*+]|\d+[.)])\s+/)
        if (marker) {
          items.push({ text: lines[i], indent: marker[1].replace(/\t/g, '    ').length })
          i++
          continue
        }
        if (items.length && lines[i].trim() && /^\s+/.test(lines[i])) {
          items[items.length - 1].text += '\n' + lines[i]
          i++
          continue
        }
        break
      }
      i--
      out.push({ type: 'paragraph', text: items.map((item) => item.text).join('\n'), listItems: items })
      continue
    }
    if (/^```/.test(line)) {
      flush()
      const code = [lines[i]]
      while (++i < lines.length) {
        code.push(lines[i])
        if (/^```\s*$/.test(lines[i])) break
      }
      out.push({ type: 'code', text: code.join('\n') })
      continue
    }
    if (/<table\b/i.test(line)) {
      flush()
      let source = lines[i]
      const start = source.search(/<table\b/i)
      const before = source.slice(0, start).trim()
      if (before) out.push(...structuredTextBlocks(before))
      source = source.slice(start)
      let depth = 0,
        end = -1,
        scanned = 0
      while (true) {
        const tags = /<\/?table\b[^>]*>/gi
        tags.lastIndex = scanned
        let tag: RegExpExecArray | null
        while ((tag = tags.exec(source))) {
          depth += /^<\//.test(tag[0]) ? -1 : 1
          scanned = tags.lastIndex
          if (depth === 0) {
            end = scanned
            break
          }
        }
        if (end >= 0 || i + 1 >= lines.length) break
        source += '\n' + lines[++i]
      }
      const block = tableBlockFromHtml(end >= 0 ? source.slice(0, end) : source)
      if (block.header?.some(Boolean) || block.rows.length) out.push(block)
      if (end >= 0 && source.slice(end).trim()) out.push(...structuredTextBlocks(source.slice(end)))
      continue
    }
    if (/^\|/.test(line) && lines[i + 1] && divider(lines[i + 1])) {
      flush()
      const header = cells(line),
        rows: string[][] = []
      i += 1
      while (i + 1 < lines.length && /^\s*\|/.test(lines[i + 1])) rows.push(cells(lines[++i]))
      const block: Extract<DocBlock, { type: 'table' }> = { type: 'table', header, rows }
      const previous = out.at(-1)
      if (previous?.type === 'paragraph' && /^(?:表\s*\d|Table\s+\d)/i.test(previous.text) && previous.text.length <= 90) {
        block.caption = previous.text
        out.pop()
      }
      out.push(block)
      continue
    }
    const md = line.match(/^(#{1,6})\s+(.+)$/)
    const level = md ? md[1].length : headingLevel(line)
    if (!line || level) {
      flush()
      if (level) out.push({ type: 'heading', level, text: md?.[2] ?? line })
    } else {
      if (!pending.length) pendingStart = i
      pendingEnd = i
      pending.push(options?.documentStructure ? lines[i] : line)
    }
  }
  flush()
  return out
}
