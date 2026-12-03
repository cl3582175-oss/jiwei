import type Database from 'better-sqlite3'
import { net } from 'electron'
import { z } from 'zod'
import { DomainIdSchema, LegacyIdSchema, Sha256Schema, type EmbeddingProfile, type Measured } from '@shared/ragCore'
import { PROVIDER_PRESETS } from '@shared/ai'
import { toUsd } from '@shared/money'
import { payloadHash } from '../../db/derivedPayloads'
import { activeVectorSpace } from '../../db/vectorIndexes'
import { priceFor } from '../agent/pricing'
import { endpointIdentity } from '../knowledgeHealth/access'
import { getSettings } from '../settings'
import { decryptKey, getProviderRow } from './providers'
import { decodeEmbeddingResponse, normalizeEmbeddingVector } from './embeddingResponse'
import {
  admitObservedRemoteEmbedding,
  assertEmbeddingSpace,
  disconnectRemoteEmbedding,
  invalidateEmbeddingSpace,
  readVerifiedEmbeddingSpace,
  remoteEmbeddingLease,
  remoteEmbeddingProfile,
  renewRemoteEmbeddingProbe,
  REMOTE_PROBE_INTERVAL_MS,
  type EmbeddingSpace
} from './embeddingProfile'
import type { ExactTokenCounter } from './tokenizer'

const PROBES = ['A heading followed by a body paragraph.', '标题路径与表格编号 A-041。', '  indented\ttext\nand line breaks  ']
// Use a successfully encoded bound. A generation context advertised on the
// same endpoint cannot establish the embedding model's input capacity.
const CAPACITY_PROBE = ' capacity'.repeat(640)
const MAX_RESPONSE_BYTES = 1024 * 1024
const OPENAI_EMBEDDING_MODELS = new Set(['text-embedding-3-small', 'text-embedding-3-large'])

export type CloudEmbeddingRequestKind = 'tokenize' | 'embedding'
export type CloudEmbeddingRequest = { kind: CloudEmbeddingRequestKind; inputHash: string; inputTokenLimit: number }
type FinishRequest = (state: 'complete' | 'failed' | 'canceled', observedInputTokens: number | null) => void
type Owner = { assertCurrent(): void; signal?: AbortSignal; trackRequest?: (request: CloudEmbeddingRequest) => FinishRequest }
type Configuration = { providerId: string; requested: string; baseUrl: string; endpoint: string }
type TokenContract = {
  tokenizer: EmbeddingProfile['tokenizer']
  maxRequestBytes?: number
  documentedCapacity?: number
  requestTokenLimit?: (input: string) => number
}
const observedCredentials = new WeakMap<Database.Database, Map<string, string | null>>()

function credentialStamp(value: Uint8Array | null): string | null {
  return value ? payloadHash(Buffer.from(value)) : null
}

function matchesObservedCredential(db: Database.Database, target: Configuration, space: EmbeddingSpace): boolean {
  return observedCredentials.get(db)?.get(space.epochId) === credentialStamp(getProviderRow(target.providerId, db).apiKeyEnc)
}

function tokenContract(target: Configuration): TokenContract {
  // OpenAI's embeddings endpoint reports the actual count for a single input.
  // cl100k_base tokens consume at least one UTF-8 byte each, so bounding the
  // request by bytes makes the documented token limit a conservative guard.
  // https://developers.openai.com/api/docs/guides/embeddings
  if (target.baseUrl === PROVIDER_PRESETS.openai.baseURL && OPENAI_EMBEDDING_MODELS.has(target.requested))
    return {
      tokenizer: { id: 'cl100k_base', version: 'openai-embeddings-usage-v1', artifactHash: null, specialTokenRules: 'single-input-usage' },
      maxRequestBytes: 8192,
      documentedCapacity: 8192,
      requestTokenLimit: (input) => Math.max(1, Buffer.byteLength(input))
    }
  // DashScope reports the count for a single input, without a tokenizer
  // route on its compatible endpoint. Reserve its documented token limit
  // for metered sends because the actual count arrives in the response.
  // https://www.alibabacloud.com/help/zh/model-studio/embedding-interfaces-compatible-with-openai
  if (target.baseUrl === PROVIDER_PRESETS.qwen.baseURL && target.requested === 'text-embedding-v4') {
    const capacity = 8192
    return {
      tokenizer: {
        id: 'dashscope-embeddings',
        version: 'dashscope-embeddings-usage-v1',
        artifactHash: null,
        specialTokenRules: 'single-input-usage'
      },
      maxRequestBytes: capacity,
      documentedCapacity: capacity,
      requestTokenLimit: () => capacity
    }
  }
  return {
    tokenizer: {
      id: 'openai-compatible-tokenize',
      version: 'tokenize-add-special-v1',
      artifactHash: null,
      specialTokenRules: 'add_special=true;with_pieces=false'
    }
  }
}

const probeSetHash = (contract: TokenContract) =>
  payloadHash(JSON.stringify([contract.tokenizer.id, contract.tokenizer.version, ...PROBES, CAPACITY_PROBE]))

function configuredTarget(db: Database.Database): Configuration | null {
  const selection = getSettings(db).ai.embedding
  if (selection.mode !== 'cloud' || !selection.providerId || !selection.model) return null
  try {
    const provider = getProviderRow(selection.providerId, db)
    if (!provider.enabled) return null
    return { providerId: provider.id, requested: selection.model, baseUrl: provider.baseUrl, endpoint: endpointIdentity(provider.baseUrl) }
  } catch {
    return null
  }
}

function servingTarget(db: Database.Database, space: EmbeddingSpace): Configuration | null {
  const model = space.profile.model,
    configured = configuredTarget(db)
  if (
    model.mode !== 'remote' ||
    !configured ||
    configured.providerId !== model.credentialRef ||
    configured.endpoint !== model.endpointIdentity
  )
    return null
  return { ...configured, requested: model.requested }
}

function bindCloudTarget(db: Database.Database, space: EmbeddingSpace, target: Configuration | null) {
  const profile = space.profile
  const contract = target ? tokenContract(target) : null
  if (
    !target ||
    !contract ||
    profile.model.mode !== 'remote' ||
    !profile.model.served ||
    profile.model.credentialRef !== target.providerId ||
    profile.model.requested !== target.requested ||
    profile.model.endpointIdentity !== target.endpoint ||
    !matchesObservedCredential(db, target, space) ||
    JSON.stringify(profile.tokenizer) !== JSON.stringify(contract.tokenizer) ||
    profile.maxInputTokens.state !== 'known'
  )
    throw new Error('SELECTED_PROFILE_UNAVAILABLE')
  return {
    target,
    contract,
    maxInputTokens: profile.maxInputTokens.value,
    expected: { served: profile.model.served, dimension: profile.outputDimension }
  }
}

export const CloudEmbeddingQuoteSchema = z.strictObject({
  profileId: DomainIdSchema,
  compatibilityEpoch: DomainIdSchema,
  providerId: LegacyIdSchema,
  endpointIdentity: Sha256Schema,
  model: z.string().min(1),
  providerUpdatedAt: z.number().int().nonnegative().safe(),
  maxInputTokens: z.number().int().positive().safe(),
  inputUsdPerMillion: z.number().finite().nonnegative(),
  tokenizerRequestUsd: z.number().finite().nonnegative().nullable()
})
export type CloudEmbeddingQuote = z.infer<typeof CloudEmbeddingQuoteSchema>

/** Resolve a declared tariff against the same destination and capability as
 * the actual embedding session. Quoting performs no provider requests. */
export function quoteCloudEmbedding(db: Database.Database, space: EmbeddingSpace): Readonly<CloudEmbeddingQuote> {
  const { target, contract, maxInputTokens } = bindCloudTarget(db, space, servingTarget(db, space))
  remoteEmbeddingLease(db, space)
  const tariff = priceFor(target.providerId, target.requested),
    price = tariff?.price,
    { money } = getSettings(db),
    needsTokenizer = contract.documentedCapacity === undefined
  if (
    tariff?.source !== 'custom' ||
    !price ||
    ![price.input, price.cachedInput ?? price.input].every((amount) => Number.isFinite(amount) && amount >= 0) ||
    (needsTokenizer && price.embeddingTokenizer === undefined)
  )
    throw new Error('EVALUATION_RETRIEVAL_BUDGET_UNPROVEN')
  const inputUsdPerMillion = toUsd(Math.max(price.input, price.cachedInput ?? price.input), price.currency, money),
    tokenizerRequestUsd = needsTokenizer ? toUsd(price.embeddingTokenizer!, price.currency, money) : null
  if (
    inputUsdPerMillion === null ||
    !Number.isFinite(inputUsdPerMillion) ||
    inputUsdPerMillion < 0 ||
    (needsTokenizer && (tokenizerRequestUsd === null || !Number.isFinite(tokenizerRequestUsd) || tokenizerRequestUsd < 0))
  )
    throw new Error('EVALUATION_RETRIEVAL_BUDGET_UNPROVEN')
  return Object.freeze(
    CloudEmbeddingQuoteSchema.parse({
      profileId: space.profile.id,
      compatibilityEpoch: space.epochId,
      providerId: target.providerId,
      endpointIdentity: target.endpoint,
      model: target.requested,
      providerUpdatedAt: getProviderRow(target.providerId, db).updatedAt,
      maxInputTokens,
      inputUsdPerMillion,
      tokenizerRequestUsd
    })
  )
}

export function cloudEmbeddingRequestCostUsd(quote: CloudEmbeddingQuote, kind: CloudEmbeddingRequestKind, tokenLimit: number) {
  const usd = kind === 'tokenize' ? quote.tokenizerRequestUsd : (quote.inputUsdPerMillion * tokenLimit) / 1_000_000
  if (usd === null || !Number.isFinite(usd) || usd < 0) throw new Error('EVALUATION_RETRIEVAL_BUDGET_UNPROVEN')
  return usd
}

export function hasServingCloudSpace(db: Database.Database): boolean {
  const serving = activeVectorSpace(db)
  if (!serving) return false
  try {
    const space = readVerifiedEmbeddingSpace(db, serving.profile, serving.epoch),
      target = servingTarget(db, space)
    return target !== null && matchesObservedCredential(db, target, space)
  } catch {
    return false
  }
}

export function readConfiguredCloudSpace(db: Database.Database): EmbeddingSpace | null {
  const target = configuredTarget(db)
  if (!target) return null
  const rows = db
    .prepare(
      `SELECT p.id,e.id epoch FROM embedding_profiles p JOIN embedding_compatibility_epochs e ON e.profile_id=p.id
     WHERE e.state='verified' AND json_extract(p.profile,'$.model.mode')='remote'
     AND json_extract(p.profile,'$.model.credentialRef')=? AND json_extract(p.profile,'$.model.requested')=?
     AND json_extract(p.profile,'$.model.endpointIdentity')=? ORDER BY e.created_at DESC,e.epoch DESC`
    )
    .all(target.providerId, target.requested, target.endpoint) as { id: string; epoch: string }[]
  for (const row of rows) {
    try {
      const space = readVerifiedEmbeddingSpace(db, row.id, row.epoch)
      remoteEmbeddingLease(db, space)
      if (matchesObservedCredential(db, target, space)) return space
    } catch {
      // Only a currently observed lease can be selected for production.
    }
  }
  return null
}

/** A changed space needs a complete parallel rebuild before ordinary ingest
 * can append to it. A purely lexical generation can be backfilled in place. */
export function cloudIngestSpace(db: Database.Database): EmbeddingSpace | null {
  const space = readConfiguredCloudSpace(db)
  if (!space) return null
  const serving = activeVectorSpace(db)
  return !serving || (serving.profile === space.profile.id && serving.epoch === space.epochId) ? space : null
}

class CloudEmbeddingResponseError extends Error {
  constructor(readonly code: 'CLOUD_EMBEDDING_DISCONNECTED' | 'CLOUD_EMBEDDING_PROTOCOL_INVALID' | 'CLOUD_EMBEDDING_SPACE_CHANGED') {
    super(code)
  }
}

async function limitedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_PROTOCOL_INVALID')
  const reader = response.body.getReader()
  try {
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const read = await reader.read().catch(() => {
        throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_DISCONNECTED')
      })
      if (read.done) break
      size += read.value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_PROTOCOL_INVALID')
      chunks.push(read.value)
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown
  } catch (error) {
    await reader.cancel().catch(() => {})
    if (error instanceof CloudEmbeddingResponseError) throw error
    throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_PROTOCOL_INVALID')
  } finally {
    reader.releaseLock()
  }
}

function transport(
  db: Database.Database,
  target: Configuration,
  contract: TokenContract,
  owner: Owner,
  currentTarget = () => configuredTarget(db),
  maxInputTokens?: number
) {
  const provider = getProviderRow(target.providerId, db),
    storedCredential = credentialStamp(provider.apiKeyEnc),
    key = decryptKey(provider),
    root = new URL(target.baseUrl)
  if (storedCredential && !key) throw new Error('CLOUD_EMBEDDING_CREDENTIAL_UNAVAILABLE')
  if (!root.pathname.endsWith('/v1')) throw new Error('CLOUD_EMBEDDING_TOKENIZER_UNAVAILABLE')
  root.pathname = root.pathname.slice(0, -3) + '/tokenize'
  const assertCurrent = () => {
    owner.signal?.throwIfAborted()
    owner.assertCurrent()
    const selected = currentTarget()
    if (
      !selected ||
      selected.providerId !== target.providerId ||
      selected.requested !== target.requested ||
      selected.endpoint !== target.endpoint
    )
      throw new Error('EMBEDDING_CONFIGURATION_CHANGED')
    const credential = getProviderRow(target.providerId, db).apiKeyEnc
    if (credentialStamp(credential) !== storedCredential) throw new Error('EMBEDDING_CONFIGURATION_CHANGED')
  }
  const post = async <T>(
    url: string,
    body: object,
    kind: CloudEmbeddingRequestKind,
    input: string,
    inputTokenLimit: number | undefined,
    verify: (value: unknown) => { value: T; tokens: number }
  ) => {
    assertCurrent()
    const serialized = JSON.stringify(body)
    const deadline = AbortSignal.timeout(8_000)
    let finish: FinishRequest | undefined
    if (owner.trackRequest) {
      if (inputTokenLimit === undefined || !Number.isSafeInteger(inputTokenLimit) || inputTokenLimit < 1)
        throw new Error('EVALUATION_RETRIEVAL_BUDGET_UNPROVEN')
      finish = owner.trackRequest({ kind, inputHash: payloadHash(input), inputTokenLimit })
    }
    let observedInputTokens: number | null = null
    try {
      let response: Response
      try {
        response = await net.fetch(url, {
          method: 'POST',
          redirect: 'error',
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
          body: serialized,
          signal: owner.signal ? AbortSignal.any([owner.signal, deadline]) : deadline
        })
      } catch {
        assertCurrent()
        throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_DISCONNECTED')
      }
      assertCurrent()
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        const disconnected = response.status >= 500 || [401, 403, 408, 429].includes(response.status)
        throw new CloudEmbeddingResponseError(disconnected ? 'CLOUD_EMBEDDING_DISCONNECTED' : 'CLOUD_EMBEDDING_PROTOCOL_INVALID')
      }
      const data = await limitedJson(response)
      assertCurrent()
      const parsed = verify(data)
      observedInputTokens = parsed.tokens
      if (finish && parsed.tokens > inputTokenLimit!) throw new Error('EMBEDDING_INPUT_OVERSIZE')
      finish?.('complete', observedInputTokens)
      return parsed.value
    } catch (error) {
      finish?.(owner.signal?.aborted ? 'canceled' : 'failed', observedInputTokens)
      throw error
    }
  }
  const tokenize =
    contract.documentedCapacity === undefined
      ? (input: string) =>
          post(root.href, { content: input, add_special: true, with_pieces: false }, 'tokenize', input, maxInputTokens, (body) => {
            const tokens = (body as { tokens?: unknown })?.tokens
            if (!Array.isArray(tokens) || !tokens.length || tokens.some((v) => !Number.isSafeInteger(v) || v < 0))
              throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_PROTOCOL_INVALID')
            return { value: tokens as number[], tokens: tokens.length }
          })
      : null
  return {
    assertCurrent,
    storedCredential,
    tokenize,
    embedding: async (input: string, count: number | undefined, expected?: { served: string; dimension: number }) => {
      if (contract.maxRequestBytes !== undefined && Buffer.byteLength(input) > contract.maxRequestBytes)
        throw new Error('EMBEDDING_INPUT_OVERSIZE')
      const limit = count ?? contract.requestTokenLimit?.(input) ?? maxInputTokens
      return post(
        `${target.baseUrl}/embeddings`,
        { model: target.requested, input: [input], encoding_format: 'float' },
        'embedding',
        input,
        limit,
        (value) => {
          const body = value as { data?: unknown; model?: unknown; usage?: { prompt_tokens?: unknown } } | null
          if (!body || typeof body.model !== 'string' || !body.model || body.model.length > 512)
            throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_PROTOCOL_INVALID')
          const served = body.model
          const data = Array.isArray(body.data) ? body.data : []
          const dimension = Array.isArray(data[0]?.embedding) ? data[0].embedding.length : 0
          if (expected && (served !== expected.served || dimension !== expected.dimension))
            throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_SPACE_CHANGED')
          const tokens = body.usage?.prompt_tokens
          if (
            dimension < 1 ||
            dimension > 8192 ||
            typeof tokens !== 'number' ||
            !Number.isSafeInteger(tokens) ||
            tokens < 1 ||
            (count !== undefined && tokens !== count) ||
            (contract.documentedCapacity !== undefined && tokens > contract.documentedCapacity)
          )
            throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_PROTOCOL_INVALID')
          try {
            const [vector] = decodeEmbeddingResponse(body, 1, dimension)
            return { value: { served, dimension, tokens, vector: normalizeEmbeddingVector(vector, dimension) }, tokens }
          } catch {
            throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_PROTOCOL_INVALID')
          }
        }
      )
    }
  }
}

async function probe(target: ReturnType<typeof transport>, inputs: readonly string[], expected?: { served: string; dimension: number }) {
  const samples = []
  for (const input of inputs) {
    const tokens = await target.tokenize?.(input)
    const result = await target.embedding(input, tokens?.length, expected)
    expected ??= { served: result.served, dimension: result.dimension }
    samples.push({
      count: result.tokens,
      tokenHash: tokens ? payloadHash(JSON.stringify(tokens)) : null,
      vectorHash: payloadHash(Buffer.from(Float32Array.from(result.vector).buffer))
    })
  }
  return { identity: expected!, samples, fingerprint: payloadHash(JSON.stringify(samples)) }
}

/** Probe only the configured endpoint, using fixed application text. */
export async function observeConfiguredCloudSpace(db: Database.Database, owner: Owner): Promise<EmbeddingSpace | null> {
  const target = configuredTarget(db)
  if (!target) return null
  const contract = tokenContract(target)
  const admissionDeadline = AbortSignal.timeout(15_000)
  const wire = transport(db, target, contract, {
    ...owner,
    signal: owner.signal ? AbortSignal.any([owner.signal, admissionDeadline]) : admissionDeadline
  })
  const baseline = await probe(wire, PROBES)
  const bound = await probe(wire, [CAPACITY_PROBE], baseline.identity)
  const { served, dimension } = baseline.identity
  wire.assertCurrent()
  const space = admitObservedRemoteEmbedding(
    db,
    remoteEmbeddingProfile(target.providerId, target.baseUrl, target.requested, {
      served,
      dimension,
      capacity: contract.documentedCapacity ?? bound.samples[0].count,
      tokenizer: contract.tokenizer
    }),
    {
      probeSetHash: probeSetHash(contract),
      baselineVectorHash: baseline.fingerprint,
      stabilityEvidenceHash: payloadHash(JSON.stringify({ ...baseline.identity, capacity: bound.fingerprint }))
    }
  )
  const stamps = observedCredentials.get(db) ?? new Map()
  observedCredentials.set(db, stamps)
  stamps.set(space.epochId, wire.storedCredential)
  return space
}

export interface CloudEmbeddingSession {
  assertCurrent(): void
  count: ExactTokenCounter
  readonly maxInputBytes?: number
  clearCountedInputs?(): void
  embed(inputs: string[]): Promise<number[][]>
}

/** A document job or reader supplies the live purpose/sink guard. The session
 * adds the exact destination, model, tokenizer and compatibility checks. */
export async function withCloudEmbeddingSession<T>(
  db: Database.Database,
  space: EmbeddingSpace,
  owner: Owner,
  operation: (session: CloudEmbeddingSession) => Promise<T>,
  use: 'configured' | 'serving-query' = 'configured'
): Promise<T> {
  const currentTarget = () => (use === 'serving-query' ? servingTarget(db, space) : configuredTarget(db))
  const { target, contract, maxInputTokens, expected } = bindCloudTarget(db, space, currentTarget())
  const assertSpace = () => {
    owner.assertCurrent()
    assertEmbeddingSpace(db, space)
  }
  const wire = transport(db, target, contract, { ...owner, assertCurrent: assertSpace }, currentTarget, maxInputTokens)
  const expectedProbeSet = probeSetHash(contract)
  const checked = async <U>(run: () => Promise<U>): Promise<U> => {
    wire.assertCurrent()
    try {
      return await run()
    } catch (error) {
      // A canceled or revoked reader does not invalidate the model for another reader.
      wire.assertCurrent()
      if (error instanceof CloudEmbeddingResponseError) {
        if (error.code === 'CLOUD_EMBEDDING_DISCONNECTED') disconnectRemoteEmbedding(db, space)
        else invalidateEmbeddingSpace(db, space)
      }
      throw error
    }
  }
  const ensureProbe = async () => {
    const lease = remoteEmbeddingLease(db, space)
    if (lease.probeSetHash !== expectedProbeSet) throw new Error('EMBEDDING_SPACE_UNVERIFIED')
    if (Date.now() - lease.lastProbeAt < REMOTE_PROBE_INTERVAL_MS) return
    await checked(async () => {
      const baseline = await probe(wire, PROBES, expected)
      if (baseline.fingerprint !== lease.baselineVectorHash) throw new CloudEmbeddingResponseError('CLOUD_EMBEDDING_SPACE_CHANGED')
      wire.assertCurrent()
      renewRemoteEmbeddingProbe(db, space)
    })
  }
  const measuredInputs = new Map<string, { tokens: number; vector?: Float32Array }>()
  const tokenize = wire.tokenize
  const measure = async (input: string) => {
    await ensureProbe()
    const key = payloadHash(input)
    const saved = measuredInputs.get(key)
    if (saved) return saved
    const counted = tokenize
      ? { tokens: (await checked(() => tokenize(input))).length }
      : await checked(() => wire.embedding(input, undefined, expected))
    const measured = { tokens: counted.tokens, ...('vector' in counted ? { vector: Float32Array.from(counted.vector) } : {}) }
    measuredInputs.set(key, measured)
    return measured
  }
  const count = async (input: string): Promise<Measured<number>> => {
    const { tokens } = await measure(input)
    return { state: 'known', value: tokens, unit: 'tokens' }
  }
  const value = await operation({
    assertCurrent: wire.assertCurrent,
    count,
    maxInputBytes: contract.maxRequestBytes,
    clearCountedInputs: () => measuredInputs.clear(),
    embed: async (inputs) => {
      const vectors = []
      for (const input of inputs) {
        const { tokens, vector } = await measure(input)
        if (tokens > maxInputTokens) throw new Error('EMBEDDING_INPUT_OVERSIZE')
        wire.assertCurrent()
        vectors.push(vector ? Array.from(vector) : (await checked(() => wire.embedding(input, tokens, expected))).vector)
      }
      return vectors
    }
  })
  wire.assertCurrent()
  return value
}
