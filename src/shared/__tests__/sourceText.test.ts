import { expect, it } from 'vitest'
import { decodeSourceText } from '../sourceText'

it('decodes an explicit UTF16 original without granting that byte space to UTF8-only callers', () => {
  const bytes = Uint8Array.from([0xff, 0xfe, 0x61, 0, 0x3d, 0xd8, 0, 0xde, 0x0d, 0, 0x0a, 0])
  expect(() => decodeSourceText(bytes)).toThrow('SOURCE_TEXT_ENCODING_UNSUPPORTED')
  expect(decodeSourceText(bytes, { allowUtf16: true })).toMatchObject({
    text: 'a😀\r\n',
    encoding: 'utf-16le',
    bomBytes: 2,
    exactBytes: true,
    encodingAmbiguity: false
  })
})

it.each([
  [0xff, 0xfe, 0x61],
  [0xfe, 0xff, 0],
  [0xef, 0xbb, 0xbf, 0xd6, 0xd0, 0x41]
])('rejects malformed declared bytes without a fallback encoding: %j', (...bytes) => {
  expect(() => decodeSourceText(Uint8Array.from(bytes), { allowUtf16: true })).toThrow()
})

it('preserves actual GBK text while keeping its interpretation and interior byte map unverified', () => {
  expect(decodeSourceText(Uint8Array.from([0xc3, 0xfb, 0xb3, 0xc6, 44, 118, 10, 0xbc, 0xd7, 44, 50]))).toMatchObject({
    text: '名称,v\n甲,2',
    encoding: 'gbk',
    encodingAmbiguity: true,
    exactBytes: false
  })
})

it('removes the actual UTF8 BOM once and preserves a subsequent literal UFEFF', () => {
  expect(decodeSourceText(new TextEncoder().encode('\ufeff\ufeff甲😀\r\n'))).toMatchObject({
    text: '\ufeff甲😀\r\n',
    bomBytes: 3,
    exactBytes: true
  })
})

it('does not misclassify a longer unsupported UTF32 BOM as a UTF16 declaration', () => {
  expect(() => decodeSourceText(Uint8Array.from([0xff, 0xfe, 0, 0, 0x61, 0, 0, 0]), { allowUtf16: true })).toThrow(
    'SOURCE_TEXT_ENCODING_UNSUPPORTED'
  )
  expect(() => decodeSourceText(Uint8Array.from([0, 0, 0xfe, 0xff, 0, 0, 0, 0x61]), { allowUtf16: true })).toThrow(
    'SOURCE_TEXT_ENCODING_UNSUPPORTED'
  )
})
