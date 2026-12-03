import { readFile } from 'node:fs/promises'
import { openOffice, readXml, elements, relationshipPath, type Xml } from '../main/services/parsers/ooxml'
import { nativeText } from '../main/services/parsers/nativeText'
import { chunkBlocks } from '../main/lib/chunker'
import { htmlBlocks } from './htmlBlocks'
import {
  createNativeArtifact,
  nativeParseResult,
  type NativeNode,
  type NativeParseOptions,
  type NativeParseResult
} from '../main/services/parsers/nativeDocument'
import type { Segment } from './parsers'

export async function parseHtml(path: string, options: NativeParseOptions): Promise<NativeParseResult>
export async function parseHtml(path: string): Promise<{ title: string; segments: Segment[] }>
export async function parseHtml(
  path: string,
  options?: NativeParseOptions
): Promise<{ title: string; segments: Segment[] } | NativeParseResult> {
  const bytes = await readFile(path),
    captured = options ? nativeText(bytes) : null,
    html = captured?.text ?? bytes.toString('utf8')
  if (options) {
    const nodes: NativeNode[] = [
      {
        key: 'html',
        parent: null,
        kind: 'document',
        text: null,
        location: { kind: 'source', precision: 'source', validationStatus: 'verified' },
        issues: [],
        document: { role: 'document', links: [] }
      }
    ]
    htmlBlocks(html, { nodes, prefix: 'html/', parent: 'html' })
    return nativeParseResult(
      createNativeArtifact('html', bytes, { name: 'jiwei-document-structure', version: 'structure-v1' }, nodes, {
        html,
        encoding: captured!.metadata,
        coordinates: 'parsed static DOM paths, not live webpage positions'
      }),
      options
    )
  }
  const { parseHTML } = await import('linkedom')
  const { Readability } = await import('@mozilla/readability')
  const { document } = parseHTML(html)
  const article = new Readability(document as never).parse()
  const blocks = htmlBlocks(article?.content ?? html)
  return {
    title: article?.title ?? document.title ?? '',
    segments: chunkBlocks(blocks, { locatorOf: (b) => ({ type: 'FragmentSelector', value: `block=${blocks.indexOf(b)}` }) })
  }
}

export async function parseEpub(path: string, progress: (p: number) => void): Promise<Segment[]>
export async function parseEpub(path: string, progress: (p: number) => void, options: NativeParseOptions): Promise<NativeParseResult>
export async function parseEpub(
  path: string,
  progress: (p: number) => void,
  options?: NativeParseOptions
): Promise<Segment[] | NativeParseResult> {
  if (options) {
    const bytes = await readFile(path),
      zip = await openOffice(bytes),
      container = await readXml(zip, 'META-INF/container.xml')
    const roots = elements((container.container as Xml | undefined)?.rootfiles).flatMap((r) => elements(r.rootfile))
    const opfPath = roots.find((r) => r['@_media-type'] === 'application/oebps-package+xml')?.['@_full-path']
    if (typeof opfPath !== 'string' || relationshipPath('_root', opfPath) !== opfPath) throw new Error('EPUB_PACKAGE_INVALID')
    const opf = await readXml(zip, opfPath),
      pkg = opf.package as Xml | undefined
    if (!pkg) throw new Error('EPUB_PACKAGE_INVALID')
    const manifest = elements((pkg.manifest as Xml | undefined)?.item),
      spine = elements((pkg.spine as Xml | undefined)?.itemref)
    const byId = new Map(manifest.map((item) => [String(item['@_id']), item]))
    if (byId.size !== manifest.length || !spine.length) throw new Error('EPUB_PACKAGE_INVALID')
    const nodes: NativeNode[] = [
        {
          key: 'epub',
          parent: null,
          kind: 'document',
          text: null,
          location: { kind: 'source', precision: 'source', validationStatus: 'verified' },
          issues: [],
          document: { role: 'document', links: [] }
        }
      ],
      parts: Record<string, Uint8Array> = {}
    for (const name of ['META-INF/container.xml', opfPath]) parts[name] = await zip.file(name)!.async('uint8array')
    for (const [index, item] of spine.entries()) {
      const entry = byId.get(String(item['@_idref']))
      if (!entry || typeof entry['@_href'] !== 'string') throw new Error('EPUB_SOURCE_PART_MISSING')
      const part = relationshipPath(opfPath, decodeURIComponent(entry['@_href'])),
        file = zip.file(part)
      if (!file) throw new Error('EPUB_SOURCE_PART_MISSING')
      parts[part] = await file.async('uint8array')
      const html = nativeText(parts[part]).text,
        key = 'epub/chapter/' + index
      nodes.push({
        key,
        parent: 'epub',
        kind: 'section',
        text: null,
        location: { kind: 'field', fieldPath: [part], start: 0, end: 0, precision: 'unit', validationStatus: 'verified' },
        issues: [],
        document: { role: 'chapter', links: [] }
      })
      htmlBlocks(html, { nodes, prefix: part + '/', parent: key })
      progress((index + 1) / spine.length)
    }
    nodes[0].issues.push('EPUB_NONSPINE_ASSETS_NOT_INTERPRETED')
    return nativeParseResult(
      createNativeArtifact('epub', bytes, { name: 'jiwei-document-structure', version: 'structure-v1' }, nodes, {
        parts,
        manifest,
        spine,
        coordinates: 'EPUB spine and static DOM snapshot paths'
      }),
      options
    )
  }
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(await readFile(path))
  const container = await zip.file('META-INF/container.xml')?.async('string')
  const opfPath = container?.match(/full-path="([^"]+)"/)?.[1]
  if (!opfPath) throw new Error('无效的 EPUB 文件')
  const opf = (await zip.file(opfPath)?.async('string')) ?? ''
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
  const manifest = new Map<string, string>()
  for (const m of opf.matchAll(/<item\b[^>]*>/g)) {
    const id = m[0].match(/\bid="([^"]+)"/)?.[1]
    const href = m[0].match(/\bhref="([^"]+)"/)?.[1]
    if (id && href) manifest.set(id, decodeURIComponent(href))
  }
  const spine = [...opf.matchAll(/<itemref\b[^>]*idref="([^"]+)"/g)].map((m) => m[1])
  const out: Segment[] = []
  for (let i = 0; i < spine.length; i++) {
    const href = manifest.get(spine[i])
    const html = href ? await zip.file(base + href)?.async('string') : null
    if (!html) continue
    const blocks = htmlBlocks(html)
    out.push(...chunkBlocks(blocks, { locatorOf: () => ({ type: 'FragmentSelector', value: `chapter=${i + 1}` }) }))
    progress((i + 1) / spine.length)
  }
  return out
}
