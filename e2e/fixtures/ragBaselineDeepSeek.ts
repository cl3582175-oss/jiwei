import type { ElectronApplication } from '@playwright/test'

export const BASELINE_DEEPSEEK_MODEL = 'deepseek-flash'
export const BASELINE_TRANSPORT_KEY = 'isolated-benchmark-transport-key'

/** The fresh corpus vault holds only a test marker. Attach the authorized
 * provider's credential to the real request inside the native Main process. */
export async function prepareBaselineDeepSeek(app: ElectronApplication, databasePath: string, directory: string) {
  return app.evaluate(
    async ({ app, safeStorage, session, net }, { databasePath, directory, model, marker }) => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      const fs = process.getBuiltinModule('node:fs')
      const path = process.getBuiltinModule('node:path')
      const { pathToFileURL } = process.getBuiltinModule('node:url')
      if (
        app.isPackaged ||
        app.getPath('userData') !== directory ||
        app.getPath('appData') !== path.join(directory, 'model-appdata') ||
        app.commandLine.hasSwitch('use-mock-keychain') ||
        !safeStorage.isEncryptionAvailable()
      )
        throw new Error('BASELINE_ANSWER_NATIVE_KEYCHAIN_REQUIRED')

      // SQLite's immutable URI does not write journal sidecars into a closed
      // owner vault. Refuse an open WAL and check the file across the read.
      const file = fs.realpathSync(databasePath)
      const hasSidecars = () => [file + '-wal', file + '-shm', file + '-journal'].some((name) => fs.existsSync(name))
      const stat = () => fs.statSync(file, { bigint: true })
      const before = stat()
      if (!before.isFile() || hasSidecars() || file.startsWith(directory + path.sep))
        throw new Error('BASELINE_ANSWER_PROVIDER_STORAGE_UNAVAILABLE')
      const uri = pathToFileURL(file)
      uri.searchParams.set('immutable', '1')
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
      const database = new DatabaseSync(uri, { readOnly: true })
      let baseUrl: string
      let secret: string
      try {
        const candidates = database
          .prepare(
            `SELECT base_url, api_key_enc FROM providers
             WHERE kind='deepseek' AND enabled=1 AND deleted_at IS NULL AND api_key_enc IS NOT NULL
             AND rtrim(base_url, '/') IN ('https://api.deepseek.com', 'https://api.deepseek.com/v1')
             AND EXISTS(SELECT 1 FROM json_each(providers.models) WHERE value=?)`
          )
          .all(model)
        const after = stat()
        if (
          candidates.length !== 1 ||
          hasSidecars() ||
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeNs !== after.mtimeNs
        )
          throw new Error('BASELINE_ANSWER_SAVED_FLASH_PROVIDER_UNAVAILABLE')
        const row = candidates[0]
        if (typeof row.base_url !== 'string' || !(row.api_key_enc instanceof Uint8Array))
          throw new Error('BASELINE_ANSWER_SAVED_FLASH_PROVIDER_UNAVAILABLE')
        baseUrl = row.base_url.replace(/\/+$/u, '')
        try {
          secret = safeStorage.decryptString(Buffer.from(row.api_key_enc))
        } catch {
          throw new Error('BASELINE_ANSWER_SAVED_FLASH_KEY_UNAVAILABLE')
        }
      } finally {
        database.close()
      }
      if (!secret) throw new Error('BASELINE_ANSWER_SAVED_FLASH_KEY_UNAVAILABLE')

      const endpoint = baseUrl + '/chat/completions'
      const protocol = session.defaultSession.protocol
      protocol.unhandle('https')
      protocol.handle('https', async (request) => {
        if (request.url !== endpoint || request.method !== 'POST' || request.headers.get('authorization') !== `Bearer ${marker}`)
          return new Response('BASELINE_ANSWER_NETWORK_DENIED', { status: 403 })
        const body = await request.arrayBuffer()
        const parsed: { model?: unknown; messages?: unknown } = JSON.parse(Buffer.from(body).toString('utf8'))
        if (parsed.model !== model || !Array.isArray(parsed.messages))
          return new Response('BASELINE_ANSWER_NETWORK_DENIED', { status: 403 })
        const headers = new Headers(request.headers)
        headers.set('authorization', `Bearer ${secret}`)
        const response = await net.fetch(endpoint, {
          method: 'POST',
          headers,
          body,
          signal: request.signal,
          redirect: 'error',
          bypassCustomProtocolHandlers: true
        })
        if (response.ok) return response
        await response.body?.cancel()
        const retryAfter = response.headers.get('retry-after')
        return new Response('BASELINE_ANSWER_FLASH_SERVICE_ERROR', {
          status: response.status,
          headers: retryAfter ? { 'retry-after': retryAfter } : undefined
        })
      })
      return baseUrl
    },
    { databasePath, directory, model: BASELINE_DEEPSEEK_MODEL, marker: BASELINE_TRANSPORT_KEY }
  )
}
