import type { ElectronApplication } from '@playwright/test'
import type { App, Session } from 'electron'

export type NetworkMeter = {
  externalDenied: number
  localEmbeddingAttempts: number
  localEmbeddingRequests: number
  localEmbeddingInputs: number
  unknownInputRequests: number
  completed: number
}
export type NativeNetworkMeterInput = { auditFile: string; modelRoute?: { original: string; endpoint: string } }

/** Self-contained so the same passive observer runs before Main, in the
 * evaluate fallback and in the offline host. Never reads a response body. */
function installInMain(
  { app, session }: { app: Pick<App, 'whenReady'>; session: { defaultSession: Session } },
  input: NativeNetworkMeterInput
) {
  const state: NetworkMeter = {
      externalDenied: 0,
      localEmbeddingAttempts: 0,
      localEmbeddingRequests: 0,
      localEmbeddingInputs: 0,
      unknownInputRequests: 0,
      completed: 0
    },
    host = globalThis as unknown as { __governanceNetwork?: NetworkMeter },
    local = (url: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname),
    forward = globalThis.fetch.bind(globalThis),
    unknownDenied = (method: string, url: string, boundary: string) => {
      const target = new URL(url),
        labels: Record<string, string> = {
          '/v1/chat/completions': 'chat-completions',
          '/v1/responses': 'responses',
          '/v1/messages': 'messages',
          '/v1/messages/count_tokens': 'count-tokens'
        }
      process.getBuiltinModule('node:fs').appendFileSync(
        input.auditFile,
        JSON.stringify({
          kind: 'unclassified-denied-request',
          method,
          purpose: 'unknown',
          origin: target.origin,
          urlHash: process.getBuiltinModule('node:crypto').createHash('sha256').update(url).digest('hex'),
          apiPathLabel: labels[target.pathname] ?? 'unknown',
          boundary
        }) + '\n',
        { mode: 0o600 }
      )
    }
  if (host.__governanceNetwork) throw new Error('NATIVE_NETWORK_METER_ALREADY_INSTALLED')
  if (input.modelRoute) {
    const endpoint = new URL(input.modelRoute.endpoint),
      original = new URL(input.modelRoute.original)
    if (
      endpoint.protocol !== 'http:' ||
      !local(endpoint.href) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      original.protocol !== 'https:' ||
      original.username ||
      original.password ||
      original.search ||
      original.hash
    )
      throw new Error('NATIVE_LOOPBACK_ENDPOINT_REQUIRED')
  }
  host.__governanceNetwork = state
  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    const [request, init] = args,
      url = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url
    if (/^https?:/.test(url) && !local(url)) {
      state.externalDenied++
      unknownDenied(
        init?.method ?? (typeof request === 'object' && !(request instanceof URL) ? request.method : 'GET'),
        url,
        'global-fetch'
      )
      return new Response('GOVERNANCE_EXTERNAL_NETWORK_DENIED', { status: 403 })
    }
    const embedding = /^https?:/.test(url) && local(url) && new URL(url).pathname === '/v1/embeddings'
    if (embedding) {
      state.localEmbeddingAttempts++
      // No Request/response stream is consumed to discover inputs or tokens.
      let body: { input?: unknown } | null = null
      try {
        if (typeof init?.body === 'string') body = JSON.parse(init.body) as { input?: unknown }
      } catch {
        /* forward malformed bodies unchanged */
      }
      if (Array.isArray(body?.input)) state.localEmbeddingInputs += body.input.length
      else if (typeof body?.input === 'string') state.localEmbeddingInputs++
      else state.unknownInputRequests++
      const signal = init?.signal ?? (typeof request === 'object' && !(request instanceof URL) ? request.signal : undefined)
      signal?.throwIfAborted()
      state.localEmbeddingRequests++
    }
    const response = await forward(...args)
    if (embedding && response.ok) state.completed++
    return response
  }
  return app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((details, done) => {
      const interceptedModel =
          input.modelRoute && details.url === input.modelRoute.original + '/chat/completions' && details.method === 'POST',
        denied = /^https?:/.test(details.url) && !local(details.url) && !interceptedModel
      if (denied) {
        state.externalDenied++
        unknownDenied(details.method, details.url, 'webRequest-before-protocol')
      }
      done({ cancel: denied })
    })
  })
}

export function knowledgeHealthNetworkMeterBootstrap(input: NativeNetworkMeterInput) {
  return `(${installInMain.toString()})(require('electron'), ${JSON.stringify(input)});`
}
export async function installKnowledgeHealthNetworkMeter(app: ElectronApplication, input: NativeNetworkMeterInput) {
  await app.evaluate(installInMain, input)
}
export async function readKnowledgeHealthNetworkMeter(app: ElectronApplication): Promise<NetworkMeter> {
  return app.evaluate(() => ({ ...(globalThis as unknown as { __governanceNetwork: NetworkMeter }).__governanceNetwork }))
}

/** Replaces only deny-all protocol handlers. The optional IPC fence survives.
 * Peer receipt counts model sends; the bypass forward is never double-counted. */
export async function installKnowledgeHealthLoopbackRoute(
  app: ElectronApplication,
  input: { original: string; endpoint: string; auditFile?: string }
) {
  await app.evaluate(async ({ app, session, net }, input) => {
    const endpoint = new URL(input.endpoint),
      local = (url: URL) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if (endpoint.protocol !== 'http:' || !local(endpoint) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
      throw new Error('NATIVE_LOOPBACK_ENDPOINT_REQUIRED')
    await app.whenReady()
    for (const scheme of ['http', 'https']) session.defaultSession.protocol.unhandle(scheme)
    for (const scheme of ['http', 'https'])
      session.defaultSession.protocol.handle(scheme, async (request) => {
        const original = new URL(request.url),
          controlled = request.url === input.original + '/chat/completions' && request.method === 'POST',
          embeddingRuntime =
            local(original) && ['/v1/embeddings', '/v1/models', '/health'].includes(original.pathname) && !original.search && !original.hash
        if (!controlled && !embeddingRuntime) {
          if (input.auditFile)
            process.getBuiltinModule('node:fs').appendFileSync(
              input.auditFile,
              JSON.stringify({
                kind: 'unclassified-denied-request',
                method: request.method,
                purpose: 'unknown',
                origin: original.origin,
                urlHash: process.getBuiltinModule('node:crypto').createHash('sha256').update(request.url).digest('hex'),
                apiPathLabel: 'unknown',
                boundary: 'controlled-loopback-protocol'
              }) + '\n',
              { mode: 0o600 }
            )
          return new Response('ENGINEERING_EXTERNAL_NETWORK_DENIED', { status: 403 })
        }
        request.signal.throwIfAborted()
        const body = request.method === 'POST' ? await request.arrayBuffer() : undefined
        request.signal.throwIfAborted()
        return net.fetch(controlled ? input.endpoint + '/chat/completions' : request.url, {
          method: request.method,
          headers: request.headers,
          ...(body === undefined ? {} : { body }),
          signal: request.signal,
          redirect: 'error',
          bypassCustomProtocolHandlers: true
        })
      })
  }, input)
}
