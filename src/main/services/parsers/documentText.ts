import { structuredTextBlocks } from '../../lib/structuredText'
import { createNativeArtifact, nativeHash, type NativeNode } from './nativeDocument'
import { nativeText } from './nativeText'

/** Uses the existing document structure owner before legacy physical chunking. */
export function documentTextArtifact(source: Uint8Array, format: 'md' | 'txt' | 'doc', parts?: Record<string, string>) {
  const decoded = format !== 'doc' ? nativeText(source) : null
  const originals = parts ?? { body: decoded!.text }
  const nodes: NativeNode[] = [
    {
      key: 'document',
      parent: null,
      kind: 'document',
      text: null,
      location: { kind: 'source', precision: 'source', validationStatus: 'verified' },
      locations: [
        { kind: 'native', recordId: 'document-stream-root', precision: 'unit', validationStatus: 'verified' },
        { kind: 'source', precision: 'source', validationStatus: 'verified' }
      ],
      issues: format === 'doc' ? ['DOC_HEURISTIC_STRUCTURE'] : [],
      document: { role: 'document', links: [] }
    }
  ]
  for (const [part, text] of Object.entries(originals)) {
    const normalized: string[] = [],
      originalOffsets = [0],
      partDecoded = decoded && text === decoded.text ? decoded : null
    for (let offset = 0; offset < text.length; offset++) {
      if (text[offset] === '\r') {
        if (text[offset + 1] === '\n') offset++
        normalized.push('\n')
      } else normalized.push(text[offset])
      originalOffsets.push(offset + 1)
    }
    const searchable = normalized.join(''),
      originalRange = (start: number, end: number) => partDecoded!.range(originalOffsets[start], originalOffsets[end])
    const partKey = 'part/' + part
    nodes.push({
      key: partKey,
      parent: 'document',
      kind: 'section',
      text: null,
      location: { kind: 'field', fieldPath: [part], start: 0, end: 0, precision: 'unknown', validationStatus: 'unverified' },
      // This immutable parser stream has a unique native identity. It does
      // not acquire file/page coordinates from that identity; retain the
      // original unknown field geometry separately for honest location UI.
      locations: [
        {
          kind: 'native',
          recordId: nativeHash(Buffer.from('document-stream:' + partKey)),
          precision: 'unit',
          validationStatus: 'verified'
        },
        { kind: 'field', fieldPath: [part], start: 0, end: 0, precision: 'unknown', validationStatus: 'unverified' }
      ],
      issues: [],
      document: { role: part === 'footnotes' ? 'footnote' : 'section', links: [] }
    })
    let cursor = 0
    for (const [index, block] of structuredTextBlocks(text, { documentStructure: true }).entries()) {
      const key = partKey + '/' + index,
        body = block.type === 'table' ? null : block.text
      // Literal prose comes with the splitter's actual occurrence boundaries.
      // Equal text elsewhere does not invalidate that proof. Other blocks keep
      // the conservative unique-match fallback; a substituted part never gains
      // original coordinates because it has no partDecoded binding.
      const range = block.sourceRange,
        literal =
          body !== null &&
          range &&
          range.start >= 0 &&
          range.end <= searchable.length &&
          range.end > range.start &&
          searchable.slice(range.start, range.end) === body,
        start = body === null ? -1 : literal ? range.start : searchable.indexOf(body, cursor),
        verified = literal || (start >= 0 && searchable.indexOf(body!) === start && searchable.indexOf(body!, start + 1) < 0)
      if (start >= 0) cursor = start + body!.length
      const location =
        partDecoded && verified
          ? {
              kind: 'text' as const,
              start: originalRange(start, start + body!.length).codepointStart,
              end: originalRange(start, start + body!.length).codepointEnd,
              precision: 'exact' as const,
              validationStatus: 'verified' as const
            }
          : {
              kind: 'field' as const,
              fieldPath: [part, index],
              start: 0,
              end: [...(body ?? '')].length,
              precision: 'unknown' as const,
              validationStatus: 'unverified' as const
            }
      if (block.type === 'table') {
        nodes.push({
          key,
          parent: partKey,
          kind: 'table',
          text: null,
          location,
          issues: ['DOCUMENT_TABLE_NATIVE_GRID_UNVERIFIED'],
          document: { role: 'table', links: [] }
        })
        if (block.caption)
          nodes.push({
            key: key + '/caption',
            parent: key,
            kind: 'paragraph',
            text: block.caption,
            location,
            issues: ['DOCUMENT_CAPTION_ASSOCIATION_INFERRED'],
            document: { role: 'caption', links: [{ target: key, type: 'annotates', basis: 'parser', validationState: 'suggested' }] }
          })
        const rows = [...(block.header ? [block.header] : []), ...block.rows]
        for (const [r, cells] of rows.entries())
          for (const [c, value] of cells.entries())
            nodes.push({
              key: key + `/${r}/${c}`,
              parent: key,
              kind: 'cell',
              text: value,
              location,
              issues: [
                'DOCUMENT_TABLE_NATIVE_GRID_UNVERIFIED',
                ...(r > 0 && block.header && c >= block.header.length ? ['DOCUMENT_TABLE_HEADER_MAPPING_UNVERIFIED'] : [])
              ],
              document: {
                role: r === 0 && block.header ? 'table_header' : 'table_cell',
                // The block owner preserves values, but does not prove a native
                // merged-cell grid. Never invent a header for a wider body row.
                links:
                  r > 0 && block.header && c < block.header.length
                    ? [{ target: key + `/0/${c}`, type: 'requires_header', basis: 'parser', validationState: 'suggested' }]
                    : []
              }
            })
      } else {
        const items = block.listItems ?? [],
          isList = items.length > 0
        nodes.push({
          key,
          parent: partKey,
          kind: isList ? 'section' : block.type === 'code' ? 'code' : 'paragraph',
          text: isList ? null : block.text,
          location,
          issues: partDecoded && verified ? [] : ['DOCUMENT_TEXT_POSITION_UNVERIFIED'],
          document: {
            role: isList ? 'list' : block.type === 'heading' ? 'section_header' : block.type,
            ...(block.type === 'heading' ? { level: block.level } : {}),
            links: []
          }
        })
        if (isList) {
          const ancestors: { key: string; indent: number }[] = []
          for (const [i, item] of items.entries()) {
            while (ancestors.length && ancestors.at(-1)!.indent >= item.indent) ancestors.pop()
            const itemKey = key + '/' + i,
              itemStart = searchable.indexOf(item.text, start < 0 ? 0 : start),
              exact =
                partDecoded &&
                itemStart >= 0 &&
                searchable.indexOf(item.text) === itemStart &&
                searchable.indexOf(item.text, itemStart + 1) < 0
            nodes.push({
              key: itemKey,
              parent: ancestors.at(-1)?.key ?? key,
              kind: 'paragraph',
              text: null,
              location: exact
                ? {
                    kind: 'text',
                    start: originalRange(itemStart, itemStart + item.text.length).codepointStart,
                    end: originalRange(itemStart, itemStart + item.text.length).codepointEnd,
                    precision: 'exact',
                    validationStatus: 'verified'
                  }
                : location,
              issues: exact ? [] : ['LIST_ITEM_POSITION_UNVERIFIED'],
              document: { role: 'list_item', level: ancestors.length + 1, links: [] }
            })
            const container = nodes.at(-1)!
            nodes.push({
              ...container,
              key: itemKey + '/text',
              parent: itemKey,
              text: item.text,
              document: { role: 'text_run', links: [] }
            })
            ancestors.push({ key: itemKey, indent: item.indent })
          }
        }
      }
    }
  }
  return createNativeArtifact(format, source, { name: 'jiwei-document-structure', version: 'structure-v1' }, nodes, {
    parts: originals,
    ...(decoded ? { encoding: decoded.metadata } : {}),
    coordinates:
      format === 'doc'
        ? 'extracted native streams; binary positions unavailable'
        : 'original decoded-text ranges from literal prose boundaries or unique matches; other positions remain unverified'
  })
}
