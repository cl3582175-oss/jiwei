import { lstat, readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { createHash } from 'node:crypto'
import JSZip from 'jszip'
import { XMLValidator } from 'fast-xml-parser'
import { decodeSourceText } from '../../src/shared/sourceText'
import type { SemanticCorpus } from './ragSemanticCorpus'

export type SemanticOriginal = SemanticCorpus['sources'][number]
export const officeRootParts = new Map([
  ['docx', 'word/document.xml'],
  ['pptx', 'ppt/presentation.xml'],
  ['xlsx', 'xl/workbook.xml']
])
const hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex'),
  blocked = (reasonCode: string) => ({ status: 'blocked' as const, reasonCode })

/** Local, hash-bound original reader. No candidate, provider or judge budget. */
export async function readBoundSemanticOriginal(source: Pick<SemanticOriginal, 'path' | 'originalHash'>) {
  if (!source.path || !source.originalHash) return blocked('INDEPENDENT_ORIGINAL_UNAVAILABLE')
  try {
    const stat = await lstat(source.path)
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return blocked('INDEPENDENT_ORIGINAL_RESOURCE_LIMIT')
    const bytes = await readFile(source.path)
    if (bytes.length > 8 * 1024 * 1024) return blocked('INDEPENDENT_ORIGINAL_RESOURCE_LIMIT')
    if (hash(bytes) !== source.originalHash) return blocked('ORIGINAL_HASH_CHANGED')
    return { status: 'ready' as const, bytes }
  } catch {
    return blocked('INDEPENDENT_ORIGINAL_UNREADABLE')
  }
}

/** Post-response integrity must not discard an already completed Owner result.
 * Missing/unreadable/changed inputs invalidate that result without retrying it. */
export async function semanticJudgeInputsStillMatch(
  source: Pick<SemanticOriginal, 'path' | 'originalHash'>,
  reference?: { path: string; sha256: string }
) {
  const original = await readBoundSemanticOriginal(source),
    sidecar = reference ? await readBoundSemanticOriginal({ path: reference.path, originalHash: reference.sha256 }) : null
  return { originalStillMatches: original.status === 'ready', referenceStillMatches: sidecar === null || sidecar.status === 'ready' }
}

/** The same bounded Office V3 archive reader, separated from prompt packaging.
 * All XML/relations are read; binary/visual parts remain uninterpreted. */
export async function readIndependentOfficeOriginal(source: SemanticOriginal) {
  if (source.dependencies?.length) return blocked('INDEPENDENT_ORIGINAL_DEPENDENCIES_UNSUPPORTED')
  const format = source.path ? extname(source.path).slice(1).toLowerCase() : '',
    rootPart = officeRootParts.get(format)
  if (source.kind !== 'file' || !rootPart || source.format !== format) return blocked('INDEPENDENT_ORIGINAL_FORMAT_UNAVAILABLE')
  const read = await readBoundSemanticOriginal(source)
  if (read.status !== 'ready') return read
  const bytes = read.bytes,
    parts: { path: string; sha256: string; text: string }[] = [],
    uninterpretedParts: string[] = []
  try {
    let directoryEnd = -1
    for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset--)
      if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) {
        directoryEnd = offset
        break
      }
    if (
      directoryEnd < 0 ||
      bytes.readUInt16LE(directoryEnd + 4) !== 0 ||
      bytes.readUInt16LE(directoryEnd + 6) !== 0 ||
      bytes.readUInt16LE(directoryEnd + 8) !== bytes.readUInt16LE(directoryEnd + 10)
    )
      return blocked('INDEPENDENT_ORIGINAL_ARCHIVE_AMBIGUOUS')
    const declaredEntries = bytes.readUInt16LE(directoryEnd + 10)
    if (declaredEntries > 20_000) return blocked('INDEPENDENT_ORIGINAL_RESOURCE_LIMIT')
    const zip = await JSZip.loadAsync(bytes),
      entries = Object.values(zip.files)
    if (entries.length !== declaredEntries) return blocked('INDEPENDENT_ORIGINAL_ARCHIVE_AMBIGUOUS')
    if (
      entries.length > 20_000 ||
      entries.reduce(
        (total, entry) => total + ((entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0),
        0
      ) >
        16 * 1024 * 1024
    )
      return blocked('INDEPENDENT_ORIGINAL_RESOURCE_LIMIT')
    if (!zip.file(rootPart)) return blocked('INDEPENDENT_ORIGINAL_FORMAT_UNAVAILABLE')
    let xmlBytes = 0
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const originalName = (entry as unknown as { unsafeOriginalName?: string }).unsafeOriginalName ?? entry.name
      if (originalName !== entry.name || /(?:^|\/)\.\.(?:\/|$)|\\|^[a-z]+:|^\//i.test(originalName))
        return blocked('INDEPENDENT_ORIGINAL_ARCHIVE_PATH')
      if (entry.dir) continue
      if (!/\.(xml|rels)$/i.test(entry.name)) {
        uninterpretedParts.push(entry.name)
        continue
      }
      const original = await entry.async('uint8array')
      xmlBytes += original.length
      if (xmlBytes > 16 * 1024 * 1024) return blocked('INDEPENDENT_ORIGINAL_RESOURCE_LIMIT')
      const decoded = decodeSourceText(original, { allowUtf16: true })
      if (!decoded.exactBytes) return blocked('INDEPENDENT_ORIGINAL_XML_ENCODING_UNVERIFIED')
      if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(decoded.text) || XMLValidator.validate(decoded.text) !== true)
        return blocked('INDEPENDENT_ORIGINAL_XML_INVALID')
      parts.push({ path: entry.name, sha256: hash(original), text: decoded.text })
    }
    return { status: 'ready' as const, parts, uninterpretedParts }
  } catch {
    return blocked('INDEPENDENT_ORIGINAL_UNREADABLE')
  }
}
