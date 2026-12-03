import type { SourceKind } from './types'
import type { SourceCapabilities } from './ragCore'
import { CODE_EXTS } from './attachments'

export interface FormatInfo {
  kind: SourceKind
  parser: string | null
  label: string
  note?: { zh: string; en: string }
}
export const CURRENT_PARSE_VERSION = 3
const legacy = {
  zh: '暂时读不了旧版 .xls / .ppt 的内容。在 Excel / PowerPoint 里另存为 .xlsx / .pptx 后重新导入即可。',
  en: "Legacy .xls / .ppt content can't be read yet. Save it as .xlsx / .pptx and import again."
}
const group = (exts: string[], kind: SourceKind, label: string, parser: string | null = null): Record<string, FormatInfo> =>
  Object.fromEntries(exts.map((ext) => [ext, { kind, label, parser }]))

export const FORMATS: Record<string, FormatInfo> = {
  ...group(['pdf'], 'pdf', 'PDF', 'parsePdf'),
  ...group(['epub'], 'book', 'EPUB', 'parseEpub'),
  ...group(['mobi', 'azw3'], 'book', '电子书'),
  ...group(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'], 'video', '视频'),
  ...group(['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac'], 'audio', '音频'),
  ...group(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic', 'avif'], 'image', '图片'),
  ...group(['doc'], 'document', 'Word', 'parseDoc'),
  ...group(['docx'], 'document', 'Word', 'parseDocx'),
  ...group(['txt', 'md', 'markdown'], 'document', '文本', 'segmentTextFile'),
  ...group(['html', 'htm'], 'document', '网页', 'parseHtml'),
  ...group(['xlsx'], 'document', 'Excel', 'parseXlsx'),
  ...group(['csv'], 'document', 'CSV', 'parseCsv'),
  ...group(['pptx'], 'document', 'PowerPoint', 'parsePptx'),
  xls: { kind: 'document', parser: null, label: 'Excel', note: legacy },
  ppt: { kind: 'document', parser: null, label: 'PowerPoint', note: legacy },
  ...group(CODE_EXTS, 'document', '代码', 'parseCode')
}

/** Format registration selects candidates; only per-file/current-engine facts establish ability. */
export function unmeasuredSourceCapabilities(): SourceCapabilities {
  return {
    parse: { status: 'unknown', reasonCode: 'CAPABILITY_NOT_MEASURED' },
    preview: { status: 'unknown', reasonCode: 'CAPABILITY_NOT_MEASURED' },
    locate: { status: 'unknown', reasonCode: 'CAPABILITY_NOT_MEASURED' },
    edit: { status: 'unknown', reasonCode: 'CAPABILITY_NOT_MEASURED' }
  }
}

export function isCapabilityUnknown(capability: SourceCapabilities[keyof SourceCapabilities]): boolean {
  // Read existing persisted capabilities without turning their old unknown sentinel into a failure.
  return capability.status === 'unknown' || (capability.status === 'unavailable' && capability.reasonCode === 'CAPABILITY_NOT_MEASURED')
}

/** Parsing/preview classification does not imply precise location or editability. */
export function classifySourceCapabilities(
  capabilities: SourceCapabilities
): 'supported' | 'partial' | 'preview_only' | 'unprocessable' | 'unknown' {
  if (isCapabilityUnknown(capabilities.parse)) return 'unknown'
  if (capabilities.parse.status === 'supported') return 'supported'
  if (capabilities.parse.status === 'partial') return 'partial'
  if (isCapabilityUnknown(capabilities.preview)) return 'unknown'
  if (capabilities.preview.status === 'supported' || capabilities.preview.status === 'partial') return 'preview_only'
  return 'unprocessable'
}
