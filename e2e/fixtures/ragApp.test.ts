import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import * as RagApp from './ragApp'
import type { RealQualityNetworkController } from './realQualityNetwork'

const fixture = vi.hoisted(() => ({
  bootstrap: '',
  env: {} as Record<string, string>,
  directory: '',
  isolationError: null as Error | null,
  close: vi.fn(async () => {})
}))
vi.mock('@playwright/test', () => ({
  _electron: {
    launch: async (options: { args: string[]; env: Record<string, string> }) => {
      fixture.bootstrap = options.args[0]
      fixture.env = options.env
      return { close: fixture.close }
    }
  }
}))
vi.mock('./embeddingCache', () => ({
  isolateEmbeddingCache: async () => {
    if (fixture.isolationError) throw fixture.isolationError
  }
}))
beforeEach(() => {
  fixture.bootstrap = ''
  fixture.isolationError = null
  fixture.close.mockClear()
  fixture.directory = mkdtempSync(join(tmpdir(), 'rag-app-saved-provider-'))
  vi.stubEnv('JIWEI_OCR', '0')
})
it('binds app.getAppPath and the main output to the same explicit frozen application root', async () => {
  const appRoot = realpathSync(fixture.directory),
    output = join(appRoot, 'out'),
    observed: { appPath?: string; metadata?: string; main?: string } = {}
  mkdirSync(output)
  vi.stubEnv('JIWEI_RAG_APP_ROOT', appRoot)
  vi.stubEnv('JIWEI_RAG_APP_OUT', output)
  await RagApp.launchRagApp(fixture.directory)
  runInNewContext(readFileSync(fixture.bootstrap, 'utf8'), {
    require: (path: string) => {
      if (path === 'electron')
        return { app: { setAppPath: (value: string) => (observed.appPath = value), setName() {}, setPath() {}, setAppLogsPath() {} } }
      if (path === join(appRoot, 'package.json')) {
        observed.metadata = path
        return { name: 'Fixture' }
      }
      if (path.endsWith('/electron-log/main.js')) return { transports: { file: {} } }
      if (path === join(output, 'main/index.js')) {
        observed.main = path
        return {}
      }
      throw new Error('Unexpected bootstrap import')
    }
  })
  expect(observed).toEqual({ appPath: appRoot, metadata: join(appRoot, 'package.json'), main: join(appRoot, 'out/main/index.js') })
})
it.each([
  { name: 'real quality guard', network: 'real', reader: false, fence: 'none', readyCalls: 1 },
  { name: 'real quality guard with reader cohort', network: 'real', reader: true, fence: 'none', readyCalls: 1 },
  { name: 'native network meter', network: 'meter', reader: false, fence: 'none', readyCalls: 1 },
  { name: 'reader cohort', network: 'none', reader: true, fence: 'none', readyCalls: 0 },
  { name: 'early fence, meter and reader cohort', network: 'meter', reader: true, fence: 'plain', readyCalls: 2 },
  { name: 'audited fence, meter and reader cohort', network: 'meter', reader: true, fence: 'audited', readyCalls: 2 }
] as const)('installs $name before importing Main without invoking the log handler', async (input) => {
  const appRoot = realpathSync(fixture.directory),
    output = join(appRoot, 'out'),
    mainEntry = join(output, 'main/index.js'),
    networkJournal = join(appRoot, 'network.jsonl'),
    readerJournal = join(appRoot, 'readers.jsonl'),
    endpoint = 'https://selected-provider.invalid/v1',
    exits: (() => void)[] = [],
    forward = vi.fn(async () => {
      throw new Error('UNEXPECTED_NETWORK_FORWARD')
    }),
    registrations = new Set<string>(),
    logTransport: { resolvePathFn?: () => string } = {}
  mkdirSync(join(output, 'main'), { recursive: true })
  writeFileSync(mainEntry, 'module.exports = {}')
  writeFileSync(join(output, 'main/healthReader.js'), 'module.exports = {}')
  vi.stubEnv('JIWEI_RAG_APP_ROOT', appRoot)
  vi.stubEnv('JIWEI_RAG_APP_OUT', output)
  await RagApp.launchRagApp(fixture.directory, '', {
    ...(input.network === 'real'
      ? { realQualityNetwork: { journal: networkJournal, endpoint, model: 'selected-model', limits: { generations: 1, judges: 1 } } }
      : {}),
    ...(input.network === 'meter' ? { nativeNetworkMeter: { auditFile: networkJournal } } : {}),
    ...(input.reader ? { readerCohort: { journal: readerJournal, sessionId: 'bootstrap-test' } } : {}),
    ...(input.fence !== 'none' ? { denyExternalNetworkUntilRouted: true } : {}),
    ...(input.fence === 'audited' ? { deniedModelAuditFile: join(appRoot, 'denied.jsonl') } : {})
  })
  let ready!: () => void,
    readyCalls = 0,
    mainImported = false
  const readiness = new Promise<void>((done) => {
      ready = done
    }),
    electron = {
      app: {
        setAppPath() {},
        setName() {},
        setPath() {},
        setAppLogsPath() {},
        whenReady: () => {
          readyCalls++
          return readiness
        }
      },
      ipcMain: { handle() {} },
      net: { fetch: forward },
      utilityProcess: {
        fork() {
          throw new Error('UNEXPECTED_READER_SPAWN')
        }
      },
      session: {
        defaultSession: {
          protocol: { handle: (scheme: string) => registrations.add(scheme) },
          webRequest: { onBeforeRequest: () => registrations.add('meter') }
        }
      }
    },
    context = {
      URL,
      Response,
      fetch: forward as typeof fetch,
      __realQualityNetwork: undefined as RealQualityNetworkController | undefined,
      __governanceNetwork: undefined as unknown,
      __q8ResumeNetworkFence: undefined as unknown,
      process: {
        pid: process.pid,
        hrtime: process.hrtime,
        getBuiltinModule: (name: string) => process.getBuiltinModule(name),
        once: (event: string, close: () => void) => {
          if (event === 'exit') exits.push(close)
        }
      },
      require: (path: string) => {
        if (path === 'electron') return electron
        if (path === join(appRoot, 'package.json')) return { name: 'Fixture' }
        if (path.endsWith('/electron-log/main.js')) return { transports: { file: logTransport } }
        if (path !== mainEntry) throw new Error('Unexpected bootstrap import')
        // Check synchronous installation at the Main boundary, before invoking
        // resolvePathFn or releasing app.whenReady(). A delayed install fails.
        if (input.network === 'real') {
          expect(context.__realQualityNetwork).toBeDefined()
          expect(context.__realQualityNetwork!.read()).toMatchObject({ closed: false, forwarded: { generations: 0, judges: 0 } })
          expect(
            readFileSync(networkJournal, 'utf8')
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line).kind)
          ).toEqual(['binding', 'session-open'])
        }
        if (input.network === 'meter') expect(context.__governanceNetwork).toMatchObject({ externalDenied: 0 })
        if (input.network !== 'none') expect(context.fetch).not.toBe(forward)
        if (input.reader) {
          expect(existsSync(readerJournal)).toBe(true)
          expect(JSON.parse(readFileSync(readerJournal, 'utf8').trim())).toMatchObject({ event: 'installed', mainEntry })
        }
        if (input.fence === 'audited') expect(context.__q8ResumeNetworkFence).toMatchObject({ outboundSends: 0 })
        expect(readyCalls).toBe(input.readyCalls)
        mainImported = true
        return {}
      }
    }
  try {
    runInNewContext(readFileSync(fixture.bootstrap, 'utf8'), context)
    expect(mainImported).toBe(true)
    expect(logTransport.resolvePathFn?.()).toBe(join(fixture.directory, 'logs/main.log'))
    if (input.network === 'real')
      await expect(context.fetch(endpoint + '/chat/completions', { method: 'POST' })).rejects.toThrow('REAL_QUALITY_NOT_ARMED_OR_METHOD')
    expect(forward).not.toHaveBeenCalled()
    ready()
    await Promise.resolve()
    expect([...registrations].sort()).toEqual([
      ...(input.network === 'real' || input.fence !== 'none' ? ['http', 'https'] : []),
      ...(input.network === 'meter' ? ['meter'] : [])
    ])
  } finally {
    for (const close of exits) close()
  }
})
it('rejects an explicit application root paired with a different output before launching Electron', async () => {
  const output = join(fixture.directory, 'different-output')
  mkdirSync(output)
  vi.stubEnv('JIWEI_RAG_APP_ROOT', fixture.directory)
  vi.stubEnv('JIWEI_RAG_APP_OUT', output)
  await expect(RagApp.launchRagApp(fixture.directory)).rejects.toThrow('Q0_APP_ROOT_OUTPUT_MISMATCH')
  expect(fixture.bootstrap).toBe('')
})
it('closes its launched Electron owner when cache isolation fails before returning the handle', async () => {
  const failure = new Error('ENOSPC')
  fixture.isolationError = failure
  await expect(RagApp.launchRagApp(fixture.directory)).rejects.toBe(failure)
  expect(fixture.close).toHaveBeenCalledOnce()
})
it('reopens with the retained OCR model files in its isolated cache', async () => {
  const sharedCache = join(fixture.directory, 'shared-cache'),
    source = join(sharedCache, 'jiwei-models', 'ocr'),
    target = join(fixture.directory, 'model-appdata', 'jiwei-models', 'ocr'),
    names = ['LightOnOCR-3-0.8B.Q8_0.gguf', 'LightOnOCR-3-0.8B.mmproj-q8_0.gguf']
  mkdirSync(source, { recursive: true })
  vi.stubEnv('JIWEI_OCR', '1')
  vi.stubEnv('JIWEI_TEST_MODEL_CACHE_ROOT', sharedCache)
  for (const name of names) writeFileSync(join(source, name), name)
  await RagApp.launchRagApp(fixture.directory)
  for (const name of names) {
    expect(readFileSync(join(target, name), 'utf8')).toBe(name)
    writeFileSync(join(source, name), 'updated shared cache')
  }
  await RagApp.launchRagApp(fixture.directory, '', { reuseRetainedModelCache: true })
  for (const name of names) {
    expect(readFileSync(join(target, name), 'utf8')).toBe(name)
    expect(readFileSync(join(source, name), 'utf8')).toBe('updated shared cache')
  }
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it.each([false, true])(
  'removes mock keychain before requiring the app only for explicit saved-provider mode (%s)',
  async (savedProviderKeychain) => {
    await RagApp.launchRagApp(fixture.directory, '', { savedProviderKeychain })
    const events: string[] = [],
      switches = new Set(['use-mock-keychain']),
      app = {
        setAppPath() {},
        setName() {},
        setPath() {},
        setAppLogsPath() {},
        commandLine: {
          removeSwitch: (name: string) => {
            events.push('remove')
            switches.delete(name)
          }
        }
      }
    runInNewContext(readFileSync(fixture.bootstrap, 'utf8'), {
      require: (path: string) => {
        if (path === 'electron') return { app }
        if (path.endsWith('/package.json')) return { name: 'Fixture' }
        if (path.endsWith('/electron-log/main.js')) return { transports: { file: {} } }
        if (path.endsWith('/main/index.js')) {
          events.push('require-app')
          return {}
        }
        throw new Error('Unexpected bootstrap import')
      }
    })
    expect(events).toEqual(savedProviderKeychain ? ['remove', 'require-app'] : ['require-app'])
    expect(switches.has('use-mock-keychain')).toBe(!savedProviderKeychain)
    expect(fixture.env.JIWEI_IMPORT_PROVIDERS_FROM).toBe('')
  }
)
it('returns only saved-provider availability and no key hint through the Main-backed product API', async () => {
  vi.stubGlobal('window', {
    jiwei: {
      providers: {
        list: async () => [
          {
            id: 'only-provider',
            kind: 'deepseek',
            enabled: true,
            models: ['deepseek-flash'],
            hasKey: true,
            needsKey: false,
            keyHint: 'PRIVATE_HINT',
            apiKey: 'PRIVATE_KEY'
          }
        ]
      }
    }
  })
  const app = { evaluate: async (fn: (value: unknown) => unknown) => fn({ app: { commandLine: { hasSwitch: () => false } } }) },
    page = { evaluate: async (fn: () => unknown) => fn() },
    preflight = (RagApp as unknown as { preflightSavedRagProvider(app: unknown, page: unknown): Promise<unknown> })
      .preflightSavedRagProvider,
    result = await preflight(app, page)
  expect(result).toEqual({ providerId: 'only-provider', mockKeychain: false, decryptable: true })
  expect(JSON.stringify(result)).not.toContain('PRIVATE_')
})
it('refuses a mock-keychain app before reading provider availability', async () => {
  const app = { evaluate: async (fn: (value: unknown) => unknown) => fn({ app: { commandLine: { hasSwitch: () => true } } }) },
    page = {
      evaluate: async () => {
        throw new Error('PROVIDER_READ_MUST_NOT_HAPPEN')
      }
    },
    preflight = (RagApp as unknown as { preflightSavedRagProvider(app: unknown, page: unknown): Promise<unknown> })
      .preflightSavedRagProvider
  await expect(preflight(app, page)).rejects.toThrow('Q0_SAVED_PROVIDER_KEYCHAIN_UNAVAILABLE')
})
it.each(['not decryptable', 'ambiguous'] as const)('refuses %s saved providers before generation', async (reason) => {
  const provider = {
    id: 'provider',
    kind: 'deepseek',
    enabled: true,
    models: ['deepseek-flash'],
    hasKey: reason !== 'not decryptable',
    needsKey: reason === 'not decryptable'
  }
  vi.stubGlobal('window', {
    jiwei: { providers: { list: async () => (reason === 'ambiguous' ? [provider, { ...provider, id: 'other' }] : [provider]) } }
  })
  const app = { evaluate: async (fn: (value: unknown) => unknown) => fn({ app: { commandLine: { hasSwitch: () => false } } }) },
    page = { evaluate: async (fn: () => unknown) => fn() },
    preflight = (RagApp as unknown as { preflightSavedRagProvider(app: unknown, page: unknown): Promise<unknown> })
      .preflightSavedRagProvider
  await expect(preflight(app, page)).rejects.toThrow('Q0_SAVED_PROVIDER_KEYCHAIN_UNAVAILABLE')
})
