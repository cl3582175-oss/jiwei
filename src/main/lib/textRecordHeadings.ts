/** Return literal record headings in a tab-delimited passage. Line numbers
 * are relative to this excerpt. Adjacent rows do not imply a dependency. */
export function textRecordHeadings(text: string) {
  if (!text.includes('\t') || text.length > 48_000) return []
  const lines = text.split(/\r\n|[\r\n]/u)
  const groups = new Map<string, { line: number; field: string; value: string }[]>()
  const header = /^([ \t]*)([\p{L}][\p{L}\p{N} _/-]{0,31})[ ]*[:：][ ]*([^\t]{1,160})\t+[ ]*([\p{L}][\p{L}\p{N} _/-]{0,31})[ ]*[:：]/u
  for (const [i, line] of lines.entries()) {
    const match = header.exec(line)
    if (!match) continue
    const [, indent, field, value, nextField] = match
    if (!value.trim()) continue
    const key = JSON.stringify([indent, field.trim(), nextField.trim()])
    const rows = groups.get(key) ?? []
    rows.push({ line: i + 1, field: field.trim(), value: value.trim() })
    groups.set(key, rows)
  }
  const rows = [...groups.values()]
    .filter((group) => new Set(group.map((row) => row.value)).size > 1 && group.some((row, i) => i > 0 && row.line > group[i - 1].line + 1))
    .flat()
    .sort((a, b) => a.line - b.line)
  return rows.length <= 12 && Buffer.byteLength(JSON.stringify(rows)) <= 2048 ? rows : []
}
