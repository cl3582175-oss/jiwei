import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

export const LLAMA_RUNTIME_ENV = 'JIWEI_E2E_LLAMA_RUNTIME'
export const REAL_FIXTURES_ENV = 'JIWEI_E2E_REAL_FIXTURES'
export const SPEECH_RUNTIME_ENV = 'JIWEI_E2E_SPEECH_RUNTIME'
const externalResourceKeys = [LLAMA_RUNTIME_ENV, REAL_FIXTURES_ENV, SPEECH_RUNTIME_ENV] as const

export function modelSourceAppData(env: NodeJS.ProcessEnv = process.env) {
  return (
    env.JIWEI_TEST_MODEL_CACHE_ROOT ??
    (process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : process.platform === 'win32'
        ? (env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'))
        : join(homedir(), '.config'))
  )
}

/** Explicit exports take precedence over installed and historical test runtimes. */
export function llamaRuntimePath(root = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
  const configured = env.JIWEI_TEST_LLAMA_RUNTIME_DIR ?? env[LLAMA_RUNTIME_ENV]
  if (configured) return resolve(configured)
  const installed = resolve(modelSourceAppData(env), 'jiwei-models', 'llama-b11491')
  if (existsSync(join(installed, 'llama-server'))) return installed
  return resolve(root, '.superpowers/m0/llama-runtime/llama-b11491')
}

/** Each caller opts in by selecting the frozen file or an explicit private test. */
export function realManifestPath(root = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
  if (env.JIWEI_HEALTH_REAL_MANIFEST) return resolve(env.JIWEI_HEALTH_REAL_MANIFEST)
  const directory = env[REAL_FIXTURES_ENV] ?? resolve(root, '.superpowers/sdd/sdd-plan/fixtures')
  return resolve(directory, 'real-manifest.json')
}

/** Old absolute manifest entries may identify copies under a relocated manifest's real/ directory. */
export function relocatedFixture(manifestDirectory: string, fixturePath: string) {
  return join(manifestDirectory, 'real', basename(fixturePath))
}

/** An explicitly selected media fixture is still required by the native ASR tests. */
export function speechRuntimePath(root = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
  const configured = env.JIWEI_NATIVE_SPEECH_COMPONENT ?? env[SPEECH_RUNTIME_ENV]
  if (configured) return resolve(configured)
  const historical = resolve(root, '.superpowers/sdd/sdd-plan/task-30-speech-runtime')
  return existsSync(join(historical, 'runtime')) ? historical : undefined
}

export function externalResourceEnvironment(inherited: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of externalResourceKeys) {
    const path = inherited[key]
    if (path) env[key] = resolve(path)
  }
  return env
}
