import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { FORMATS } from '../../src/shared/formats'
import { hashQ0 } from './ragQ0'

export const semanticDimensions = ['structure', 'coverage', 'location', 'encoding', 'semantics', 'reparse'] as const
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const dependencySchema = z.strictObject({
  key: z.string().min(1).max(200),
  kind: z.enum(['annotations', 'linked_original']),
  path: z.string().min(1),
  originalHash: hash,
  privacy: z.enum(['local_only', 'cloud_authorized']),
  bytes: z.number().int().nonnegative().nullable().optional()
})
const sourceSchema = z
  .strictObject({
    key: z.string().min(1).max(200),
    path: z.string().min(1).nullable(),
    format: z.string().min(1).max(32),
    kind: z.enum(['file', 'native_note']).default('file'),
    originalHash: hash.nullable(),
    origin: z.enum(['authored_fixture', 'user_authorized_real_file']),
    privacy: z.enum(['local_only', 'cloud_authorized']),
    dependencies: z.array(dependencySchema).max(1000).optional(),
    bytes: z.number().int().nonnegative().nullable().optional(),
    unavailableReason: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]+$/)
      .optional()
  })
  .refine(
    (source) =>
      source.path === null
        ? source.originalHash === null && !!source.unavailableReason
        : source.originalHash !== null && !source.unavailableReason,
    'Unavailable originals require an explicit reason, never a fabricated hash'
  )
const factSchema = z.strictObject({
  id: z.string().min(1).max(200),
  quote: z.string().min(1),
  required: z.array(z.string().min(1)).min(1),
  // Opt-in, frozen before candidate generation. Written originals stay literal.
  textMatching: z.enum(['literal-v1', 'en-speech-cardinal-case-v1']).optional(),
  // Keep earlier frozen annotations readable; new originals use the actual
  // SourceSpanRef view contract (original/machine/corrected/auxiliary).
  view: z.enum(['original', 'machine', 'corrected', 'auxiliary', 'annotation', 'ocr', 'transcript']).optional(),
  cell: z
    .strictObject({
      address: z.string().min(1),
      formula: z.string().nullable().optional(),
      cachedValue: z.union([z.string(), z.number().finite(), z.boolean(), z.null()]).optional(),
      mergeRange: z.string().nullable().optional()
    })
    .optional(),
  location: z.strictObject({
    kind: z.enum(['page', 'sheet', 'slide', 'code', 'text', 'field', 'native', 'media', 'block', 'message', 'source']),
    page: z.number().int().positive().optional(),
    sheetName: z.string().min(1).optional(),
    region: z.string().min(1).optional(),
    slide: z.number().int().positive().optional(),
    fieldPath: z.array(z.union([z.string(), z.number().int().nonnegative()])).optional(),
    blockId: z.string().min(1).optional()
  })
})
const goldSchema = z
  .strictObject({
    state: z.enum(['draft', 'human_confirmed']),
    author: z.string().min(1),
    basis: z.string().min(1),
    confirmedAt: z.number().int().positive().optional(),
    facts: z.array(factSchema).min(1),
    question: z.string().min(1).max(8000),
    expectedAnswer: z.string().min(1)
  })
  .refine((gold) => gold.state !== 'human_confirmed' || gold.confirmedAt !== undefined, 'Human confirmation requires its recorded time')
const caseSchema = z.strictObject({
  id: z.string().min(1).max(200),
  sourceKey: z.string().min(1).max(200),
  scenario: z.string().min(1).max(200),
  expectedCapability: z.enum(['supported', 'partial', 'unprocessable']),
  gold: goldSchema
})
const inputSchema = z
  .strictObject({
    version: z.string().min(1).max(200),
    sources: z.array(sourceSchema).min(1),
    cases: z.array(caseSchema).min(1)
  })
  .superRefine((input, context) => {
    const sources = new Set(input.sources.map((source) => source.key))
    if (
      sources.size !== input.sources.length ||
      new Set(input.cases.map((item) => item.id)).size !== input.cases.length ||
      input.cases.some((item) => !sources.has(item.sourceKey))
    )
      context.addIssue({ code: 'custom', message: 'Unique cases and exact original source bindings are required' })
    for (const item of input.cases)
      if (new Set(item.gold.facts.map((fact) => fact.id)).size !== item.gold.facts.length)
        context.addIssue({ code: 'custom', message: 'Duplicate original fact' })
    for (const item of input.cases) {
      const source = input.sources.find((source) => source.key === item.sourceKey)
      for (const fact of item.gold.facts)
        if (
          fact.textMatching === 'en-speech-cardinal-case-v1' &&
          (fact.location.kind !== 'media' || !source || !['audio', 'video'].includes(FORMATS[source.format]?.kind))
        )
          context.addIssue({ code: 'custom', message: 'Speech matching requires an audio/video original and a media fact' })
    }
    for (const source of input.sources)
      if (new Set(source.dependencies?.map((dependency) => dependency.key)).size !== (source.dependencies?.length ?? 0))
        context.addIssue({ code: 'custom', message: 'Duplicate original dependency' })
  })
export type SemanticCorpusInput = z.input<typeof inputSchema>
export type SemanticCase = z.infer<typeof caseSchema>
export type SemanticFact = z.infer<typeof factSchema>
export type SemanticCorpus = z.infer<typeof inputSchema> & { schemaVersion: 1; corpusHash: string }
export type SemanticDimension = (typeof semanticDimensions)[number]
export type SemanticStatus = 'passed' | 'failed' | 'blocked' | 'not_run' | 'invalidated' | 'unscored'
const observationSchema = z
  .strictObject({
    caseId: z.string().min(1),
    dimension: z.enum(semanticDimensions),
    status: z.enum(['passed', 'failed', 'blocked', 'not_run', 'invalidated', 'unscored']),
    originalHash: hash.nullable(),
    dependencyHashes: z
      .array(z.strictObject({ key: z.string().min(1).max(200), originalHash: hash }))
      .max(1000)
      .optional(),
    reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
    basis: z.enum(['real_pipeline', 'real_model', 'human']),
    witnesses: z.array(z.string().min(1)),
    capability: z
      .strictObject({ status: z.enum(['supported', 'partial', 'unavailable', 'unknown']), reasonCode: z.string().optional() })
      .optional(),
    model: z.strictObject({ kind: z.enum(['local', 'cloud']), id: z.string().min(1), responseHash: hash }).optional()
  })
  .refine((row) => row.status !== 'passed' || row.witnesses.length > 0, 'Passing observations require actual witnesses')
export type SemanticObservation = z.infer<typeof observationSchema>

function identity(input: z.infer<typeof inputSchema>) {
  return {
    schemaVersion: 1,
    version: input.version,
    sources: input.sources.map(({ path: _path, dependencies, ...source }) => ({
      ...source,
      ...(dependencies ? { dependencies: dependencies.map(({ path: _dependencyPath, ...dependency }) => dependency) } : {})
    })),
    cases: input.cases,
    dimensions: semanticDimensions
  }
}
function assertFrozen(corpus: SemanticCorpus) {
  const { schemaVersion, corpusHash, ...payload } = corpus
  if (schemaVersion !== 1 || hashQ0(identity(inputSchema.parse(payload))) !== corpusHash) throw new Error('SEMANTIC_CORPUS_CHANGED')
}
/** Hash the independently prepared originals before any candidate is produced.
 * Paths are runtime bindings; gold, privacy and all expected cells are hashed. */
export async function freezeSemanticCorpus(raw: SemanticCorpusInput): Promise<SemanticCorpus> {
  const input = inputSchema.parse(raw)
  for (const source of input.sources) {
    source.bytes = source.path === null ? null : await verifyOriginalFile({ ...source, path: source.path })
    for (const dependency of source.dependencies ?? []) dependency.bytes = await verifyOriginalFile(dependency)
  }
  return { ...input, schemaVersion: 1, corpusHash: hashQ0(identity(input)) }
}

async function verifyOriginalFile(original: { path: string; originalHash: string | null; bytes?: number | null }) {
  if (!isAbsolute(original.path)) throw new Error('SEMANTIC_ABSOLUTE_ORIGINAL_REQUIRED')
  const before = await lstat(original.path, { bigint: true })
  if (!before.isFile()) throw new Error('SEMANTIC_REGULAR_ORIGINAL_REQUIRED')
  const digest = createHash('sha256')
  for await (const bytes of createReadStream(original.path)) digest.update(bytes)
  const after = await lstat(original.path, { bigint: true })
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
    throw new Error('SEMANTIC_ORIGINAL_CHANGED')
  if (
    digest.digest('hex') !== original.originalHash ||
    (original.bytes !== undefined && original.bytes !== null && BigInt(original.bytes) !== before.size)
  )
    throw new Error('SEMANTIC_ORIGINAL_HASH_MISMATCH')
  if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('SEMANTIC_ORIGINAL_SIZE_UNREPRESENTABLE')
  return Number(before.size)
}

/** Compare independently frozen input-owner records with the actual current
 * owner, never with parser artifacts, candidate text or expected output. */
export function verifySemanticDependencies(corpus: SemanticCorpus, sourceKey: string, observed: Record<string, Uint8Array | string>) {
  assertFrozen(corpus)
  const source = corpus.sources.find((source) => source.key === sourceKey)
  if (!source) throw new Error('SEMANTIC_FOREIGN_SOURCE')
  return (source.dependencies ?? []).map((dependency) => {
    const bytes = observed[dependency.key]
    if (bytes === undefined) throw new Error('SEMANTIC_DEPENDENCY_NOT_VERIFIED')
    const originalHash = createHash('sha256').update(bytes).digest('hex')
    if (originalHash !== dependency.originalHash) throw new Error('SEMANTIC_DEPENDENCY_CHANGED')
    return { key: dependency.key, originalHash }
  })
}

export function mayAnswerSemanticCase(corpus: SemanticCorpus, caseId: string, destination: 'local' | 'cloud'): boolean {
  assertFrozen(corpus)
  const item = corpus.cases.find((item) => item.id === caseId)
  if (!item) throw new Error('SEMANTIC_FOREIGN_CELL')
  const source = corpus.sources.find((source) => source.key === item.sourceKey)!
  return (
    source.originalHash !== null &&
    (destination === 'local' ||
      (source.privacy === 'cloud_authorized' &&
        (source.dependencies ?? []).every((dependency) => dependency.privacy === 'cloud_authorized')))
  )
}

function dependencyState(source: SemanticCorpus['sources'][number], actual: SemanticObservation | undefined) {
  const expected = source.dependencies ?? [],
    observed = actual?.dependencyHashes
  if (expected.length && !observed) return 'missing'
  const hashes = new Map(observed?.map((dependency) => [dependency.key, dependency.originalHash]))
  return hashes.size === expected.length &&
    hashes.size === (observed?.length ?? 0) &&
    expected.every((dependency) => hashes.get(dependency.key) === dependency.originalHash)
    ? 'verified'
    : 'changed'
}

/** A test report, not the product's evaluation/gate service. Missing engines,
 * missing observations and source drift keep their original expected cells. */
export function semanticReport(corpus: SemanticCorpus, raw: SemanticObservation[]) {
  assertFrozen(corpus)
  const observations = new Map<string, SemanticObservation>(),
    cases = new Map(corpus.cases.map((item) => [item.id, item])),
    sources = new Map(corpus.sources.map((source) => [source.key, source]))
  for (const value of raw) {
    const row = observationSchema.parse(value),
      item = cases.get(row.caseId),
      key = `${row.caseId}:${row.dimension}`
    if (!item) throw new Error('SEMANTIC_FOREIGN_CELL')
    if (observations.has(key)) throw new Error('SEMANTIC_DUPLICATE_CELL')
    if (row.status === 'passed' && sources.get(item.sourceKey)!.originalHash === null) throw new Error('SEMANTIC_ORIGINAL_UNAVAILABLE')
    if (row.status === 'passed' && row.dimension === 'semantics') {
      if (row.basis === 'real_pipeline' || (row.basis === 'real_model' && !row.model)) throw new Error('SEMANTIC_MODEL_OR_HUMAN_REQUIRED')
      if (row.model?.kind === 'cloud' && !mayAnswerSemanticCase(corpus, item.id, 'cloud')) throw new Error('SEMANTIC_CLOUD_NOT_AUTHORIZED')
    }
    observations.set(key, row)
  }
  const cells = corpus.cases.flatMap((item) =>
      semanticDimensions.map((dimension) => {
        const actual = observations.get(`${item.id}:${dimension}`),
          source = sources.get(item.sourceKey)!,
          dependencies = dependencyState(source, actual)
        return {
          caseId: item.id,
          sourceKey: source.key,
          format: source.format,
          scenario: item.scenario,
          dimension,
          originalHash: source.originalHash,
          status: !source.originalHash
            ? ('blocked' as const)
            : actual && actual.originalHash !== source.originalHash
              ? ('invalidated' as const)
              : actual && dependencies === 'changed'
                ? ('invalidated' as const)
                : actual?.status === 'passed' && dependencies === 'missing'
                  ? ('unscored' as const)
                  : (actual?.status ?? ('not_run' as const)),
          reasonCode: !source.originalHash
            ? source.unavailableReason!
            : actual && actual.originalHash !== source.originalHash
              ? 'ORIGINAL_HASH_CHANGED'
              : actual && dependencies === 'changed'
                ? 'ORIGINAL_DEPENDENCY_CHANGED'
                : actual?.status === 'passed' && dependencies === 'missing'
                  ? 'ORIGINAL_DEPENDENCIES_UNVERIFIED'
                  : (actual?.reasonCode ?? 'NOT_EXECUTED'),
          observation: actual ?? null
        }
      })
    ),
    counts = { expected: cells.length, passed: 0, failed: 0, blocked: 0, not_run: 0, invalidated: 0, unscored: 0 }
  cells.forEach((cell) => counts[cell.status]++)
  const confirmed = corpus.cases.filter((item) => item.gold.state === 'human_confirmed').length
  const capabilities = corpus.cases.map((item) => {
    const actual = observations.get(`${item.id}:structure`)?.capability ?? null
    return {
      caseId: item.id,
      expected: item.expectedCapability,
      actual,
      meetsExpectation:
        actual !== null &&
        (actual.status === item.expectedCapability || (item.expectedCapability === 'unprocessable' && actual.status === 'unavailable'))
    }
  })
  return {
    schemaVersion: 1 as const,
    corpusHash: corpus.corpusHash,
    counts,
    goldReview: { expected: corpus.cases.length, confirmed, draft: corpus.cases.length - confirmed },
    capabilities,
    qualityAccepted:
      counts.passed === counts.expected && confirmed === corpus.cases.length && capabilities.every((item) => item.meetsExpectation),
    cells
  }
}
