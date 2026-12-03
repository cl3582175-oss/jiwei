import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire, isBuiltin, Module } from 'node:module'
import { dirname, join, posix, resolve } from 'node:path'
import { readNativeArtifact, type NativeDocumentArtifact } from '../nativeDocument'

export const HISTORICAL_NATIVE_PPTX_COMMIT = '76ca41dc37a92cfe0fe12744be21c51bd11ce816'
const ENTRY = 'src/main/services/parsers/pptx.ts'
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
type LockedPackage = { version: string; integrity?: string }
type Lock = { packages: Record<string, LockedPackage> }

/** Execute the actual historical source closure, without storing a checkout or
 * bundle, rewriting its engine identity, or installing historical packages. */
export async function historicalNativePptx() {
  const root = resolve('.'),
    localRequire = createRequire(join(root, 'package.json')),
    sources = new Map<string, Buffer>(),
    historicalFile = (path: string) => {
      let bytes = sources.get(path)
      if (!bytes) {
        if (!path.startsWith('src/') || path.includes('..')) throw new Error('HISTORICAL_SOURCE_OUTSIDE_PROJECT')
        bytes = execFileSync('git', ['show', `${HISTORICAL_NATIVE_PPTX_COMMIT}:${path}`], { cwd: root, stdio: 'pipe' })
        sources.set(path, bytes)
      }
      return bytes
    },
    oldLock = JSON.parse(
      execFileSync('git', ['show', `${HISTORICAL_NATIVE_PPTX_COMMIT}:package-lock.json`], { cwd: root, stdio: 'pipe' }).toString()
    ) as Lock,
    currentLock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as Lock,
    bundled = await build({
      entryPoints: ['history:' + ENTRY],
      absWorkingDir: root,
      bundle: true,
      write: false,
      metafile: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      plugins: [
        {
          name: 'immutable-historical-parser',
          setup(plugin) {
            plugin.onResolve({ filter: /^history:/ }, (args) => ({ path: args.path.slice(8), namespace: 'historical-parser' }))
            plugin.onResolve({ filter: /^\./, namespace: 'historical-parser' }, (args) => ({
              path: posix.normalize(posix.join(posix.dirname(args.importer), args.path)) + '.ts',
              namespace: 'historical-parser'
            }))
            plugin.onLoad({ filter: /.*/, namespace: 'historical-parser' }, (args) => ({
              contents: historicalFile(args.path),
              loader: 'ts',
              resolveDir: dirname(resolve(root, args.path))
            }))
          }
        }
      ]
    }),
    externalPackages = [
      ...new Set(
        Object.values(bundled.metafile.outputs).flatMap((output) =>
          output.imports
            .filter((item) => item.external && !isBuiltin(item.path))
            .map((item) => (item.path.startsWith('@') ? item.path.split('/').slice(0, 2).join('/') : item.path.split('/')[0]))
        )
      )
    ].sort(),
    dependencies = externalPackages.map((name) => {
      const key = 'node_modules/' + name,
        old = oldLock.packages[key],
        current = currentLock.packages[key]
      if (!old || !current || old.version !== current.version || old.integrity !== current.integrity)
        throw new Error('HISTORICAL_DEPENDENCY_NOT_ALREADY_APPROVED:' + name)
      let cursor = dirname(localRequire.resolve(name)),
        installed: { name?: string; version?: string } | null = null
      while (cursor !== dirname(cursor)) {
        try {
          const candidate = JSON.parse(readFileSync(join(cursor, 'package.json'), 'utf8')) as { name?: string; version?: string }
          if (candidate.name === name) {
            installed = candidate
            break
          }
        } catch {
          // A resolved entry may live below the package root.
        }
        cursor = dirname(cursor)
      }
      if (installed?.version !== old.version) throw new Error('HISTORICAL_INSTALLED_DEPENDENCY_MISMATCH:' + name)
      return { name, version: old.version, lockIntegrity: old.integrity ?? null, installedVersion: installed.version }
    }),
    code = bundled.outputFiles[0].text,
    filename = join(root, '.historical-native-pptx-in-memory.cjs'),
    module = new Module(filename) as Module & { _compile(code: string, filename: string): void }
  module.filename = filename
  module.paths = localRequire.resolve.paths('jszip') ?? []
  module._compile(code, filename)
  const historical = module.exports as {
    parsePptx(path: string, options: { nativeArtifact: true }): Promise<{ nativeArtifact: NativeDocumentArtifact }>
  }
  if (typeof historical.parsePptx !== 'function') throw new Error('ACTUAL_HISTORICAL_PARSER_REQUIRED')
  const sourceFiles = [...sources].sort(([a], [b]) => a.localeCompare(b)).map(([path, bytes]) => ({ path, sha256: sha256(bytes) }))
  return {
    provenance: {
      commit: HISTORICAL_NATIVE_PPTX_COMMIT,
      entry: ENTRY,
      sourceFiles,
      sourceClosureHash: sha256(JSON.stringify(sourceFiles)),
      bundleHash: sha256(code),
      dependencies,
      bundlePersisted: false as const,
      interpretation: 'Actual historical built-in parser migration; not a third-party package version upgrade'
    },
    async parse(path: string) {
      const result = await historical.parsePptx(path, { nativeArtifact: true }),
        payload = readNativeArtifact(result.nativeArtifact)
      if (
        result.nativeArtifact.version !== 'native-document-v1' ||
        payload.format !== 'pptx' ||
        payload.engine.name !== 'jiwei-ooxml' ||
        payload.engine.version !== 'native-v1'
      )
        throw new Error('ACTUAL_HISTORICAL_ENGINE_IDENTITY_MISMATCH')
      return result.nativeArtifact
    }
  }
}
