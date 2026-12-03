import { EventEmitter } from 'node:events'

/** Test-only Electron event protocol over the fixture's real/controlled fetch.
 * It preserves body, cancellation, response streaming and manual redirects;
 * it has no application storage, provenance or authorization capability. */
export function requestFromFetch(transport: (url: string, options: RequestInit) => Promise<Response>) {
  return (options: {
    url: string
    method?: string
    headers?: Record<string, string | string[]>
    cache?: RequestCache
    credentials?: RequestCredentials
    redirect?: RequestRedirect
  }) => {
    const request = new EventEmitter(),
      controller = new AbortController()
    let body = '',
      aborted = false
    return Object.assign(request, {
      write(value: string) {
        body += value
      },
      abort() {
        if (aborted) return
        aborted = true
        controller.abort()
        request.emit('abort')
      },
      end() {
        void transport(options.url, {
          method: options.method,
          headers: Object.fromEntries(Object.entries(options.headers ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])),
          cache: options.cache,
          credentials: options.credentials,
          redirect: options.redirect,
          signal: controller.signal,
          ...(body ? { body } : {})
        })
          .then(async (response) => {
            if (aborted) return
            const headers = Object.fromEntries([...response.headers].map(([name, value]) => [name, [value]]))
            if (response.status >= 300 && response.status < 400 && response.status !== 304) {
              request.emit(
                'redirect',
                response.status,
                options.method,
                new URL(response.headers.get('location')!, options.url).href,
                headers
              )
              return
            }
            const incoming = Object.assign(new EventEmitter(), { statusCode: response.status, headers })
            request.emit('response', incoming)
            const reader = response.body?.getReader()
            while (reader && !aborted) {
              const chunk = await reader.read()
              if (chunk.done) break
              incoming.emit('data', Buffer.from(chunk.value))
            }
            if (aborted) await reader?.cancel().catch(() => {})
            else incoming.emit('end')
          })
          .catch((error) => {
            if (!aborted) request.emit('error', error)
          })
      }
    })
  }
}
