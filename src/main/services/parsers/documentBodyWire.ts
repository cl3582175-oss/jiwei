import { gzipSync, gunzipSync } from 'node:zlib'
import { DOCUMENT_BODY_EXPANDED_LIMIT, DocumentBodyFileSchema, type DocumentBodyDescriptor } from './documentProtocol'
import { nativeHash } from './nativeDocument'

const WIRE_LIMIT = 64 * 1024 * 1024

/** Complete versioned transport only; this never grants source access or
 * substitutes for the fixed child's actual shared-schema validation. */
export function encodeDocumentBody(input: Uint8Array): { bytes: Buffer; descriptor: DocumentBodyDescriptor } {
  if (!input.length || input.length > DOCUMENT_BODY_EXPANDED_LIMIT) throw new Error('DOCUMENT_BODY_LIMIT')
  const compressed = input.length > WIRE_LIMIT,
    bytes = compressed ? gzipSync(input, { level: 1 }) : Buffer.from(input)
  if (bytes.length > WIRE_LIMIT) throw new Error('DOCUMENT_BODY_LIMIT')
  return {
    bytes,
    descriptor: DocumentBodyFileSchema.parse({
      bytes: bytes.length,
      sha256: nativeHash(bytes),
      ...(compressed ? { encoding: 'gzip-json-v1', expandedBytes: input.length, expandedSha256: nativeHash(input) } : {})
    })
  }
}

export function decodeDocumentBody(input: Uint8Array, supplied: DocumentBodyDescriptor): Buffer {
  const descriptor = DocumentBodyFileSchema.parse(supplied)
  if (input.length !== descriptor.bytes || nativeHash(input) !== descriptor.sha256) throw new Error('DOCUMENT_BODY_HASH_MISMATCH')
  if (descriptor.encoding !== 'gzip-json-v1') return Buffer.from(input)
  let bytes: Buffer
  try {
    bytes = gunzipSync(input, { maxOutputLength: descriptor.expandedBytes! })
  } catch (error) {
    throw new Error('DOCUMENT_BODY_DECODE_LIMIT_OR_INVALID', { cause: error })
  }
  if (bytes.length !== descriptor.expandedBytes || nativeHash(bytes) !== descriptor.expandedSha256)
    throw new Error('DOCUMENT_BODY_HASH_MISMATCH')
  return bytes
}
