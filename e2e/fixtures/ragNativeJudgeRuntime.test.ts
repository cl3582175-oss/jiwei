import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({ directory: '', requests: 0 }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    on() {},
    once() {}
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../src/main/services/ai/request', () => ({
  createModelRequest: () => {
    fixture.requests++
    throw new Error('NATIVE_JUDGE_REQUEST_SENTINEL_MUST_NOT_SEND')
  }
}))
const hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex'),
  vaultId = 'native-judge-runtime',
  providerId = 'judge-provider',
  endpoint = 'https://api.deepseek.com',
  root = { vaultId, entityType: 'note' as const, entityId: 'runtime-note' }
let database: typeof import('../../src/main/db'), connection: Database.Database
beforeEach(async () => {
  vi.resetModules()
  fixture.requests = 0
  fixture.directory = mkdtempSync(join(tmpdir(), 'rag-native-judge-runtime-'))
  mkdirSync(join(fixture.directory, 'vault'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'vault'),
      vaults: [{ id: vaultId, name: 'Fixture', path: join(fixture.directory, 'vault') }]
    })
  )
  database = await import('../../src/main/db')
  await database.openDatabase()
  connection = database.getSqlite()
  connection
    .prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,'RUNTIME_PRIVATE_SENTINEL',1,1,1,1)")
    .run(root.entityId)
  connection
    .prepare('INSERT INTO providers(id,kind,name,base_url,models,enabled,created_at,updated_at) VALUES(?,?,?,?,?,1,1,1)')
    .run(providerId, 'deepseek', 'Fixture provider', endpoint, '["deepseek-flash"]')
  connection
    .prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('ai', JSON.stringify({ embedding: { mode: 'local' }, chat: { providerId, model: 'deepseek-flash' } }))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  database?.closeDatabase()
  rmSync(fixture.directory, { recursive: true, force: true })
})
function nativePackage() {
  const records = [{ id: 'annotation', targetType: 'note', targetId: root.entityId, body: 'DEPENDENCY_PRIVATE_SENTINEL' }],
    originalHash = hash(JSON.stringify(records)),
    sourceSnapshotHash = hash('native state identity')
  return {
    protocol: 'q3-independent-native-judge-v4',
    runtimeBinding: {
      rootRef: root,
      revisionId: uuidv7(),
      sourceSnapshotHash,
      dependencies: [{ key: 'annotations', kind: 'annotations', originalHash, rootRef: root, annotationIds: ['annotation'] }]
    },
    original: { sha256: sourceSnapshotHash, dependencies: [{ key: 'annotations', kind: 'annotations', originalHash, records }] }
  }
}
function freezeRequest(pack: unknown) {
  const serialized = JSON.stringify(pack),
    frozen = JSON.stringify({ package: pack, prompt: 'Frozen test reference: ' + serialized }),
    inputPath = join(fixture.directory, 'judge-input.json')
  writeFileSync(inputPath, frozen, { flag: 'wx', mode: 0o600 })
  return {
    directory: fixture.directory,
    providerId,
    model: 'deepseek-flash' as const,
    inputPath,
    inputFileSha256: hash(frozen),
    inputHash: hash(serialized)
  }
}

it.each([false, true])(
  'does not treat generation permission or frozen privacy as cloud judge permission (ai_excluded=%s)',
  async (excluded) => {
    const { createKnowledgeAccess, endpointIdentity } = await import('../../src/main/services/knowledgeHealth/access'),
      { startSemanticJudge } = await import('./ragSemanticJudgeOwner'),
      sink = { type: 'cloud' as const, providerId, endpointIdentity: endpointIdentity(endpoint) },
      fetch = vi.fn(() => Promise.reject(new Error('CLOUD_JUDGE_FETCH_SENTINEL')))
    vi.stubGlobal('fetch', fetch)
    if (excluded) connection.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(root.entityId)
    const before = connection.prepare('SELECT total_changes() n').get()
    const access = createKnowledgeAccess(connection, vaultId)
    expect(access.authorize({ rootRef: root, purpose: 'generation', sink }).decision).toBe(excluded ? 'denied' : 'allowed')
    expect(access.authorize({ rootRef: root, purpose: 'evaluation_judge', sink }).decision).toBe('denied')
    await expect(startSemanticJudge(freezeRequest(nativePackage()))).rejects.toThrow('SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED')
    expect(fixture.requests).toBe(0)
    expect(fetch).not.toHaveBeenCalled()
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  }
)

it.each(['missing', 'source hash', 'foreign dependency', 'dependency body'] as const)(
  'rejects a %s native runtime binding before constructing a provider request',
  async (mutation) => {
    const { startSemanticJudge } = await import('./ragSemanticJudgeOwner'),
      pack = nativePackage()
    if (mutation === 'missing') delete (pack as Partial<typeof pack>).runtimeBinding
    else if (mutation === 'source hash') pack.runtimeBinding.sourceSnapshotHash = hash('changed')
    else if (mutation === 'foreign dependency') pack.runtimeBinding.dependencies[0].rootRef = { ...root, entityId: 'foreign-note' }
    else pack.original.dependencies[0].records[0].body = 'DRIFTED_DEPENDENCY'
    await expect(startSemanticJudge(freezeRequest(pack))).rejects.toThrow('SEMANTIC_JUDGE_NATIVE_BINDING_UNVERIFIED')
    expect(fixture.requests).toBe(0)
  }
)
