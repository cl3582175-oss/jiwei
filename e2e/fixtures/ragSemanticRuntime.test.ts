import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'

// Only Electron's directory metadata is substituted. Both stores, SQL reads,
// readonly connections and file-hash comparisons below are actual SQLite.
const metadata = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ app: { getPath: () => metadata.directory, getAppPath: () => process.cwd(), isPackaged: false } }))
// Unrelated fixture exports pull Electron IPC owners at import time. They must
// never run in this SQLite-only test; the counter itself stays unmocked.
vi.mock('./knowledgeHealthDocumentEvidence', () => ({
  installDocumentEvidenceComponents: () => {
    throw new Error('UNUSED_FIXTURE_CALLED')
  }
}))
vi.mock('./knowledgeHealthProjectionEvidence', () => {
  const unused = () => {
    throw new Error('UNUSED_FIXTURE_CALLED')
  }
  return { observeProjectionWire: unused, stopProjectionWire: unused, inspectProjectionEvidence: unused }
})
vi.mock('./knowledgeHealthCandidate', () => {
  const unused = () => {
    throw new Error('UNUSED_FIXTURE_CALLED')
  }
  return { queueCandidate: unused, inspectCandidate: unused }
})
vi.mock('./knowledgeHealthNativeEvidence', () => ({
  prepareInstalledSpeechEvidence: () => {
    throw new Error('UNUSED_FIXTURE_CALLED')
  }
}))
const directories: string[] = [],
  knowledgeTables = ['sources', 'notes', 'providers', 'messages', 'representation_revisions', 'active_index', 'index_publications'],
  profileTables = ['memories', 'concept_events', 'concepts', 'extract_state', 'skill_feedback'],
  hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function stores(seeded: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'semantic-runtime-state-'))
  directories.push(directory)
  await mkdir(join(directory, 'data'))
  await mkdir(join(directory, 'profile'))
  const paths = [join(directory, 'data/jiwei.db'), join(directory, 'profile/memory.db')]
  for (const [index, tables] of [knowledgeTables, profileTables].entries()) {
    const db = new Database(paths[index])
    try {
      for (const [count, table] of tables.entries()) {
        db.exec(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY)`)
        if (seeded) for (let i = 0; i <= count; i++) db.prepare(`INSERT INTO ${table}(id) VALUES(?)`).run(i)
      }
    } finally {
      db.close()
    }
  }
  await writeFile(join(directory, 'jiwei-config.json'), JSON.stringify({ dataDir: join(directory, 'data') }))
  metadata.directory = directory
  return { directory, paths }
}

it('measures populated and empty actual stores without writes or defaulting observed state to zero', async () => {
  for (const seeded of [true, false]) {
    const data = await stores(seeded),
      before = await Promise.all(data.paths.map(async (path) => hash(await readFile(path)))),
      { inspectSemanticRuntimeState } = await import('./ragSemanticEvidence'),
      state = inspectSemanticRuntimeState()
    expect(state.readonly).toBe(true)
    expect(state.knowledge).toEqual(Object.fromEntries(knowledgeTables.map((table, index) => [table, seeded ? index + 1 : 0])))
    expect(state.profile).toEqual(Object.fromEntries(profileTables.map((table, index) => [table, seeded ? index + 1 : 0])))
    expect(state.totalChanges).toEqual({ before: [0, 0], after: [0, 0] })
    expect(await Promise.all(data.paths.map(async (path) => hash(await readFile(path))))).toEqual(before)
  }
})

it('rejects a missing real profile table instead of returning an empty profile', async () => {
  const data = await stores(false),
    db = new Database(data.paths[1])
  try {
    db.exec('DROP TABLE concepts')
  } finally {
    db.close()
  }
  const { inspectSemanticRuntimeState } = await import('./ragSemanticEvidence')
  expect(() => inspectSemanticRuntimeState()).toThrow(/concepts/)
})
