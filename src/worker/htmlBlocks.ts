import type { NativeNode } from '../main/services/parsers/nativeDocument'
import { parseHTML } from 'linkedom'
import { headingLevel, type DocBlock } from '../main/lib/docBlocks'
import { HIDDEN_HTML, tableBlockFromHtml } from '../main/lib/tableBlocks'

/** Word、保存的 HTML 与 EPUB 共用文档顺序遍历，避免父子块重复抽取。 */
export function htmlBlocks(html: string, native?: { nodes: NativeNode[]; prefix: string; parent: string }): DocBlock[] {
  const { document } = parseHTML(/<html\b/i.test(html) ? html : `<html><body>${html}</body></html>`)
  const out: DocBlock[] = []
  const textOf = (node: Node): string => {
    if (node.nodeType === 3) return node.textContent ?? ''
    if (node.nodeType === 1 && (node as Element).matches(HIDDEN_HTML)) return ''
    if (node.nodeName === 'BR') return '\n'
    return [...node.childNodes].map(textOf).join('')
  }
  const clean = (node: Node): string =>
    textOf(node)
      .replace(/[^\S\n]+/g, ' ')
      .replace(/\n+/g, '\n')
      .trim()
  const paragraph = (text: string): void => {
    if (!text) return
    const level = headingLevel(text)
    out.push(level ? { type: 'heading', level, text } : { type: 'paragraph', text })
  }
  const nativeIds = new Map<string, string | null>(),
    nativeLinks: { key: string; target: string; type: 'refers_to' | 'requires_header' }[] = []
  const nativeByKey = new Map<string, NativeNode>()
  const visit = (node: Node, path: number[] = [], parent = native?.parent ?? '', depth = 0): void => {
    if (depth > 128 || (native && native.nodes.length >= 100000)) throw new Error('DOCUMENT_STRUCTURE_LIMIT')
    if (native) {
      if (node.nodeType === 3) {
        const text = node.textContent ?? ''
        if (text.trim())
          native.nodes.push({
            key: native.prefix + path.join('.'),
            parent,
            kind: 'paragraph',
            text,
            location: {
              kind: 'field',
              fieldPath: [native.prefix, ...path],
              start: 0,
              end: [...text].length,
              precision: 'unit',
              validationStatus: 'unverified'
            },
            issues: ['HTML_DOM_SNAPSHOT_POSITION'],
            document: { role: 'text', links: [] }
          })
        return
      }
      if (node.nodeType !== 1) return
      const element = node as Element
      if (element.matches(HIDDEN_HTML)) return
      const tag = element.tagName.toLowerCase(),
        key = native.prefix + path.join('.')
      const structural =
        [
          'html',
          'body',
          'main',
          'article',
          'section',
          'div',
          'ul',
          'ol',
          'table',
          'thead',
          'tbody',
          'tfoot',
          'tr',
          'figure',
          'dl'
        ].includes(tag) ||
        // Containers are not limited to familiar layout tags: a table in a
        // blockquote or an image in a paragraph still owns distinct source units.
        Boolean(element.querySelector('h1,h2,h3,h4,h5,h6,p,ul,ol,dl,table,pre,figure,img'))
      const role = /^h[1-6]$/.test(tag)
        ? 'section_header'
        : tag === 'li'
          ? 'list_item'
          : ['ul', 'ol'].includes(tag)
            ? 'list'
            : tag === 'th'
              ? 'table_header'
              : tag === 'td'
                ? 'table_cell'
                : tag === 'figcaption' || tag === 'caption'
                  ? 'caption'
                  : tag === 'pre'
                    ? 'code'
                    : tag === 'img'
                      ? 'picture'
                      : tag === 'p'
                        ? 'paragraph'
                        : tag
      const text = structural || tag === 'img' ? null : textOf(element)
      const row: NativeNode = {
        key,
        parent,
        kind:
          tag === 'table'
            ? 'table'
            : tag === 'tr'
              ? 'row'
              : ['th', 'td'].includes(tag)
                ? 'cell'
                : tag === 'img'
                  ? 'image'
                  : tag === 'pre'
                    ? 'code'
                    : structural && !['p', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(tag)
                      ? 'section'
                      : 'paragraph',
        text,
        location: {
          kind: 'field',
          fieldPath: [native.prefix, ...path],
          start: 0,
          end: [...(text ?? '')].length,
          precision: 'unit',
          validationStatus: 'unverified'
        },
        issues: ['HTML_DOM_SNAPSHOT_POSITION', ...(tag === 'img' ? ['HTML_IMAGE_CONTENT_UNAVAILABLE'] : [])],
        ...(tag === 'img' ? { unavailable: true } : {}),
        document: { role, ...(/^h[1-6]$/.test(tag) ? { level: Number(tag[1]) } : {}), links: [] }
      }
      native.nodes.push(row)
      nativeByKey.set(key, row)
      for (const identified of [element, ...(!structural ? [...element.querySelectorAll('[id]')] : [])]) {
        const id = identified.getAttribute('id')
        if (!id) continue
        if (nativeIds.has(id)) {
          const previous = nativeIds.get(id)
          if (previous) nativeByKey.get(previous)?.issues.push('HTML_ID_AMBIGUOUS')
          row.issues.push('HTML_ID_AMBIGUOUS')
          nativeIds.set(id, null)
        } else nativeIds.set(id, key)
      }
      for (const link of [element, ...(!structural ? [...element.querySelectorAll('a[href^="#"]')] : [])]) {
        const href = link.getAttribute('href')
        if (href?.startsWith('#')) nativeLinks.push({ key, target: href.slice(1), type: 'refers_to' })
      }
      for (const header of (element.getAttribute('headers') ?? '').split(/\s+/).filter(Boolean))
        nativeLinks.push({ key, target: header, type: 'requires_header' })
      if (role === 'caption' && ['figure', 'table'].includes(nativeByKey.get(parent)?.document?.role ?? ''))
        row.document!.links.push({ target: parent, type: 'annotates', validationState: 'verified' })
      if (structural) [...element.childNodes].forEach((child, i) => visit(child, [...path, i], key, depth + 1))
      return
    }
    if (node.nodeType === 3) {
      paragraph((node.textContent ?? '').trim())
      return
    }
    if (node.nodeType !== 1) return
    const el = node as Element
    if (el.matches(HIDDEN_HTML)) return
    const tag = el.tagName.toLowerCase()
    if (/^h[1-6]$/.test(tag)) {
      const text = clean(el)
      if (text) out.push({ type: 'heading', level: Number(tag[1]), text })
    } else if (tag === 'table') {
      const block = tableBlockFromHtml(el.outerHTML)
      const previous = out.at(-1)
      if (previous?.type === 'paragraph' && /^(?:表\s*\d|Table\s+\d)/i.test(previous.text) && previous.text.length <= 90) {
        block.caption ??= previous.text
        out.pop()
      }
      if (block.header?.some(Boolean) || block.rows.length) out.push(block)
    } else if (tag === 'ul' || tag === 'ol') {
      const text = [...el.querySelectorAll('li')]
        .filter((li) => li.parentElement === el)
        .map((li) => `- ${clean(li)}`)
        .join('\n')
      if (text) out.push({ type: 'paragraph', text })
    } else if (tag === 'pre') {
      const text = textOf(el)
      if (text.trim()) out.push({ type: 'code', text })
    } else if (['p', 'li', 'blockquote', 'figcaption'].includes(tag)) paragraph(clean(el))
    else [...el.childNodes].forEach((child, i) => visit(child, [...path, i], parent, depth + 1))
  }
  ;[...(document.body ?? document).childNodes].forEach((child, i) => visit(child, [i]))
  if (native)
    for (const link of nativeLinks) {
      const target = nativeIds.get(link.target),
        node = nativeByKey.get(link.key)
      if (target && target !== link.key) node?.document?.links.push({ target, type: link.type, validationState: 'verified' })
      else node?.issues.push('HTML_REFERENCE_UNRESOLVED')
    }
  return out
}
