import { readEmbeddingResponse } from './embeddingResponse'
import { stat } from 'fs/promises'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { type Measured } from '@shared/ragCore'
import { countLlamaTokens, type ExactTokenCounter } from './tokenizer'
import { readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import log from 'electron-log/main'
import { download, type DownloadProgress } from '../download'
import { modelsDir } from './accel'
import { LlamaServer } from './llamaServer'
import { runEmbeddingBenchmark } from './llamaBenchmark'
import { getSettings } from '../settings'
export { freePort } from './llamaServer'
import { ensureRuntime, llamaSupported, runtimeDownloadSize, runtimeManager, serverBinary } from './llamaRuntime'
export { modelsDir } from './accel'
export { ensureRuntime, llamaSupported, runtimeDownloadSize, serverBinary } from './llamaRuntime'

// 内置向量模型：EmbeddingGemma 2（Google DeepMind，Apache 2.0）由 llama.cpp 的 llama-server 在本机运行。
// 模型与运行时都在首次使用时下载到所有知识库共享的目录，并校验 sha256。

export const LOCAL_MODEL_ARTIFACT_HASH = '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135'
const MODEL = {
  file: 'embeddinggemma-2-Q8_0.gguf',
  size: 309855456,
  sha256: LOCAL_MODEL_ARTIFACT_HASH,
  urls: [
    'https://www.modelscope.cn/models/ggml-org/embeddinggemma-2-GGUF/resolve/master/embeddinggemma-2-Q8_0.gguf',
    'https://hf-mirror.com/ggml-org/embeddinggemma-2-GGUF/resolve/main/embeddinggemma-2-Q8_0.gguf',
    'https://huggingface.co/ggml-org/embeddinggemma-2-GGUF/resolve/main/embeddinggemma-2-Q8_0.gguf'
  ]
}

const modelPath = (): string => join(modelsDir(), MODEL.file)

export async function downloadSize(): Promise<number> {
  const modelBytes = await stat(modelPath()).then(
    (s) => (s.size === MODEL.size ? 0 : MODEL.size),
    () => MODEL.size
  )
  return modelBytes + (llamaSupported() ? await runtimeDownloadSize() : 0)
}

export async function isInstalled(): Promise<boolean> {
  const [bin, model] = await Promise.all([
    serverBinary(),
    stat(modelPath()).then(
      (s) => s.size === MODEL.size,
      () => false
    )
  ])
  return !!bin && model
}

/** 下载并安装运行时与模型（已存在且校验通过则跳过） */
export async function install(onProgress: (p: DownloadProgress & { stage: 'runtime' | 'model' }) => void): Promise<void> {
  if (!llamaSupported()) throw new Error(`暂不支持此平台的本地向量模型：${process.platform}-${process.arch}，请在设置中改用云端向量服务`)
  let runtimeBytes = 0
  await ensureRuntime((p) => {
    runtimeBytes = p.total
    onProgress({ ...p, total: runtimeBytes + MODEL.size, stage: 'runtime' })
  })
  await download({ name: 'EmbeddingGemma 2', size: MODEL.size, sha256: MODEL.sha256, urls: MODEL.urls, dest: modelPath() }, (p) =>
    onProgress({ ...p, received: runtimeBytes + p.received, total: runtimeBytes + p.total, stage: 'model' })
  )
}

/* ——— 本地服务进程 ——— */

/** 记录服务进程 PID：上次异常退出遗留的进程在下次启动时清理 */
const pidFile = (): string => join(modelsDir(), 'llama-server.pid')

function killOrphan(): void {
  try {
    const pid = Number(readFileSync(pidFile(), 'utf8'))
    if (pid > 0) process.kill(pid)
    log.info('[embedding] killed orphan llama-server', pid)
  } catch {
    /* 没有遗留进程 */
  }
  rmSync(pidFile(), { force: true })
}

const runtimeLimits = { context: 32768, batch: 8192, microBatch: 8192, slots: 4 }
const serverArgs = (): string[] => [
  '-m',
  modelPath(),
  '--embedding',
  // -c 是四个槽的总预算；HTML 表格在 1800 字内仍可能超过原来每槽 2048 词元。
  '-c',
  String(runtimeLimits.context),
  '-b',
  String(runtimeLimits.batch),
  '-ub',
  String(runtimeLimits.microBatch),
  '-np',
  String(runtimeLimits.slots)
]

type EmbeddingRuntimeProps = { default_generation_settings?: { n_ctx?: unknown }; total_slots?: unknown }

/** Read the managed server's slot capacity within its configured launch bounds. */
export function embeddingCapacityFromProps(props: EmbeddingRuntimeProps): Measured<number> {
  const slot = props.default_generation_settings?.n_ctx
  if (
    props.total_slots === runtimeLimits.slots &&
    typeof slot === 'number' &&
    Number.isSafeInteger(slot) &&
    slot > 0 &&
    slot <= runtimeLimits.context
  )
    return {
      state: 'known',
      value: Math.min(slot, runtimeLimits.context / runtimeLimits.slots, runtimeLimits.batch, runtimeLimits.microBatch),
      unit: 'tokens'
    }
  return { state: 'unknown', value: null, reasonCode: 'LOCAL_RUNTIME_CAPACITY_UNMEASURED', unit: 'tokens' }
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}
let attestation: Readonly<{ modelHash: string; runtimeHash: string }> | null = null
const server = new LlamaServer({
  service: 'embedding',
  args: serverArgs,
  healthTimeoutMs: 30_000,
  beforeSpawn: async (runtime) => {
    killOrphan()
    const [modelHash, runtimeHash] = await Promise.all([hashFile(modelPath()), hashFile(runtime.binary)])
    if (modelHash !== MODEL.sha256) throw new Error('EMBEDDING_MODEL_HASH_MISMATCH')
    attestation = Object.freeze({ modelHash, runtimeHash })
  },
  onSpawn: (child) => {
    if (child.pid) writeFileSync(pidFile(), String(child.pid))
  },
  onExit: () => rmSync(pidFile(), { force: true })
})

export const start = (): Promise<void> => server.start()
export const stopAndWait = (): Promise<void> => server.stop()
export function stop(): void {
  void server.stop().catch((error) => log.warn('[embedding] stop failed', error))
}
export const isRunning = (): boolean => server.isRunning()

/** Fixed synthetic health check; OCR-only installs do not implicitly download an embedding model. */
export async function prepareLocalCompute(): Promise<void> {
  if (!['win32', 'linux'].includes(process.platform) || getSettings().ai.localCompute === 'cpu' || !(await isInstalled())) return
  const runtime = await runtimeManager.ensure()
  if (runtime.variant === 'cpu') return
  await runEmbeddingBenchmark(runtime.variant, (computeMode) => {
    const probe = new LlamaServer({
      service: 'embedding',
      args: serverArgs,
      healthTimeoutMs: 30_000,
      computeMode,
      recover: false,
      publishStatus: false
    })
    return {
      start: () => probe.start(),
      layers: () => probe.snapshot().offloadedLayers,
      embed: (inputs) => probe.run((url) => requestEmbedding(url, inputs)),
      dispose: () => probe.dispose()
    }
  })
}

/** 计算向量（原始 768 维，由调用方截断与归一化） */
export async function embedRaw(inputs: string[]): Promise<number[][]> {
  await prepareLocalCompute()
  return server.run(async (url, assertCurrent) => {
    try {
      return await requestEmbedding(url, inputs)
    } finally {
      assertCurrent()
    }
  })
}

async function requestEmbedding(url: string, inputs: string[], signal?: AbortSignal): Promise<number[][]> {
  return readEmbeddingResponse(
    () =>
      fetch(`${url}/v1/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        signal,
        body: JSON.stringify({ input: inputs })
      }),
    inputs.length,
    768
  )
}

export interface LocalEmbeddingSession {
  /** Synchronously checks this runtime and the caller's live owner authority. */
  readonly assertCurrent: () => void
  readonly artifactHash: string
  readonly runtimeHash: string
  readonly configurationIdentity: string
  readonly maxInputTokens: Measured<number>
  readonly count: ExactTokenCounter
  readonly embed: (inputs: string[]) => Promise<number[][]>
}

/** One managed lease for tokenization and every batch. Recovery cannot splice vector spaces. */
export async function withEmbeddingSession<T>(operation: (session: LocalEmbeddingSession) => Promise<T>): Promise<T> {
  return embeddingSession(operation)
}

/** Source-owned operations cannot install/upgrade a runtime, benchmark a new
 * backend or recover onto another compute profile. Authority is checked before
 * startup and across each async resource/model boundary; bodies stay transient. */
export async function withInstalledEmbeddingSession<T>(
  operation: (session: LocalEmbeddingSession) => Promise<T>,
  owner: { signal?: AbortSignal; assertCurrent(): void }
): Promise<T> {
  return embeddingSession(operation, owner)
}

async function embeddingSession<T>(
  operation: (session: LocalEmbeddingSession) => Promise<T>,
  owner?: { signal?: AbortSignal; assertCurrent(): void }
): Promise<T> {
  const signal = owner?.signal
  const authorize = () => {
    signal?.throwIfAborted()
    owner?.assertCurrent()
  }
  authorize()
  if (owner) {
    const installed = await isInstalled()
    authorize()
    if (!installed) throw new Error('EMBEDDING_MODEL_NOT_INSTALLED')
  } else await prepareLocalCompute()
  authorize()
  let firstUrl: string | null = null
  return server.run(
    async (url, assertCurrent) => {
      authorize()
      if (firstUrl !== null) throw new Error('EMBEDDING_SESSION_CHANGED')
      firstUrl = url
      if (!attestation) throw new Error('EMBEDDING_MODEL_UNATTESTED')
      const identity = attestation
      const check = (): void => {
        // LlamaServer checks the same owner callback with its runtime epoch.
        // Keep one live check per boundary rather than repeating the owner's
        // filesystem/permission scan in the same synchronous call.
        assertCurrent()
        if (attestation !== identity) throw new Error('EMBEDDING_SESSION_CHANGED')
      }
      check()
      const response = await fetch(`${url}/props`, { signal, headers: { Connection: 'close' } })
      check()
      if (!response.ok) throw new Error(`EMBEDDING_CAPACITY_HTTP_${response.status}`)
      let props: EmbeddingRuntimeProps
      try {
        props = (await response.json()) as typeof props
      } catch {
        throw new Error('EMBEDDING_CAPACITY_RESPONSE_INVALID')
      }
      check()
      if (!props || typeof props !== 'object') throw new Error('EMBEDDING_CAPACITY_RESPONSE_INVALID')
      const slot = props.default_generation_settings?.n_ctx
      const result = await operation(
        Object.freeze({
          assertCurrent: check,
          artifactHash: identity.modelHash,
          runtimeHash: identity.runtimeHash,
          configurationIdentity: JSON.stringify({
            runtimeHash: identity.runtimeHash,
            slot,
            slots: props.total_slots,
            batch: runtimeLimits.batch,
            microBatch: runtimeLimits.microBatch,
            special: 'runtime-default-add-special',
            computeMode: server.snapshot().mode,
            variant: server.snapshot().variant,
            backend: server.snapshot().backend
          }),
          maxInputTokens: embeddingCapacityFromProps(props),
          count: async (input: string) => {
            check()
            const result = await countLlamaTokens(url, input, signal)
            check()
            return result
          },
          embed: async (inputs: string[]) => {
            check()
            try {
              return await requestEmbedding(url, inputs, signal)
            } finally {
              check()
            }
          }
        })
      )
      check()
      return result
    },
    signal,
    owner ? { runtimePolicy: 'installed-only', assertCurrent: authorize } : undefined
  )
}
