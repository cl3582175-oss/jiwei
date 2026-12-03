import { net } from 'electron'
import {
  assertOwnedReadSession,
  assertReadSessionOrigin,
  reserveReadSessionQueryEmbedding,
  type RequestReadSession
} from './requestReadSession'
import {
  observedQueryEmbeddingTokens,
  QueryEmbeddingObservationSchema,
  type QueryEmbeddingInvocationRecord
} from '@shared/evaluationRetrievalObservation'
import { v7 as uuidv7 } from 'uuid'
import { payloadHash } from '../../db/derivedPayloads'
import { getSqlite } from '../../db'
import { freeze } from './representationEncoding'
import { createKnowledgeAccess, endpointIdentity } from '../knowledgeHealth/access'
import {
  assertEmbeddingSpace,
  embeddingConfiguration,
  createEmbeddingCache,
  freezeEmbeddingSpace,
  localEmbeddingProfile,
  readVerifiedEmbeddingSpace,
  remoteEmbeddingProfile
} from './embeddingProfile'
import { assertInputCapacity, countEmbeddingInput, serializeEmbeddingInput, projectEmbeddingInput } from './tokenizer'
import { assertSimilarityInput, type SimilarityInput } from './similarityInput'
import log from 'electron-log/main'
import { EMBEDDING_DIM, LOCAL_EMBEDDING } from '@shared/ai'
import type { EmbeddingStatus } from '@shared/types'
import { getSettings } from '../settings'
import { emit } from '../../events'
import { decryptKey, getProviderRow } from './providers'
import * as local from './localEmbedding'
import { normalizeEmbeddingVector, readEmbeddingResponse } from './embeddingResponse'
import { cloudEmbeddingRequestCostUsd, cloudIngestSpace, readConfiguredCloudSpace, withCloudEmbeddingSession } from './cloudEmbedding'
export { EmbeddingDimensionError } from '../../lib/embeddingDimension'

// 向量服务门面：本地 EmbeddingGemma 2 或云端 OpenAI 兼容 /embeddings 接口。
// Legacy compatibility only: 512-dimensional existing readers; not verified MRL or v3 profile data.

let status: EmbeddingStatus = {
  mode: 'local',
  state: 'missing',
  progress: 0,
  mirror: null,
  speed: null,
  message: null,
  indexed: 0,
  total: 0
}
let installing: Promise<void> | null = null
let errorModel: string | null = null

export function getStatus(): EmbeddingStatus {
  return status
}

export function setStatus(patch: Partial<EmbeddingStatus>, forModel?: string): void {
  if (patch.state === 'error') errorModel = forModel ?? currentModelId()
  else if (patch.state) errorModel = null
  status = { ...status, ...patch }
  if (patch.state === 'error') status.mode = errorModel?.startsWith('cloud:') ? 'cloud' : 'local'
  emit('embedding:status', status)
}

/** 当前向量模型标识：切换后需要重建索引 */
export function currentModelId(): string {
  const e = getSettings().ai.embedding
  if (e.mode === 'off') return 'off'
  return e.mode === 'local' ? LOCAL_EMBEDDING.id : `cloud:${e.providerId}:${e.model}`
}

function normalize(v: number[]): number[] {
  return normalizeEmbeddingVector(v.slice(0, EMBEDDING_DIM), EMBEDDING_DIM)
}

function cloudIndexConfigured(): boolean {
  try {
    return !!cloudIngestSpace(getSqlite())
  } catch {
    return false
  }
}

/** 刷新状态（启动时 / 设置变化后） */
export async function refreshStatus(resetError = false): Promise<EmbeddingStatus> {
  const e = getSettings().ai.embedding
  if (e.mode === 'off') {
    setStatus({ mode: 'off', state: 'unconfigured', message: null, progress: 0, size: 0, mirror: null, speed: null })
    return status
  }
  // 同一配置的维度/加载错误不能因界面轮询被抹去；更换模型或明确重试才复位。
  if (!resetError && status.state === 'error' && errorModel === currentModelId()) return status
  if (e.mode === 'cloud') {
    setStatus({
      mode: 'cloud',
      state: !e.providerId || !e.model ? 'unconfigured' : cloudIndexConfigured() ? 'ready' : 'starting',
      message: null,
      progress: 0,
      size: 0
    })
  } else if (!installing) {
    const installed = await local.isInstalled()
    const size = installed ? 0 : await local.downloadSize()
    if (getSettings().ai.embedding.mode !== 'local') return refreshStatus(resetError)
    setStatus({
      mode: 'local',
      state: installed ? 'ready' : 'missing',
      progress: 0,
      message: null,
      size
    })
  }
  return status
}

/** 下载并启动本地模型（多镜像测速、断点续传、校验） */
export function installLocal(): Promise<void> {
  const keywordOnly = () => getSettings().ai.embedding.mode === 'off'
  if (keywordOnly()) return Promise.reject(new Error('EMBEDDING_UNCONFIGURED'))
  if (installing) return installing
  const report = (patch: Partial<EmbeddingStatus>) => {
    if (!keywordOnly()) setStatus(patch, LOCAL_EMBEDDING.id)
  }
  setStatus({ mode: 'local', state: 'downloading', progress: 0, message: null })
  installing = local
    .install((p) => {
      report({ progress: p.received / p.total, mirror: p.mirror, speed: p.speed })
    })
    .then(async () => {
      if (keywordOnly()) return
      report({ state: 'starting', progress: 1, speed: null })
      await local.start()
      report({ state: 'ready', mirror: null })
    })
    .catch((e: unknown) => {
      log.error('[embedding] install failed', e)
      report({ state: 'error', message: e instanceof Error ? e.message : String(e) })
      throw e
    })
    .finally(() => {
      installing = null
    })
  return installing
}

function freezeCloudTransport(e: ReturnType<typeof getSettings>['ai']['embedding']): (inputs: string[]) => Promise<number[][]> {
  if (!e.providerId || !e.model) throw new Error('未配置云端向量模型')
  const row = getProviderRow(e.providerId)
  const baseUrl = row.baseUrl
  const model = e.model
  endpointIdentity(baseUrl)
  const key = decryptKey(row)
  return async (inputs) => {
    return readEmbeddingResponse(
      () =>
        net.fetch(`${baseUrl}/embeddings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({ model, input: inputs, dimensions: EMBEDDING_DIM, encoding_format: 'float' })
        }),
      inputs.length,
      EMBEDDING_DIM
    )
  }
}

/** 是否可以计算向量（本地已安装或云端已配置） */
export async function isReady(): Promise<boolean> {
  const e = getSettings().ai.embedding
  if (e.mode === 'cloud') return !!(e.providerId && e.model)
  return e.mode === 'local' && local.isInstalled()
}

const BATCH = 16

/**
 * 计算向量。kind = query 用于检索问题，doc 用于知识库内容（EmbeddingGemma 要求不同的提示前缀）。
 */
export async function embed(texts: string[], kind: 'query' | 'doc', titles?: string[], beforeSend?: () => void): Promise<number[][]> {
  const e = getSettings().ai.embedding
  if (e.mode === 'off') throw new Error('EMBEDDING_UNCONFIGURED')
  const inputs =
    e.mode === 'local'
      ? texts.map((t, i) => (kind === 'query' ? LOCAL_EMBEDDING.queryPrefix + t : LOCAL_EMBEDDING.docPrefix(titles?.[i] ?? '') + t))
      : texts
  const send = e.mode === 'local' ? local.embedRaw : freezeCloudTransport(e)
  const out: number[][] = []
  for (let i = 0; i < inputs.length; i += BATCH) {
    const batch = inputs.slice(i, i + BATCH)
    // 网页权限可能在上一批等待期间改变；每批发送前及完成后重查，旧调用不传守卫。
    beforeSend?.()
    const vecs = await send(batch)
    beforeSend?.()
    out.push(...vecs.map(normalize))
  }
  return out
}

export function shutdown(): void {
  local.stop()
}

/** Internal v3 owner API. T012 binds its results to manifests; no reader activation here. */
export interface ProfileEmbeddingRequest {
  connection: import('better-sqlite3').Database
  vaultId: string
  conversationId: string | null
  kind: 'query' | 'doc'
  /** Actual outer request owner; selected query space is never retargeted. */
  readSession?: RequestReadSession
  signal?: AbortSignal
  similarityInput?: SimilarityInput
  inputs: { text: string; title?: string; context?: string; root?: import('@shared/ragCore').SourceRef }[]
}
export type ProfileEmbeddingResult =
  | {
      state: 'available'
      space: import('./embeddingProfile').EmbeddingSpace
      inputs: (import('./tokenizer').CountedEmbeddingInput & { range?: { start: number; end: number } })[]
      vectors: number[][]
    }
  | { state: 'vector_unavailable'; reasonCode: string }

declare const queryInvocationBrand: unique symbol
export interface QueryEmbeddingInvocation {
  readonly [queryInvocationBrand]: true
}
const queryInvocations = new WeakMap<QueryEmbeddingInvocation, { reader: RequestReadSession; record: QueryEmbeddingInvocationRecord }>(),
  readerInvocations = new WeakMap<RequestReadSession, QueryEmbeddingInvocation[]>()
/** Read-only facts from the actual producer. DTO copies cannot be consumed as
 * budget or invocation authority. No input text is exposed by this receipt. */
export function readQueryEmbeddingInvocation(invocation: QueryEmbeddingInvocation, reader: RequestReadSession) {
  assertOwnedReadSession(reader)
  const owner = queryInvocations.get(invocation)
  if (!owner || owner.reader !== reader) throw new Error('QUERY_EMBEDDING_INVOCATION_UNOWNED')
  return freeze(structuredClone(owner.record))
}
export function readQueryEmbeddingObservation(reader: RequestReadSession) {
  assertOwnedReadSession(reader)
  return readRecordedQueryEmbeddingObservation(reader)
}
/** Producer-owned accounting facts only, including after request cleanup. This
 * does not authorize another read/send or retain any query text. Trace owners
 * must independently recheck current persistence authority before saving them. */
export function readRecordedQueryEmbeddingObservation(reader: RequestReadSession) {
  assertReadSessionOrigin(reader)
  const invocations = (readerInvocations.get(reader) ?? []).map((handle) => {
      const owner = queryInvocations.get(handle)
      if (!owner || owner.reader !== reader) throw new Error('QUERY_EMBEDDING_INVOCATION_UNOWNED')
      return freeze(structuredClone(owner.record))
    }),
    started = invocations.filter((item) => item.startedAt !== null),
    inputTokens = observedQueryEmbeddingTokens(started),
    complete = inputTokens !== null && !started.some((item) => item.status === 'started')
  return freeze(
    QueryEmbeddingObservationSchema.parse({
      schemaVersion: 'query-embedding-invocation-observation-v1',
      state: complete ? 'complete' : 'unknown',
      requestId: reader.requestId,
      invocations,
      physicalInvocationCount: complete ? started.length : null,
      inputTokens: complete ? inputTokens : null
    })
  )
}
function prepareQueryInvocation(
  reader: RequestReadSession,
  space: import('./embeddingProfile').EmbeddingSpace,
  input: { hash: string; tokens: number },
  provider:
    | Pick<Extract<QueryEmbeddingInvocationRecord, { sink: 'local' }>, 'sink' | 'artifactHash' | 'runtimeHash'>
    | Pick<
        Extract<QueryEmbeddingInvocationRecord, { sink: 'cloud' }>,
        'sink' | 'providerId' | 'endpointIdentity' | 'model' | 'operation' | 'reservedCostUsd' | 'observedInputTokens'
      >
) {
  assertOwnedReadSession(reader)
  const context = reader.durable?.context
  if (!context) throw new Error('QUERY_EMBEDDING_OBSERVATION_UNAVAILABLE')
  const handle = Object.freeze(
      Object.defineProperty(Object.create(null), 'toJSON', {
        value() {
          throw new Error('QUERY_EMBEDDING_INVOCATION_NOT_SERIALIZABLE')
        }
      })
    ) as QueryEmbeddingInvocation,
    record: QueryEmbeddingInvocationRecord = {
      id: uuidv7(),
      vaultId: reader.vaultId,
      requestId: reader.requestId,
      manifestId: context.manifestId,
      scopeHash: reader.scopeHash,
      profileId: space.profile.id,
      compatibilityEpoch: space.epochId,
      profileHash: payloadHash(JSON.stringify(space.profile)),
      ...(provider.sink === 'local' ? { ...provider, inputTokens: input.tokens } : { ...provider, reservedInputTokens: input.tokens }),
      inputHash: input.hash,
      purpose: 'query_embedding',
      status: 'prepared',
      startedAt: null,
      finishedAt: null
    },
    handles = readerInvocations.get(reader) ?? []
  if (handles.length >= 256) throw new Error('QUERY_EMBEDDING_OBSERVATION_LIMIT')
  queryInvocations.set(handle, { reader, record })
  handles.push(handle)
  readerInvocations.set(reader, handles)
  reserveReadSessionQueryEmbedding(reader, handle)
  return record
}

export async function embedWithProfile(request: ProfileEmbeddingRequest): Promise<ProfileEmbeddingResult> {
  // Copies protect against both settings changes and caller mutations while tokenization awaits I/O.
  const items = request.inputs.map((item) => ({ ...item, root: item.root ? { ...item.root } : undefined }))
  const { connection, vaultId, conversationId, kind } = request
  const reader = request.readSession,
    similarity = request.similarityInput
  if (request.signal && !reader) throw new Error('EMBEDDING_SIGNAL_OWNER_REQUIRED')
  const signals = [reader?.signal, request.signal].filter((signal): signal is AbortSignal => !!signal)
  const signal = signals.length ? AbortSignal.any(signals) : undefined
  if (similarity) {
    assertSimilarityInput(similarity)
    if (
      similarity.reader !== reader ||
      kind !== 'doc' ||
      items.length !== 1 ||
      items[0].text !== similarity.text ||
      JSON.stringify(items[0].root) !== JSON.stringify(similarity.root)
    )
      throw new Error('SIMILARITY_INPUT_MISMATCH')
  }
  if (reader) {
    assertOwnedReadSession(reader)
    if (
      reader.vaultId !== vaultId ||
      reader.durable?.connection !== connection ||
      (kind !== 'query' && !similarity) ||
      reader.durable.context.conversationId !== conversationId
    )
      throw new Error('EMBEDDING_READER_MISMATCH')
  }
  const selected = reader?.durable?.context.vectorBinding
  if (reader && selected?.state !== 'available') return { state: 'vector_unavailable', reasonCode: 'SELECTED_VECTOR_UNAVAILABLE' }
  const selectedSpace =
    selected?.state === 'available' ? readVerifiedEmbeddingSpace(connection, selected.profileId, selected.compatibilityEpoch) : null
  const access = createKnowledgeAccess(connection, vaultId)
  const configuration = { ...getSettings(connection).ai.embedding }
  const stamp = access.policyStamp()
  // A settings change requests a target space. A query still belongs to its
  // selected manifest, and may use the installed local model until it changes.
  const useLocal =
    configuration.mode === 'local' || (configuration.mode === 'cloud' && kind === 'query' && selectedSpace?.profile.model.mode === 'local')
  if (similarity?.localOnly && !useLocal) return { state: 'vector_unavailable', reasonCode: 'SIMILARITY_LOCAL_PROFILE_REQUIRED' }
  const servingCloud = kind === 'query' && selectedSpace?.profile.model.mode === 'remote',
    providerId = configuration.providerId
  const provider = !useLocal && configuration.mode === 'cloud' && providerId ? getProviderRow(providerId, connection) : null
  const sink = useLocal
    ? { type: 'local' as const }
    : provider
      ? { type: 'cloud' as const, providerId: provider.id, endpointIdentity: endpointIdentity(provider.baseUrl) }
      : null
  if (!sink || (!useLocal && !configuration.model)) return { state: 'vector_unavailable', reasonCode: 'EMBEDDING_UNCONFIGURED' }
  const authorize = (): void => {
    signal?.throwIfAborted()
    if (similarity) assertSimilarityInput(similarity)
    if (reader) {
      const permission = reader.authorizeQuery(sink)
      if (!permission.allowed) throw new Error(permission.reasonCode)
      if (selectedSpace) assertEmbeddingSpace(connection, selectedSpace)
    }
    // Independent of hits: private attachments anywhere in this chat suppress all cloud embedding.
    const query = access.authorizeQuery(sink, conversationId, stamp)
    if (!query.allowed) throw new Error(query.reasonCode)
    for (const item of items) {
      if (kind === 'doc' && !item.root && !similarity) throw new Error('EMBEDDING_SOURCE_REQUIRED')
      if (!item.root) continue
      const authorization = access.authorize(
        {
          rootRef: item.root,
          conversationId,
          sink,
          purpose: kind === 'query' ? 'query_embedding' : sink.type === 'local' ? 'local_embedding' : 'cloud_embedding'
        },
        stamp
      )
      if (authorization.decision !== 'allowed') throw new Error(authorization.reasonCode)
    }
  }
  authorize() // Before model startup, tokenizer calls, cache reads or any cloud transport.
  if (!items.length) return { state: 'vector_unavailable', reasonCode: 'EMBEDDING_INPUT_EMPTY' }
  if (!useLocal) {
    const space = selectedSpace ?? readConfiguredCloudSpace(connection)
    if (!space) {
      if (reader) return { state: 'vector_unavailable', reasonCode: 'SELECTED_PROFILE_UNAVAILABLE' }
      freezeEmbeddingSpace(connection, remoteEmbeddingProfile(provider!.id, provider!.baseUrl, configuration.model!))
      return { state: 'vector_unavailable', reasonCode: 'OPAQUE_NO_ADMITTED_POLICY' }
    }
    return withCloudEmbeddingSession(
      connection,
      space,
      {
        signal,
        assertCurrent: authorize,
        trackRequest:
          reader && kind === 'query' && reader.evaluationCloudEmbeddingQuote
            ? ({ kind: operation, inputHash, inputTokenLimit }) => {
                const quote = reader.evaluationCloudEmbeddingQuote!
                const invocation = prepareQueryInvocation(
                  reader,
                  space,
                  { hash: inputHash, tokens: inputTokenLimit },
                  {
                    sink: 'cloud',
                    providerId: quote.providerId,
                    endpointIdentity: quote.endpointIdentity,
                    model: quote.model,
                    operation,
                    reservedCostUsd: cloudEmbeddingRequestCostUsd(quote, operation, inputTokenLimit),
                    observedInputTokens: null
                  }
                )
                invocation.status = 'started'
                invocation.startedAt = Date.now()
                return (state, observedInputTokens) => {
                  invocation.status = state
                  invocation.finishedAt = Date.now()
                  if (invocation.sink === 'cloud') invocation.observedInputTokens = observedInputTokens
                }
              }
            : undefined
      },
      async (session) => {
        const inputs: (import('./tokenizer').CountedEmbeddingInput & { range?: { start: number; end: number } })[] = []
        if (similarity)
          inputs.push(
            ...(await projectEmbeddingInput(space.profile, similarity.text, session.count, session.assertCurrent, session.maxInputBytes))
          )
        for (const item of similarity ? [] : items) {
          const input = await countEmbeddingInput(
            serializeEmbeddingInput(space.profile, kind, item.text, item.title, item.context),
            session.count
          )
          assertInputCapacity(space.profile, input)
          inputs.push(input)
        }
        return { state: 'available', space, inputs, vectors: await session.embed(inputs.map((input) => input.text)) }
      },
      servingCloud ? 'serving-query' : 'configured'
    )
  }
  const operation = async (session: local.LocalEmbeddingSession): Promise<ProfileEmbeddingResult> => {
    session.assertCurrent()
    authorize()
    const proposed = localEmbeddingProfile(session)
    if (selectedSpace && embeddingConfiguration(selectedSpace.profile) !== embeddingConfiguration(proposed))
      return { state: 'vector_unavailable', reasonCode: 'SELECTED_PROFILE_MISMATCH' } as const
    const space = selectedSpace ?? freezeEmbeddingSpace(connection, proposed)
    assertEmbeddingSpace(connection, space)
    const inputs: (import('./tokenizer').CountedEmbeddingInput & { range?: { start: number; end: number } })[] = []
    if (similarity) inputs.push(...(await projectEmbeddingInput(space.profile, similarity.text, session.count, authorize)))
    for (const item of similarity ? [] : items) {
      authorize()
      const serialized = serializeEmbeddingInput(space.profile, kind, item.text, item.title, item.context)
      const counted = await countEmbeddingInput(serialized, session.count)
      authorize()
      assertInputCapacity(space.profile, counted)
      inputs.push(counted)
    }
    const cache = createEmbeddingCache(connection, vaultId)
    const vectors: number[][] = []
    // One input per strict local send also respects the physical batch token bound for long documents.
    // T009 may pack validated inputs, but must preserve sum(tokens) <= the physical batch bound.
    for (let i = 0; i < inputs.length; i++) {
      authorize()
      assertEmbeddingSpace(connection, space)
      const root = kind === 'doc' && !similarity ? items[i].root : undefined
      const hit = root ? cache.read(space, inputs[i], root, conversationId) : null
      if (hit) {
        vectors.push(hit)
        continue
      }
      const input = inputs[i]
      if (reader && kind === 'query' && (input.tokens.state !== 'known' || space.profile.model.mode !== 'local'))
        throw new Error('QUERY_EMBEDDING_OBSERVATION_UNAVAILABLE')
      session.assertCurrent()
      const invocation =
        reader && kind === 'query' && input.tokens.state === 'known'
          ? prepareQueryInvocation(
              reader,
              space,
              { hash: input.actualInputHash, tokens: input.tokens.value },
              {
                sink: 'local',
                artifactHash: session.artifactHash,
                runtimeHash: session.runtimeHash
              }
            )
          : null
      if (invocation) {
        invocation.status = 'started'
        invocation.startedAt = Date.now()
      }
      let batch: number[][]
      try {
        batch = await session.embed([inputs[i].text])
        if (invocation) invocation.status = 'complete'
      } catch (error) {
        if (invocation) invocation.status = signal?.aborted ? 'canceled' : 'failed'
        throw error
      } finally {
        if (invocation) invocation.finishedAt = Date.now()
      }
      authorize()
      assertEmbeddingSpace(connection, space)
      const vector = batch[0]
      vectors.push(normalizeEmbeddingVector(vector, space.profile.outputDimension))
    }
    authorize()
    assertEmbeddingSpace(connection, space)
    // Commit nothing until every send/count succeeds under the same authorization and profile.
    connection.transaction(() => {
      session.assertCurrent()
      for (let i = 0; i < inputs.length; i++) {
        const root = kind === 'doc' && !similarity ? items[i].root : undefined
        if (root) cache.write(space, inputs[i], vectors[i], root, conversationId)
      }
      session.assertCurrent()
    })()
    return { state: 'available', space, inputs, vectors }
  }
  return reader
    ? local.withInstalledEmbeddingSession(operation, { signal, assertCurrent: authorize })
    : local.withEmbeddingSession(operation)
}
