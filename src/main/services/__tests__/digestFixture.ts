import { tmpdir } from 'node:os'
import { storedAssetPath } from '../assetPaths'
import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import { afterEach, beforeEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { getLoadablePath } from 'sqlite-vec'
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart } from '@ai-sdk/provider'
import { controlledContextProfile } from '../ai/__tests__/contextBudgetFixture'

const f = vi.hoisted(() => ({
  dir: '',
  sql: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  model: null as MockLanguageModelV4 | null,
  calls: [] as string[],
  logs: [] as unknown[],
  events: [] as { name: string; payload: Record<string, unknown> }[],
  listeners: new Map<string, Set<() => void>>(),
  language: 'zh-CN',
  task: 'summary' as 'summary' | 'mindmap' | 'outline',
  recognition: { mode: 'off' as 'off' | 'cloud' | 'local', auto: false, figures: true, providerId: 'controlled', model: 'controlled' },
  vision: true,
  context: 1_000_000,
  pointsPerMap: 1,
  recognized: [] as number[],
  beforePage: async (_page: number): Promise<void> => {},
  parseResult: {
    segments: [] as { kind: string; text: string; locator: Record<string, string> }[],
    pages: [] as { page: number; need: 'scan' }[]
  },
  beforeOutput: (_prompt: string, _map: boolean): void => {},
  native: false,
  nativeFetch: null as typeof globalThis.fetch | null
}))
export { f }
vi.mock('../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => f.db,
  getSqlite: () => f.sql,
  assetsDir: () => join(f.dir, 'vault', 'assets'),
  dataDir: () => join(f.dir, 'vault')
}))
vi.mock('../../events', () => ({
  emit: (name: string, payload: Record<string, unknown>) => {
    f.events.push({ name, payload })
    for (const listener of [...(f.listeners.get(name) ?? [])]) listener()
  },
  onMainEvent: (name: string, listener: () => void) => {
    const listeners = f.listeners.get(name) ?? new Set<() => void>()
    listeners.add(listener)
    f.listeners.set(name, listeners)
    return () => listeners.delete(listener)
  }
}))
vi.mock('electron', () => ({
  net: {
    fetch: (...args: Parameters<typeof globalThis.fetch>) => {
      if (!f.nativeFetch) throw new Error('Native digest transport is not configured')
      return f.nativeFetch(...args)
    }
  },
  // The controlled worker emits non-image sentinels; they carry no raster proof.
  nativeImage: { createFromBuffer: () => ({ getSize: () => ({ width: 0, height: 0 }), isEmpty: () => true }) },
  app: { getPath: () => f.dir, getAppPath: () => process.cwd(), once() {}, on() {} },
  ipcMain: { on() {}, handle() {} },
  utilityProcess: {
    fork: () => {
      const listeners = new Map<string, (message: unknown) => void>()
      return {
        on: (name: string, listener: (message: unknown) => void) => listeners.set(name, listener),
        postMessage: (message: { id: string; cancel?: string; task: string; payload: { page?: number } }) => {
          if (message.cancel) {
            listeners.get('message')?.({ id: message.cancel, ok: false, error: 'canceled' })
            return
          }
          const page = message.payload.page ?? 0
          void f.beforePage(page).then(
            () =>
              listeners.get('message')?.({
                id: message.id,
                ok: true,
                result: message.task === 'renderPdfPage' ? new Uint8Array([page]) : f.parseResult
              }),
            (error: Error) => listeners.get('message')?.({ id: message.id, ok: false, error: error.message })
          )
        },
        kill: () => listeners.get('exit')?.(0)
      }
    }
  }
}))
vi.mock('electron-log/main', () => ({
  default: {
    warn: (...args: unknown[]) => f.logs.push(args),
    error: (...args: unknown[]) => f.logs.push(args),
    info: (...args: unknown[]) => f.logs.push(args)
  }
}))
vi.mock('../device', () => ({ deviceId: () => 'controlled' }))
vi.mock('../stats', () => ({ recordActivity: () => {} }))
vi.mock('../docs', () => ({ initDoc: () => {}, replaceDoc: () => {} }))
vi.mock('../review', () => ({ syncCards: () => {} }))
vi.mock('../memoryLearn', () => ({ recordProposalDecision: () => {} }))
vi.mock('../recordingContext', () => ({ lensMessage: (s: string) => s }))
vi.mock('../connections', () => ({ relate: () => {} }))
vi.mock('../settings', () => ({
  getSettings: () => ({
    language: f.language,
    money: {},
    retrieval: { autoUpgrade: true },
    ai: {
      recognition: f.recognition,
      chat: { providerId: 'controlled', model: 'controlled' },
      embedding: { mode: 'local' }
    }
  })
}))
vi.mock('../ai/model', async (original) => {
  const actual = await original<typeof import('../ai/model')>()
  return {
    ...actual,
    buildModel: (input: Parameters<typeof actual.buildModel>[0]) =>
      f.native
        ? actual.buildModel(input)
        : { model: f.model!, maxOutputTokens: 8192, contextProfile: controlledContextProfile('controlled', f.context) }
  }
})
vi.mock('../ai/providers', async (original) => {
  const actual = await original<typeof import('../ai/providers')>()
  return {
    ...actual,
    capsFor: () => ({ vision: f.vision }),
    decryptKey: (...args: Parameters<typeof actual.decryptKey>) => (f.native ? 'controlled-native-test-key' : actual.decryptKey(...args))
  }
})
vi.mock('../assets', () => ({
  assetPath: (id: string, ext: string) => (f.dir ? storedAssetPath(join(f.dir, 'vault', 'assets'), id, ext) : `${id}.${ext}`)
}))
vi.mock('../ai/localEmbedding', () => ({
  modelsDir: () => '.controlled-empty-model-cache',
  isInstalled: async () => false,
  ensureRuntime: () => {
    throw new Error('Local runtime is not used by controlled digest tests')
  },
  freePort: () => {
    throw new Error('Local ports are not used by controlled digest tests')
  },
  llamaSupported: () => false,
  runtimeDownloadSize: async () => 0
}))
vi.mock('../noteImages', () => ({ queueNoteImages: () => {}, registerNoteImageJob: () => {} }))
vi.mock('../ai/tools', () => ({ buildMindmap: vi.fn(), NestedSchema: {} }))
vi.mock('../agent/pricing', () => ({ costOf: () => ({ cost: null }) }))

export const usage = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 40, text: 40, reasoning: 0 }
}
function output(opts: LanguageModelV4CallOptions) {
  const image = opts.prompt
    .flatMap((p) => (p.role === 'user' ? p.content : []))
    .find((p) => p.type === 'file' && p.mediaType.startsWith('image/'))
  if (image?.type === 'file' && image.data.type === 'data') {
    const bytes = image.data.data
    const page = typeof bytes === 'string' ? Buffer.from(bytes, 'base64')[0] : bytes[0]
    f.recognized.push(page)
    return { type: 'text' as const, text: `扫描第${page}页识别后的核心文字。` }
  }
  const prompt = opts.prompt
    .filter((p) => p.role === 'user')
    .flatMap((p) => (p.role === 'user' ? p.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])) : []))
    .join('\n')
  const system = opts.prompt
    .filter((p) => p.role === 'system')
    .map((p) => p.content)
    .join('\n')
  const map = /5[～–]12/.test(system)
  f.calls.push(prompt)
  f.beforeOutput(prompt, map)
  const id = (map ? /^\[([^\s\]]+)/m.exec(prompt)?.[1] : /\{([0-9a-f-]{36})\}/.exec(prompt)?.[1]) ?? ''
  const markdown = '# 总结\n\n' + '这是一份用于验证后台任务真实落库路径的受控总结，包含核心结论与解释。'.repeat(3)
  const result = map
    ? {
        topic: '主题',
        points: Array.from({ length: f.pointsPerMap }, () => ({ text: '核心要点'.repeat(f.pointsPerMap > 1 ? 12 : 1), segmentId: id }))
      }
    : f.task === 'mindmap'
      ? { tree: { text: '主题', children: [{ text: '要点', segmentId: id }] } }
      : f.task === 'outline'
        ? { rows: [{ cue: '复习问题', body: '核心要点', segmentIds: [id] }] }
        : { markdown }
  return opts.tools?.some((t) => t.type === 'function' && t.name === 'submit')
    ? { type: 'tool-call' as const, toolCallId: 'submit-1', toolName: 'submit', input: JSON.stringify(result) }
    : {
        type: 'text' as const,
        text: map
          ? `# 主题\n${Array.from({ length: f.pointsPerMap }, () => `- ${'核心要点'.repeat(f.pointsPerMap > 1 ? 12 : 1)} {${id}}`).join('\n')}`
          : markdown
      }
}

beforeEach(() => {
  vi.useFakeTimers()
  f.sql = new Database(':memory:')
  f.sql.loadExtension(getLoadablePath())
  for (const file of readdirSync(join(process.cwd(), 'resources/migrations'))
    .filter((p) => p.endsWith('.sql'))
    .sort())
    f.sql.exec(readFileSync(join(process.cwd(), 'resources/migrations', file), 'utf8'))
  f.dir = mkdtempSync(join(tmpdir(), 'jiwei-digest-owned-'))
  const vault = join(f.dir, 'vault')
  mkdirSync(vault)
  writeFileSync(join(vault, 'jiwei.db'), f.sql.serialize())
  f.sql.close()
  f.sql = openKnowledgeConnection(join(vault, 'jiwei.db'))
  f.sql.loadExtension(getLoadablePath())
  registerPayloadFunctions(f.sql)
  writeFileSync(join(f.dir, 'jiwei-config.json'), JSON.stringify({ vaults: [{ id: 'fixture', name: 'Fixture', path: vault }] }))
  f.db = drizzle(f.sql)
  f.sql.exec(
    "INSERT INTO providers(id,kind,name,base_url,models,created_at,updated_at,updated_by) VALUES('controlled','custom','Controlled','https://controlled.invalid','[\"controlled\"]',1,1,'controlled')"
  )
  f.sql
    .prepare('INSERT INTO settings(key,value) VALUES(?,?)')
    .run('ai', JSON.stringify({ chat: { providerId: 'controlled', model: 'controlled' }, embedding: { mode: 'local' } }))
  f.calls = []
  f.logs = []
  f.events = []
  f.listeners.clear()
  f.beforeOutput = () => {}
  f.beforePage = async () => {}
  f.language = 'zh-CN'
  f.task = 'summary'
  f.recognition = { mode: 'off', auto: false, figures: true, providerId: 'controlled', model: 'controlled' }
  f.vision = true
  f.context = 1_000_000
  f.pointsPerMap = 1
  f.native = false
  f.nativeFetch = null
  f.recognized = []
  f.parseResult = { segments: [], pages: [] }
  f.model = new MockLanguageModelV4({
    doGenerate: async (opts) => ({ content: [output(opts)], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
    doStream: async (opts) => {
      const part = output(opts)
      const chunks: LanguageModelV4StreamPart[] =
        part.type === 'tool-call'
          ? [part]
          : [
              { type: 'text-start', id: 'text' },
              { type: 'text-delta', id: 'text', delta: part.text },
              { type: 'text-end', id: 'text' }
            ]
      return {
        stream: new ReadableStream({
          start(c) {
            for (const part of chunks) c.enqueue(part)
            c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage })
            c.close()
          }
        })
      }
    }
  })
  f.sql.exec("INSERT INTO conversations(id,title,created_at,updated_at) VALUES('own','own',1,1),('other','other',1,1)")
})
afterEach(async () => {
  const { stopJobsAndWait } = await import('../jobs')
  await stopJobsAndWait()
  vi.clearAllTimers()
  vi.useRealTimers()
  f.sql?.close()
  if (f.dir) {
    rmSync(f.dir, { recursive: true, force: true })
    f.dir = ''
  }
})

export async function source(attachment = true, count = 1): Promise<string[]> {
  f.sql!.prepare(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,created_at,accessed_at,updated_at,updated_by) VALUES('source','Controlled source','document',?,?,1,1,1,'controlled')"
  ).run(attachment ? 'attachment' : 'library', Number(attachment))
  if (attachment) f.sql!.exec("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('own','source',1)")
  const { replaceSegments, listSegments } = await import('../segments')
  replaceSegments(
    'source',
    Array.from({ length: count }, (_, i) => ({ kind: 'text' as const, text: `part-${i + 1} ` + 'a'.repeat(6000), locator: {} }))
  )
  return listSegments('source').map((s) => s.id)
}

export async function start(noteId?: string) {
  const { registerDigestJob, startDigest } = await import('../digest')
  const { startJobs } = await import('../jobs')
  registerDigestJob()
  startJobs()
  return startDigest({ sourceId: 'source', conversationId: 'own', task: 'summary', providerId: 'controlled', model: 'controlled', noteId })
}

export async function settle(jobId: string) {
  for (let n = 0; n < 1000; n++) {
    await vi.advanceTimersByTimeAsync(1000)
    const row = f.sql!.prepare('SELECT status,result,error FROM jobs WHERE id=?').get(jobId) as {
      status: string
      result: string | null
      error: string | null
    }
    if (['done', 'failed'].includes(row.status)) return row
  }
  throw new Error('Controlled job did not settle')
}

/** Opt in only when a test exercises the real original-input guarded parser. */
export async function attestParserOriginal(): Promise<void> {
  const assets = await vi.importActual<typeof import('../assets')>('../assets')
  const ref = await assets.importBytes('controlled.pdf', 'application/pdf', Buffer.from('controlled-original-pdf'))
  f.sql!.prepare("UPDATE sources SET asset_id=? WHERE id='source'").run(ref.id)
}
