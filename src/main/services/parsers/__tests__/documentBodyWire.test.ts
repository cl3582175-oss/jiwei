import { expect, it } from 'vitest'
import { randomFillSync } from 'node:crypto'
import nativeProfile from '../../../../../resources/parsers/docling/native-host-profile.json'
import { encodeDocumentBody, decodeDocumentBody } from '../documentBodyWire'
import { DOCUMENT_BODY_EXPANDED_LIMIT, DocumentBodyFileSchema } from '../documentProtocol'

it('retains small JSON bytes and their original wire descriptor', () => {
  const original = Buffer.from('{"fact":"完整原文😀"}'),
    encoded = encodeDocumentBody(original)
  expect(encoded.bytes).toEqual(original)
  expect(encoded.descriptor).not.toHaveProperty('encoding')
  expect(decodeDocumentBody(encoded.bytes, encoded.descriptor).equals(original)).toBe(true)
})
it('losslessly transports a complete body above 64 MiB within the fixed decoded bound', () => {
  const original = Buffer.alloc(64 * 1024 * 1024 + 1, 97),
    encoded = encodeDocumentBody(original)
  expect(encoded.bytes.length).toBeLessThan(64 * 1024 * 1024)
  expect(encoded.descriptor.encoding).toBe('gzip-json-v1')
  expect(encoded.descriptor.expandedBytes).toBe(original.length)
  expect(decodeDocumentBody(encoded.bytes, encoded.descriptor).equals(original)).toBe(true)
  expect(() => decodeDocumentBody(encoded.bytes, { ...encoded.descriptor, expandedBytes: 10 })).toThrow()
  expect(() => decodeDocumentBody(encoded.bytes, { ...encoded.descriptor, expandedSha256: 'f'.repeat(64) })).toThrow()
})
it('losslessly transports the complete expanded IR above 128 MiB without changing any bytes', () => {
  const original = Buffer.alloc(224 * 1024 * 1024 + 1, 97)
  original.write('{"text":"')
  original.write('"}', original.length - 2)
  const encoded = encodeDocumentBody(original)
  expect(encoded.descriptor.expandedBytes).toBe(original.length)
  expect(encoded.descriptor.encoding).toBe('gzip-json-v1')
  expect(encoded.bytes.length).toBeLessThan(64 * 1024 * 1024)
  expect(decodeDocumentBody(encoded.bytes, encoded.descriptor).equals(original)).toBe(true)
}, 10000)
it('rejects a compressed body that still exceeds the unchanged 64 MiB wire limit', () => {
  const original = randomFillSync(Buffer.alloc(64 * 1024 * 1024 + 1))
  expect(() => encodeDocumentBody(original)).toThrow('DOCUMENT_BODY_LIMIT')
}, 10000)
it('rejects bodies beyond 256 MiB and does not accept a forged wire hash', () => {
  expect(() => encodeDocumentBody(Buffer.alloc(256 * 1024 * 1024 + 1))).toThrow('DOCUMENT_BODY_LIMIT')
  const encoded = encodeDocumentBody(Buffer.from('{}'))
  expect(() => decodeDocumentBody(encoded.bytes, { ...encoded.descriptor, sha256: 'f'.repeat(64) })).toThrow('DOCUMENT_BODY_HASH_MISMATCH')
})
it('rejects an oversized expanded descriptor before attempting decompression', () => {
  const descriptor = {
    bytes: 1,
    sha256: 'a'.repeat(64),
    encoding: 'gzip-json-v1' as const,
    expandedBytes: 256 * 1024 * 1024,
    expandedSha256: 'b'.repeat(64)
  }
  expect(DocumentBodyFileSchema.safeParse(descriptor).success).toBe(true)
  expect(DocumentBodyFileSchema.safeParse({ ...descriptor, expandedBytes: descriptor.expandedBytes + 1 }).success).toBe(false)
  expect(() => decodeDocumentBody(Buffer.alloc(1), { ...descriptor, expandedBytes: descriptor.expandedBytes + 1 })).toThrow()
  expect(nativeProfile.limits.expandedBodyBytes).toBe(DOCUMENT_BODY_EXPANDED_LIMIT)
})
