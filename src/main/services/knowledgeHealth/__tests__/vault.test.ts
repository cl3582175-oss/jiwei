import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const fixture = vi.hoisted(() => ({ dir: '', paths: null as string[] | null }))
vi.mock('electron', () => ({ app: { getPath: () => fixture.dir } }))
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return {
    ...actual,
    realpathSync: (...args: Parameters<typeof actual.realpathSync>) => {
      fixture.paths?.push(String(args[0]))
      return actual.realpathSync(...args)
    }
  }
})
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import type { VaultEntry } from '../../../lib/config'
import { assertRegisteredKnowledgeConnection, withRegisteredKnowledgeWrite } from '../vault'

const connections: Database.Database[] = []
function open(path: string) {
  const connection = openKnowledgeConnection(path)
  connections.push(connection)
  return connection
}
function database(name: string) {
  const directory = join(fixture.dir, name)
  mkdirSync(directory)
  const connection = open(join(directory, 'jiwei.db'))
  connection.exec("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES('original')")
  return connection
}
function register(vaults: VaultEntry[]) {
  writeFileSync(join(fixture.dir, 'jiwei-config.json'), JSON.stringify({ vaults }))
}
function entry(id: string, connection: Database.Database): VaultEntry {
  return { id, name: id, path: dirname(connection.name) }
}
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-vault-namespace-'))
})
afterEach(() => {
  fixture.paths = null
  for (const connection of connections.splice(0)) if (connection.open) connection.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})

it('resolves each real namespace input once per invocation while checking the live connection again on the next call', () => {
  const selected = database('selected'),
    other = database('other'),
    alias = join(fixture.dir, 'selected-alias')
  symlinkSync(dirname(selected.name), alias, 'dir')
  const entries = [{ ...entry('selected', selected), path: alias }, entry('other', other)],
    canonical = realpathSync(selected.name),
    inputs = [canonical, ...entries.map((vault) => join(vault.path, 'jiwei.db'))]
  register(entries)
  for (let invocation = 0; invocation < 2; invocation++) {
    fixture.paths = []
    expect(assertRegisteredKnowledgeConnection(selected, 'selected')).toBe(canonical)
    expect(new Set(fixture.paths)).toEqual(new Set(inputs))
    expect(fixture.paths).toHaveLength(new Set(fixture.paths).size)
  }
})

it.each(['same-id', 'canonical-alias'] as const)(
  'rejects a fresh %s registration without borrowing a prior successful check',
  async (kind) => {
    const selected = database('selected'),
      other = database('other'),
      registered = entry('selected', selected)
    register([registered])
    expect(assertRegisteredKnowledgeConnection(selected, 'selected')).toBe(selected.name)
    await Promise.resolve()
    const alias = join(fixture.dir, 'duplicate-alias')
    symlinkSync(registered.path, alias, 'dir')
    register([registered, kind === 'same-id' ? entry('selected', other) : { id: 'alias', name: 'Alias', path: alias }])
    expect(() => assertRegisteredKnowledgeConnection(selected, 'selected')).toThrow('UNTRUSTED_VAULT')
  }
)

it('rechecks registry removal and relocation after awaits, and permits only the newly registered vault identity', async () => {
  const selected = database('selected'),
    other = database('other')
  register([entry('selected', selected)])
  expect(assertRegisteredKnowledgeConnection(selected, 'selected')).toBe(selected.name)
  await Promise.resolve()
  register([entry('selected', other)])
  expect(() => assertRegisteredKnowledgeConnection(selected, 'selected')).toThrow('UNTRUSTED_VAULT')
  await Promise.resolve()
  register([entry('renamed', selected)])
  expect(() => assertRegisteredKnowledgeConnection(selected, 'selected')).toThrow('UNTRUSTED_VAULT')
  expect(assertRegisteredKnowledgeConnection(selected, 'renamed')).toBe(selected.name)
  expect(() => assertRegisteredKnowledgeConnection(other, 'renamed')).toThrow('UNTRUSTED_VAULT')
  register([])
  expect(() => assertRegisteredKnowledgeConnection(selected, 'renamed')).toThrow('UNTRUSTED_VAULT')
})

it('resolves a retargeted registry symlink afresh rather than retaining its canonical path', async () => {
  const selected = database('selected'),
    other = database('other'),
    alias = join(fixture.dir, 'movable-alias')
  symlinkSync(dirname(selected.name), alias, 'dir')
  register([{ id: 'selected', name: 'Selected', path: alias }])
  expect(assertRegisteredKnowledgeConnection(selected, 'selected')).toBe(selected.name)
  await Promise.resolve()
  rmSync(alias)
  symlinkSync(dirname(other.name), alias, 'dir')
  expect(() => assertRegisteredKnowledgeConnection(selected, 'selected')).toThrow('UNTRUSTED_VAULT')
  rmSync(alias)
  symlinkSync(dirname(selected.name), alias, 'dir')
  expect(assertRegisteredKnowledgeConnection(selected, 'selected')).toBe(selected.name)
})

it('keeps missing unrelated entries offline without accepting a missing selected registration', () => {
  const selected = database('selected')
  register([entry('selected', selected), { id: 'offline', name: 'Offline', path: join(fixture.dir, 'missing') }])
  expect(assertRegisteredKnowledgeConnection(selected, 'selected')).toBe(selected.name)
  expect(() => assertRegisteredKnowledgeConnection(selected, 'offline')).toThrow('UNTRUSTED_VAULT')
})

it('rejects actual file replacement on a still-readable connection and accepts only a newly attested opener', () => {
  const selected = database('selected')
  register([entry('selected', selected)])
  expect(assertRegisteredKnowledgeConnection(selected, 'selected')).toBe(selected.name)
  renameSync(selected.name, selected.name + '.old')
  const replacement = new Database(selected.name)
  replacement.exec("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES('replacement')")
  replacement.close()
  expect(selected.prepare('SELECT value FROM marker').get()).toEqual({ value: 'original' })
  expect(() => assertRegisteredKnowledgeConnection(selected, 'selected')).toThrow('UNTRUSTED_VAULT')
  const reopened = open(selected.name)
  expect(assertRegisteredKnowledgeConnection(reopened, 'selected')).toBe(reopened.name)
  expect(reopened.prepare('SELECT value FROM marker').get()).toEqual({ value: 'replacement' })
})

it('rejects unattested, cloned and closed connection receipts even for the registered physical database', () => {
  const selected = database('selected'),
    unattested = new Database(selected.name)
  connections.push(unattested)
  register([entry('selected', selected)])
  expect(() => assertRegisteredKnowledgeConnection(unattested, 'selected')).toThrow('UNTRUSTED_VAULT')
  expect(() => assertRegisteredKnowledgeConnection(Object.create(selected), 'selected')).toThrow('UNTRUSTED_VAULT')
  selected.close()
  expect(() => assertRegisteredKnowledgeConnection(selected, 'selected')).toThrow('UNTRUSTED_VAULT')
})

it('rolls a scoped write back if the registered vault is replaced before commit', () => {
  const selected = database('selected'),
    other = database('other'),
    original = entry('selected', selected)
  register([original])
  const commit = selected.transaction(() =>
    withRegisteredKnowledgeWrite(selected, original.id, () => {
      selected.prepare('INSERT INTO marker VALUES(?)').run('uncommitted')
      expect(assertRegisteredKnowledgeConnection(selected, original.id)).toBe(selected.name)
      register([entry(original.id, other)])
    })
  )
  expect(commit).toThrow('UNTRUSTED_VAULT')
  expect(selected.prepare('SELECT value FROM marker ORDER BY rowid').all()).toEqual([{ value: 'original' }])
  expect(() => assertRegisteredKnowledgeConnection(selected, original.id)).toThrow('UNTRUSTED_VAULT')
})
