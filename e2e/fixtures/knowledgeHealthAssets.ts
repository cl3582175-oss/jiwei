import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { generateHealthFormats } from './knowledgeHealthFormats'
import { makePdf } from './makePdf'
import { pinnedLocalEmbeddingFixture } from './embeddingCache'
import { externalResourceEnvironment, relocatedFixture } from './externalResourcePaths'

/** Every path and cleanup authority originates here, never from an environment variable. */
export async function createHealthWorkspace(ffmpeg?: string) {
  const directory = await mkdtemp(join(tmpdir(), 'rag-health-'))
  try {
    const input = join(directory, 'inputs')
    await mkdir(input)
    const files = { markdown: join(input, '健康检查.md'), pdf: join(input, 'health.pdf'), csv: join(input, 'table.csv') }
    await writeFile(files.markdown, '# 健康检查工程样本\n\n确定性导入内容：间隔复习帮助保持记忆。\n\n```ts\nconst interval = 3\n```\n')
    await writeFile(files.pdf, makePdf([['Knowledge health engineering fixture', 'Spaced repetition supports memory.']]))
    await writeFile(files.csv, '\ufeff名称,数量,说明\r\n复习,3,"第一行\n第二行"\r\n')
    const formats = await generateHealthFormats(input, ffmpeg)
    return { directory, files, formats, cleanup: () => rm(directory, { recursive: true, force: true }) }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

export function projectionEmbeddingFixture(env: NodeJS.ProcessEnv = process.env) {
  return env.JIWEI_PROJECTION_MODEL_TEST === '1' ? pinnedLocalEmbeddingFixture(env) : null
}

export function healthEnvironment(directory: string, inherited: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(inherited).filter(
      ([key, value]) =>
        value !== undefined && !key.startsWith('JIWEI_') && !['NODE_OPTIONS', 'ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE'].includes(key)
    )
  ) as Record<string, string>
  const fixture = projectionEmbeddingFixture(inherited)
  return {
    ...env,
    ...externalResourceEnvironment(inherited),
    JIWEI_LANG: 'zh-CN',
    JIWEI_SKIP_ONBOARDING: '1',
    JIWEI_TEST_MODEL_CACHE_ROOT: join(directory, 'model-appdata'),
    ...(fixture ? { JIWEI_TEST_PROJECTION_MODEL: fixture.model, JIWEI_TEST_PROJECTION_RUNTIME: fixture.runtime } : {})
  }
}

/** Explicit opt-in only. Reads a frozen authorized copy, never originalPath or user data. */
export async function stageVerifiedHealthFile(directory: string, manifestPath: string | undefined, selection: number | string = 0) {
  if (!manifestPath) throw new Error('Private acceptance requires JIWEI_HEALTH_REAL_MANIFEST; no manifest supplied')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    files?: { fixturePath: string; sha256: string; bytes: number; origin: string }[]
  }
  const manifestDirectory = dirname(resolve(manifestPath))
  const entries = Array.isArray(manifest.files) ? manifest.files : []
  const selected = typeof selection === 'string' ? resolve(selection) : undefined
  const matches =
    typeof selection === 'number'
      ? [entries[selection]]
      : entries.filter(
          (file) =>
            typeof file?.fixturePath === 'string' &&
            (resolve(manifestDirectory, file.fixturePath) === selected ||
              relocatedFixture(manifestDirectory, file.fixturePath) === selected)
        )
  const entry = matches.length === 1 ? matches[0] : undefined
  if (
    !entry ||
    typeof entry.fixturePath !== 'string' ||
    entry.origin !== 'user-authorized-real-file' ||
    !/^[a-f0-9]{64}$/.test(entry.sha256) ||
    !Number.isSafeInteger(entry.bytes)
  )
    throw new Error('Invalid authorized fixture manifest entry')
  const relocated = relocatedFixture(manifestDirectory, entry.fixturePath)
  const source =
    selected ?? (isAbsolute(entry.fixturePath) && existsSync(relocated) ? relocated : resolve(manifestDirectory, entry.fixturePath))
  if (!(await lstat(source)).isFile()) throw new Error('Private fixture must be a regular file')
  const target = join(directory, 'inputs', `private-${basename(source)}`)
  await copyFile(source, target)
  const bytes = await readFile(target)
  if (bytes.length !== entry.bytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) {
    await rm(target, { force: true })
    throw new Error('Private fixture size/hash mismatch')
  }
  return { path: target, sha256: entry.sha256 }
}

export async function stagePrivateHealthFile(directory: string, manifestPath: string | undefined, selection: number | string = 0) {
  return (await stageVerifiedHealthFile(directory, manifestPath, selection)).path
}
