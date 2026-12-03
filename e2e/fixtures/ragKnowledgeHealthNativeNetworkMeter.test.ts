import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import type { ElectronApplication } from '@playwright/test'
import {
  knowledgeHealthNetworkMeterBootstrap,
  installKnowledgeHealthLoopbackRoute,
  installKnowledgeHealthNetworkMeter,
  readKnowledgeHealthNetworkMeter
} from './knowledgeHealthNativeNetworkMeter'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
async function host(modelRoute?: { original: string; endpoint: string }) {
  const directory = mkdtempSync(join(tmpdir(), 'native-embedding-meter-'))
  directories.push(directory)
  const auditFile = join(directory, 'audit.jsonl'),
    forward = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('unchanged local payload')),
    protocol = new Map<string, (request: Request) => Promise<Response>>()
  let before!: (details: { url: string; method: string }, done: (result: { cancel: boolean }) => void) => void
  const context = { URL, Response, process, fetch: forward },
    electron = {
      app: { whenReady: async () => {} },
      net: { fetch: forward },
      session: {
        defaultSession: {
          webRequest: {
            onBeforeRequest: (handler: typeof before) => {
              before = handler
            }
          },
          protocol: {
            unhandle: (scheme: string) => protocol.delete(scheme),
            handle: (scheme: string, handler: (request: Request) => Promise<Response>) => protocol.set(scheme, handler)
          }
        }
      }
    },
    app = {
      evaluate: async (callback: (...args: unknown[]) => unknown, value: unknown) => {
        const remote = runInNewContext('(' + callback.toString() + ')', context)
        return remote(electron, value)
      }
    } as unknown as ElectronApplication
  await installKnowledgeHealthNetworkMeter(app, { auditFile, modelRoute })
  return {
    app,
    context,
    forward,
    auditFile,
    protocol,
    before: (url: string) => {
      const done = vi.fn()
      before({ url, method: 'POST' }, done)
      return done.mock.calls[0][0]
    }
  }
}
it('forwards actual local embedding fetches unchanged and measures them separately from SDK requests', async () => {
  const value = await host(),
    body = JSON.stringify({ input: ['query A', 'query B'] })
  const response = await value.context.fetch('http://127.0.0.1:1234/v1/embeddings', { method: 'POST', body })
  expect(await response.text()).toBe('unchanged local payload')
  expect(value.forward).toHaveBeenCalledWith('http://127.0.0.1:1234/v1/embeddings', { method: 'POST', body })
  expect(await readKnowledgeHealthNetworkMeter(value.app)).toEqual({
    externalDenied: 0,
    localEmbeddingAttempts: 1,
    localEmbeddingRequests: 1,
    localEmbeddingInputs: 2,
    unknownInputRequests: 0,
    completed: 1
  })
})

it('starts passive fetch observation before Main/ready without consuming a Request or response stream', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pre-main-meter-'))
  directories.push(directory)
  const response = new Response('real forwarded stream'),
    forward = vi.fn(async (_request: Request) => response),
    request = new Request('http://127.0.0.1:1234/v1/embeddings', { method: 'POST', body: 'not inspected by meter' })
  let ready!: () => void
  const onBeforeRequest = vi.fn(),
    electron = {
      app: {
        whenReady: () =>
          new Promise<void>((done) => {
            ready = done
          })
      },
      session: { defaultSession: { webRequest: { onBeforeRequest } } }
    },
    context = {
      URL,
      Response,
      process,
      fetch: forward,
      require: (name: string) => {
        expect(name).toBe('electron')
        return electron
      }
    }
  const installed = runInNewContext(knowledgeHealthNetworkMeterBootstrap({ auditFile: join(directory, 'audit.jsonl') }), context)
  expect(onBeforeRequest).not.toHaveBeenCalled()
  expect(await context.fetch(request)).toBe(response)
  expect(request.bodyUsed).toBe(false)
  expect(response.bodyUsed).toBe(false)
  expect(forward).toHaveBeenCalledExactlyOnceWith(request)
  expect((context as typeof context & { __governanceNetwork: unknown }).__governanceNetwork).toMatchObject({
    localEmbeddingAttempts: 1,
    localEmbeddingRequests: 1,
    unknownInputRequests: 1,
    completed: 1
  })
  ready()
  await installed
  expect(onBeforeRequest).toHaveBeenCalledOnce()
})

it('keeps a pre-aborted local embedding attempt distinct from an actual forward', async () => {
  const value = await host(),
    abort = new AbortController()
  abort.abort(new Error('already canceled'))
  await expect(
    value.context.fetch('http://127.0.0.1:1234/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ input: ['query'] }),
      signal: abort.signal
    })
  ).rejects.toThrow('already canceled')
  expect(value.forward).not.toHaveBeenCalled()
  expect(await readKnowledgeHealthNetworkMeter(value.app)).toMatchObject({
    localEmbeddingAttempts: 1,
    localEmbeddingRequests: 0,
    completed: 0
  })
})
it('permits only the exact intercepted Q8 model route at webRequest while Q6 remains deny-all', async () => {
  const route = { original: 'https://controlled.invalid/v1', endpoint: 'http://127.0.0.1:2345/v1' },
    value = await host(route)
  expect(value.before(route.original + '/chat/completions')).toEqual({ cancel: false })
  expect(value.before(route.original + '/responses')).toEqual({ cancel: true })
  const q6 = await host()
  expect(q6.before(route.original + '/chat/completions')).toEqual({ cancel: true })
})
it('refuses unknown external fetches with safe durable audit metadata and no forwarding', async () => {
  const value = await host(),
    response = await value.context.fetch('https://unknown.invalid/private?token=secret', { method: 'POST' })
  expect(response.status).toBe(403)
  expect(value.forward).not.toHaveBeenCalled()
  const raw = readFileSync(value.auditFile, 'utf8')
  expect(raw).not.toMatch(/private|token=|secret/)
  expect(JSON.parse(raw)).toMatchObject({ kind: 'unclassified-denied-request', origin: 'https://unknown.invalid', apiPathLabel: 'unknown' })
})

it('forwards only the controlled model POST with its original signal and no redirect', async () => {
  const original = 'https://controlled.invalid/v1',
    endpoint = 'http://127.0.0.1:2345/v1',
    value = await host({ original, endpoint }),
    request = new Request(original + '/chat/completions', { method: 'POST', body: 'actual SDK bytes' })
  await installKnowledgeHealthLoopbackRoute(value.app, { original, endpoint, auditFile: value.auditFile })
  await value.protocol.get('https')!(request)
  expect(value.forward).toHaveBeenCalledOnce()
  expect(value.forward.mock.calls[0][0]).toBe(endpoint + '/chat/completions')
  expect(value.forward.mock.calls[0][1]).toMatchObject({ signal: request.signal, redirect: 'error', bypassCustomProtocolHandlers: true })
  expect(Buffer.from(value.forward.mock.calls[0][1]!.body as ArrayBuffer).toString()).toBe('actual SDK bytes')
})

it('does not forward a controlled request aborted while reading its body', async () => {
  const original = 'https://controlled.invalid/v1',
    endpoint = 'http://127.0.0.1:2345/v1',
    value = await host({ original, endpoint }),
    abort = new AbortController(),
    reason = new Error('cancel body read'),
    request = new Request(original + '/chat/completions', { method: 'POST', body: 'SDK bytes', signal: abort.signal })
  request.arrayBuffer = async () => {
    abort.abort(reason)
    return new ArrayBuffer(0)
  }
  await installKnowledgeHealthLoopbackRoute(value.app, { original, endpoint, auditFile: value.auditFile })
  await expect(value.protocol.get('https')!(request)).rejects.toBe(reason)
  expect(value.forward).not.toHaveBeenCalled()
})

it('rejects protocol route drift and any non-loopback forwarding endpoint before a send', async () => {
  const original = 'https://controlled.invalid/v1',
    endpoint = 'http://127.0.0.1:2345/v1',
    value = await host({ original, endpoint })
  await installKnowledgeHealthLoopbackRoute(value.app, { original, endpoint, auditFile: value.auditFile })
  expect((await value.protocol.get('https')!(new Request(original + '/chat/completions?secret=private'))).status).toBe(403)
  expect(readFileSync(value.auditFile, 'utf8')).not.toMatch(/secret|private/)
  expect(value.forward).not.toHaveBeenCalled()
  await expect(
    installKnowledgeHealthLoopbackRoute(value.app, { original, endpoint: 'https://external.invalid/v1', auditFile: value.auditFile })
  ).rejects.toThrow('NATIVE_LOOPBACK_ENDPOINT_REQUIRED')
})
