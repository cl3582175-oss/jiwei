import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type BigIntStats
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({ dir: '', save: vi.fn() }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    on() {},
    once() {},
    relaunch() {},
    exit() {}
  },
  dialog: { showSaveDialog: (...args: unknown[]) => fixture.save(...args) },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

import { closeDatabase, getSqlite, openDatabase } from '../../../db'
import { closeProfileDb, profileDb, profileDbPath } from '../../../db/profile'
import { payloadHash, payloadScopeKey, putDerivedPayload } from '../../../db/derivedPayloads'
import { openBackupKnowledgeDatabase } from '../../../lib/backupManifest'
import { processBackupDatabaseWork } from '../../../lib/backupSnapshotDatabases'
import { knowledgeConnectionIdentity } from '../../../db/knowledgeConnection'
import { readBootConfig, writeBootConfig } from '../../../lib/config'
import { backupOperation, fullBackupNow, initializeBackupSafety, listSnapshots, previewBackup, restoreBackup } from '../../fullBackup'
import * as safetyFiles from '../../../lib/safetyFiles'
import * as mediaReferences from '../independentMediaReferences'
import { chatStorage } from '../../ai/chatStorage'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { retrieve } from '../../ai/retrieve'
import { beginChatTrace, pinChatTrace, readChatTrace } from '../traces'
import { collectKnowledgeGapsIn, previewGapGovernanceIn } from '../gaps'
import { userId } from '../../device'
import { setTraceRetention, traceRetentionPolicy } from '../retention'
import { createBackupClaim } from './backupClaimFixture'
import { initialClaimReviewDraft } from '@shared/knowledgeClaimDraft'
import { ClaimReviewService } from '../claims'
import { saveManualDraftsIn, readManualDraftsIn } from '../manualDrafts'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { DuplicateGroupsService } from '../duplicates'
import { previewGovernance } from '../governanceService'
import { readGovernanceBinding } from '../governanceFacade'
import { issueResolutionScope } from '../issueResolutionRecord'
import { storedAssetPath } from '../../assetPaths'
import { readIndependentMediaReference, saveIndependentMediaReference } from '../independentMediaReferences'

fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-backup-recovery-'))
const vault = join(fixture.dir, 'vault'),
  journalFile = join(fixture.dir, 'backup-restore.json'),
  asset = join(vault, 'assets/original.txt'),
  original = Buffer.from('Original input survives cancellation and restart.'),
  currentRows = () => getSqlite().prepare('SELECT id,title,ai_excluded FROM sources ORDER BY id').all()
const hashFile = (file: string) => payloadHash(readFileSync(file))
const journal = (overrides: { profileStage?: string; phase?: 'prepared' | 'published' } = {}) => ({
  target: vault,
  stage: vault + '.restoring',
  previous: vault + '.previous-owned-fixture',
  profileStage: null,
  profileBackup: null,
  phase: 'prepared' as const,
  ...overrides
})

beforeEach(async () => {
  closeDatabase()
  closeProfileDb()
  mkdirSync(fixture.dir, { recursive: true })
  writeBootConfig({ dataDir: vault, vaults: [{ id: 'vault', name: 'Recovery fixture', path: vault }] })
  await openDatabase()
  getSqlite().prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('vault_id','vault')").run()
  getSqlite()
    .prepare(
      "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('source','Original source','file','library',0,1,1,1)"
    )
    .run()
  putDerivedPayload(getSqlite(), { rootType: 'source', rootId: 'source', lifecycle: 'legacy-durable' }, Buffer.from('Retained body'))
  writeFileSync(asset, original)
  fixture.save.mockReset()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await backupOperation.stop()
  closeDatabase()
  closeProfileDb()
  rmSync(fixture.dir, { recursive: true, force: true })
})

it('copies committed WAL rows from the attested source and rejects a replaced inode', async () => {
  const active = getSqlite(),
    source = knowledgeConnectionIdentity(active),
    copiedPath = join(fixture.dir, 'copy.db')
  expect(active.pragma('journal_mode', { simple: true })).toBe('wal')
  active.prepare("UPDATE sources SET title='Committed WAL title' WHERE id='source'").run()
  await processBackupDatabaseWork({ operation: 'copy', source, target: copiedPath })
  const copied = openBackupKnowledgeDatabase(copiedPath, true)
  let receipt: ReturnType<typeof knowledgeConnectionIdentity>
  try {
    expect(copied.prepare("SELECT title FROM sources WHERE id='source'").pluck().get()).toBe('Committed WAL title')
    receipt = knowledgeConnectionIdentity(copied)
  } finally {
    copied.close()
  }
  const previous = copiedPath + '.previous',
    unexpected = join(fixture.dir, 'unexpected-copy.db')
  renameSync(copiedPath, previous)
  copyFileSync(previous, copiedPath)
  await expect(processBackupDatabaseWork({ operation: 'copy', source: receipt, target: unexpected })).rejects.toThrow(
    'BACKUP_SOURCE_CHANGED'
  )
  expect(existsSync(unexpected)).toBe(false)
  expect(getSqlite()).toBe(active)
})

it('keeps one WAL snapshot while another connection commits during the copy', async () => {
  const active = getSqlite(),
    source = knowledgeConnectionIdentity(active),
    target = join(fixture.dir, 'concurrent-copy.db')
  const update = active.prepare("UPDATE sources SET title=?,updated_at=? WHERE id='source'")
  const sourceRow = "SELECT title,updated_at FROM sources WHERE id='source'"
  update.run('At snapshot capture', 2)

  const copying = processBackupDatabaseWork({ operation: 'copy', source, target, pages: 20 })
  update.run('Committed during the copy', 3)
  await copying

  const copied = openBackupKnowledgeDatabase(target, true)
  try {
    expect(active.prepare(sourceRow).get()).toEqual({ title: 'Committed during the copy', updated_at: 3 })
    expect(copied.prepare(sourceRow).get()).toEqual({ title: 'At snapshot capture', updated_at: 2 })
  } finally {
    copied.close()
  }
})

it('cancels actual restore after a copied chunk, removes only its stage and journal, and can retry the same verified backup', async () => {
  const snapshot = await fullBackupNow(false),
    preview = await previewBackup(snapshot.name),
    backup = join(vault, 'backups', snapshot.name),
    backupHashes = ['manifest.json', 'jiwei.db', 'assets/original.txt'].map((file) => hashFile(join(backup, file))),
    rows = currentRows(),
    target = join(fixture.dir, 'restored'),
    stage = target + '.restoring',
    progress = backupOperation.progress.bind(backupOperation)
  let copied = 0
  fixture.save.mockResolvedValue({ canceled: false, filePath: target })
  const fault = vi.spyOn(backupOperation, 'progress').mockImplementation((bytes, total) => {
    progress(bytes, total)
    if (bytes > 0 && existsSync(join(stage, 'jiwei.db')) && !copied) {
      copied = statSync(join(stage, 'jiwei.db')).size
      expect(JSON.parse(readFileSync(journalFile, 'utf8')).phase).toBe('extracting')
      backupOperation.cancel()
    }
  })
  await expect(restoreBackup({ token: preview!.token, mode: 'new', includeProfile: false, confirmed: true })).rejects.toThrow(
    /Canceled|取消/
  )
  fault.mockRestore()
  expect(copied).toBeGreaterThan(0)
  expect(backupOperation.value.state).toBe('canceled')
  expect(backupOperation.running).toBe(false)
  expect([target, stage, journalFile, journalFile + '.tmp'].some(existsSync)).toBe(false)
  expect(currentRows()).toEqual(rows)
  expect(readFileSync(asset)).toEqual(original)
  expect(['manifest.json', 'jiwei.db', 'assets/original.txt'].map((file) => hashFile(join(backup, file)))).toEqual(backupHashes)

  const result = await restoreBackup({ token: preview!.token, mode: 'new', includeProfile: false, confirmed: true }),
    restored = openBackupKnowledgeDatabase(join(target, 'jiwei.db'))
  try {
    expect(result?.path).toBe(target)
    expect(restored.prepare('SELECT id,title,ai_excluded FROM sources ORDER BY id').all()).toEqual(rows)
    expect(
      restored.prepare("SELECT name FROM sqlite_master WHERE name IN ('manual_form_drafts','governance_preview_bindings')").all()
    ).toHaveLength(2)
    expect(restored.pragma('foreign_key_check')).toEqual([])
    expect(restored.pragma('quick_check', { simple: true })).toBe('ok')
    expect(readFileSync(join(target, 'assets/original.txt'))).toEqual(original)
    expect(['manifest.json', 'jiwei.db', 'assets/original.txt'].map((file) => hashFile(join(backup, file)))).toEqual(backupHashes)
  } finally {
    restored.close()
  }
})

it('backs up a genuine stored human media reference and makes it unavailable through the actual copied-vault restore path', async () => {
  const bytes = Buffer.alloc(44 + 3200)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16000, 24)
  bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(3200, 40)
  const hash = payloadHash(bytes),
    file = storedAssetPath(join(vault, 'assets'), hash, 'wav'),
    opened = { connection: getSqlite(), vaultId: 'vault' },
    ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, bytes)
  getSqlite().prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(hash, 'wav', 'audio/wav', bytes.length)
  getSqlite().prepare("UPDATE sources SET asset_id=? WHERE id='source'").run(hash)
  const receipt = await saveIndependentMediaReference(opened, 'controlled-human-fixture', {
    ref,
    referenceId: uuidv7(),
    originalHash: hash,
    range: { startMs: 0, endMs: 100 },
    coverage: 'full_source',
    transcript: 'Controlled synthetic listening declaration.',
    basis: 'Engineering fixture only; no real human listening assertion.',
    confirmedIndependentListening: true
  })
  const originalIdentity = statSync(file, { bigint: true }),
    snapshot = await fullBackupNow(false),
    preview = await previewBackup(snapshot.name),
    target = join(fixture.dir, 'media-restored')
  const afterBackup = statSync(file, { bigint: true })
  for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const) expect(afterBackup[field]).toBe(originalIdentity[field])
  fixture.save.mockResolvedValue({ canceled: false, filePath: target })
  await restoreBackup({ token: preview!.token, mode: 'new', includeProfile: false, confirmed: true })
  const restored = openBackupKnowledgeDatabase(join(target, 'jiwei.db'))
  try {
    expect(
      restored.prepare('SELECT id,author_ref,transcript_hash,availability,body_payload_id FROM independent_media_references').get()
    ).toEqual({
      id: receipt.referenceId,
      author_ref: receipt.humanOrigin.authorRef,
      transcript_hash: receipt.transcriptHash,
      availability: 'unavailable',
      body_payload_id: null
    })
    expect(restored.prepare('SELECT 1 FROM derived_payloads WHERE content_hash=?').get(receipt.referenceHash)).toBeUndefined()
    expect(readFileSync(storedAssetPath(join(target, 'assets'), hash, 'wav'))).toEqual(bytes)
    expect((await readIndependentMediaReference(opened, { ref, referenceId: receipt.referenceId })).reference.referenceHash).toBe(
      receipt.referenceHash
    )
  } finally {
    restored.close()
  }
})

it('preserves a first human WAV reference saved after backup proof capture and asset enumeration, even when publication aborts', async () => {
  const bytes = Buffer.alloc(44 + 3200)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16000, 24)
  bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(3200, 40)
  const hash = payloadHash(bytes),
    file = storedAssetPath(join(vault, 'assets'), hash, 'wav'),
    opened = { connection: getSqlite(), vaultId: 'vault' },
    ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
    input = {
      ref,
      referenceId: uuidv7(),
      originalHash: hash,
      range: { startMs: 0 as const, endMs: 100 },
      coverage: 'full_source' as const,
      transcript: 'Controlled concurrent human declaration.',
      basis: 'Engineering fixture only; no real human listening assertion.',
      confirmedIndependentListening: true as const
    }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, bytes)
  getSqlite().prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(hash, 'wav', 'audio/wav', bytes.length)
  getSqlite().prepare("UPDATE sources SET asset_id=? WHERE id='source'").run(hash)
  const beforeRows = currentRows(),
    observed: { order: string[]; receipt?: Awaited<ReturnType<typeof saveIndependentMediaReference>>; physical?: BigIntStats } = {
      order: []
    },
    capture = mediaReferences.captureIndependentMediaReferenceRetentionProof,
    enumerate = safetyFiles.filesIn,
    copy = safetyFiles.copySafeFile
  vi.spyOn(mediaReferences, 'captureIndependentMediaReferenceRetentionProof').mockImplementation(async (owner) => {
    expect(getSqlite().prepare('SELECT count(*) n FROM independent_media_references').get()).toEqual({ n: 0 })
    const proof = await capture(owner)
    observed.order.push('proof:empty')
    return proof
  })
  vi.spyOn(safetyFiles, 'filesIn').mockImplementation(async (...args) => {
    const files = await enumerate(...args)
    if (args[0] === join(vault, 'assets') && !observed.receipt) {
      expect(observed.order).toEqual(['proof:empty'])
      expect(files.some((item) => item.path.endsWith(hash + '.wav'))).toBe(true)
      observed.order.push('assets:enumerated')
      observed.receipt = await saveIndependentMediaReference(opened, 'controlled-human-fixture', input)
      observed.physical = statSync(file, { bigint: true })
      observed.order.push('reference:saved')
    }
    return files
  })
  vi.spyOn(safetyFiles, 'copySafeFile').mockImplementation(async (...args) => {
    if (args[0] === file) observed.order.push('asset:copied')
    await copy(...args)
  })
  await expect(fullBackupNow(false)).rejects.toThrow('INDEPENDENT_MEDIA_REFERENCE_UNAVAILABLE')
  if (!observed.receipt || !observed.physical) throw new Error('CONCURRENT_REFERENCE_NOT_SAVED')
  const afterBackup = statSync(file, { bigint: true })
  for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const)
    expect(afterBackup[field], field).toBe(observed.physical[field])
  expect(observed.order).toEqual(['proof:empty', 'assets:enumerated', 'reference:saved', 'asset:copied'])
  expect(readFileSync(file)).toEqual(bytes)
  expect(currentRows()).toEqual(beforeRows)
  expect((await readIndependentMediaReference(opened, { ref, referenceId: input.referenceId })).reference.referenceHash).toBe(
    observed.receipt.referenceHash
  )
  expect(getSqlite().prepare('SELECT availability FROM independent_media_references').get()).toEqual({ availability: 'available' })
  expect(await listSnapshots()).toEqual([])
  expect(readdirSync(join(vault, 'backups', 'snapshots'))).toEqual([])
})

it('recovers a prepared replacement interrupted after moving the old vault, retaining old bytes and profile while discarding its stage', async () => {
  profileDb().exec("CREATE TABLE recovery_marker(value TEXT); INSERT INTO recovery_marker VALUES('current-profile')")
  closeProfileDb()
  closeDatabase()
  const before = hashFile(join(vault, 'jiwei.db')),
    profileBefore = hashFile(profileDbPath()),
    profileStage = profileDbPath() + '.restoring',
    state = journal({ profileStage })
  mkdirSync(join(vault, 'backups/snapshots/retained'), { recursive: true })
  writeFileSync(join(vault, 'backups/snapshots/retained/marker'), 'existing-backup')
  renameSync(vault, state.previous)
  mkdirSync(state.stage)
  copyFileSync(join(state.previous, 'jiwei.db'), join(state.stage, 'jiwei.db'))
  writeFileSync(profileStage, 'unpublished-profile-stage')
  writeFileSync(journalFile, JSON.stringify(state))

  await initializeBackupSafety()
  expect(hashFile(join(vault, 'jiwei.db'))).toBe(before)
  expect(readFileSync(asset)).toEqual(original)
  expect(readFileSync(join(vault, 'backups/snapshots/retained/marker'), 'utf8')).toBe('existing-backup')
  expect(hashFile(profileDbPath())).toBe(profileBefore)
  expect([state.previous, state.stage, profileStage, journalFile].some(existsSync)).toBe(false)
  await initializeBackupSafety()
  expect(hashFile(join(vault, 'jiwei.db'))).toBe(before)
  await openDatabase()
  expect(currentRows()).toEqual([{ id: 'source', title: 'Original source', ai_excluded: 0 }])
})

it('refuses a snapshot when the live comparison namespace changes during the actual backup window', async () => {
  const db = getSqlite(),
    progress = backupOperation.progress.bind(backupOperation),
    before = currentRows()
  let changed = false
  vi.spyOn(backupOperation, 'progress').mockImplementation((bytes, total) => {
    progress(bytes, total)
    if (changed || bytes <= 0) return
    changed = true
    putDerivedPayload(db, issueResolutionScope(uuidv7()), Buffer.from('LATE_UNOWNED_ENGINEERING_COMPARISON'))
  })
  await expect(fullBackupNow(false)).rejects.toThrow('STALE_INPUT')
  expect(changed).toBe(true)
  expect(readdirSync(join(vault, 'backups/snapshots'))).toEqual([])
  expect(getSqlite()).toBe(db)
  expect(currentRows()).toEqual(before)
  expect(readFileSync(asset)).toEqual(original)
  expect(db.pragma('foreign_key_check')).toEqual([])
})

it('checks the initially empty comparison namespace against the real stage after renderer flush', async () => {
  const db = getSqlite(),
    snapshot = await fullBackupNow(false),
    backup = join(vault, 'backups', snapshot.name, 'jiwei.db'),
    backupHash = hashFile(backup),
    preview = await previewBackup(snapshot.name),
    lifecycle = await import('../../../lifecycle'),
    actualFlush = lifecycle.requestRendererFlush
  let changed = false
  vi.spyOn(lifecycle, 'requestRendererFlush').mockImplementation(async () => {
    await actualFlush()
    if (changed) return
    const stage = openBackupKnowledgeDatabase(join(vault + '.restoring', 'jiwei.db'))
    try {
      putDerivedPayload(stage, issueResolutionScope(uuidv7()), Buffer.from('LATE_STAGED_ENGINEERING_COMPARISON'))
      changed = true
    } finally {
      stage.close()
    }
  })
  await expect(restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })).rejects.toThrow(
    'RESTORE_RETENTION_CHANGED'
  )
  expect(changed).toBe(true)
  expect(getSqlite()).toBe(db)
  expect(existsSync(vault + '.restoring')).toBe(false)
  expect(existsSync(journalFile)).toBe(false)
  expect(readFileSync(asset)).toEqual(original)
  expect(hashFile(backup)).toBe(backupHash)
  expect(db.pragma('foreign_key_check')).toEqual([])
})

it.each([
  'allowed',
  'revoked',
  'missing-owner',
  'foreign-origin',
  'staged-ended-context',
  'staged-private-context',
  'disabled-retention',
  're-enabled-retention',
  'expires-after-stage',
  'expires-during-policy',
  'erased-after-stage'
] as const)('reconciles a pinned trace and its real gap preview before publishing a same-origin replacement: %s', async (change) => {
  const db = getSqlite(),
    opened = { connection: db, vaultId: 'vault' },
    root = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
    question = '请提供 BACKUP-778 的采购金额。',
    conversationId = uuidv7(),
    questionId = uuidv7(),
    answerId = uuidv7(),
    storage = chatStorage(db)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','source',0,'paragraph','{}',?,?,1,1)"
  ).run('Ordinary original text about gardening.', payloadHash('Ordinary original text about gardening.'))
  storage.insertConversation({ id: conversationId, createdAt: 1, updatedAt: 1 })
  storage.insertMessage({ id: questionId, conversationId, role: 'user', content: question, status: 'done', createdAt: 1, updatedAt: 1 })
  storage.insertMessage({
    id: answerId,
    conversationId,
    role: 'assistant',
    content: 'Original answer',
    context: JSON.stringify({ userMessageId: questionId }),
    status: 'streaming',
    createdAt: 2,
    updatedAt: 2
  })
  const stop = storage.beginOutput(answerId, new AbortController()),
    session = createRequestReadSession(
      opened,
      {
        conversationId,
        requestedHardScope: [root],
        currentSupplements: [root],
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      { query: { text: question, ref: questionId } }
    ),
    trace = beginChatTrace(session, answerId, payloadHash('backup-recovery-native'), () => [root])
  let runId: string
  try {
    const retrieved = await retrieve(question, { type: 'items', notes: [], sources: ['source'] }, 8, {}, null, undefined, {
      readSession: session,
      traceSink: { emit: (event) => trace.retrieval(event) }
    })
    expect(retrieved.hits).toEqual([])
    runId = trace.finish('done').runId
  } finally {
    session.release()
    stop()
  }
  expect(readChatTrace(db, 'vault', runId).state).toBe('available')
  pinChatTrace(db, 'vault', runId, !change.startsWith('expires-'))
  if (change === 'erased-after-stage') setTraceRetention(db, 'vault', { enabled: true })
  const actor = userId(),
    gapId = collectKnowledgeGapsIn(opened, actor, { vaultId: 'vault', runIds: [runId] }).createdIds[0],
    gapPreview = previewGapGovernanceIn(opened, actor, {
      type: 'gap_status',
      vaultId: 'vault',
      gapId,
      status: 'resolved',
      expectedVersion: 0,
      reason: 'Protected human reason'
    }),
    runScope = (db.prepare('SELECT payload_scope_key FROM rag_runs WHERE id=?').get(runId) as { payload_scope_key: string })
      .payload_scope_key
  expect(db.prepare('SELECT count(*) n FROM derived_payloads WHERE scope_key=?').get(runScope)).toEqual({ n: 2 })
  if (change === 'staged-ended-context') db.prepare('UPDATE conversations SET deleted_at=2 WHERE id=?').run(conversationId)
  if (change === 'staged-private-context') {
    db.prepare(
      "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('private','Private parent','file','attachment',1,1,1,1)"
    ).run()
    db.prepare('INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES(?,?,1)').run(conversationId, 'private')
  }
  const snapshot = await fullBackupNow(false),
    snapshotPath = join(vault, 'backups', snapshot.name),
    backupHash = hashFile(join(snapshotPath, 'jiwei.db')),
    message = db.prepare('SELECT content,context FROM messages WHERE id=?').get(answerId)
  if (change === 'revoked') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  if (change === 'foreign-origin') db.prepare("UPDATE meta SET value='different-current-content-origin' WHERE key='vault_id'").run()
  if (change === 'disabled-retention') setTraceRetention(db, 'vault', { enabled: false })
  if (change === 're-enabled-retention') {
    setTraceRetention(db, 'vault', { enabled: false })
    expect(db.prepare('SELECT query_payload_id,trace_payload_id FROM rag_runs WHERE id=?').get(runId)).toEqual({
      query_payload_id: null,
      trace_payload_id: null
    })
    setTraceRetention(db, 'vault', { enabled: true })
  }
  if (change === 'missing-owner') db.prepare('DELETE FROM messages WHERE id=?').run(answerId)
  if (change === 'staged-ended-context') db.prepare('UPDATE conversations SET deleted_at=NULL WHERE id=?').run(conversationId)
  if (change === 'staged-private-context') db.prepare('DELETE FROM conversation_attachments WHERE conversation_id=?').run(conversationId)
  const initialNow = Date.now(),
    maxAge = traceRetentionPolicy(db, 'vault').maxAgeDays
  let interrupted = false
  if (change === 'expires-during-policy') {
    const owner = await import('../restorePolicy'),
      originalCapture = owner.captureRestorePolicy
    vi.spyOn(owner, 'captureRestorePolicy').mockImplementation(() => {
      const actual = originalCapture()
      return {
        ...actual,
        assertCurrent: () => {
          actual.assertCurrent()
          if (!interrupted && existsSync(journalFile) && JSON.parse(readFileSync(journalFile, 'utf8')).phase === 'prepared') {
            interrupted = true
            vi.spyOn(Date, 'now').mockReturnValue(initialNow + (maxAge + 1) * 86_400_000)
          }
        }
      }
    })
  }
  const preview = await previewBackup(snapshot.name)
  if (change === 'expires-after-stage' || change === 'expires-during-policy' || change === 'erased-after-stage') {
    const lifecycle = await import('../../../lifecycle'),
      actualFlush = lifecycle.requestRendererFlush
    vi.spyOn(lifecycle, 'requestRendererFlush').mockImplementation(async () => {
      await actualFlush()
      if (interrupted || change === 'expires-during-policy') return
      interrupted = true
      if (change === 'expires-after-stage') vi.spyOn(Date, 'now').mockReturnValue(initialNow + (maxAge + 1) * 86_400_000)
      else {
        setTraceRetention(db, 'vault', { enabled: false })
        setTraceRetention(db, 'vault', { enabled: true })
      }
    })
    await expect(restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })).rejects.toThrow(
      'RESTORE_RETENTION_CHANGED'
    )
    expect(interrupted).toBe(true)
    expect(existsSync(vault + '.restoring')).toBe(false)
    expect(existsSync(journalFile)).toBe(false)
    expect(readFileSync(asset)).toEqual(original)
    expect(hashFile(join(snapshotPath, 'jiwei.db'))).toBe(backupHash)
    expect(getSqlite().pragma('foreign_key_check')).toEqual([])
    return
  }
  await restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })
  const restored = openBackupKnowledgeDatabase(join(vault, 'jiwei.db'))
  try {
    expect(restored.prepare("SELECT ai_excluded FROM sources WHERE id='source'").get()).toEqual({
      ai_excluded: change === 'revoked' ? 1 : 0
    })
    if (change === 'allowed') {
      expect(restored.prepare('SELECT count(*) n FROM derived_payloads WHERE scope_key=?').get(runScope)).toEqual({ n: 2 })
      expect(restored.prepare('SELECT pinned,availability FROM rag_runs WHERE id=?').get(runId)).toEqual({
        pinned: 1,
        availability: 'available'
      })
      expect(restored.prepare('SELECT availability FROM knowledge_gap_candidates WHERE id=?').get(gapId)).toEqual({
        availability: 'available'
      })
      expect(restored.prepare('SELECT availability FROM change_previews WHERE id=?').get(gapPreview.previewToken)).toEqual({
        availability: 'available'
      })
    } else {
      expect(restored.prepare('SELECT count(*) n FROM derived_payloads WHERE scope_key=?').get(runScope)).toEqual({ n: 0 })
      expect(restored.prepare('SELECT query_payload_id,trace_payload_id,pinned FROM rag_runs WHERE id=?').get(runId)).toEqual({
        query_payload_id: null,
        trace_payload_id: null,
        pinned: 0
      })
      expect(restored.prepare('SELECT availability FROM knowledge_gap_candidates WHERE id=?').get(gapId)).toEqual({
        availability: 'unavailable'
      })
      expect(
        restored.prepare('SELECT impact_payload_id,availability FROM change_previews WHERE id=?').get(gapPreview.previewToken)
      ).toEqual({
        impact_payload_id: null,
        availability: 'unavailable'
      })
    }
    expect(restored.prepare('SELECT content,context FROM messages WHERE id=?').get(answerId)).toEqual(message)
    expect(readFileSync(asset)).toEqual(original)
    expect(hashFile(join(snapshotPath, 'jiwei.db'))).toBe(backupHash)
    expect(restored.pragma('foreign_key_check')).toEqual([])
  } finally {
    restored.close()
  }
})

it.each(['unknown', 'foreign'] as const)(
  'erases only the exact scope of an unreadable %s legacy diagnostic, preserving its tombstone and unrelated root bytes',
  async (kind) => {
    const db = getSqlite(),
      id = uuidv7(),
      conversationId = uuidv7(),
      messageId = uuidv7(),
      lifecycle = 'opaque-historical-lifecycle',
      scope = { ownerType: 'run' as const, ownerId: id, lifecycle },
      query = Buffer.from('Historical protected query'),
      trace = Buffer.from('Historical protected diagnostic'),
      queryId = putDerivedPayload(db, scope, query),
      traceId = putDerivedPayload(db, scope, trace),
      rootBefore = db.prepare('SELECT * FROM derived_payloads WHERE scope_key<>? ORDER BY id').all(payloadScopeKey(scope)),
      retention =
        kind === 'unknown'
          ? { schemaVersion: 'legacy-unknown' }
          : {
              schemaVersion: 'knowledge-trace-retention-v1',
              vaultId: 'foreign-vault',
              lifecycle,
              mode: 'persistent',
              manifestId: null,
              conversationId,
              messageId,
              createdAt: 1,
              expiresAt: Number.MAX_SAFE_INTEGER,
              roots: []
            }
    // Actual legacy-compatible SQL and all current immutable owner/hash guards;
    // unknown data is never promoted to a current producer or read permission.
    db.prepare(
      `INSERT INTO rag_runs(id,payload_scope_key,conversation_id,message_id,query_payload_id,trace_payload_id,trace_hash,
    original_query_hash,scope_hash,manifest_id,pinned,config_hash,parent_run_id,intent,status,retention,availability,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,NULL,1,?,NULL,'answer','done',?,'available',1,1)`
    ).run(
      id,
      payloadScopeKey(scope),
      conversationId,
      messageId,
      queryId,
      traceId,
      payloadHash(trace),
      payloadHash(query),
      payloadHash('scope'),
      payloadHash('config'),
      JSON.stringify(retention)
    )
    const rowBefore = db.prepare('SELECT id,retention,original_query_hash,trace_hash,payload_scope_key FROM rag_runs WHERE id=?').get(id),
      snapshot = await fullBackupNow(false),
      backup = join(vault, 'backups', snapshot.name, 'jiwei.db'),
      backupHash = hashFile(backup),
      preview = await previewBackup(snapshot.name)
    await restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })
    const restored = openBackupKnowledgeDatabase(join(vault, 'jiwei.db'))
    try {
      expect(restored.prepare('SELECT count(*) n FROM derived_payloads WHERE scope_key=?').get(payloadScopeKey(scope))).toEqual({ n: 0 })
      expect(
        restored.prepare('SELECT id,retention,original_query_hash,trace_hash,payload_scope_key FROM rag_runs WHERE id=?').get(id)
      ).toEqual(rowBefore)
      expect(restored.prepare('SELECT query_payload_id,trace_payload_id,pinned FROM rag_runs WHERE id=?').get(id)).toEqual({
        query_payload_id: null,
        trace_payload_id: null,
        pinned: 0
      })
      expect(restored.prepare('SELECT * FROM derived_payloads ORDER BY id').all()).toEqual(rootBefore)
      expect(readFileSync(asset)).toEqual(original)
      expect(hashFile(backup)).toBe(backupHash)
      expect(restored.pragma('foreign_key_check')).toEqual([])
    } finally {
      restored.close()
    }
  }
)

it.each(['new', 'replace'] as const)(
  'retains current disabled diagnostic consent when restoring an older enabled backup in %s mode',
  async (mode) => {
    setTraceRetention(getSqlite(), 'vault', { enabled: true, maxAgeDays: 14 })
    const snapshot = await fullBackupNow(false)
    setTraceRetention(getSqlite(), 'vault', { enabled: false, maxAgeDays: 7 })
    const current = traceRetentionPolicy(getSqlite(), 'vault'),
      preview = await previewBackup(snapshot.name),
      target = mode === 'new' ? join(fixture.dir, 'new-vault') : vault
    fixture.save.mockResolvedValue({ canceled: false, filePath: target })
    const result = await restoreBackup({ token: preview!.token, mode, includeProfile: false, confirmed: true }),
      restored = openBackupKnowledgeDatabase(join(target, 'jiwei.db'))
    try {
      expect(traceRetentionPolicy(restored, mode === 'new' ? result!.id : 'vault')).toEqual(current)
    } finally {
      restored.close()
    }
  }
)

it.each(['allowed', 'revoked'] as const)('reconciles actual claim bodies before a same-origin replacement: %s', async (change) => {
  const db = getSqlite(),
    claim = await createBackupClaim(db),
    scope = (
      db.prepare('SELECT payload_scope_key FROM semantic_review_bindings WHERE id=?').get(claim.subjectId) as { payload_scope_key: string }
    ).payload_scope_key,
    claimBefore = db.prepare('SELECT * FROM derived_payloads WHERE scope_key=? ORDER BY id').all(scope),
    snapshot = await fullBackupNow(false),
    backup = join(vault, 'backups', snapshot.name, 'jiwei.db'),
    backupHash = hashFile(backup)
  expect(claimBefore.length).toBeGreaterThan(0)
  if (change === 'revoked') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  const preview = await previewBackup(snapshot.name)
  await restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })
  const restored = openBackupKnowledgeDatabase(join(vault, 'jiwei.db'))
  try {
    expect(restored.prepare('SELECT count(*) n FROM derived_payloads WHERE scope_key=?').get(scope)).toEqual({
      n: change === 'allowed' ? claimBefore.length : 0
    })
    expect(restored.prepare('SELECT * FROM derived_payloads WHERE scope_key=? ORDER BY id').all(scope)).toEqual(
      change === 'allowed' ? claimBefore : []
    )
    expect(restored.prepare('SELECT availability FROM semantic_review_bindings WHERE id=?').get(claim.subjectId)).toEqual({
      availability: change === 'allowed' ? 'available' : 'unavailable'
    })
    expect(readFileSync(asset)).toEqual(original)
    expect(hashFile(backup)).toBe(backupHash)
    expect(restored.pragma('foreign_key_check')).toEqual([])
  } finally {
    restored.close()
  }
})

it.each(['allowed', 'revoked'] as const)(
  'restores the actual protected claim form only while its retained answer and evidence parents survive: %s',
  async (change) => {
    const db = getSqlite(),
      claim = await createBackupClaim(db),
      opened = { connection: db, vaultId: 'vault' },
      view = new ClaimReviewService(opened, claim.actor).read({ messageId: claim.answerId }),
      value = initialClaimReviewDraft(view, null, 'original-window')
    value.fields.condition = 'Unsubmitted recovery condition requiring the original answer and evidence.'
    value.selection = { range: { start: 0, end: 'Recorded response time.'.length }, text: 'Recorded response time.' }
    value.evidence = view.evidenceOptions.slice(0, 1)
    value.dirty = true
    const entry = { kind: 'claim' as const, value }
    await saveManualDraftsIn(opened, claim.actor, { vaultId: 'vault', entries: [entry] })
    expect(await readManualDraftsIn(opened, claim.actor, { vaultId: 'vault' })).toMatchObject({ entries: [entry], unavailableCount: 0 })
    const draft = db.prepare('SELECT id,payload_scope_key,payload_id FROM manual_form_drafts WHERE actor=?').get(claim.actor) as {
        id: string
        payload_scope_key: string
        payload_id: string
      },
      before = db.prepare('SELECT * FROM derived_payloads WHERE scope_key=? ORDER BY id').all(draft.payload_scope_key),
      parents = db.prepare('SELECT * FROM manual_form_draft_parents WHERE draft_id=? ORDER BY parent_payload_id').all(draft.id),
      snapshot = await fullBackupNow(false),
      backup = join(vault, 'backups', snapshot.name, 'jiwei.db'),
      backupHash = hashFile(backup)
    expect(before).toHaveLength(1)
    expect(parents.length).toBeGreaterThan(1)
    if (change === 'revoked') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    const preview = await previewBackup(snapshot.name)
    await restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })
    const restored = openBackupKnowledgeDatabase(join(vault, 'jiwei.db'))
    try {
      expect(restored.prepare('SELECT * FROM derived_payloads WHERE scope_key=? ORDER BY id').all(draft.payload_scope_key)).toEqual(
        change === 'allowed' ? before : []
      )
      expect(restored.prepare('SELECT availability,payload_id FROM manual_form_drafts WHERE id=?').get(draft.id)).toEqual({
        availability: change === 'allowed' ? 'available' : 'unavailable',
        payload_id: change === 'allowed' ? draft.payload_id : null
      })
      if (change === 'allowed')
        expect(
          restored.prepare('SELECT * FROM manual_form_draft_parents WHERE draft_id=? ORDER BY parent_payload_id').all(draft.id)
        ).toEqual(parents)
      expect(readFileSync(asset)).toEqual(original)
      expect(hashFile(backup)).toBe(backupHash)
      expect(restored.pragma('foreign_key_check')).toEqual([])
      expect(restored.pragma('quick_check', { simple: true })).toBe('ok')
    } finally {
      restored.close()
    }
  }
)

it.each(['allowed', 'revoked'] as const)(
  'reconciles the actual generic governance preview scope without changing its original duplicate-group history: %s',
  async (change) => {
    const db = getSqlite(),
      opened = { connection: db, vaultId: 'vault' },
      actor = userId(),
      roots = ['source', 'other-source'].map((entityId) => ({ vaultId: 'vault', entityType: 'source' as const, entityId }))
    db.prepare(
      "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('other-source','Second original','file','library',1,1,1)"
    ).run()
    const { bundles } = publishSelectedCorpus(
        db,
        'vault',
        roots.map((root, index) => ({
          root,
          units: [
            {
              nativeId: `duplicate-original-${index}`,
              text: 'The original response time is 4 hours.',
              location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' }
            }
          ]
        }))
      ),
      service = new DuplicateGroupsService(opened, actor),
      groupPreview = await service.preview({
        action: 'create_groups',
        members: bundles.map((bundle, index) => ({ ref: roots[index], revisionId: bundle.revision.id, chunkId: bundle.units[0].chunkId }))
      })
    if (groupPreview.state !== 'ready') throw new Error('ACTUAL_DUPLICATE_PREVIEW_REQUIRED')
    const groupId = service.confirm({ previewToken: groupPreview.previewToken, idempotencyKey: uuidv7() }).changes[0].groupId,
      members = service.members({ groupId }).members,
      review = await service.preview({
        action: 'review_group',
        groupId,
        expectedVersion: 0,
        review: {
          decision: 'duplicate',
          labels: members.map((member) => member.label),
          preferredMemberId: members[0].memberId,
          note: 'Confirmed human review history must retain its immutable event identity.',
          keepAllReferences: true
        }
      })
    if (review.state !== 'ready') throw new Error('ACTUAL_REVIEW_PREVIEW_REQUIRED')
    service.confirm({ previewToken: review.previewToken, idempotencyKey: uuidv7() })
    const action = {
        type: 'similarity_mark' as const,
        vaultId: 'vault',
        groupId,
        decision: 'similar' as const,
        expectedVersion: 1,
        reason: 'Original human review condition retained only with its sources.'
      },
      generic = await previewGovernance(action)
    if (!generic.ok) throw new Error(generic.error.code)
    const token = generic.data.previewToken,
      binding = db.prepare('SELECT * FROM governance_preview_bindings WHERE preview_id=?').get(token) as {
        payload_scope_key: string
        action_payload_id: string
      },
      before = db.prepare('SELECT * FROM derived_payloads WHERE scope_key=? ORDER BY id').all(binding.payload_scope_key),
      history = db.prepare('SELECT id,group_id,version,kind FROM similarity_review_events WHERE group_id=? ORDER BY version').all(groupId)
    expect(readGovernanceBinding(opened, actor, token)).toEqual(action)
    expect(before.length).toBeGreaterThan(1)
    expect(history).toHaveLength(1)
    const snapshot = await fullBackupNow(false),
      backup = join(vault, 'backups', snapshot.name, 'jiwei.db'),
      backupHash = hashFile(backup)
    if (change === 'revoked') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    const preview = await previewBackup(snapshot.name)
    await restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })
    const restored = openBackupKnowledgeDatabase(join(vault, 'jiwei.db'))
    try {
      expect(restored.prepare('SELECT * FROM derived_payloads WHERE scope_key=? ORDER BY id').all(binding.payload_scope_key)).toEqual(
        change === 'allowed' ? before : []
      )
      expect(
        restored.prepare('SELECT action_payload_id,availability FROM governance_preview_bindings WHERE preview_id=?').get(token)
      ).toEqual({
        action_payload_id: change === 'allowed' ? binding.action_payload_id : null,
        availability: change === 'allowed' ? 'available' : 'unavailable'
      })
      expect(
        restored.prepare('SELECT id,group_id,version,kind FROM similarity_review_events WHERE group_id=? ORDER BY version').all(groupId)
      ).toEqual(history)
      expect(readFileSync(asset)).toEqual(original)
      expect(hashFile(backup)).toBe(backupHash)
      expect(restored.pragma('foreign_key_check')).toEqual([])
      expect(restored.pragma('quick_check', { simple: true })).toBe('ok')
    } finally {
      restored.close()
    }
  }
)

it.each(['prepared', 'published'] as const)(
  'finishes a physically published replacement whose durable journal is %s, without reviving a revoked root or losing previous backups',
  async (phase) => {
    profileDb().exec("CREATE TABLE recovery_marker(value TEXT); INSERT INTO recovery_marker VALUES('old-profile')")
    closeProfileDb()
    closeDatabase()
    const profileStage = profileDbPath() + '.restoring',
      state = journal({ phase, profileStage }),
      originalDatabase = hashFile(join(vault, 'jiwei.db'))
    mkdirSync(join(vault, 'backups/snapshots/retained'), { recursive: true })
    writeFileSync(join(vault, 'backups/snapshots/retained/marker'), 'old-backup')
    mkdirSync(state.stage)
    mkdirSync(join(state.stage, 'assets'))
    copyFileSync(asset, join(state.stage, 'assets/original.txt'))
    copyFileSync(join(vault, 'jiwei.db'), join(state.stage, 'jiwei.db'))
    const staged = openBackupKnowledgeDatabase(join(state.stage, 'jiwei.db'))
    try {
      staged.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    } finally {
      staged.close()
    }
    renameSync(vault, state.previous)
    renameSync(state.stage, vault)
    copyFileSync(profileDbPath(), profileStage)
    const stagedProfile = new Database(profileStage)
    try {
      stagedProfile.prepare("UPDATE recovery_marker SET value='restored-profile'").run()
    } finally {
      stagedProfile.close()
    }
    const publishedHash = hashFile(join(vault, 'jiwei.db')),
      profileHash = hashFile(profileStage)
    expect(publishedHash).not.toBe(originalDatabase)
    expect(profileHash).not.toBe(hashFile(profileDbPath()))
    writeFileSync(journalFile, JSON.stringify(state))

    await initializeBackupSafety()
    expect(hashFile(join(vault, 'jiwei.db'))).toBe(publishedHash)
    expect(hashFile(profileDbPath())).toBe(profileHash)
    expect(readFileSync(join(vault, 'backups/snapshots/retained/marker'), 'utf8')).toBe('old-backup')
    expect([state.previous, state.stage, profileStage, journalFile].some(existsSync)).toBe(false)
    expect(readFileSync(asset)).toEqual(original)
    await initializeBackupSafety()
    expect(hashFile(join(vault, 'jiwei.db'))).toBe(publishedHash)
    expect(readBootConfig().vaults?.map(({ id, path }) => ({ id, path }))).toEqual([{ id: 'vault', path: vault }])
    await openDatabase()
    expect(currentRows()).toEqual([{ id: 'source', title: 'Original source', ai_excluded: 1 }])
    expect(getSqlite().pragma('foreign_key_check')).toEqual([])
    expect(readdirSync(fixture.dir).some((name) => name.endsWith('.restoring') || name.includes('.previous-'))).toBe(false)
  }
)
