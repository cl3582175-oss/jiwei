import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({ directory: '', vault: '', databases: 0, providers: 0, requests: 0, files: 0 }))
// Exercise the real Owner's file/protocol admission without opening Electron,
// Native SQLite or an inference provider. Admission stops at the DB boundary.
vi.mock('electron', () => ({ app: { getPath: () => fixture.directory } }))
vi.mock('../../src/main/db', () => ({
  dataDir: () => fixture.vault,
  openDatabase: async () => {
    fixture.databases++
    throw new Error('OFFLINE_DATABASE_BOUNDARY')
  },
  closeDatabase() {},
  getSqlite() {
    throw new Error('NATIVE_DATABASE_MUST_NOT_OPEN')
  }
}))
vi.mock('../../src/main/services/ai/providers', () => ({
  getProviderRow: () => {
    fixture.providers++
    throw new Error('PROVIDER_MUST_NOT_BE_READ')
  }
}))
vi.mock('../../src/main/services/ai/request', () => ({
  createModelRequest: () => {
    fixture.requests++
    throw new Error('MODEL_REQUEST_MUST_NOT_BE_CREATED')
  }
}))
vi.mock('../../src/main/services/knowledgeHealth/access', () => ({
  endpointIdentity() {
    throw new Error('RUNTIME_ACCESS_MUST_NOT_BE_READ')
  }
}))
vi.mock('./ragNativeJudgeRuntime', () => ({
  assertSemanticNativeJudgeRuntime() {
    throw new Error('NATIVE_RUNTIME_MUST_NOT_OPEN')
  }
}))
import { startSemanticJudge } from './ragSemanticJudgeOwner'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'rag-visual-owner-'))
  fixture.vault = join(fixture.directory, 'vault')
  mkdirSync(fixture.vault)
  fixture.databases = fixture.providers = fixture.requests = fixture.files = 0
})
afterEach(() => {
  expect(fixture.providers).toBe(0)
  expect(fixture.requests).toBe(0)
  rmSync(fixture.directory, { recursive: true, force: true })
})
function visualPackage() {
  return {
    protocol: 'q3-independent-visual-judge-v5',
    caseId: 'visual-owner-unit',
    corpusHash: 'c'.repeat(64),
    goldReview: 'draft',
    question: 'What pressure is visible?',
    expectedAnswer: '12 kPa.',
    requiredFacts: [{ id: 'pressure', quote: '12 kPa', required: ['12 kPa'], location: { kind: 'page', page: 1 } }],
    original: {
      sourceKey: 'visual-owner-unit',
      format: 'pdf',
      sha256: 'a'.repeat(64),
      referenceSha256: 'b'.repeat(64),
      referenceProtocol: 'q3-independent-original-visual-reference-v1',
      scope: 'complete_observed_visible_layer',
      rasterBytesVerified: false,
      hiddenLayers: 'unscored',
      logicalReadingOrder: 'unscored',
      citationTextRanges: 'unscored',
      humanAccepted: false,
      blindReview: false,
      pages: [{ page: 1, visibleTextBlocks: ['12 kPa'], historicalRasterSha256: 'd'.repeat(64) }]
    },
    answer: { id: 'saved-answer', content: '12 kPa [1]', sha256: hash('12 kPa [1]') },
    citations: [
      {
        n: 1,
        verification: 'unscored',
        reasonCode: 'VISUAL_CITATION_RANGE_NOT_INDEPENDENTLY_MAPPED',
        declaredLocations: [{ kind: 'page', page: 1, precision: 'unit', validationStatus: 'unverified', revisionId: uuidv7() }]
      }
    ],
    assessment: { citations: null as null | number, total: null as null | number }
  }
}
function freezeRequest(pack: unknown, prefix = 'Frozen independent input: ') {
  const serialized = JSON.stringify(pack),
    frozen = JSON.stringify({ package: pack, prompt: prefix + serialized }),
    inputPath = join(fixture.directory, 'judge-' + fixture.files++ + '.json')
  writeFileSync(inputPath, frozen, { flag: 'wx', mode: 0o600 })
  return {
    directory: fixture.directory,
    providerId: 'offline-provider',
    model: 'deepseek-flash' as const,
    inputPath,
    inputFileSha256: hash(frozen),
    inputHash: hash(serialized)
  }
}

it('admits a frozen V5 visible-only diagnostic to the existing Owner boundary without constructing a model request', async () => {
  await expect(startSemanticJudge(freezeRequest(visualPackage()))).rejects.toThrow('OFFLINE_DATABASE_BOUNDARY')
  expect(fixture.databases).toBe(1)
})

it.each(['scope', 'raster', 'hidden', 'reference-hash', 'empty-pages', 'duplicate-page', 'citation-score', 'total'] as const)(
  'rejects a V5 %s scope escalation before the database or provider boundary',
  async (mutation) => {
    const pack = visualPackage()
    if (mutation === 'scope') pack.original.scope = 'whole_source'
    if (mutation === 'raster') pack.original.rasterBytesVerified = true
    if (mutation === 'hidden') pack.original.hiddenLayers = 'verified'
    if (mutation === 'reference-hash') pack.original.referenceSha256 = ''
    if (mutation === 'empty-pages') pack.original.pages = []
    if (mutation === 'duplicate-page') pack.original.pages.push(structuredClone(pack.original.pages[0]))
    if (mutation === 'citation-score') pack.assessment.citations = 2
    if (mutation === 'total') pack.assessment.total = 8
    await expect(startSemanticJudge(freezeRequest(pack))).rejects.toThrow('SEMANTIC_JUDGE_INPUT_CHANGED')
    expect(fixture.databases).toBe(0)
  }
)

it.each(['file-hash', 'package-hash', 'budget'] as const)('retains the existing %s guard for V5', async (mutation) => {
  const input = freezeRequest(visualPackage(), mutation === 'budget' ? 'x'.repeat(80_001) : undefined)
  if (mutation === 'file-hash') input.inputFileSha256 = '0'.repeat(64)
  if (mutation === 'package-hash') input.inputHash = '0'.repeat(64)
  await expect(startSemanticJudge(input)).rejects.toThrow('SEMANTIC_JUDGE_INPUT_CHANGED')
  expect(fixture.databases).toBe(0)
})

it.each(['q3-original-text-judge-v2', 'q3-independent-office-judge-v3', 'q3-independent-native-judge-v4'])(
  'preserves the existing %s protocol admission before its unchanged runtime checks',
  async (protocol) => {
    await expect(startSemanticJudge(freezeRequest({ protocol }))).rejects.toThrow('OFFLINE_DATABASE_BOUNDARY')
    expect(fixture.databases).toBe(1)
  }
)
