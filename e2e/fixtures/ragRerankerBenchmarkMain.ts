import { app } from 'electron'
import { channel } from 'node:diagnostics_channel'
import type { ClientRequest } from 'node:http'
import { Session } from 'node:inspector/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { ChatScope } from '../../src/shared/schemas'
import { captureCompiledWorkerBuild } from '../../src/main/lib/workerBuild'
import { prepareInstalledReranker, stopInstalledReranker } from '../../src/main/services/ai/localReranker'
import {
  localRerankerProfile,
  measureLocalRerankerBundle,
  type LocalRerankerAdmission
} from '../../src/main/services/ai/localRerankerArtifacts'
import { currentRepresentationVault } from '../../src/main/services/ai/requestReader'
import { createLookupReadSession, type ReadSessionInput } from '../../src/main/services/ai/requestReadSession'
import { rerankerDigest, type RerankInput } from '../../src/main/services/ai/rerank'
import { retrieve } from '../../src/main/services/ai/retrieve'
import type { RetrievalTraceEvent } from '../../src/main/services/ai/retrievalTrace'
import type { RuntimeInstallation } from '../../src/main/services/ai/llamaRuntime'
import '../../src/main/index'

// Only the separate benchmark Rollup entry loads this debugger-side control.
function assertIsolated(directory: string): void {
  if (app.isPackaged || app.getPath('userData') !== directory || app.getPath('appData') !== join(directory, 'model-appdata'))
    throw new Error('RERANKER_BENCHMARK_REQUIRES_ISOLATED_APP')
}

/** Node publishes the response callback before the application handles the
 * headers. Only count the warm loopback model endpoints, not their guards. */
function measureLocalTransport() {
  const records = new Map<ClientRequest, { endpoint: '/tokenize' | '/reranking'; start: number; end?: number; headers: boolean }>()
  const begin = (message: unknown) => {
    const { request } = message as { request: ClientRequest }
    const endpoint = request.path
    if ((endpoint === '/tokenize' || endpoint === '/reranking') && String(request.getHeader('host')).startsWith('127.0.0.1:'))
      records.set(request, { endpoint, start: performance.now(), headers: false })
  }
  const end = (message: unknown) => {
    const { request, response } = message as { request: ClientRequest; response?: unknown }
    const record = records.get(request)
    if (!record || record.end !== undefined) return
    record.end = performance.now()
    record.headers = response !== undefined
  }
  const start = channel('http.client.request.start')
  const response = channel('http.client.response.finish')
  const failure = channel('http.client.request.error')
  start.subscribe(begin)
  response.subscribe(end)
  failure.subscribe(end)
  return {
    observations() {
      const now = performance.now()
      return [...records.values()].map(({ endpoint, start, end, headers }) => ({
        endpoint,
        headers,
        elapsedMs: (end ?? now) - start
      }))
    },
    stop() {
      start.unsubscribe(begin)
      response.unsubscribe(end)
      failure.unsubscribe(end)
    }
  }
}

interface BenchmarkSearch {
  directory: string
  query: string
  scope: ChatScope
  limit: number
  timing?: boolean
  profile?: boolean
}
const control = {
  async identity(input: {
    directory: string
    runtime: RuntimeInstallation
    budget: { maxCandidates: number; timeoutMs: number }
    serializationVersion?: RerankInput['protocol']
  }) {
    assertIsolated(input.directory)
    const { runtimeBundleHash } = await measureLocalRerankerBundle(input.runtime, AbortSignal.timeout(5000))
    const profile = localRerankerProfile(runtimeBundleHash, input.budget, input.serializationVersion)
    return {
      buildHash: captureCompiledWorkerBuild(join(app.getAppPath(), 'out/main/index.js')).hash,
      electron: process.versions.electron,
      runtimeBundleHash,
      profile,
      profileHash: rerankerDigest(profile)
    }
  },
  async prepare(input: { directory: string; admission: LocalRerankerAdmission }) {
    assertIsolated(input.directory)
    const started = performance.now()
    await prepareInstalledReranker(input.admission, AbortSignal.timeout(30_000))
    return performance.now() - started
  },
  async stop(directory: string) {
    assertIsolated(directory)
    await stopInstalledReranker()
  },
  async search(input: BenchmarkSearch) {
    // The inspector can enter while SQLite is executing a JavaScript callback.
    // Let that operation finish before acquiring the normal search read session.
    await setImmediate()
    assertIsolated(input.directory)
    const started = performance.now()
    const { query, scope, limit } = input
    const opened = currentRepresentationVault()
    const readInput: ReadSessionInput = {
      requestedHardScope:
        scope.type === 'all'
          ? null
          : scope.type === 'none'
            ? []
            : [
                ...scope.notes.map((entityId) => ({ vaultId: opened.vaultId, entityType: 'note' as const, entityId })),
                ...scope.sources.map((entityId) => ({ vaultId: opened.vaultId, entityType: 'source' as const, entityId }))
              ],
      conversationId: null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: []
    }
    const reader = await createLookupReadSession(opened, readInput, { text: query })
    const events: RetrievalTraceEvent[] = []
    const transport = input.timing ? measureLocalTransport() : undefined
    const profiler = input.profile ? new Session() : undefined
    try {
      if (profiler) {
        profiler.connect()
        await profiler.post('Profiler.enable')
        await profiler.post('Profiler.setSamplingInterval', { interval: 1000 })
        await profiler.post('Profiler.start')
      }
      await setImmediate()
      const result = await retrieve(query, scope, limit, {}, null, undefined, {
        readSession: reader,
        traceSink: { emit: (event) => void events.push(event) }
      })
      const milliseconds = performance.now() - started
      reader.assertCurrent()
      if (result.trace?.captureState !== 'emitted') throw new Error('RERANKER_TRACE_INCOMPLETE')
      const weight = events.find((event) => event.stage === 'weight')
      const dedup = events.find((event) => event.stage === 'dedup')
      const rerank = events.find((event) => event.stage === 'rerank')
      const selection = events.find((event) => event.stage === 'selection')
      const candidateCount = (weight?.data.candidates.length ?? 0) - (dedup?.data.eliminatedKeys.length ?? 0)
      const calls = transport?.observations() ?? []
      return {
        hits: result.hits,
        availability: result.availability,
        milliseconds,
        rerank: result.reranker ?? null,
        rerankMs: rerank?.durationMs ?? null,
        candidateCount,
        scores: rerank?.data.candidates ?? null,
        selection: selection?.data.selected ?? [],
        prior: weight?.data.candidates ?? [],
        calls,
        cpuProfile: profiler ? (await profiler.post('Profiler.stop')).profile : null
      }
    } finally {
      transport?.stop()
      profiler?.disconnect()
      reader.release()
    }
  }
}

declare global {
  var jiweiRerankerBenchmark: typeof control | undefined
}
globalThis.jiweiRerankerBenchmark = Object.freeze(control)
