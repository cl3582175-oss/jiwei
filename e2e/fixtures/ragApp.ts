import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { isolateEmbeddingCache } from './embeddingCache'
import { Q8_RESUME_NETWORK_FENCE_BOOTSTRAP } from './q8UiResumeEvidence'
import { knowledgeHealthNetworkMeterBootstrap, type NativeNetworkMeterInput } from './knowledgeHealthNativeNetworkMeter'
import { healthReaderCohortBootstrap } from './knowledgeHealthReaderCohort'
import { realQualityNetworkBootstrap, type RealQualityNetworkInput } from './realQualityNetwork'

/** 重开评测库之前先隔离 appData，避免启动索引误用用户模型进程的 PID。 */
export async function launchRagApp(
  directory: string,
  providers = '',
  options: {
    savedProviderKeychain?: boolean
    denyExternalNetworkUntilRouted?: boolean
    deniedModelAuditFile?: string
    reuseRetainedModelCache?: boolean
    nativeNetworkMeter?: NativeNetworkMeterInput
    readerCohort?: { journal: string; sessionId: string }
    realQualityNetwork?: RealQualityNetworkInput
    environment?: NodeJS.ProcessEnv
    executablePath?: string
  } = {}
): Promise<ElectronApplication> {
  if (options.deniedModelAuditFile && !options.denyExternalNetworkUntilRouted) throw new Error('RAG_NETWORK_AUDIT_REQUIRES_EARLY_FENCE')
  if (options.realQualityNetwork && (options.denyExternalNetworkUntilRouted || options.nativeNetworkMeter))
    throw new Error('REAL_QUALITY_EXCLUSIVE_NETWORK_BOUNDARY_REQUIRED')
  const repo = resolve('.')
  const applicationRoot = process.env.JIWEI_RAG_APP_ROOT ? realpathSync(resolve(process.env.JIWEI_RAG_APP_ROOT)) : repo,
    applicationOutput = process.env.JIWEI_RAG_APP_OUT ? realpathSync(resolve(process.env.JIWEI_RAG_APP_OUT)) : join(applicationRoot, 'out')
  if (process.env.JIWEI_RAG_APP_ROOT && applicationOutput !== join(applicationRoot, 'out')) throw new Error('Q0_APP_ROOT_OUTPUT_MISMATCH')
  const modelData = join(directory, 'model-appdata')
  const inherited = options.environment ?? process.env
  const sharedCache =
    inherited.JIWEI_TEST_MODEL_CACHE_ROOT ??
    (process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : process.platform === 'win32'
        ? process.env.APPDATA!
        : join(homedir(), '.config'))
  mkdirSync(modelData, { recursive: true })
  // 只复制模型文件，不复制共享 PID、设置或用户库。
  if (inherited.JIWEI_OCR === '1') {
    const target = join(modelData, 'jiwei-models', 'ocr')
    mkdirSync(target, { recursive: true })
    for (const name of ['LightOnOCR-3-0.8B.Q8_0.gguf', 'LightOnOCR-3-0.8B.mmproj-q8_0.gguf']) {
      const source = join(sharedCache, 'jiwei-models', 'ocr', name),
        destination = join(target, name)
      if (!existsSync(source) || (options.reuseRetainedModelCache && existsSync(destination))) continue
      // Use a copy-on-write clone when the macOS cache and scratch directory share an APFS volume.
      if (process.platform === 'darwin') execFileSync('/bin/cp', ['-c', source, destination])
      else cpSync(source, destination)
    }
  }
  const bootstrap = join(directory, 'rag-bootstrap.cjs')
  // IIFE hooks must not extend a preceding arrow body or Promise call.
  writeFileSync(
    bootstrap,
    [
      "const { app } = require('electron')",
      ...(options.savedProviderKeychain ? ["app.commandLine.removeSwitch('use-mock-keychain')"] : []),
      `app.setAppPath(${JSON.stringify(applicationRoot)})`,
      `const metadata = require(${JSON.stringify(join(applicationRoot, 'package.json'))})`,
      'app.setName(metadata.productName || metadata.name)',
      `app.setPath('userData', ${JSON.stringify(directory)})`,
      `app.setPath('appData', ${JSON.stringify(modelData)})`,
      `app.setAppLogsPath(${JSON.stringify(join(directory, 'logs'))})`,
      // electron-log v5 uses libraryDefaultDir rather than Electron's logs
      // path. Set the real file transport before importing application code.
      `const log = require(${JSON.stringify(join(repo, 'node_modules/electron-log/main.js'))})`,
      `log.transports.file.resolvePathFn = () => ${JSON.stringify(join(directory, 'logs/main.log'))}`,
      ...(options.denyExternalNetworkUntilRouted
        ? [
            // Register before the application's ready callback can create a
            // renderer or start an optional background model request.
            options.deniedModelAuditFile
              ? `globalThis.__q8ResumeNetworkAuditFile = ${JSON.stringify(options.deniedModelAuditFile)};\n` +
                Q8_RESUME_NETWORK_FENCE_BOOTSTRAP
              : "app.whenReady().then(() => { for (const scheme of ['http','https']) require('electron').session.defaultSession.protocol.handle(scheme, () => new Response('ISOLATED_NATIVE_NETWORK_NOT_ROUTED', { status: 403 })) })"
          ]
        : []),
      ...(options.nativeNetworkMeter ? [knowledgeHealthNetworkMeterBootstrap(options.nativeNetworkMeter)] : []),
      ...(options.realQualityNetwork ? [realQualityNetworkBootstrap(options.realQualityNetwork)] : []),
      ...(options.readerCohort
        ? [
            healthReaderCohortBootstrap({
              ...options.readerCohort,
              mainEntry: join(applicationOutput, 'main/index.js'),
              modulePath: join(applicationOutput, 'main/healthReader.js')
            })
          ]
        : []),
      `require(${JSON.stringify(join(applicationOutput, 'main/index.js'))})`
    ].join(';\n')
  )
  const application = await electron.launch({
    executablePath: options.executablePath,
    args: [bootstrap, `--user-data-dir=${directory}`],
    env: {
      ...inherited,
      JIWEI_LANG: 'zh-CN',
      JIWEI_SKIP_ONBOARDING: '1',
      JIWEI_IMPORT_PROVIDERS_FROM: providers,
      JIWEI_TEST_MODEL_CACHE_ROOT: sharedCache
    }
  })
  try {
    if (!options.reuseRetainedModelCache) await isolateEmbeddingCache(application)
    return application
  } catch (error) {
    await application.close().catch(() => {})
    throw error
  }
}

/** Existing provider list decrypts inside the real Main owner. Only its safe
 * availability projection crosses this harness boundary; no key/hint is kept. */
export async function preflightSavedRagProvider(app: ElectronApplication, page: Page) {
  const state = await app.evaluate(({ app }) => ({ mockKeychain: app.commandLine.hasSwitch('use-mock-keychain') }))
  if (state.mockKeychain) throw new Error('Q0_SAVED_PROVIDER_KEYCHAIN_UNAVAILABLE')
  const candidates = await page.evaluate(async () =>
    (await window.jiwei.providers.list())
      .filter((provider) => provider.kind === 'deepseek' && provider.enabled && provider.models.includes('deepseek-flash'))
      .map((provider) => ({ id: provider.id, decryptable: provider.hasKey && !provider.needsKey }))
  )
  if (candidates.length !== 1 || !candidates[0].decryptable) throw new Error('Q0_SAVED_PROVIDER_KEYCHAIN_UNAVAILABLE')
  return { providerId: candidates[0].id, mockKeychain: false as const, decryptable: true as const }
}
