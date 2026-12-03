import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { decodeText } from './csv'
import type { SegmentInput } from '../segments'
import { nativeText } from './nativeText'
import { nativeFields } from './nativeFields'
import { createNativeArtifact, nativeHash, nativeParseResult, type NativeParseOptions, type NativeParseResult } from './nativeDocument'
import { codeParseResult, validateCodeOptions } from './codeUnits'

export { CODE_EXTS } from '@shared/attachments'

const LANGUAGE: Record<string, string> = {
  py: 'python',
  js: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  tsx: 'tsx',
  yml: 'yaml',
  rs: 'rust',
  cs: 'csharp',
  rb: 'ruby',
  sh: 'bash',
  h: 'c',
  log: 'text'
}
export async function parseCode(path: string, ext?: string): Promise<SegmentInput[]>
export async function parseCode(path: string, ext: string | undefined, options: NativeParseOptions): Promise<NativeParseResult>
export async function parseCode(
  path: string,
  ext = extname(path).slice(1),
  options?: NativeParseOptions
): Promise<SegmentInput[] | NativeParseResult> {
  if (options) {
    validateCodeOptions(options)
    const bytes = await readFile(path),
      format = ext.toLowerCase()
    if (['json', 'xml', 'yaml', 'yml'].includes(format))
      return (options.codeStructure ? codeParseResult : nativeParseResult)(
        nativeFields(bytes, (format === 'yml' ? 'yaml' : format) as 'json' | 'xml' | 'yaml'),
        options
      )
    const decoded = nativeText(bytes)
    return (options.codeStructure ? codeParseResult : nativeParseResult)(
      createNativeArtifact(
        'code',
        bytes,
        { name: 'jiwei-code-input', version: 'native-v2' },
        [
          {
            key: 'code',
            parent: null,
            kind: 'code',
            text: decoded.text,
            issues: ['SYNTAX_UNAVAILABLE', ...(!decoded.metadata.bomBytes ? ['ENCODING_DETECTED_NOT_DECLARED'] : [])],
            location: {
              kind: 'code',
              fileIdentity: nativeHash(bytes),
              lineStart: 1,
              lineEnd: decoded.metadata.lineStarts.length,
              byteStart: decoded.metadata.bomBytes,
              byteEnd: bytes.length,
              precision: 'unit',
              validationStatus: 'verified'
            }
          }
        ],
        {
          ...decoded.metadata,
          text: decoded.text,
          extension: ext,
          language: LANGUAGE[format] ?? format,
          syntax: 'unavailable',
          range: decoded.range(0, decoded.text.length)
        }
      ),
      options
    )
  }
  const text = decodeText(await readFile(path)).replace(/\r\n/g, '\n')
  if (!text.trim()) return []
  const lines = text.split('\n'),
    segments: SegmentInput[] = []
  for (let i = 0; i < lines.length; i += 120) {
    const body = lines.slice(i, i + 120).join('\n')
    const fence = '`'.repeat(Math.max(3, ...Array.from(body.matchAll(/`{3,}/g), (m) => m[0].length + 1)))
    segments.push({
      kind: 'code',
      text: `${fence}${LANGUAGE[ext] ?? ext}\n${body}\n${fence}`,
      locator: { lineStart: i + 1, lineEnd: Math.min(i + 120, lines.length), value: `lines=${i + 1}-${Math.min(i + 120, lines.length)}` }
    })
  }
  return segments
}
