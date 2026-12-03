import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
const env = vi.hoisted(() => ({ directory: '', connection: null as Database.Database | null }))
vi.mock('electron', () => ({
  app: { getPath: () => env.directory, getAppPath: () => process.cwd(), isPackaged: false, getLocale: () => 'en', on() {}, once() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  utilityProcess: {
    fork() {
      throw new Error('NO_REFERENCE_WORKER')
    }
  },
  net: {
    fetch() {
      throw new Error('NO_REFERENCE_NETWORK')
    }
  }
}))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => drizzle(env.connection!),
  assetsDir: () => join(env.directory, 'assets')
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash, putDerivedPayload } from '../../../db/derivedPayloads'
import { createKnowledgeAccess, authorizedPayloadScope } from '../access'
import { installKnowledgeLifecycle } from '../lifecycle'
import { updateSource } from '../../sources'
import { storedAssetPath } from '../../assetPaths'
import {
  prepareIndependentMediaReference,
  saveIndependentMediaReference,
  readIndependentMediaReference,
  readIndependentMediaReferenceForOriginal,
  enforceIndependentMediaReferenceLifetime,
  reconcileRestoredIndependentMediaReferences,
  captureIndependentMediaReferenceRetentionProof
} from '../independentMediaReferences'
import { captureRestorePolicy, reconcileRestorePolicy } from '../restorePolicy'

const vaultId = 'independent-media-test-vault',
  actor = 'actual-main-human',
  root = { vaultId, entityType: 'source' as const, entityId: 'original-audio' }
let original: Buffer,
  originalHash: string,
  file: string,
  input: {
    ref: typeof root
    referenceId: string
    originalHash: string
    range: { startMs: 0; endMs: number }
    coverage: 'full_source'
    transcript: string
    basis: string
    confirmedIndependentListening: true
  }
const opened = () => ({ connection: env.connection!, vaultId })
const stops: (() => void)[] = []
function wav(frames: number, sampleRate: number) {
  // A real RIFF file with a non-audio padding chunk, as in authored WAVs.
  const padding = 12,
    data = frames * 2,
    bytes = Buffer.alloc(44 + padding + data)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(sampleRate * 2, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('FLLR', 36)
  bytes.writeUInt32LE(padding - 8, 40)
  bytes.write('data', 36 + padding)
  bytes.writeUInt32LE(data, 40 + padding)
  return bytes
}
beforeEach(() => {
  env.directory = mkdtempSync(join(tmpdir(), 'jiwei-independent-media-'))
  const db = (env.connection = openKnowledgeConnection(join(env.directory, 'jiwei.db')))
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(env.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: env.directory, vaults: [{ id: vaultId, name: 'Independent original test', path: env.directory }] })
  )
  original = wav(93787, 16000)
  originalHash = payloadHash(original)
  file = storedAssetPath(join(env.directory, 'assets'), originalHash, 'wav')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'wav', 'audio/wav', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,'Independent original','file',?,'library',0,1,1,1)"
  ).run(root.entityId, originalHash)
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('vault_id',?)").run(vaultId)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('candidate',?,0,'transcript','{}','POISONED CANDIDATE TRANSCRIPT',?,1,1)"
  ).run(root.entityId, payloadHash('candidate'))
  input = {
    ref: root,
    referenceId: uuidv7(),
    originalHash,
    range: { startMs: 0, endMs: 5861.6875 },
    coverage: 'full_source',
    transcript: 'Independent human supplied full transcript.',
    basis: 'Controlled human listening declaration for the unit fixture.',
    confirmedIndependentListening: true
  }
})
afterEach(() => {
  stops.splice(0).forEach((stop) => stop())
  vi.restoreAllMocks()
  env.connection?.close()
  env.connection = null
  rmSync(env.directory, { recursive: true, force: true })
})

it('derives whole-source duration and original identity from actual WAV bytes without ASR or candidate text', async () => {
  expect(await prepareIndependentMediaReference(opened(), { ref: root })).toEqual({
    schemaVersion: 'independent-media-reference-preparation-v1',
    ref: root,
    format: 'wav',
    originalHash,
    range: { startMs: 0, endMs: 5861.6875 },
    coverage: 'full_source',
    existingReference: null
  })
})

it('persists an independent immutable human payload, deriving actor/time/hashes without changing the original or candidate', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const sourceBefore = env.connection!.prepare('SELECT * FROM sources').all(),
    receipt = await saveIndependentMediaReference(opened(), actor, input)
  expect(receipt).toMatchObject({
    referenceId: input.referenceId,
    originalHash,
    range: input.range,
    coverage: 'full_source',
    transcriptHash: payloadHash(input.transcript),
    humanOrigin: { authorRef: actor, confirmedAt: 1_800_000_000_000 }
  })
  const value = await readIndependentMediaReference(opened(), { ref: root, referenceId: receipt.referenceId })
  expect(value.reference).toMatchObject({ ...receipt, transcript: input.transcript, humanOrigin: { basis: input.basis } })
  expect(value.reference.referenceHash).toMatch(/^[a-f0-9]{64}$/)
  expect(JSON.stringify(value.reference)).not.toContain('POISONED')
  expect(() => value.assertCurrent()).not.toThrow()
  expect(env.connection!.prepare('SELECT * FROM sources').all()).toEqual(sourceBefore)
  expect(readFileSync(file)).toEqual(original)
  expect(env.connection!.prepare("SELECT text FROM source_segments WHERE id='candidate'").get()).toEqual({
    text: 'POISONED CANDIDATE TRANSCRIPT'
  })
  expect(env.connection!.prepare('SELECT count(*) n FROM active_index').get()).toEqual({ n: 0 })
  expect((await prepareIndependentMediaReference(opened(), { ref: root })).existingReference).toEqual(receipt)
})

it('is idempotent for the same human request, rejects replacement and rejects caller-authored provenance', async () => {
  const first = await saveIndependentMediaReference(opened(), actor, input)
  expect(await saveIndependentMediaReference(opened(), actor, input)).toEqual(first)
  await expect(saveIndependentMediaReference(opened(), actor, { ...input, transcript: 'Different' })).rejects.toThrow('REQUEST_CHANGED')
  await expect(saveIndependentMediaReference(opened(), actor, { ...input, referenceId: uuidv7() })).rejects.toThrow('CONFLICT')
  for (const spoof of [{ authorRef: 'forged' }, { confirmedAt: 1 }, { transcriptHash: 'f'.repeat(64) }])
    await expect(saveIndependentMediaReference(opened(), actor, { ...input, ...spoof })).rejects.toThrow()
  expect(env.connection!.prepare('SELECT count(*) n FROM independent_media_references').get()).toEqual({ n: 1 })
})

it('reopens the exact stored reference and supplies a current independent original reader receipt', async () => {
  const first = await saveIndependentMediaReference(opened(), actor, input)
  env.connection!.close()
  env.connection = openKnowledgeConnection(join(env.directory, 'jiwei.db'))
  registerPayloadFunctions(env.connection)
  const value = await readIndependentMediaReferenceForOriginal(opened(), root, originalHash)
  expect(value.reference).toMatchObject(first)
  expect(value.reference.transcript).toBe(input.transcript)
  expect(() => value.assertCurrent()).not.toThrow()
  await expect(readIndependentMediaReferenceForOriginal(opened(), root, 'f'.repeat(64))).rejects.toThrow('ORIGINAL_CHANGED')
})

it('invalidates and erases the reference on changed original bytes, without resurrecting its identity after bytes are restored', async () => {
  await saveIndependentMediaReference(opened(), actor, input)
  const scope = authorizedPayloadScope(
    createKnowledgeAccess(env.connection!, vaultId).authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } })
  )!
  const sibling = putDerivedPayload(env.connection!, scope, Buffer.from('Separate source-owned active data'))
  const retained = await readIndependentMediaReference(opened(), { ref: root, referenceId: input.referenceId })
  writeFileSync(file, Buffer.from('changed original bytes'))
  expect(() => retained.assertCurrent()).toThrow()
  enforceIndependentMediaReferenceLifetime(opened())
  expect(env.connection!.prepare('SELECT body_payload_id,availability FROM independent_media_references').get()).toEqual({
    body_payload_id: null,
    availability: 'unavailable'
  })
  expect(env.connection!.prepare('SELECT id FROM derived_payloads WHERE id=?').get(sibling)).toEqual({ id: sibling })
  writeFileSync(file, original)
  await expect(readIndependentMediaReference(opened(), { ref: root, referenceId: input.referenceId })).rejects.toThrow('UNAVAILABLE')
  await expect(saveIndependentMediaReference(opened(), actor, input)).rejects.toThrow('UNAVAILABLE')
})

it('enforces immutable identity, payload ownership and non-resurrection in the actual SQLite schema', async () => {
  await saveIndependentMediaReference(opened(), actor, input)
  const db = env.connection!
  for (const update of [
    "transcript_hash='" + 'f'.repeat(64) + "'",
    "author_ref='replacement'",
    'range_end_ms=5800',
    'payload_scope_key=\'["source","other","scope"]\''
  ])
    expect(() => db.prepare('UPDATE independent_media_references SET ' + update).run()).toThrow()
  expect(() => db.prepare('DELETE FROM independent_media_references').run()).toThrow()
  expect(() =>
    db
      .prepare(
        "INSERT INTO independent_media_references SELECT ?,root_id,original_hash,range_start_ms,range_end_ms,request_hash,content_hash,transcript_hash,author_ref,confirmed_at,original_binding,payload_scope_key,body_payload_id,'unavailable' FROM independent_media_references"
      )
      .run(uuidv7())
  ).toThrow()
  const payload = db.prepare('SELECT body_payload_id id FROM independent_media_references').get() as { id: string }
  db.prepare('DELETE FROM derived_payloads WHERE id=?').run(payload.id)
  expect(db.prepare('SELECT body_payload_id,availability FROM independent_media_references').get()).toEqual({
    body_payload_id: null,
    availability: 'unavailable'
  })
  expect(() => db.prepare("UPDATE independent_media_references SET availability='available'").run()).toThrow()
})

it('erases the human body through actual source mutation notifications and keeps its identity after regrant', async () => {
  await saveIndependentMediaReference(opened(), actor, input)
  stops.push(installKnowledgeLifecycle(env.connection!, vaultId))
  updateSource(root.entityId, { title: 'Changed original owner input' })
  expect(env.connection!.prepare('SELECT body_payload_id,availability FROM independent_media_references').get()).toEqual({
    body_payload_id: null,
    availability: 'unavailable'
  })
  expect(env.connection!.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual({ n: 0 })
  await expect(readIndependentMediaReference(opened(), { ref: root, referenceId: input.referenceId })).rejects.toThrow('UNAVAILABLE')
})

it.each(['ai_excluded=1', 'deleted_at=2'])(
  'erases on source withdrawal (%s) and never revives the old payload on regrant',
  async (change) => {
    await saveIndependentMediaReference(opened(), actor, input)
    const retained = await readIndependentMediaReference(opened(), { ref: root, referenceId: input.referenceId })
    env.connection!.prepare('UPDATE sources SET ' + change + ' WHERE id=?').run(root.entityId)
    expect(() => retained.assertCurrent()).toThrow()
    enforceIndependentMediaReferenceLifetime(opened())
    expect(env.connection!.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual({ n: 0 })
    env.connection!.prepare('UPDATE sources SET ai_excluded=0,deleted_at=NULL WHERE id=?').run(root.entityId)
    await expect(readIndependentMediaReference(opened(), { ref: root, referenceId: input.referenceId })).rejects.toThrow('UNAVAILABLE')
    await expect(saveIndependentMediaReference(opened(), actor, input)).rejects.toThrow('UNAVAILABLE')
  }
)

it('rejects partial ranges and stale original identities before storing any human declaration', async () => {
  for (const invalid of [
    { ...input, range: { startMs: 0, endMs: 5800 } },
    { ...input, originalHash: 'f'.repeat(64) },
    { ...input, confirmedIndependentListening: false }
  ])
    await expect(saveIndependentMediaReference(opened(), actor, invalid)).rejects.toThrow()
  expect(env.connection!.prepare('SELECT count(*) n FROM independent_media_references').get()).toEqual({ n: 0 })
})

async function stagedBackup(asset: 'same_physical' | 'copied') {
  const dir = join(env.directory, 'stage')
  mkdirSync(dir)
  await env.connection!.backup(join(dir, 'jiwei.db'))
  if (asset === 'same_physical') symlinkSync(join(env.directory, 'assets'), join(dir, 'assets'), 'dir')
  else {
    const destination = storedAssetPath(join(dir, 'assets'), originalHash, 'wav')
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(file, destination)
  }
  const stage = openKnowledgeConnection(join(dir, 'jiwei.db'))
  registerPayloadFunctions(stage)
  return stage
}
it('retains a restored human reference only with exact live identity, body, ACL and an actual still-current physical original', async () => {
  await saveIndependentMediaReference(opened(), actor, input)
  const stage = await stagedBackup('same_physical')
  try {
    const policy = captureRestorePolicy()
    reconcileRestorePolicy(stage, policy, 'replace')
    const proofs = await reconcileRestoredIndependentMediaReferences(stage, policy, 'replace')
    expect(proofs).toHaveLength(1)
    expect(() => proofs[0].assertCurrent()).not.toThrow()
    expect(stage.prepare('SELECT availability,body_payload_id FROM independent_media_references').get()).toEqual(
      env.connection!.prepare('SELECT availability,body_payload_id FROM independent_media_references').get()
    )
    updateSource(root.entityId, { aiExcluded: true })
    expect(() => proofs[0].assertCurrent()).toThrow()
  } finally {
    stage.close()
  }
})
it('retires a copied-original backup under the existing physical-binding contract without erasing its human metadata', async () => {
  await saveIndependentMediaReference(opened(), actor, input)
  const stage = await stagedBackup('copied')
  try {
    const policy = captureRestorePolicy(),
      before = stage.prepare('SELECT author_ref,confirmed_at,transcript_hash FROM independent_media_references').get()
    reconcileRestorePolicy(stage, policy, 'replace')
    expect(await reconcileRestoredIndependentMediaReferences(stage, policy, 'replace')).toEqual([])
    expect(stage.prepare('SELECT availability,body_payload_id FROM independent_media_references').get()).toEqual({
      availability: 'unavailable',
      body_payload_id: null
    })
    expect(stage.prepare('SELECT author_ref,confirmed_at,transcript_hash FROM independent_media_references').get()).toEqual(before)
    expect(stage.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual({ n: 0 })
    expect((await readIndependentMediaReference(opened(), { ref: root, referenceId: input.referenceId })).reference.transcript).toBe(
      input.transcript
    )
  } finally {
    stage.close()
  }
})
it.each([true, false])('lets live tombstones outrank older backups (missing identity: %s) without reviving bodies', async (missing) => {
  if (!missing) await saveIndependentMediaReference(opened(), actor, input)
  const stage = await stagedBackup('same_physical')
  try {
    if (missing) await saveIndependentMediaReference(opened(), actor, input)
    updateSource(root.entityId, { aiExcluded: true })
    enforceIndependentMediaReferenceLifetime(opened())
    updateSource(root.entityId, { aiExcluded: false })
    const policy = captureRestorePolicy()
    reconcileRestorePolicy(stage, policy, 'replace')
    expect(await reconcileRestoredIndependentMediaReferences(stage, policy, 'replace')).toEqual([])
    expect(stage.prepare('SELECT id,availability,body_payload_id FROM independent_media_references').get()).toEqual({
      id: input.referenceId,
      availability: 'unavailable',
      body_payload_id: null
    })
    expect(() => stage.prepare("UPDATE independent_media_references SET availability='available'").run()).toThrow()
  } finally {
    stage.close()
  }
})

it.each(['foreign', 'new'] as const)('keeps a reference unavailable when restore changes its original namespace (%s)', async (kind) => {
  await saveIndependentMediaReference(opened(), actor, input)
  const stage = await stagedBackup('same_physical')
  try {
    if (kind === 'foreign') stage.prepare("UPDATE meta SET value='foreign-origin' WHERE key='vault_id'").run()
    const policy = captureRestorePolicy(),
      mode = kind === 'new' ? 'new' : 'replace'
    reconcileRestorePolicy(stage, policy, mode)
    expect(await reconcileRestoredIndependentMediaReferences(stage, policy, mode)).toEqual([])
    expect(stage.prepare('SELECT availability,body_payload_id FROM independent_media_references').get()).toEqual({
      availability: 'unavailable',
      body_payload_id: null
    })
  } finally {
    stage.close()
  }
})

it('guards backup publication against a withdrawn or changed human reference using its real current owner', async () => {
  await saveIndependentMediaReference(opened(), actor, input)
  const proof = await captureIndependentMediaReferenceRetentionProof(opened())
  expect(proof.validUntil).toBeNull()
  expect(() => proof.assertCurrent()).not.toThrow()
  updateSource(root.entityId, { aiExcluded: true })
  expect(() => proof.assertCurrent()).toThrow()
  const changedPolicy = captureRestorePolicy()
  enforceIndependentMediaReferenceLifetime(opened())
  expect(() => changedPolicy.assertCurrent()).toThrow('RESTORE_POLICY_CHANGED')
})
