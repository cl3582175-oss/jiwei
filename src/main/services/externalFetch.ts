import { app, net } from 'electron'

// 同域所有订阅与任务共用一条队列；不设置 UA，保持 Electron 默认身份。
const queues = new Map<string, Promise<void>>()
const completed = new Map<string, number>()
type WebResponse = { status: number; text: string; bytes: Uint8Array; headers: Headers }

/** Electron fetch cancels manual redirects rather than returning their response.
 * Own one ClientRequest per hop so validation and credential stripping happen
 * before any follow-up request. A redirect never calls followRedirect(). */
function requestOnce(
  url: string,
  method: string,
  body: string | undefined,
  headers: Record<string, string>,
  max: number,
  signal: AbortSignal
): Promise<WebResponse> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const request = net.request({
        url,
        method,
        headers,
        cache: 'no-store',
        credentials: 'omit',
        useSessionCookies: false,
        redirect: 'manual'
      }),
      asHeaders = (values: Record<string, string | string[]>): Headers => {
        const result = new Headers()
        for (const [name, value] of Object.entries(values))
          for (const item of Array.isArray(value) ? value : [value]) result.append(name, item)
        return result
      }
    let settled = false
    const finish = (value: WebResponse | undefined, error?: Error, abort = false): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        if (abort) request.abort()
        if (error) reject(error)
        else resolve(value!)
      },
      onAbort = (): void => finish(undefined, new DOMException('The request was aborted', 'AbortError'), true)
    request.on('error', () => finish(undefined, new Error('Network request failed')))
    request.on('abort', () => finish(undefined, new DOMException('The request was aborted', 'AbortError')))
    request.on('redirect', (status, _method, _url, values) => {
      finish({ status, text: '', bytes: new Uint8Array(), headers: asHeaders(values) }, undefined, true)
    })
    request.on('response', (response) => {
      const responseHeaders = asHeaders(response.headers),
        chunks: Uint8Array[] = []
      let length = 0
      response.on('error', () => finish(undefined, new Error('Network response failed'), true))
      response.on('aborted', () => finish(undefined, new Error('Network response interrupted'), true))
      if (Number(responseHeaders.get('content-length')) > max) {
        finish(undefined, new Error('Response too large'), true)
        return
      }
      response.on('data', (chunk) => {
        if (settled) return
        length += chunk.byteLength
        if (length > max) {
          finish(undefined, new Error('Response too large'), true)
          return
        }
        chunks.push(Uint8Array.from(chunk))
      })
      response.on('end', () => {
        if (settled) return
        const bytes = new Uint8Array(length)
        let offset = 0
        for (const chunk of chunks) {
          bytes.set(chunk, offset)
          offset += chunk.length
        }
        finish({ status: response.statusCode, text: new TextDecoder().decode(bytes), bytes, headers: responseHeaders })
      })
    })
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }
    if (body !== undefined) request.write(body)
    request.end()
  })
}
export function checkedWebUrl(value: string, httpsOnly = false): URL {
  const u = new URL(value.replace(/^webcal:/i, 'https:'))
  const fixture = !app.isPackaged && process.env.JIWEI_TEST_NETWORK === '1' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  if (u.username || u.password || !['https:', 'http:'].includes(u.protocol) || (httpsOnly && u.protocol !== 'https:' && !fixture))
    throw new Error('Invalid web address')
  return u
}

async function inDomain<T>(u: URL, fn: () => Promise<T>, minIntervalMs = 2000): Promise<T> {
  const previous = queues.get(u.hostname) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((r) => {
    release = r
  })
  queues.set(u.hostname, next)
  await previous.catch(() => {})
  try {
    // 默认从上次完成后等待两秒，调用方按服务的限流规则指定间隔。
    const wait = (completed.get(u.hostname) ?? 0) + minIntervalMs - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    return await fn()
  } finally {
    completed.set(u.hostname, Date.now())
    release()
    if (queues.get(u.hostname) === next) queues.delete(u.hostname)
  }
}

export async function externalFetch(
  value: string,
  options: {
    headers?: Record<string, string>
    method?: string
    body?: string
    maxBytes?: number
    httpsOnly?: boolean
    validateUrl?: (url: string) => void
    signal?: AbortSignal
    minIntervalMs?: number
  } = {}
): Promise<WebResponse> {
  let u = checkedWebUrl(value, options.httpsOnly),
    headers = { ...options.headers },
    method = options.method ?? 'GET',
    body = options.body
  for (let redirect = 0; redirect <= 5; redirect++) {
    const response = await inDomain(
      u,
      async () => {
        options.signal?.throwIfAborted()
        options.validateUrl?.(u.href)
        const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
        // 条件刷新由订阅服务管理；Chromium 的缓存不能另加条件或隐藏网页更新。
        return requestOnce(u.href, method, body, headers, options.maxBytes ?? 2 * 1024 * 1024, signal)
      },
      options.minIntervalMs
    )
    if (!(response.status >= 300 && response.status < 400 && response.status !== 304)) return response
    const location = response.headers.get('location')
    if (!location) throw new Error('Invalid redirect')
    const next = checkedWebUrl(new URL(location, u).href, options.httpsOnly)
    if (next.origin !== u.origin)
      headers = Object.fromEntries(
        Object.entries(headers).filter(([k]) => !['authorization', 'cookie', 'x-subscription-token', 'x-api-key'].includes(k.toLowerCase()))
      )
    if ([301, 302, 303].includes(response.status) && method !== 'GET') {
      method = 'GET'
      body = undefined
    }
    u = next
  }
  throw new Error('Too many redirects')
}
