import { afterEach, expect, it, vi } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { createNativeArtifact, nativeHash, readNativeArtifact } from '../nativeDocument'
import { documentSourceIR } from '../sourceIR'

const source = Buffer.from('原件 A😀\r\n尾部')
const context = () => ({
  rootRef: { vaultId: 'fixture', entityType: 'source' as const, entityId: 'decode-once' },
  snapshotHash: nativeHash(source),
  parserProfileId: uuidv7(),
  revisionId: uuidv7()
})
const artifact = () =>
  createNativeArtifact(
    'pdf',
    source,
    { name: 'docling', version: '2.142.1/protocol-v2' },
    [
      {
        key: 'document',
        parent: null,
        kind: 'document',
        text: null,
        location: { kind: 'source', precision: 'unknown', validationStatus: 'unverified' },
        issues: []
      },
      {
        key: 'paragraph/0',
        parent: 'document',
        kind: 'paragraph',
        text: source.toString('utf8'),
        location: { kind: 'page', page: 2, precision: 'unit', validationStatus: 'unverified' },
        issues: ['COVERAGE_NOT_MEASURED']
      }
    ],
    { preserved: source }
  )

afterEach(() => vi.restoreAllMocks())

it('decodes the full artifact once per document adaptation while retaining Unicode maps and uncertain locations', () => {
  const input = artifact(),
    binding = context(),
    decode = vi.spyOn(TextDecoder.prototype, 'decode')
  const ir = documentSourceIR(input, binding)
  expect(ir.nodes.map((node) => node.text)).toEqual([null, source.toString('utf8')])
  expect(ir.nodes[1].nativeRefs[0].location).toMatchObject({ kind: 'page', page: 2, validationStatus: 'unverified' })
  expect(ir.sourceMaps[0]).toMatchObject({
    canonicalStart: 0,
    canonicalEnd: [...source.toString('utf8')].length,
    utf8End: source.byteLength,
    utf16End: source.toString('utf8').length,
    newlineNormalization: 'none'
  })
  expect(ir.contentInventory.expected.state).toBe('unknown')
  expect(ir.issues.map((issue) => issue.code)).toContain('COVERAGE_NOT_MEASURED')
  expect(decode).toHaveBeenCalledTimes(1)
})

it('revalidates changed artifact bytes and context on each public adaptation without trusting a prior decoded copy', () => {
  const input = artifact(),
    binding = context()
  documentSourceIR(input, binding)
  const decoded = readNativeArtifact(input)
  decoded.nodes[1].text = 'A changed copy must not become the original'
  expect(documentSourceIR(input, binding).nodes[1].text).toBe(source.toString('utf8'))
  expect(() => documentSourceIR(input, { ...binding, snapshotHash: 'a'.repeat(64) })).toThrow('NATIVE_SOURCE_HASH_MISMATCH')
  input.bytes[input.bytes.length - 1] ^= 1
  expect(() => documentSourceIR(input, binding)).toThrow('NATIVE_ARTIFACT_HASH_MISMATCH')
})

it('retains document version and payload identity checks even when bytes carry a correct hash', () => {
  const input = artifact(),
    binding = context()
  const value = JSON.parse(Buffer.from(input.bytes).toString('utf8'))
  value.sourceHash = 'a'.repeat(64)
  const bytes = Buffer.from(JSON.stringify(value))
  expect(() => documentSourceIR({ ...input, bytes, hash: nativeHash(bytes) }, binding)).toThrow('NATIVE_ARTIFACT_IDENTITY_MISMATCH')
  const old = createNativeArtifact(
    'pdf',
    source,
    { name: 'pdfjs-dist', version: '6.4.299' },
    [
      {
        key: 'legacy',
        parent: null,
        kind: 'paragraph',
        text: 'legacy',
        location: { kind: 'source', precision: 'unknown', validationStatus: 'unverified' },
        issues: []
      }
    ],
    {}
  )
  expect(() => documentSourceIR(old, binding)).toThrow('DOCUMENT_STRUCTURE_REQUIRED')
})
