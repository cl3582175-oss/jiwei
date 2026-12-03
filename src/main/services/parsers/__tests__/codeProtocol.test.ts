import { expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { DocumentRequestSchema } from '../documentProtocol'

const request = {
  protocol: 'jiwei-document-worker-v2',
  requestId: uuidv7(),
  sourceHash: 'a'.repeat(64),
  binding: {
    rootRef: { vaultId: 'code-test', entityType: 'source', entityId: 'source' },
    snapshotHash: 'a'.repeat(64),
    parserProfileId: uuidv7(),
    revisionId: uuidv7(),
    sourceEpoch: 1,
    policyEpoch: 1,
    recipeId: uuidv7(),
    embeddingProfileId: null
  },
  profileHash: 'b'.repeat(64),
  inventoryHash: 'c'.repeat(64),
  sourceBytes: 20,
  parentPid: 1,
  operation: 'native-semantic',
  format: 'md',
  inputs: {},
  budget: { cpuSeconds: 60, scratchBytes: 128 * 1024 * 1024 }
}
const upstream = { bytes: 200, sha256: 'd'.repeat(64) }

it.each([
  ['py', 'python'],
  ['js', 'javascript'],
  ['jsx', 'javascript'],
  ['ts', 'typescript'],
  ['tsx', 'tsx']
])('accepts only a finite grammar operation for %s', (sourceExtension, language) => {
  expect(DocumentRequestSchema.safeParse({ ...request, operation: 'syntax', format: 'code', sourceExtension, language }).success).toBe(true)
})

it.each([
  { format: 'code', sourceExtension: 'py', language: 'python', inputs: { upstream } },
  { format: 'code', sourceExtension: 'py', language: 'python', syntaxUnavailableReason: 'SOURCE_ENCODING_UNAVAILABLE' },
  { format: 'code', sourceExtension: 'py', language: 'python', syntaxUnavailableReason: 'EMPTY_INPUT', sourceBytes: 0 },
  { format: 'code', sourceExtension: 'log' },
  { format: 'code', sourceExtension: 'rs' },
  { format: 'json', sourceExtension: 'json' },
  { format: 'xml', sourceExtension: 'xml' },
  { format: 'yaml', sourceExtension: 'yml' }
])('accepts a closed source-bound code/field adapter path (%j)', (options) => {
  expect(DocumentRequestSchema.safeParse({ ...request, operation: 'code-semantic', ...options }).success).toBe(true)
})

it('keeps the existing document request valid', () => {
  expect(DocumentRequestSchema.safeParse(request).success).toBe(true)
})

it.each([
  { operation: 'syntax', format: 'code', sourceExtension: 'py' },
  { operation: 'syntax', format: 'code', sourceExtension: 'js', language: 'python' },
  { operation: 'syntax', format: 'code', sourceExtension: 'rs', language: 'rust' },
  { operation: 'syntax', format: 'pdf', sourceExtension: 'py', language: 'python' },
  { operation: 'syntax', format: 'code', sourceExtension: 'py', language: 'python', inputs: { upstream } },
  { operation: 'syntax', format: 'code', sourceExtension: 'py', language: 'python', sourceBytes: 0 },
  { sourceExtension: 'md' },
  { operation: 'code-semantic', format: 'code', sourceExtension: 'py', language: 'python' },
  {
    operation: 'code-semantic',
    format: 'code',
    sourceExtension: 'py',
    language: 'python',
    inputs: { upstream },
    syntaxUnavailableReason: 'EMPTY_INPUT'
  },
  { operation: 'code-semantic', format: 'code', sourceExtension: 'py', language: 'python', syntaxUnavailableReason: 'EMPTY_INPUT' },
  { operation: 'code-semantic', format: 'code', sourceExtension: 'rs', language: 'python' },
  { operation: 'code-semantic', format: 'json', sourceExtension: 'json', inputs: { upstream } },
  { operation: 'code-semantic', format: 'json', sourceExtension: 'xml' },
  { operation: 'code-semantic', format: 'code', sourceExtension: '../py' }
])('rejects cross-format operations, unapproved grammars and ambiguous syntax state (%j)', (options) => {
  expect(DocumentRequestSchema.safeParse({ ...request, ...options }).success).toBe(false)
})
