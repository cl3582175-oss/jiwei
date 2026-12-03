export type SourceTextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gbk'

/** Original text decoding shared by the local reader and format owners. A BOM
 * is a declaration: malformed declared bytes never fall back to another codec.
 * UTF16 is opt-in because existing CST owners require an UTF8 byte space. */
export function decodeSourceText(bytes: Uint8Array, options: { allowUtf16?: boolean } = {}) {
  if (
    (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0 && bytes[3] === 0) ||
    (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff)
  )
    throw new Error('SOURCE_TEXT_ENCODING_UNSUPPORTED')
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null,
    utf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  let encoding: SourceTextEncoding = utf16 ?? 'utf-8',
    text: string
  try {
    if (utf16 && !options.allowUtf16) throw new Error('SOURCE_TEXT_ENCODING_UNSUPPORTED')
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch (cause) {
    if (utf16 || utf8Bom) throw cause
    encoding = 'gbk'
    try {
      text = new TextDecoder('gbk', { fatal: true }).decode(bytes)
    } catch {
      throw new Error('SOURCE_TEXT_DECODE_FAILED')
    }
  }
  const bomBytes = utf16 ? 2 : utf8Bom ? 3 : 0
  let exactBytes = false
  if (encoding === 'utf-8') {
    const encoded = new TextEncoder().encode(text)
    exactBytes = encoded.length === bytes.length - bomBytes && encoded.every((byte, index) => byte === bytes[index + bomBytes])
  } else if (utf16) {
    exactBytes = bytes.length === bomBytes + text.length * 2
    for (let index = 0; exactBytes && index < text.length; index++) {
      const offset = bomBytes + index * 2,
        code = encoding === 'utf-16le' ? bytes[offset] | (bytes[offset + 1] << 8) : (bytes[offset] << 8) | bytes[offset + 1]
      if (code !== text.charCodeAt(index)) exactBytes = false
    }
  }
  return {
    text,
    encoding,
    bomBytes,
    exactBytes,
    encodingBasis: utf16 ? 'UTF16_BOM' : utf8Bom ? 'UTF8_BOM' : encoding === 'utf-8' ? 'FATAL_UTF8_VALIDATION' : 'FATAL_GBK_FALLBACK',
    encodingAmbiguity: !bomBytes
  }
}
