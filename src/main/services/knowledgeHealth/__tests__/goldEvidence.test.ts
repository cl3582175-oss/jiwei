import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { v7 as uuidv7 } from 'uuid'
import * as Y from 'yjs'
import type { GoldAtom, OriginalAnchor } from '@shared/ragCore'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, payloadScopeKey, putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'

const fixture = vi.hoisted(() => ({ dir: '', connection: null as Database.Database | null }))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false },
  dialog: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', () => ({ getSqlite: () => fixture.connection, onDatabaseClosing: () => () => {} }))

const vaultId = 'gold-service-engineering-fixture'
const root = { vaultId, entityType: 'source' as const, entityId: 'original' }
const original = Buffer.from('Limit 12 mm.\nCondition: temperature below 40 C.\n')
const originalHash = payloadHash(original)
let db: Database.Database, originalPath: string

beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-gold-evidence-'))
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, name: 'Fixture', path: fixture.dir }] })
  )
  originalPath = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(originalPath), { recursive: true })
  writeFileSync(originalPath, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Same display title','file',?,'library',0,1,1,1)"
  ).run(originalHash)
})
afterEach(() => {
  vi.restoreAllMocks()
  db.close()
  fixture.connection = null
  rmSync(fixture.dir, { recursive: true, force: true })
})

const span = (start: number, end: number): OriginalAnchor => ({
  rootRef: root,
  originalHash,
  location: { kind: 'text', start, end, precision: 'exact' }
})
function atom(): GoldAtom {
  return {
    id: uuidv7(),
    datasetSourceKey: 'physical-original-v1',
    rootRef: root,
    originalHash,
    nativeSpans: [span(0, 11)],
    fact: 'Limit 12 mm.',
    fieldAssertions: [{ field: 'limit', expected: 12, unit: 'mm' }],
    requiredContext: [{ spans: [span(12, original.length)], condition: 'Temperature below 40 C.', headers: ['Condition'], units: ['C'] }],
    equivalencePolicy: { version: '1', acceptedExpressions: ['12 millimetres'] },
    humanOrigin: { authorRef: 'engineering-author', confirmedAt: 2, basis: 'Synthetic contract rows only; not real human acceptance.' }
  }
}

async function api() {
  const value = await import('../goldEvidence').catch(() => null)
  expect(value?.readGoldEvidence, 'the existing dataset tables need an authorized original-gold reader').toBeTypeOf('function')
  return value!
}

async function stored(value = atom(), provenance = 'human_confirmed', frozen = true) {
  const { encodeGoldEvidenceAtom } = await api()
  const datasetId = uuidv7(),
    versionId = uuidv7()
  db.prepare('INSERT INTO eval_datasets(id,name,created_at,updated_at) VALUES(?,?,1,1)').run(datasetId, 'Engineering gold contract')
  db.prepare(
    "INSERT INTO eval_dataset_versions(id,dataset_id,version,collection_hash,state,annotation_provenance,created_at) VALUES(?,?,1,?,'draft',?,1)"
  ).run(versionId, datasetId, 'a'.repeat(64), JSON.stringify(provenance))
  const scope = { ownerType: 'dataset_version' as const, ownerId: versionId, lifecycle: 'gold-evidence-atom-v1' }
  const encoded = encodeGoldEvidenceAtom(value)
  const row = {
    id: value.id,
    dataset_version_id: versionId,
    payload_scope_key: payloadScopeKey(scope),
    ...encoded.metadata,
    assertion_payload_id: putDerivedPayload(db, scope, encoded.payloads.assertion),
    required_context_payload_id: putDerivedPayload(db, scope, encoded.payloads.requiredContext),
    equivalence_payload_id: putDerivedPayload(db, scope, encoded.payloads.equivalence),
    human_basis_payload_id: putDerivedPayload(db, scope, encoded.payloads.humanBasis),
    availability: 'available',
    created_at: 1
  }
  db.prepare(
    `INSERT INTO eval_evidence_atoms(${Object.keys(row).join(',')}) VALUES(${Object.keys(row)
      .map(() => '?')
      .join(',')})`
  ).run(...Object.values(row))
  if (frozen) db.prepare("UPDATE eval_dataset_versions SET frozen_at=3,state='frozen' WHERE id=?").run(versionId)
  return { value, versionId }
}

it('round-trips all original gold fields through existing scoped payloads and reads the actual immutable asset', async () => {
  const { readGoldEvidence } = await api()
  const { value, versionId } = await stored()
  const before = db.prepare('SELECT total_changes() n').get()
  const lease = await readGoldEvidence({ connection: db, vaultId }, versionId)
  expect(lease.atoms).toEqual([value])
  expect(lease.bindings).toEqual([
    {
      datasetSourceKey: value.datasetSourceKey,
      rootRef: root,
      originalHash,
      nativeSpans: value.nativeSpans.concat(value.requiredContext.flatMap((c) => c.spans))
    }
  ])
  expect(lease.match(value.id, [span(0, original.length)])).toMatchObject({ state: 'covered', semanticJudgment: 'not_performed' })
  expect(lease.match(value.id, [span(0, 11)])).toMatchObject({ state: 'missing', missingRequiredContext: [0] })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(readFileSync(originalPath)).toEqual(original)
})

it('verifies a draft binding for the dataset owner without creating facts, confirmation or a second store', async () => {
  const { validateGoldEvidenceOriginals } = await api()
  const value = atom()
  const before = db.prepare('SELECT total_changes() n').get()
  const lease = await validateGoldEvidenceOriginals({ connection: db, vaultId }, [value])
  expect(lease.bindings[0]).toMatchObject({ datasetSourceKey: value.datasetSourceKey, originalHash, rootRef: root })
  expect(() => lease.assertCurrent()).not.toThrow()
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(db.prepare('SELECT count(*) n FROM eval_evidence_atoms').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM eval_dataset_versions').get()).toEqual({ n: 0 })
})

it.each(['machine_suggested', 'user_draft'])('does not promote a frozen %s version into human-confirmed gold', async (provenance) => {
  const { readGoldEvidence } = await api()
  const { versionId } = await stored(atom(), provenance)
  await expect(readGoldEvidence({ connection: db, vaultId }, versionId)).rejects.toThrow('GOLD_NOT_HUMAN_CONFIRMED_FROZEN')
})

it('rejects drafts and future human-origin timestamps instead of inventing confirmation', async () => {
  const { readGoldEvidence } = await api()
  const draft = await stored(atom(), 'human_confirmed', false)
  await expect(readGoldEvidence({ connection: db, vaultId }, draft.versionId)).rejects.toThrow('GOLD_NOT_HUMAN_CONFIRMED_FROZEN')
  const future = await stored({ ...atom(), humanOrigin: { ...atom().humanOrigin, confirmedAt: 4 } })
  await expect(readGoldEvidence({ connection: db, vaultId }, future.versionId)).rejects.toThrow('GOLD_HUMAN_ORIGIN_INVALID')
})

it('verifies original file bytes rather than trusting a row hash or a same-title source', async () => {
  const { readGoldEvidence } = await api()
  const { versionId } = await stored()
  writeFileSync(originalPath, Buffer.from('tampered bytes'))
  await expect(readGoldEvidence({ connection: db, vaultId }, versionId)).rejects.toThrow()
  expect(readFileSync(originalPath).toString()).toBe('tampered bytes')
})

it('rejects a canonical original hash mismatch even when the declared source and title still exist', async () => {
  const { readGoldEvidence } = await api()
  const value = atom(),
    wrong = 'b'.repeat(64)
  value.originalHash = wrong
  value.nativeSpans = value.nativeSpans.map((s) => ({ ...s, originalHash: wrong }))
  value.requiredContext = value.requiredContext.map((c) => ({ ...c, spans: c.spans.map((s) => ({ ...s, originalHash: wrong })) }))
  const { versionId } = await stored(value)
  await expect(readGoldEvidence({ connection: db, vaultId }, versionId)).rejects.toThrow('GOLD_ORIGINAL_HASH_MISMATCH')
})

it('reauthorizes every read/match and never revives a lease after revoke-then-restore', async () => {
  const { readGoldEvidence } = await api()
  const { value, versionId } = await stored()
  const lease = await readGoldEvidence({ connection: db, vaultId }, versionId)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  expect(() => lease.match(value.id, [span(0, original.length)])).toThrow()
  const queries = vi.spyOn(db, 'prepare')
  try {
    await expect(readGoldEvidence({ connection: db, vaultId }, versionId)).rejects.toThrow('GOLD_SOURCE_RESTRICTED')
    expect(queries.mock.calls.some(([sql]) => sql.includes('SELECT length(bytes) bytes FROM derived_payloads'))).toBe(false)
  } finally {
    queries.mockRestore()
  }
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
  expect(() => lease.assertCurrent()).toThrow('GOLD_PERMISSION_CHANGED')
})

it('detects payload detach without deleting the frozen gold identity', async () => {
  const { readGoldEvidence } = await api()
  const { value, versionId } = await stored()
  const lease = await readGoldEvidence({ connection: db, vaultId }, versionId)
  const before = (db.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }).epoch
  db.prepare("UPDATE eval_evidence_atoms SET availability='restricted',assertion_payload_id=NULL WHERE id=?").run(value.id)
  expect((db.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }).epoch).toBeGreaterThan(
    before
  )
  expect(() => lease.assertCurrent()).toThrow('GOLD_PERMISSION_CHANGED')
  expect((db.prepare('SELECT count(*) n FROM eval_evidence_atoms WHERE dataset_version_id=?').get(versionId) as { n: number }).n).toBe(1)
})

it('rejects blank human basis and detects a changed original after issuing a lease', async () => {
  const { readGoldEvidence, encodeGoldEvidenceAtom } = await api()
  const value = atom()
  expect(() => encodeGoldEvidenceAtom({ ...value, humanOrigin: { ...value.humanOrigin, basis: '   ' } })).toThrow(
    'GOLD_HUMAN_ORIGIN_INVALID'
  )
  const { versionId } = await stored(value)
  const lease = await readGoldEvidence({ connection: db, vaultId }, versionId)
  writeFileSync(originalPath, Buffer.from('a later original file change'))
  expect(() => lease.match(value.id, [span(0, original.length)])).toThrow()
})

it('does not accept a URL identity hash as captured immutable original bytes', async () => {
  const { readGoldEvidence } = await api()
  const { versionId } = await stored()
  db.prepare("UPDATE sources SET asset_id=NULL,url='https://example.invalid/original' WHERE id='original'").run()
  await expect(readGoldEvidence({ connection: db, vaultId }, versionId)).rejects.toThrow('GOLD_ORIGINAL_UNAVAILABLE')
})

it('binds native-note gold to the actual Yjs original and invalidates it after an appended note update', async () => {
  const { readGoldEvidence } = await api()
  const doc = new Y.Doc()
  try {
    doc.getText('body').insert(0, 'Original native note, not a candidate chunk.')
    const state = Y.encodeStateAsUpdate(doc)
    const noteRoot = { vaultId, entityType: 'note' as const, entityId: 'native-note' }
    const noteHash = payloadHash(state)
    const noteSpan: OriginalAnchor = {
      rootRef: noteRoot,
      originalHash: noteHash,
      location: { kind: 'native', recordId: 'body', precision: 'unit' }
    }
    db.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('native-note','Original note',1,1,1,1)").run()
    db.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(noteRoot.entityId, Buffer.from(state))
    const value = { ...atom(), rootRef: noteRoot, originalHash: noteHash, nativeSpans: [noteSpan], requiredContext: [] }
    const { versionId } = await stored(value)
    const lease = await readGoldEvidence({ connection: db, vaultId }, versionId)
    expect(lease.atoms).toEqual([value])
    expect(lease.match(value.id, [noteSpan]).state).toBe('covered')
    doc.getText('body').insert(0, 'A later edit. ')
    db.prepare('INSERT INTO note_updates(note_id,"update",created_at) VALUES(?,?,4)').run(
      noteRoot.entityId,
      Buffer.from(Y.encodeStateAsUpdate(doc))
    )
    expect(() => lease.assertCurrent()).toThrow(/STALE_INPUT|GOLD_ORIGINAL_HASH_MISMATCH|GOLD_PERMISSION_CHANGED/)
    expect(db.prepare('SELECT state FROM note_docs WHERE note_id=?').get(noteRoot.entityId)).toEqual({ state: Buffer.from(state) })
  } finally {
    doc.destroy()
  }
})

it('rejects an unattested or wrong-vault connection before reading gold payloads', async () => {
  const { readGoldEvidence } = await api()
  const { versionId } = await stored()
  const other = new (await import('better-sqlite3')).default(db.name, { readonly: true })
  try {
    await expect(readGoldEvidence({ connection: other, vaultId }, versionId)).rejects.toThrow('UNTRUSTED_VAULT')
    await expect(readGoldEvidence({ connection: db, vaultId: 'wrong' }, versionId)).rejects.toThrow('UNTRUSTED_VAULT')
  } finally {
    other.close()
  }
})
