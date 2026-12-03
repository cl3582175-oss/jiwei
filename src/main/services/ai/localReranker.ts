import { randomBytes } from 'node:crypto'
import { request, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import type { SearchHit } from '@shared/types'
import { getSettings } from '../settings'
import { LlamaServer, type RuntimeOwner } from './llamaServer'
import { attestInstalledReranker, LOCAL_RERANKER_ARGS, LOCAL_RERANKER_LAUNCH, type LocalRerankerAdmission } from './localRerankerArtifacts'
import {
  rerankEvidence,
  rerankerDigest,
  rerankerUnavailable,
  RerankerUnavailable,
  type RerankCandidate,
  type RerankInput,
  type RerankOwner,
  type RerankerLease,
  type RerankResult
} from './rerank'

const propsSchema = z.object({
  model_alias: z.literal(LOCAL_RERANKER_LAUNCH.alias),
  model_path: z.string(),
  default_generation_settings: z.object({ n_ctx: z.literal(LOCAL_RERANKER_LAUNCH.context) }),
  total_slots: z.literal(LOCAL_RERANKER_LAUNCH.slots),
  bos_token: z.literal('<s>'),
  eos_token: z.literal('</s>'),
  build_info: z.string().includes(LOCAL_RERANKER_LAUNCH.build.slice(1)).includes(LOCAL_RERANKER_LAUNCH.commit)
})
const tokenSchema = z.object({ tokens: z.array(z.number().int().nonnegative().safe()) })
const responseSchema = z.object({
  model: z.literal(LOCAL_RERANKER_LAUNCH.alias),
  usage: z.object({ prompt_tokens: z.number().int().positive().safe(), total_tokens: z.number().int().positive().safe() }),
  results: z.array(z.object({ index: z.number().int().nonnegative().safe(), relevance_score: z.number().finite() }))
})
const RESPONSE_BYTES = 2 * 1024 * 1024
const STARTUP_MS = 30_000

async function localRequest(
  origin: string,
  path: '/props' | '/tokenize' | '/reranking',
  key: string,
  check: () => void,
  reason: string,
  signal?: AbortSignal,
  payload?: unknown
): Promise<unknown> {
  const port = Number(/^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(origin)?.[1])
  if (!(port > 0 && port <= 65535)) throw new RerankerUnavailable('RERANKER_ENDPOINT_INVALID')
  const body = payload === undefined ? undefined : JSON.stringify(payload)
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    check()
    signal?.throwIfAborted()
    // A direct socket avoids global proxy configuration and never follows redirects.
    const outgoing = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: body === undefined ? 'GET' : 'POST',
        agent: false,
        signal,
        headers: {
          Authorization: `Bearer ${key}`,
          Connection: 'close',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
        }
      },
      resolve
    )
    outgoing.once('error', reject)
    outgoing.end(body)
  })
  try {
    check()
    if (response.statusCode !== 200) throw new RerankerUnavailable(reason)
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response) {
      size += chunk.length
      if (size > RESPONSE_BYTES) throw new RerankerUnavailable(reason)
      chunks.push(chunk)
    }
    check()
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw new RerankerUnavailable(reason)
    }
  } finally {
    response.destroy()
  }
}

type Attestation = Awaited<ReturnType<typeof attestInstalledReranker>>
interface PreparedReranker {
  attest: Attestation
  server: LlamaServer
  key: string
}
let installed: PreparedReranker | null = null
let warming: { abort: AbortController; done: Promise<void> } | null = null
let stopping: Promise<void> | null = null

type RuntimeUse = Pick<RuntimeOwner, 'retain' | 'release'>

async function warmInstalledReranker(
  admission: LocalRerankerAdmission,
  signal: AbortSignal,
  runtimeUse?: RuntimeUse
): Promise<PreparedReranker> {
  const checkMode = (): void => {
    signal.throwIfAborted()
    if (getSettings().ai.localCompute === 'cpu') throw new RerankerUnavailable('RERANKER_COMPUTE_DISABLED')
  }
  checkMode()
  const attest = await attestInstalledReranker(admission, signal)
  checkMode()
  const key = randomBytes(32).toString('hex')
  // This private process cannot repair, switch or publish the shared compute installation.
  const owner: RuntimeOwner = {
    current: async () => attest.runtime,
    ensure: async () => {
      throw new RerankerUnavailable('RERANKER_REQUIRES_INSTALLED_RUNTIME')
    },
    retain: (runtime) => runtimeUse?.retain(runtime),
    release: async (runtime) => runtimeUse?.release(runtime),
    markHealthy: async () => undefined,
    fallback: async () => null,
    prepareVulkan: async () => undefined,
    onInstalled: () => () => undefined
  }
  const check = (): void => {
    checkMode()
    attest.assertCurrent()
  }
  const server = new LlamaServer(
    {
      service: 'embedding',
      // The attested macOS runtime reads the per-process key from this pipe.
      args: () => ['-m', attest.modelPath, ...LOCAL_RERANKER_ARGS, '--api-key-file', '/dev/fd/0'],
      startupStdin: Buffer.from(key + '\n'),
      computeMode: 'auto',
      publishStatus: false,
      recover: false,
      healthTimeoutMs: STARTUP_MS,
      spawnEnv: { TMPDIR: tmpdir() },
      confirmListening: (logs, url) => logs.includes(`llama_server: listening on ${url}\n`)
    },
    owner
  )
  try {
    await server.run(
      async (url, assertCurrent) => {
        const { backend, offloadedLayers, totalLayers } = server.snapshot()
        if (
          backend !== LOCAL_RERANKER_LAUNCH.backend ||
          offloadedLayers !== LOCAL_RERANKER_LAUNCH.offloadedLayers ||
          totalLayers !== LOCAL_RERANKER_LAUNCH.offloadedLayers
        )
          throw new RerankerUnavailable('RERANKER_BACKEND_UNCONFIRMED')
        const props = propsSchema.safeParse(await localRequest(url, '/props', key, assertCurrent, 'RERANKER_CAPACITY_UNCONFIRMED', signal))
        if (!props.success || props.data.model_path !== attest.modelPath) throw new RerankerUnavailable('RERANKER_CAPACITY_UNCONFIRMED')
      },
      signal,
      { runtimePolicy: 'installed-only', assertCurrent: check }
    )
    check()
    if (!server.isRunning()) throw new RerankerUnavailable('RERANKER_RUNTIME_NOT_READY')
    return { attest, server, key }
  } catch (error) {
    await server.dispose()
    throw error
  }
}

/** Only an explicit Main-owned component action may warm an approved installation. */
export async function prepareInstalledReranker(
  admission: LocalRerankerAdmission,
  signal?: AbortSignal,
  runtimeUse?: RuntimeUse
): Promise<void> {
  if (installed || warming || stopping) throw new RerankerUnavailable('RERANKER_ALREADY_PREPARED')
  const abort = new AbortController()
  const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
  const done = (async () => {
    const prepared = await warmInstalledReranker({ ...admission, runtime: { ...admission.runtime } }, combined, runtimeUse)
    if (combined.aborted) {
      await prepared.server.dispose()
      combined.throwIfAborted()
    }
    installed = prepared
  })()
  warming = { abort, done }
  try {
    await done
  } finally {
    warming = null
  }
}

export function assertInstalledRerankerReady(): void {
  if (!installed?.server.isRunning()) throw new RerankerUnavailable('RERANKER_RUNTIME_NOT_READY')
  try {
    installed.attest.assertCurrent()
  } catch {
    throw new RerankerUnavailable('RERANKER_ARTIFACT_CHANGED')
  }
}

export async function stopInstalledReranker(): Promise<void> {
  if (stopping) return stopping
  const previous = installed
  const pending = warming
  installed = null
  pending?.abort.abort()
  const done = (async () => {
    await pending?.done.catch(() => undefined)
    await previous?.server.dispose()
  })()
  stopping = done
  try {
    await done
  } finally {
    stopping = null
  }
}

function nativeLease(prepared: PreparedReranker, url: string, assertCurrent: () => void): RerankerLease {
  const { attest, key } = prepared
  const profileHash = rerankerDigest(attest.profile)
  const calibrationHash = rerankerDigest(attest.calibration)
  let measured: { input: Readonly<RerankInput>; total: number } | undefined
  const tokens = async (content: string, signal?: AbortSignal): Promise<number> => {
    const result = tokenSchema.safeParse(
      await localRequest(url, '/tokenize', key, assertCurrent, 'RERANKER_BUDGET_UNVERIFIABLE', signal, {
        content,
        add_special: false,
        parse_special: false,
        with_pieces: false
      })
    )
    if (!result.success) throw new RerankerUnavailable('RERANKER_BUDGET_UNVERIFIABLE')
    return result.data.tokens.length
  }
  return {
    profile: attest.profile,
    calibration: attest.calibration,
    assertCurrent,
    async count(input, signal) {
      measured = undefined
      if (input.profileHash !== profileHash || input.calibrationHash !== calibrationHash)
        throw new RerankerUnavailable('RERANKER_PROFILE_CHANGED')
      const queryTokens = await tokens(input.query, signal)
      const counts: { key: string; tokens: number }[] = []
      let total = 0
      for (const doc of input.documents) {
        // XLM-R pairs use BOS, query, EOS, document, EOS.
        const count = queryTokens + (await tokens(doc.text, signal)) + 3
        if (count > attest.profile.maxInputTokens) throw new RerankerUnavailable('RERANKER_INPUT_OVER_BUDGET')
        total += count
        counts.push({ key: doc.key, tokens: count })
      }
      measured = { input, total }
      return { inputHash: input.inputHash, counts }
    },
    async score(input, signal) {
      if (measured?.input !== input) throw new RerankerUnavailable('RERANKER_BUDGET_UNVERIFIABLE')
      const { total } = measured
      measured = undefined
      const result = responseSchema.safeParse(
        await localRequest(url, '/reranking', key, assertCurrent, 'RERANKER_RESPONSE_INVALID', signal, {
          query: input.query,
          documents: input.documents.map(({ text }) => text),
          top_n: input.documents.length
        })
      )
      if (
        !result.success ||
        result.data.usage.prompt_tokens !== total ||
        result.data.usage.total_tokens !== total ||
        result.data.results.length !== input.documents.length ||
        new Set(result.data.results.map(({ index }) => index)).size !== input.documents.length ||
        result.data.results.some(({ index }) => index >= input.documents.length)
      )
        throw new RerankerUnavailable('RERANKER_RESPONSE_INVALID')
      return {
        inputHash: input.inputHash,
        profileHash,
        calibrationHash,
        scores: result.data.results.map(({ index, relevance_score }) => ({ key: input.documents[index].key, rawScore: relevance_score }))
      }
    }
  }
}

/** One warm process lease covers both exact counting and scoring. */
export async function rerankInstalledEvidence<T extends SearchHit>(
  query: string,
  candidates: readonly RerankCandidate<T>[],
  owner: RerankOwner
): Promise<RerankResult<T>> {
  const assertRequest = (): void => {
    owner.signal?.throwIfAborted()
    owner.assertCurrent()
  }
  assertRequest()
  const prepared = installed
  if (!prepared) return rerankerUnavailable(candidates, 'RERANKER_NOT_CONFIGURED')
  if (!candidates.length) return rerankerUnavailable(candidates, 'RERANKER_NO_CANDIDATES')
  if (!prepared.server.isRunning()) return rerankerUnavailable(candidates, 'RERANKER_RUNTIME_NOT_READY')
  if (candidates.length > prepared.attest.budget.maxCandidates) return rerankerUnavailable(candidates, 'RERANKER_INPUT_OVER_BUDGET')
  const now = performance.now()
  const deadline = Math.min(owner.deadline ?? Infinity, now + prepared.attest.budget.timeoutMs)
  const remaining = Math.floor(deadline - now)
  if (remaining < 1) return rerankerUnavailable(candidates, 'RERANKER_TIMEOUT')
  const timeout = AbortSignal.timeout(remaining)
  const signal = owner.signal ? AbortSignal.any([owner.signal, timeout]) : timeout
  const assertCurrent = (): void => {
    assertRequest()
    if (!owner.authorize()) throw new RerankerUnavailable('RERANKER_AUTHORIZATION_DENIED')
    if (timeout.aborted || performance.now() >= deadline) throw new RerankerUnavailable('RERANKER_TIMEOUT')
    if (installed !== prepared) throw new RerankerUnavailable('RERANKER_RUNTIME_NOT_READY')
    if (getSettings().ai.localCompute === 'cpu') throw new RerankerUnavailable('RERANKER_COMPUTE_DISABLED')
    prepared.attest.assertCurrent()
  }
  try {
    return await prepared.server.run(
      (url, check) => rerankEvidence(query, candidates, { ...owner, deadline, lease: nativeLease(prepared, url, check) }),
      signal,
      { runtimePolicy: 'installed-only', requireRunning: true, assertCurrent }
    )
  } catch (error) {
    assertRequest()
    if (!owner.authorize()) return rerankerUnavailable(candidates, 'RERANKER_AUTHORIZATION_DENIED')
    const reason =
      timeout.aborted || performance.now() >= deadline
        ? 'RERANKER_TIMEOUT'
        : error instanceof RerankerUnavailable
          ? error.message
          : 'RERANKER_UNAVAILABLE'
    return rerankerUnavailable(candidates, reason)
  }
}
