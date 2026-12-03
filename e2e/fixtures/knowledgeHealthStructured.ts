export type StructuredProjectionFormat = 'json' | 'xml' | 'yaml' | 'log'

/** Generated parser/model engineering sources, never human quality gold. */
export function structuredProjectionInput(format: StructuredProjectionFormat) {
  const longValue = 'FIRST_LARGE_FIELD。' + '完整条件😀。'.repeat(3600) + 'LAST_LARGE_FIELD',
    facts = ['FIRST_STRUCTURED_FACT', 'MIDDLE_STRUCTURED_FACT', 'LAST_STRUCTURED_FACT']
  if (format === 'json')
    return {
      text:
        '\ufeff{\r\n"rows":[' +
        facts.map((id, i) => JSON.stringify({ id, quantity: i, description: i === 1 ? longValue : '普通条件😀' })).join(',\r\n') +
        '],"dup":"FIRST_DUPLICATE_VALUE","dup":"LAST_DUPLICATE_VALUE","active":false}\r\n',
      longValue,
      facts: [...facts, 'FIRST_DUPLICATE_VALUE', 'LAST_DUPLICATE_VALUE']
    }
  if (format === 'xml')
    return {
      text:
        '<?xml version="1.0" encoding="UTF-8"?>\r\n<rows>' +
        facts
          .map((id, i) => `<row id="${id}"><quantity>${i}</quantity><description>${i === 1 ? longValue : '普通条件😀'}</description></row>`)
          .join('\r\n') +
        '</rows>\r\n',
      longValue,
      facts
    }
  if (format === 'yaml')
    return {
      text:
        'rows:\r\n' +
        facts
          .map((id, i) => `  - id: ${id}\r\n    quantity: ${i}\r\n    description: "${i === 1 ? longValue : '普通条件😀'}"`)
          .join('\r\n') +
        '\r\ndup: FIRST_DUPLICATE_VALUE\r\ndup: LAST_DUPLICATE_VALUE\r\nactive: false\r\n',
      longValue,
      facts: [...facts, 'FIRST_DUPLICATE_VALUE', 'LAST_DUPLICATE_VALUE']
    }
  const trace =
    '2026-10-29T08:00:00Z ERROR FIRST_STRUCTURED_FACT\r\nTraceback:\r\n' +
    Array.from({ length: 260 }, (_, i) => `  File "generated😀.py", line ${i + 1}, in frame_${i + 1}`).join('\r\n') +
    '\r\nValueError: MIDDLE_STRUCTURED_FACT\r\n'
  return { text: trace + '2026-10-29T08:00:01Z INFO LAST_STRUCTURED_FACT\r\n', longValue: trace, facts }
}
