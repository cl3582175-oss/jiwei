import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { backfillLegacyRepresentations } from '../db/legacyRepresentationBackfill'
import {
  captureRestorePolicy,
  reconcileRestorePolicy,
  type RestorePolicy,
  type RestoreRetentionProof
} from './knowledgeHealth/restorePolicy'
import { createStagedRetentionPolicy, readKnowledgeContextOwner } from './knowledgeHealth/access'
import {
  purgeTrace,
  retainedTraceDescriptor,
  traceExpired,
  tracePinned,
  traceRetentionPolicy,
  captureEvaluationScoringRetentionOwner,
  type RetainedTraceRow,
  type TraceRetention
} from './knowledgeHealth/retention'
import { parsePayloadScopeKey, payloadHash, readDerivedPayload } from '../db/derivedPayloads'
import { hasPrivateAttachmentHistory } from './attachmentsAccess'
import { captureClaimRetentionOwner } from './knowledgeHealth/claims'
import { purgeDerivedScope } from '../db/vectorIndexes'
import { captureJudgeStudyRetentionOwner, captureJudgeHumanReviewRetentionOwner } from './knowledgeHealth/judgeCalibration'
import { assertOriginalRetentionBinding } from './knowledgeHealth/sourceInput'
import { reconcileRestoredDuplicateGovernance } from './knowledgeHealth/restoreGovernance'
import { reconcileRestoredIssueResolutions } from './knowledgeHealth/restoreIssueResolutions'
import { captureIssueResolutionRetentionProofs } from './knowledgeHealth/issueResolutionRetention'
import {
  captureIndependentMediaReferenceRetentionProof,
  reconcileRestoredIndependentMediaReferences
} from './knowledgeHealth/independentMediaReferences'
import { registeredVaultId } from './vaultIdentity'
import { captureAttributionRetentionOwner } from './knowledgeHealth/attribution'
import { invalidateEvaluationResult } from './knowledgeHealth/evalMatrix'
import { tr } from '../lib/messages'
import { app, dialog } from 'electron'
import { existsSync, readFileSync, writeFileSync, renameSync } from 'fs'
import { mkdir, readdir, rm, rename, stat, link, open, lstat } from 'fs/promises'
import { basename, dirname, join, resolve, relative } from 'path'
import { hostname } from 'os'
import { createHash, randomUUID } from 'crypto'
import Database from 'better-sqlite3'
import { backupsDir, dataDir, getSqlite, closeDatabase, openDatabase } from '../db'
import { profileDb, profileDbPath, closeProfileDb, PROFILE_LEGACY_VERSION } from '../db/profile'
import { defaultDataDir, readBootConfig, writeBootConfig } from '../lib/config'
import { filesIn, fileHash, copySafeFile, withRecordingStore, ensureDiskSpace } from '../lib/safetyFiles'
import { readTar, readTarBytes, writeTar, copyRange, type TarEntry } from '../lib/tar'
import {
  parseBackupManifest,
  validateArchiveEntries,
  fileCategory,
  openBackupKnowledgeDatabase,
  validateBackupKnowledgeDatabase,
  migrationCount
} from '../lib/backupManifest'
import { captureSnapshotDatabases } from '../lib/backupSnapshotDatabases'
import { copyOnlineBackup, runBackupDatabaseWork } from './backupSnapshotWorker'
import { SafetyOperation } from './safetyProgress'
import { recordingsDir, cryptoOperation } from './recordingFiles'
import { vaultName, vaultId as contentVaultId, forkVaultIdentity } from './device'
import { assertKnowledgeConnection } from '../db/knowledgeConnection'
import { flushAll } from './docs'
import { requestRendererFlush, requestRendererSessionEnd } from '../lifecycle'
import { stopJobsAndWait, startJobs } from './jobs'
import { getSettings } from './settings'
import {
  ManifestSchema,
  type BackupManifest,
  type BackupPreview,
  type BackupStatus,
  type ExternalBackup,
  type RestoreSchema
} from '@shared/backup'
import type { BackupInfo } from '@shared/types'
import type { z } from 'zod'

export const backupOperation = new SafetyOperation()
const DAY = 86400000
const snapshots = (): string => join(backupsDir(), 'snapshots')
const metaGet = (key: string): string | null =>
  (getSqlite().prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined)?.value ?? null
const metaSet = (key: string, value: string): void => {
  getSqlite().prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run(key, value)
}
const migrations = (personal = false): number =>
  (
    JSON.parse(
      readFileSync(
        app.isPackaged
          ? join(process.resourcesPath, personal ? 'profile-migrations' : 'migrations', 'meta/_journal.json')
          : join(app.getAppPath(), 'resources', personal ? 'profile-migrations' : 'migrations', 'meta/_journal.json'),
        'utf8'
      )
    ) as { entries: unknown[] }
  ).entries.length
function readManifest(raw: unknown): BackupManifest {
  return parseBackupManifest(raw, migrations(), migrations(true), PROFILE_LEGACY_VERSION)
}
const snapshotName = (): string => `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
let notice: string | null = null,
  restoredVault: BackupStatus['restoredVault'] = null
const owned = (path: string, root: string): boolean => {
  const r = relative(resolve(root), resolve(path))
  return r === '' || (!r.startsWith('..') && !r.startsWith('/'))
}
/** Known backup locations belong to this backup owner; diagnostic writers must not replace them. */
export function protectedBackupDestinations(connection: Database.Database): { directories: string[]; files: string[] } {
  assertKnowledgeConnection(connection)
  const path = getSettings(connection).backup?.external.path
  const row = connection.prepare("SELECT value FROM meta WHERE key='backup.external.files'").get() as { value: string } | undefined
  const listed: unknown = row ? JSON.parse(row.value) : []
  if (!Array.isArray(listed) || !listed.every((item) => typeof item === 'string')) throw new Error('BACKUP_PATHS_INVALID')
  const pending = readBootConfig().pendingBackup
  return { directories: path ? [path] : [], files: [...listed, ...(pending ? [pending] : [])] }
}

function external(): ExternalBackup {
  const stored = getSettings().backup?.external
  return stored ?? { path: null, frequency: 'weekly', keep: 4 }
}
/** 小型持久化日志只含本机已选路径，启动恢复在打开 SQLite 之前执行。 */
const journalFile = (): string => join(app.getPath('userData'), 'backup-restore.json')
interface RestoreJournal {
  target: string
  stage: string
  previous: string | null
  profileStage: string | null
  profileBackup: string | null
  phase: 'extracting' | 'prepared' | 'published'
  vault?: { id: string; name: string; path: string }
}
function registerRestoredVault(j: RestoreJournal): void {
  if (!j.vault) return
  const cfg = readBootConfig()
  if (!(cfg.vaults ?? []).some((v) => v.path === j.target)) writeBootConfig({ ...cfg, vaults: [...(cfg.vaults ?? []), j.vault] })
}
function writeJournal(j: RestoreJournal): void {
  writeFileSync(journalFile() + '.tmp', JSON.stringify(j), { mode: 0o600 })
  renameSync(journalFile() + '.tmp', journalFile())
}
async function retainPrevious(j: RestoreJournal): Promise<void> {
  if (!j.previous || !existsSync(j.previous)) return
  const oldBackups = join(j.previous, 'backups'),
    newBackups = join(j.target, 'backups')
  if (existsSync(oldBackups)) {
    await mkdir(newBackups, { recursive: true })
    for (const name of await readdir(oldBackups)) {
      const from = join(oldBackups, name),
        to = join(newBackups, name)
      if (!existsSync(to)) await rename(from, to)
      else if (name === 'snapshots')
        for (const item of await readdir(from)) if (!existsSync(join(to, item))) await rename(join(from, item), join(to, item))
    }
  }
  await rm(j.previous, { recursive: true, force: true })
}
export async function initializeBackupSafety(): Promise<void> {
  const pendingBackup = readBootConfig().pendingBackup
  if (pendingBackup?.endsWith('.jiwei.partial') && !owned(pendingBackup, dataDir())) {
    await rm(pendingBackup, { force: true })
    writeBootConfig({ ...readBootConfig(), pendingBackup: null })
    notice = tr('上次备份未完成，已清理临时文件。', 'The last backup did not finish; temporary files were cleaned up.')
  }
  if (existsSync(journalFile())) {
    const j = JSON.parse(readFileSync(journalFile(), 'utf8')) as RestoreJournal
    if (j.stage !== j.target + '.restoring' || (j.previous && !j.previous.startsWith(j.target + '.previous-')))
      throw new Error(
        tr('恢复记录无效，请保留数据目录并联系支持', 'The restore record is invalid. Keep the data folder and contact support.')
      )
    const published = !existsSync(j.stage) && existsSync(join(j.target, 'jiwei.db')) && j.phase !== 'extracting'
    if (!published) {
      if (j.previous && existsSync(j.previous) && !existsSync(j.target)) await rename(j.previous, j.target)
      await rm(j.stage, { recursive: true, force: true })
      if (j.profileStage) await rm(j.profileStage, { force: true })
      notice = tr(
        '上次恢复未完成，已清理。原知识库与个人档案已保留。',
        'The last restore did not finish and was cleaned up. Your original vault and profile were kept.'
      )
    } else {
      if (j.profileStage && existsSync(j.profileStage)) {
        await rm(profileDbPath() + '-wal', { force: true })
        await rm(profileDbPath() + '-shm', { force: true })
        await rename(j.profileStage, profileDbPath())
      }
      await retainPrevious(j)
      registerRestoredVault(j)
      restoredVault = j.vault ?? null
      notice = tr('上次恢复已完成，备份和个人档案已安全保存。', 'The last restore finished; backups and profile were saved safely.')
    }
    await rm(journalFile(), { force: true })
  }
  // 只清理应用自己的暂存物，不递归搜索或删除用户文件。
  for (const root of [backupsDir(), snapshots()]) {
    for (const name of await readdir(root).catch(() => []))
      if (name.endsWith('.partial')) {
        await rm(join(root, name), { recursive: true, force: true })
        notice ??= tr('上次备份未完成，已清理临时文件。', 'The last backup did not finish; temporary files were cleaned up.')
      }
  }
  const ext = readBootConfig().dataDir
  if (ext && existsSync(ext + '.restoring')) {
    await rm(ext + '.restoring', { recursive: true, force: true })
    notice = tr('上次恢复未完成，已清理', 'The last restore did not finish and was cleaned up')
  }
}
export async function listSnapshots(): Promise<BackupInfo[]> {
  const result: BackupInfo[] = []
  for (const name of await readdir(snapshots()).catch(() => [])) {
    if (name.endsWith('.partial')) continue
    try {
      const m = readManifest(JSON.parse(readFileSync(join(snapshots(), name, 'manifest.json'), 'utf8')))
      result.push({ name: `snapshots/${name}`, createdAt: m.createdAt, size: m.totalSize, kind: m.kind, format: 'snapshot' })
    } catch {
      /* 不把损坏或未发布的快照当成完整备份。 */
    }
  }
  return result.sort((a, b) => b.createdAt - a.createdAt)
}
async function makeSnapshot(
  kind: BackupManifest['kind'],
  includeProfile: boolean,
  signal: AbortSignal,
  stagingOnly = false
): Promise<{ path: string; manifest: BackupManifest; retentionProof: RestoreRetentionProof }> {
  contentVaultId() // Establish native content origin before snapshot, independent of registered authorization ID.
  const connection = getSqlite(),
    opened = { connection, vaultId: registeredVaultId(connection) },
    issueProof = captureIssueResolutionRetentionProofs(opened),
    mediaProof = await captureIndependentMediaReferenceRetentionProof(opened),
    retentionProof: RestoreRetentionProof = {
      validUntil: issueProof.validUntil,
      assertCurrent: () => {
        issueProof.assertCurrent()
        mediaProof.assertCurrent()
      }
    }
  const name = snapshotName(),
    target = join(snapshots(), name),
    stage = target + '.partial'
  await mkdir(stage, { recursive: true, mode: 0o700 })
  try {
    await withRecordingStore(async () => {
      signal.throwIfAborted()
      flushAll()
      await copyOnlineBackup(connection, join(stage, 'jiwei.db'), 'knowledge', { signal, pages: 200 })
      if (includeProfile) {
        await mkdir(join(stage, 'profile'))
        await copyOnlineBackup(profileDb(), join(stage, 'profile/memory.db'), 'profile', { signal, pages: 200 })
      }
      const assets = await filesIn(join(dataDir(), 'assets')),
        recordings = (await filesIn(recordingsDir())).filter((f) => /(?:manifest\.json|\.webm(?:\.enc)?)$/.test(f.path))
      const copiedAssetsBytes = assets.filter((f) => f.path.toLowerCase().endsWith('.wav')).reduce((n, f) => n + f.size, 0)
      await ensureDiskSpace(stage, copiedAssetsBytes + recordings.reduce((n, f) => n + f.size, 0) + 16 * 1024 * 1024)
      const total = assets.reduce((n, f) => n + f.size, 0) + recordings.reduce((n, f) => n + f.size, 0)
      let done = 0
      backupOperation.progress(0, total)
      backupOperation.value.message = tr('正在保存数据库、素材和录音', 'Saving database, files and recordings')
      for (const [root, files] of [
        ['assets', assets],
        ['recordings', recordings]
      ] as const)
        for (const f of files) {
          signal.throwIfAborted()
          const from = join(dataDir(), root, f.path),
            to = join(stage, root, f.path)
          await mkdir(dirname(to), { recursive: true, mode: 0o700 })
          // Any WAV can gain its first human reference while backup awaits I/O.
          // Hard-linking changes the live inode's ctime even if publication fails.
          if (root === 'assets' && !from.toLowerCase().endsWith('.wav')) {
            try {
              await link(from, to)
            } catch (e) {
              if (!['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'EMLINK'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
              await copySafeFile(from, to, signal)
            }
          } else await copySafeFile(from, to, signal)
          backupOperation.progress((done += f.size))
        }
    })
    const databases = await captureSnapshotDatabases(stage, includeProfile)
    await runBackupDatabaseWork({ ...databases, operation: 'prepare' }, signal)
    const files = await filesIn(stage),
      total = files.reduce((n, f) => n + f.size, 0)
    let done = 0
    backupOperation.progress(0, total)
    backupOperation.value.message = tr('正在校验完整备份', 'Verifying the full backup')
    const hashes: BackupManifest['files'] = []
    for (const f of files)
      hashes.push({ ...f, sha256: await fileHash(join(stage, f.path), signal, (n) => backupOperation.progress((done += n))) })
    const facts = await runBackupDatabaseWork({ ...databases, operation: 'inspect' }, signal)
    if (!facts) throw new Error('BACKUP_DATABASE_STATS_MISSING')
    const manifest = ManifestSchema.parse({
      ...facts,
      format: 1,
      appVersion: app.getVersion(),
      createdAt: Date.now(),
      device: hostname(),
      vault: vaultName() ?? tr('我的知识库', 'My vault'),
      kind,
      totalSize: total,
      includeProfile,
      encryptedRecordings: hashes.some((f) => f.path.startsWith('recordings/') && f.path.endsWith('.enc')),
      files: hashes
    })
    await writeFileDurable(join(stage, 'manifest.json'), JSON.stringify(manifest))
    signal.throwIfAborted()
    retentionProof.assertCurrent()
    if (retentionProof.validUntil !== null && Date.now() >= retentionProof.validUntil) throw new Error('BACKUP_RETENTION_CHANGED')
    if (!stagingOnly) {
      renameSync(stage, target)
      return { path: target, manifest, retentionProof }
    }
    return { path: stage, manifest, retentionProof }
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}
async function writeFileDurable(file: string, text: string): Promise<void> {
  const handle = await open(file, 'wx', 0o600)
  try {
    await handle.writeFile(text)
    await handle.sync()
  } finally {
    await handle.close()
  }
}
export async function fullBackupNow(includeProfile = true): Promise<BackupInfo> {
  return backupOperation.run(
    tr('完整备份', 'Full backup'),
    async (signal) => {
      const { path, manifest } = await makeSnapshot('manual', includeProfile, signal)
      return {
        name: relative(backupsDir(), path),
        size: manifest.totalSize,
        createdAt: manifest.createdAt,
        kind: 'manual',
        format: 'snapshot'
      }
    },
    tr('完整备份已保存。可以导出文件，或从列表恢复。', 'Full backup saved. You can export it as a file or restore it from the list.')
  )
}
export async function automaticSnapshot(): Promise<void> {
  if (backupOperation.running) return
  const last = (await listSnapshots()).find((b) => b.kind === 'auto')
  if (!last || Date.now() - last.createdAt >= DAY)
    await backupOperation.run(
      tr('自动完整备份', 'Automatic full backup'),
      (signal) => makeSnapshot('auto', true, signal),
      tr('每日完整备份已保存', 'Daily full backup saved')
    )
  const all = (await listSnapshots()).filter((b) => b.kind === 'auto'),
    keep = new Set<string>()
  for (const [span, count] of [
    [DAY, 7],
    [7 * DAY, 4],
    [30 * DAY, 12]
  ]) {
    const buckets = new Set<number>()
    for (const item of all) {
      const b = Math.floor((Date.now() - item.createdAt) / span)
      if (b < count && !buckets.has(b)) {
        buckets.add(b)
        keep.add(item.name)
      }
    }
  }
  for (const item of all) if (!keep.has(item.name)) await rm(join(backupsDir(), item.name), { recursive: true, force: true })
  await externalBackupIfDue()
}
export function archiveName(): string {
  return `${tr('积微备份', 'Jiwei-backup')}-${(vaultName() ?? tr('我的知识库', 'My vault')).replace(/[^\p{L}\p{N}-]/gu, '-').slice(0, 80) || tr('知识库', 'vault')}-${new Date().toISOString().slice(0, 10)}.jiwei`
}
async function exportTo(path: string, includeProfile: boolean, signal: AbortSignal): Promise<void> {
  if (!path.endsWith('.jiwei')) throw new Error(tr('请保存为 .jiwei 备份文件', 'Save as a .jiwei backup file'))
  if (owned(path, dataDir())) throw new Error(tr('请把归档保存到知识库以外的位置', 'Save the archive outside the vault folder'))
  const partial = path + '.partial'
  let snapshot: string | null = null
  if (existsSync(partial))
    throw new Error(tr('这个位置有未完成的备份，请选择其他文件名', 'An unfinished backup exists here. Choose another file name.'))
  writeBootConfig({ ...readBootConfig(), pendingBackup: partial })
  try {
    const result = await makeSnapshot('manual', includeProfile, signal)
    snapshot = result.path
    await ensureDiskSpace(dirname(path), result.manifest.totalSize + result.manifest.files.length * 1024 + 16 * 1024 * 1024)
    let done = 0
    backupOperation.progress(0, result.manifest.totalSize)
    backupOperation.value.message = tr('正在写入备份文件', 'Writing backup file')
    await writeTar(
      partial,
      [
        { path: 'manifest.json', bytes: Buffer.from(JSON.stringify(result.manifest)) },
        ...result.manifest.files.map((f) => ({ path: f.path, file: join(snapshot!, f.path) }))
      ],
      signal,
      (n) => backupOperation.progress((done += n))
    )
    const inspected = await inspectArchive(partial, signal)
    await verifySource({ path: partial, ...inspected }, signal)
    signal.throwIfAborted()
    result.retentionProof.assertCurrent()
    if (result.retentionProof.validUntil !== null && Date.now() >= result.retentionProof.validUntil)
      throw new Error('BACKUP_RETENTION_CHANGED')
    renameSync(partial, path)
  } finally {
    await rm(partial, { force: true })
    if (snapshot) await rm(snapshot, { recursive: true, force: true })
    writeBootConfig({ ...readBootConfig(), pendingBackup: null })
  }
}
export async function exportBackup(includeProfile = true): Promise<string | null> {
  const res = await dialog.showSaveDialog({
    title: tr('导出完整备份', 'Export full backup'),
    defaultPath: join(app.getPath('documents'), archiveName()),
    filters: [{ name: tr('积微备份', 'Jiwei backup'), extensions: ['jiwei'] }]
  })
  if (res.canceled || !res.filePath) return null
  await backupOperation.run(
    tr('导出备份', 'Export backup'),
    (signal) => exportTo(res.filePath!, includeProfile, signal),
    tr(
      '备份文件已导出。换电脑时，打开积微并选择“从备份恢复”。',
      'Backup exported. On a new computer, open Jiwei and choose “Restore from backup”.'
    )
  )
  return res.filePath
}
export async function pickExternalBackup(): Promise<string | null> {
  const res = await dialog.showOpenDialog({
    title: tr('选择外部备份位置', 'Choose external backup location'),
    properties: ['openDirectory', 'createDirectory']
  })
  const path = res.canceled ? null : res.filePaths[0]
  if (path && owned(path, dataDir()))
    throw new Error(tr('外部备份位置需要在知识库目录以外', 'The external backup location must be outside the vault folder'))
  return path ?? null
}
export async function externalBackupIfDue(): Promise<void> {
  const e = external(),
    last = Number(metaGet('backup.external.last') ?? 0)
  if (!e.path || backupOperation.running || Date.now() - last < (e.frequency === 'daily' ? DAY : 7 * DAY)) return
  if (!(await stat(e.path).catch(() => null))?.isDirectory()) {
    metaSet('backup.external.unavailable', '1')
    return
  }
  const path = join(e.path, archiveName().replace('.jiwei', `-${Date.now()}.jiwei`))
  try {
    await backupOperation.run(
      tr('外部备份', 'External backup'),
      (signal) => exportTo(path, true, signal),
      tr('外部备份已保存', 'External backup saved')
    )
    // 只保留本库通过日志登记的导出，不删除同位置其他知识库或用户文件。
    const previous = JSON.parse(metaGet('backup.external.files') ?? '[]') as string[],
      files = [path, ...previous]
    metaSet('backup.external.files', JSON.stringify(files.slice(0, e.keep)))
    metaSet('backup.external.last', String(Date.now()))
    metaSet('backup.external.unavailable', '0')
    for (const old of files.slice(e.keep))
      if (
        dirname(old) === resolve(e.path) &&
        (basename(old).startsWith('积微备份-') || basename(old).startsWith('Jiwei-backup-')) &&
        old.endsWith('.jiwei')
      )
        await rm(old, { force: true })
  } catch {
    metaSet('backup.external.unavailable', '1')
  }
}
export async function backupStatus(): Promise<BackupStatus> {
  const local = (await listSnapshots())[0],
    e = external(),
    last = Number(metaGet('backup.external.last') ?? 0)
  return {
    progress: backupOperation.value,
    localAt: local?.createdAt ?? null,
    externalAt: last || null,
    externalUnavailable:
      !!e.path && (metaGet('backup.external.unavailable') === '1' || !(await stat(e.path).catch(() => null))?.isDirectory()),
    external: e,
    bytes: await allocatedBackupBytes(),
    notice,
    restoredVault
  }
}
async function allocatedBackupBytes(): Promise<number> {
  let bytes = 0
  const seen = new Set<string>()
  for (const file of await filesIn(backupsDir(), '', true)) {
    const info = await stat(join(backupsDir(), file.path)).catch(() => null)
    if (!info) continue
    const identity = `${info.dev}:${info.ino}`
    if (!seen.has(identity)) {
      seen.add(identity)
      bytes += info.blocks ? info.blocks * 512 : info.size
    }
  }
  return bytes
}
interface BackupSource {
  path: string
  manifest: BackupManifest
  entries?: TarEntry[]
  policy?: RestorePolicy
}
const previews = new Map<string, BackupSource>()
async function inspectArchive(path: string, signal?: AbortSignal): Promise<{ manifest: BackupManifest; entries: TarEntry[] }> {
  const entries = await readTar(path, signal)
  if (entries[0]?.path !== 'manifest.json') throw new Error(tr('备份中找不到清单', 'The backup has no manifest'))
  let raw: unknown
  try {
    raw = JSON.parse((await readTarBytes(path, entries[0], 64 * 1024 * 1024)).toString('utf8'))
  } catch {
    throw new Error(tr('备份清单已损坏', 'The backup manifest is damaged'))
  }
  const manifest = readManifest(raw)
  validateArchiveEntries(entries, manifest)
  return { manifest, entries }
}
export async function previewBackup(name?: string): Promise<BackupPreview | null> {
  let source: BackupSource
  if (name) {
    if (!/^snapshots\/[\w-]+$/.test(name))
      throw new Error(
        tr(
          '旧数据库备份仅含笔记数据。请先导出完整备份，再恢复到新知识库。',
          'Old database backups contain notes only. Export a full backup first, then restore it as a new vault.'
        )
      )
    const path = join(backupsDir(), name)
    if (!(await lstat(path)).isDirectory()) throw new Error(tr('找不到这个备份', 'Backup not found'))
    source = { path, manifest: readManifest(JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8'))) }
  } else {
    const choice = await dialog.showOpenDialog({
      title: tr('从备份恢复', 'Restore from backup'),
      filters: [{ name: tr('积微备份', 'Jiwei backup'), extensions: ['jiwei'] }],
      properties: ['openFile']
    })
    if (choice.canceled || !choice.filePaths[0]) return null
    source = { path: choice.filePaths[0], ...(await inspectArchive(choice.filePaths[0])) }
  }
  const token = randomUUID()
  previews.clear()
  source.policy = captureRestorePolicy()
  previews.set(token, source)
  const personal = profileDb(),
    tables = ['memories', 'concepts', 'people', 'voiceprints', 'vocabulary']
  const empty = tables.every(
    (t) => !personal.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(t) || !personal.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get()
  )
  return { token, manifest: source.manifest, profileEmpty: empty, databaseOnly: false }
}
async function verifySource(source: BackupSource, signal: AbortSignal, destination?: string, includeProfile = true): Promise<void> {
  // 预览与操作间再次读清单和索引，阻止换包和缺失／新增条目。
  if (source.entries) {
    const current = await inspectArchive(source.path, signal)
    if (JSON.stringify(current.manifest) !== JSON.stringify(source.manifest))
      throw new Error(tr('备份在预览后已改变，请重新选择', 'The backup changed after preview. Choose it again.'))
    source.entries = current.entries
  } else {
    const current = await filesIn(source.path),
      actual = new Set(current.map((f) => f.path))
    if (
      actual.size !== source.manifest.files.length + 1 ||
      !actual.has('manifest.json') ||
      source.manifest.files.some((f) => !actual.has(f.path))
    )
      throw new Error(tr('本地备份文件缺失或已改变', 'Local backup files are missing or changed'))
  }
  let done = 0
  backupOperation.progress(0, source.manifest.totalSize)
  backupOperation.value.message = tr('正在逐项校验并恢复', 'Verifying and restoring')
  const archive = source.entries ? await open(source.path, 'r') : null
  try {
    for (const file of source.manifest.files) {
      signal.throwIfAborted()
      const outputPath = destination && (includeProfile || !file.path.startsWith('profile/')) ? join(destination, file.path) : null
      if (outputPath) await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 })
      const output = outputPath ? await open(outputPath, 'wx', 0o600) : null
      const input = archive ?? (await open(join(source.path, file.path), 'r')),
        hash = createHash('sha256')
      try {
        if (!archive && (await input.stat()).size !== file.size)
          throw new Error(tr(`${fileCategory(file.path)}已损坏`, `${fileCategory(file.path)} is damaged`))
        const entry = source.entries?.find((e) => e.path === file.path)
        await copyRange(input, output, entry?.offset ?? 0, file.size, signal, (b) => {
          hash.update(b)
          backupOperation.progress((done += b.length))
        })
        if (hash.digest('hex') !== file.sha256)
          throw new Error(
            tr(
              `${fileCategory(file.path)}校验失败，备份已损坏，当前知识库未改变`,
              `${fileCategory(file.path)} failed verification. The backup is damaged; your current vault was not changed.`
            )
          )
        await output?.sync()
      } finally {
        await output?.close()
        if (!archive) await input.close()
      }
    }
  } finally {
    await archive?.close()
  }
}

/** Historical trace receipts authorize no restored bytes. Reuse their actual
 * live owner first, then the exact staged context and persistence grant. This
 * destructive-only pass runs before publication without registering the stage. */
function reconcileRestoredTraces(staged: Database.Database, policy: RestorePolicy): RestoreRetentionProof[] {
  const rows = staged
    .prepare('SELECT * FROM rag_runs WHERE query_payload_id IS NOT NULL OR trace_payload_id IS NOT NULL ORDER BY created_at,id')
    .all() as RetainedTraceRow[]
  if (!rows.length) return []
  policy.assertCurrent()
  const current = traceRetentionPolicy(policy.connection, policy.vaultId),
    retainRoot = createStagedRetentionPolicy(staged),
    sameOrigin =
      (staged.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string } | undefined)?.value ===
      policy.contentOriginId,
    now = Date.now(),
    proofs: RestoreRetentionProof[] = []
  const liveOwner = (row: RetainedTraceRow): TraceRetention => {
    if (!sameOrigin) throw new Error('TRACE_VAULT_MISMATCH')
    const live = policy.connection.prepare('SELECT * FROM rag_runs WHERE id=?').get(row.id) as RetainedTraceRow | undefined
    if (
      !live ||
      live.availability !== 'available' ||
      !live.query_payload_id ||
      !live.trace_payload_id ||
      live.query_payload_id !== row.query_payload_id ||
      live.trace_payload_id !== row.trace_payload_id ||
      live.original_query_hash !== row.original_query_hash ||
      live.trace_hash !== row.trace_hash ||
      live.retention !== row.retention ||
      live.payload_scope_key !== row.payload_scope_key
    )
      throw new Error('TRACE_OWNER_ENDED')
    return retainedTraceDescriptor(policy.connection, policy.vaultId, live)
  }
  const sameOwnerFact = (sql: string, ...bindings: string[]): boolean => {
    const live = policy.connection.prepare(sql).get(...bindings),
      restored = staged.prepare(sql).get(...bindings)
    return !!live && !!restored && JSON.stringify(live) === JSON.stringify(restored)
  }
  const stageOwner = (retention: TraceRetention): void => {
    if (retention.conversationId) {
      const owner = readKnowledgeContextOwner(staged, retention.conversationId)
      if (!owner || owner.incognito || hasPrivateAttachmentHistory(retention.conversationId, staged)) throw new Error('TRACE_OWNER_ENDED')
    }
    if (retention.schemaVersion === 'knowledge-trace-retention-v1') {
      if (
        !staged
          .prepare("SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND role='assistant'")
          .get(retention.messageId, retention.conversationId)
      )
        throw new Error('TRACE_OWNER_ENDED')
    } else if (retention.schemaVersion === 'knowledge-work-retention-v1') {
      // Compare immutable producer facts, never a copied queue receipt or job
      // payload's free text. The actual live owner has already authorized them.
      if (
        !sameOwnerFact(
          `SELECT c.actor,c.preview_id,c.request_hash FROM knowledge_work_confirmations c
          JOIN jobs j ON j.id=c.job_id AND j.kind='knowledge.reexecute'
          WHERE c.job_id=? AND json_valid(j.payload) AND json_extract(j.payload,'$.actor')=c.actor
          AND json_extract(j.payload,'$.previewId')=c.preview_id AND json_extract(j.payload,'$.vaultId')=?`,
          retention.jobId,
          retention.vaultId
        ) ||
        (retention.parentRunId &&
          !staged
            .prepare(
              "SELECT 1 FROM rag_runs WHERE id=? AND availability='available' AND query_payload_id IS NOT NULL AND trace_payload_id IS NOT NULL"
            )
            .get(retention.parentRunId))
      )
        throw new Error('TRACE_OWNER_ENDED')
    } else if (
      !sameOwnerFact(
        `SELECT r.eval_plan_id,r.job_id,p.control_hash,e.matrix_cell_id FROM eval_runs r
        JOIN eval_plans p ON p.id=r.eval_plan_id JOIN eval_execution_attempts e ON e.run_id=r.id
        JOIN eval_expected_matrix m ON m.id=e.matrix_cell_id AND m.plan_id=p.id
        WHERE r.id=? AND r.eval_plan_id=? AND r.job_id=? AND e.id=? AND m.id=?`,
        retention.evalRunId,
        retention.evalPlanId,
        retention.jobId,
        retention.executionAttemptId,
        retention.matrixCellId
      )
    )
      throw new Error('TRACE_OWNER_ENDED')
  }
  staged.transaction(() => {
    for (const row of rows) {
      // Unknown descriptors can only erase their own exact validated scope.
      // A corrupt claimed owner aborts restore instead of broadening deletion.
      const [kind, id, lifecycle] = parsePayloadScopeKey(row.payload_scope_key ?? '')
      if (kind !== 'run' || id !== row.id) throw new Error('RESTORE_TRACE_SCOPE_INVALID')
      let state: 'expired' | 'restricted' | null = 'restricted'
      try {
        const retention = liveOwner(row)
        stageOwner(retention)
        if (
          row.availability !== 'available' ||
          !retention.roots.every(
            ({ rootRef, grant }) =>
              (rootRef.entityType === 'source' || rootRef.entityType === 'note') &&
              retainRoot(
                {
                  rootType: rootRef.entityType,
                  rootId: rootRef.entityId,
                  lifecycle: JSON.stringify([grant.class, grant.grantRef, grant.expiresAt])
                },
                retention.conversationId
              )
          )
        )
          throw new Error('TRACE_ROOT_RESTRICTED')
        state = !current.enabled || (!tracePinned(policy.connection, row.id) && traceExpired(retention, current, now)) ? 'expired' : null
        if (!state) {
          const proof: RestoreRetentionProof = {
            validUntil: null,
            assertCurrent: () => {
              const fresh = liveOwner(row),
                active = traceRetentionPolicy(policy.connection, policy.vaultId),
                pinned = tracePinned(policy.connection, row.id)
              if (!active.enabled || (!pinned && traceExpired(fresh, active))) throw new Error('TRACE_OWNER_ENDED')
              const deadlines = fresh.roots.flatMap(({ grant }) => (grant.expiresAt === null ? [] : [grant.expiresAt]))
              if (!pinned) deadlines.push(Math.min(fresh.expiresAt, fresh.createdAt + active.maxAgeDays * DAY))
              proof.validUntil = deadlines.length ? Math.min(...deadlines) : null
            }
          }
          proofs.push(proof)
        }
      } catch {
        // Failed authority or an unknown descriptor never preserves query/body
        // bytes. Existing erasure owns pins, tombstones and dependent FK cleanup.
      }
      if (state) purgeTrace(staged, row, { lifecycle }, state, now)
    }
  })()
  return proofs
}

/** Claim/conflict text has an independent owner. Trace erasure invalidates its
 * dependencies but cannot itself erase this artifact's separate scope. */
function reconcileRestoredClaims(staged: Database.Database, policy: RestorePolicy): RestoreRetentionProof[] {
  const rows = staged
    .prepare(
      'SELECT id,claim_id,actor,payload_scope_key FROM semantic_review_bindings WHERE binding_payload_id IS NOT NULL ORDER BY claim_id IS NULL,id'
    )
    .all() as { id: string; claim_id: string | null; actor: string; payload_scope_key: string }[]
  if (!rows.length) return []
  policy.assertCurrent()
  const live = { connection: policy.connection, vaultId: policy.vaultId },
    bindingSql = 'SELECT actor,message_id,payload_scope_key,binding_payload_id,availability FROM semantic_review_bindings WHERE id=?',
    proofs: RestoreRetentionProof[] = []
  staged.transaction(() => {
    for (const row of rows) {
      const subject = { kind: row.claim_id ? ('claim' as const) : ('conflict' as const), id: row.id },
        [kind, id, lifecycle] = parsePayloadScopeKey(row.payload_scope_key),
        ownerId = row.claim_id ? (`claim_review:${row.id}` as const) : (`conflict_group:${row.id}` as const)
      if (kind !== 'artifact' || id !== ownerId || lifecycle !== (row.claim_id ? 'claim-review-v1' : 'conflict-review-v1'))
        throw new Error('RESTORE_CLAIM_SCOPE_INVALID')
      try {
        const parents = captureClaimRetentionOwner(live, row.actor, subject)
        for (const parent of parents.subjects) {
          const current = policy.connection.prepare(bindingSql).get(parent.id),
            restored = staged.prepare(bindingSql).get(parent.id) as { availability: string; binding_payload_id: string | null } | undefined
          if (
            !current ||
            !restored ||
            restored.availability !== 'available' ||
            !restored.binding_payload_id ||
            JSON.stringify(current) !== JSON.stringify(restored)
          )
            throw new Error('CLAIM_REVIEW_UNAVAILABLE')
        }
        for (const parent of parents.messages)
          if (
            !staged
              .prepare(
                `SELECT 1 FROM messages m JOIN rag_runs r ON r.id=? AND r.message_id=m.id
            WHERE m.id=? AND m.role='assistant' AND m.status='done' AND rag_sha256(m.content)=?
            AND json_valid(m.context) AND json_extract(m.context,'$.knowledgeTrace.runId')=r.id
            AND r.availability='available' AND r.query_payload_id IS NOT NULL AND r.trace_payload_id IS NOT NULL`
              )
              .get(parent.traceId, parent.messageId, parent.answerHash)
          )
            throw new Error('CLAIM_TRACE_UNAVAILABLE')
        for (const evidenceId of parents.evidenceIds)
          if (
            !staged
              .prepare("SELECT 1 FROM evidence_snapshots WHERE id=? AND availability='available' AND body_payload_id IS NOT NULL")
              .get(evidenceId)
          )
            throw new Error('CLAIM_EVIDENCE_UNAVAILABLE')
        proofs.push({ assertCurrent: parents.assertCurrent, validUntil: null })
      } catch (error) {
        if (error instanceof Error && error.message === 'RESOURCE_LIMIT') throw error
        purgeDerivedScope(staged, { ownerType: 'artifact', ownerId, lifecycle })
      }
    }
  })()
  return proofs
}

/** Study attestations have a dataset-specific lifetime independent of traces.
 * In particular a copied file has a new physical identity: preserving its old
 * immutable binding is not permission to retain a now-stale study body. */
async function reconcileRestoredJudgeStudies(staged: Database.Database, policy: RestorePolicy): Promise<RestoreRetentionProof[]> {
  const rows = staged.prepare('SELECT * FROM eval_judge_studies WHERE attestation_payload_id IS NOT NULL ORDER BY id').all() as {
    id: string
    dataset_version_id: string
    dataset_hash: string
    payload_scope_key: string
  }[]
  if (!rows.length) return []
  policy.assertCurrent()
  const retainRoot = createStagedRetentionPolicy(staged),
    sameOrigin =
      (staged.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string } | undefined)?.value ===
      policy.contentOriginId,
    proofs: RestoreRetentionProof[] = []
  for (const row of rows) {
    const [kind, id, lifecycle] = parsePayloadScopeKey(row.payload_scope_key)
    if (kind !== 'dataset_version' || id !== row.dataset_version_id || lifecycle !== 'evaluation-judge-study-v1:' + row.id)
      throw new Error('RESTORE_JUDGE_STUDY_SCOPE_INVALID')
    let retained = false
    try {
      if (!sameOrigin) throw new Error('JUDGE_STUDY_RESTRICTED')
      const owner = await captureJudgeStudyRetentionOwner({ connection: policy.connection, vaultId: policy.vaultId }, row.id)
      policy.assertCurrent()
      if (owner.rowHash !== payloadHash(JSON.stringify(row)) || !owner.roots.every((root) => retainRoot(root, null)))
        throw new Error('JUDGE_STUDY_RESTRICTED')
      const version = staged
        .prepare(
          `SELECT v.collection_hash,v.state,d.deleted_at FROM eval_dataset_versions v
        JOIN eval_datasets d ON d.id=v.dataset_id WHERE v.id=?`
        )
        .get(row.dataset_version_id) as { collection_hash: string; state: string; deleted_at: number | null } | undefined
      if (!version || version.deleted_at !== null || version.state !== 'frozen' || version.collection_hash !== row.dataset_hash)
        throw new Error('JUDGE_STUDY_UNAVAILABLE')
      for (const binding of owner.bindings) assertOriginalRetentionBinding({ connection: staged, vaultId: policy.vaultId }, binding)
      retained = true
      proofs.push({ assertCurrent: owner.assertCurrent, validUntil: null })
    } catch (error) {
      if (error instanceof Error && ['RESOURCE_LIMIT', 'JUDGE_STUDY_RESOURCE_LIMIT', 'RESTORE_POLICY_CHANGED'].includes(error.message))
        throw error
    }
    if (!retained)
      staged.transaction(() => {
        purgeDerivedScope(staged, { ownerType: 'dataset_version', ownerId: id, lifecycle })
        staged.prepare("UPDATE eval_judge_studies SET availability='restricted' WHERE id=?").run(row.id)
      })()
  }
  policy.assertCurrent()
  return proofs
}

/** Independent human bases have their own exact scope. Losing the study,
 * canonical answer or original authority removes only the basis body, leaving
 * review identities and frozen machine observations intact. */
async function reconcileRestoredJudgeHumanReviews(staged: Database.Database, policy: RestorePolicy): Promise<RestoreRetentionProof[]> {
  const rows = staged.prepare('SELECT * FROM eval_judge_human_reviews WHERE basis_payload_id IS NOT NULL ORDER BY id').all() as {
    id: string
    study_id: string
    basis_payload_id: string
    basis_hash: string
    payload_scope_key: string
  }[]
  if (!rows.length) return []
  policy.assertCurrent()
  const live = { connection: policy.connection, vaultId: policy.vaultId },
    retainRoot = createStagedRetentionPolicy(staged),
    sameOrigin =
      (staged.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string } | undefined)?.value ===
      policy.contentOriginId,
    proofs: RestoreRetentionProof[] = []
  const sameRow = (table: string, id: string, columns = '*'): boolean => {
    const sql = `SELECT ${columns} FROM ${table} WHERE id=?`,
      original = policy.connection.prepare(sql).get(id),
      restored = staged.prepare(sql).get(id)
    return !!original && !!restored && JSON.stringify(original) === JSON.stringify(restored)
  }
  for (const row of rows) {
    const [kind, ownerId, lifecycle] = parsePayloadScopeKey(row.payload_scope_key),
      study = staged.prepare('SELECT * FROM eval_judge_studies WHERE id=?').get(row.study_id) as
        { dataset_version_id: string; dataset_hash: string } | undefined
    if (
      !study ||
      kind !== 'dataset_version' ||
      ownerId !== study.dataset_version_id ||
      lifecycle !== 'evaluation-judge-human-review-v1:' + row.id
    )
      throw new Error('RESTORE_JUDGE_REVIEW_SCOPE_INVALID')
    const scope = { ownerType: 'dataset_version' as const, ownerId, lifecycle }
    let retained = false
    try {
      if (!sameOrigin) throw new Error('JUDGE_REVIEW_RESTRICTED')
      const owner = await captureJudgeHumanReviewRetentionOwner(live, row.id),
        bytes = readDerivedPayload(staged, row.basis_payload_id, scope),
        message = staged.prepare('SELECT * FROM messages WHERE id=?').get(owner.messageId) as
          { role: string; status: string; conversation_id: string; content: string; context: string | null } | undefined,
        context = readKnowledgeContextOwner(staged, owner.conversationId),
        version = staged
          .prepare(
            `SELECT v.collection_hash,v.state,d.deleted_at FROM eval_dataset_versions v
        JOIN eval_datasets d ON d.id=v.dataset_id WHERE v.id=?`
          )
          .get(owner.datasetVersionId) as { collection_hash: string; state: string; deleted_at: number | null } | undefined
      policy.assertCurrent()
      if (
        owner.rowHash !== payloadHash(JSON.stringify(row)) ||
        owner.studyHash !== payloadHash(JSON.stringify(study)) ||
        !bytes ||
        payloadHash(bytes) !== row.basis_hash ||
        !version ||
        version.deleted_at !== null ||
        version.state !== 'frozen' ||
        version.collection_hash !== owner.datasetHash ||
        !sameRow('eval_plans', owner.planId) ||
        !sameRow('eval_runs', owner.runId, 'id,eval_plan_id,job_id') ||
        !sameRow('eval_execution_attempts', owner.executionAttemptId) ||
        !sameRow('eval_expected_matrix', owner.matrixCellId) ||
        !sameRow('eval_cases', owner.caseId) ||
        !message ||
        message.role !== 'assistant' ||
        message.status !== 'done' ||
        message.conversation_id !== owner.conversationId ||
        payloadHash(message.content) !== owner.answerHash ||
        payloadHash(message.context ?? '') !== owner.contextHash ||
        !context ||
        context.incognito ||
        hasPrivateAttachmentHistory(owner.conversationId, staged) ||
        !owner.traceRefs.every(
          (id) =>
            sameRow('rag_runs', id, 'id,query_payload_id,trace_payload_id,original_query_hash,trace_hash,retention,payload_scope_key') &&
            !!staged
              .prepare(
                "SELECT 1 FROM rag_runs WHERE id=? AND availability='available' AND query_payload_id IS NOT NULL AND trace_payload_id IS NOT NULL"
              )
              .get(id)
        ) ||
        !owner.roots.every((root) => retainRoot(root, null))
      )
        throw new Error('JUDGE_REVIEW_RESTRICTED')
      for (const binding of owner.bindings) assertOriginalRetentionBinding({ connection: staged, vaultId: policy.vaultId }, binding)
      owner.assertCurrent()
      proofs.push({ assertCurrent: owner.assertCurrent, validUntil: owner.validUntil })
      retained = true
    } catch (error) {
      if (error instanceof Error && ['RESOURCE_LIMIT', 'JUDGE_STUDY_RESOURCE_LIMIT', 'RESTORE_POLICY_CHANGED'].includes(error.message))
        throw error
    }
    if (!retained)
      staged.transaction(() => {
        purgeDerivedScope(staged, scope)
        staged.prepare("UPDATE eval_judge_human_reviews SET availability='restricted' WHERE id=?").run(row.id)
      })()
  }
  policy.assertCurrent()
  return proofs
}

/** Scorer raw bodies and independent human attribution notes are not rag_runs.
 * Their existing Main owners must prove them independently before stage bytes
 * survive. Erasure appends the existing invalidation observation, never edits a
 * frozen plan, case grid or original result. */
function reconcileRestoredEvaluationBodies(staged: Database.Database, policy: RestorePolicy): RestoreRetentionProof[] {
  policy.assertCurrent()
  const scores = staged
      .prepare('SELECT * FROM eval_scoring_attempts WHERE raw_judgment_payload_id IS NOT NULL ORDER BY created_at,id')
      .all() as { id: string; payload_scope_key: string; raw_judgment_payload_id: string }[],
    reviews = staged.prepare('SELECT * FROM eval_attribution_reviews WHERE note_payload_id IS NOT NULL ORDER BY created_at,id').all() as {
      id: string
      payload_scope_key: string
    }[]
  if (!scores.length && !reviews.length) return []
  const live = { connection: policy.connection, vaultId: policy.vaultId },
    retainRoot = createStagedRetentionPolicy(staged),
    current = traceRetentionPolicy(policy.connection, policy.vaultId),
    now = Date.now(),
    sameOrigin =
      (staged.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string } | undefined)?.value ===
      policy.contentOriginId,
    retained: {
      row: (typeof scores)[number]
      bytes: number
      proof: RestoreRetentionProof
      keep: boolean
    }[] = [],
    proofs: RestoreRetentionProof[] = []
  const sameRow = (table: string, id: string, columns = '*'): boolean => {
    const sql = `SELECT ${columns} FROM ${table} WHERE id=?`,
      original = policy.connection.prepare(sql).get(id),
      restored = staged.prepare(sql).get(id)
    return !!original && !!restored && JSON.stringify(original) === JSON.stringify(restored)
  }
  const exactScope = (id: string, key: string, lifecycle: string) => {
    const [kind, owner, actual] = parsePayloadScopeKey(key)
    if (kind !== 'run' || owner !== id || actual !== lifecycle) throw new Error('RESTORE_EVALUATION_SCOPE_INVALID')
    return { ownerType: 'run' as const, ownerId: id, lifecycle }
  }
  const stageTrace = (id: string) =>
    !!staged
      .prepare(
        "SELECT 1 FROM rag_runs WHERE id=? AND availability='available' AND query_payload_id IS NOT NULL AND trace_payload_id IS NOT NULL"
      )
      .get(id)
  const stageMessage = (id: string, hash: string | null): boolean => {
    const row = staged
        .prepare(
          `SELECT conversation_id FROM messages WHERE id=? AND role='assistant' AND status='done'
      AND rag_sha256(content)=?`
        )
        .get(id, hash) as { conversation_id: string } | undefined,
      owner = row && readKnowledgeContextOwner(staged, row.conversation_id)
    return !!row && !!owner && !owner.incognito && !hasPrivateAttachmentHistory(row.conversation_id, staged)
  }
  const purgeScore = (row: (typeof scores)[number], reason: string) => {
    purgeDerivedScope(staged, exactScope(row.id, row.payload_scope_key, 'evaluation-scoring-v1'))
    const results = staged
      .prepare('SELECT id FROM eval_case_results WHERE scoring_attempt_id=? AND attribution_of IS NULL')
      .all(row.id) as { id: string }[]
    for (const result of results) invalidateEvaluationResult(staged, result.id, reason, now)
  }
  staged.transaction(() => {
    for (const row of scores) {
      exactScope(row.id, row.payload_scope_key, 'evaluation-scoring-v1')
      try {
        if (!sameOrigin) throw new Error('SCORING_OWNER_ENDED')
        const owner = captureEvaluationScoringRetentionOwner(policy.connection, policy.vaultId, row.id, now),
          value = owner.retention
        if (
          owner.rowHash !== payloadHash(JSON.stringify(row)) ||
          !sameRow('eval_plans', value.planId, 'id,plan_hash,matrix_hash,control_hash,dataset_version_id,dataset_hash,configurations') ||
          !sameRow('eval_runs', value.ownerRunId, 'id,eval_plan_id,job_id') ||
          !sameRow(
            'eval_execution_attempts',
            value.executionAttemptId,
            'id,run_id,matrix_cell_id,message_id,answer_hash,status,trace_refs'
          ) ||
          !sameRow('eval_expected_matrix', value.matrixCellId) ||
          !sameRow('eval_cases', value.caseId) ||
          (value.messageId !== null && !stageMessage(value.messageId, value.answerHash)) ||
          !value.traceRefs.every(stageTrace)
        )
          throw new Error('SCORING_OWNER_ENDED')
        for (const { rootRef, grant } of value.roots)
          if (
            (rootRef.entityType !== 'source' && rootRef.entityType !== 'note') ||
            rootRef.vaultId !== policy.vaultId ||
            !retainRoot(
              {
                rootType: rootRef.entityType,
                rootId: rootRef.entityId,
                lifecycle: JSON.stringify([grant.class, grant.grantRef, grant.expiresAt])
              },
              null
            )
          )
            throw new Error('SCORING_RESTRICTED')
        for (const original of value.originals) {
          const { assetIdentity, ...proof } = original
          assertOriginalRetentionBinding({ connection: staged, vaultId: policy.vaultId }, { proof, assetIdentity })
        }
        const bytes = staged.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=?').get(row.raw_judgment_payload_id) as {
          n: number
        }
        retained.push({ row, bytes: bytes.n, proof: { assertCurrent: owner.assertCurrent, validUntil: owner.validUntil }, keep: true })
      } catch (error) {
        if (error instanceof Error && error.message === 'RESOURCE_LIMIT') throw error
        purgeScore(
          row,
          error instanceof Error && error.message === 'SCORING_EXPIRED' ? 'SCORING_EXPIRED' : 'SCORING_DEPENDENCY_UNAVAILABLE'
        )
      }
    }
    let count = retained.length,
      bytes = retained.reduce((sum, item) => sum + item.bytes, 0)
    for (const item of retained) {
      if (count <= current.maxRecords && bytes <= current.maxBytes) break
      purgeScore(item.row, 'SCORING_EXPIRED')
      item.keep = false
      count--
      bytes -= item.bytes
    }
    proofs.push(...retained.filter((item) => item.keep).map((item) => item.proof))
    for (const row of reviews) {
      const scope = exactScope(row.id, row.payload_scope_key, 'evaluation-attribution-review-v1')
      try {
        if (!sameOrigin) throw new Error('RESTRICTED')
        const owner = captureAttributionRetentionOwner(live, row.id),
          value = owner.retention
        if (
          owner.rowHash !== payloadHash(JSON.stringify(row)) ||
          !sameRow('eval_plans', value.planId, 'id,plan_hash,matrix_hash,control_hash,dataset_version_id,dataset_hash,configurations') ||
          !sameRow('eval_runs', value.runId, 'id,eval_plan_id,job_id') ||
          !sameRow(
            'eval_execution_attempts',
            value.executionAttemptId,
            'id,run_id,matrix_cell_id,message_id,answer_hash,status,trace_refs'
          ) ||
          !sameRow('eval_expected_matrix', value.matrixCellId) ||
          !sameRow('eval_cases', value.caseId) ||
          (value.messageId !== null && !stageMessage(value.messageId, value.answerHash))
        )
          throw new Error('RESTRICTED')
        for (const { rootRef, grant } of value.roots)
          if (
            (rootRef.entityType !== 'source' && rootRef.entityType !== 'note') ||
            rootRef.vaultId !== policy.vaultId ||
            !retainRoot(
              {
                rootType: rootRef.entityType,
                rootId: rootRef.entityId,
                lifecycle: JSON.stringify([grant.class, grant.grantRef, grant.expiresAt])
              },
              value.conversationId
            )
          )
            throw new Error('RESTRICTED')
        for (const original of value.originals) assertOriginalRetentionBinding({ connection: staged, vaultId: policy.vaultId }, original)
        proofs.push({ assertCurrent: owner.assertCurrent, validUntil: owner.validUntil })
      } catch (error) {
        if (error instanceof Error && error.message === 'RESOURCE_LIMIT') throw error
        purgeDerivedScope(staged, scope)
      }
    }
  })()
  policy.assertCurrent()
  return proofs
}

export async function restoreBackup(input: z.infer<typeof RestoreSchema>): Promise<{ id: string; name: string; path: string } | null> {
  const source = previews.get(input.token)
  if (!source) throw new Error(tr('备份预览已过期，请重新选择', 'The backup preview expired. Choose it again.'))
  if (backupOperation.running || cryptoOperation.running)
    throw new Error(tr('请先完成或暂停备份和录音迁移', 'Finish or pause the backup and recording migration first'))
  if (input.mode === 'replace' && !input.confirmed) throw new Error(tr('替换知识库需要再次确认', 'Replacing the vault needs confirmation'))
  if (getSqlite().prepare("SELECT 1 FROM recordings WHERE status IN ('recording','paused','finalizing') AND deleted_at IS NULL").get())
    throw new Error(tr('请先结束或恢复未完成的录音，再恢复知识库', 'Finish or recover the unfinished recording before restoring'))
  const policy = source.policy
  if (!policy) throw new Error('RESTORE_POLICY_UNAVAILABLE')
  policy.assertCurrent()
  let target = dataDir()
  if (input.mode === 'new') {
    const pick = await dialog.showSaveDialog({
      title: tr('选择新知识库的文件夹', 'Choose a folder for the new vault'),
      defaultPath: join(dirname(defaultDataDir()), `${tr('积微-恢复', 'Jiwei-restored')}-${new Date().toISOString().slice(0, 10)}`),
      buttonLabel: tr('恢复到这个文件夹', 'Restore here')
    })
    if (pick.canceled || !pick.filePath) return null
    target = resolve(pick.filePath)
    if (existsSync(target) || owned(target, dataDir()) || owned(dataDir(), target))
      throw new Error(tr('请选择尚不存在且位于当前知识库之外的文件夹', 'Choose a new folder outside the current vault'))
  }
  const stage = target + '.restoring'
  if (existsSync(stage))
    throw new Error(tr('这个位置存在未完成的恢复，请重新启动积微后再试', 'An unfinished restore exists here. Restart Jiwei and try again.'))
  return backupOperation.run(
    tr('恢复知识库', 'Restore vault'),
    async (signal) => {
      const journal: RestoreJournal = {
        target,
        stage,
        previous: input.mode === 'replace' ? target + '.previous-' + randomUUID() : null,
        profileStage: null,
        profileBackup: null,
        phase: 'extracting',
        vault:
          input.mode === 'new'
            ? { id: randomUUID(), name: tr(`${source.manifest.vault}（恢复）`, `${source.manifest.vault} (restored)`), path: target }
            : undefined
      }
      writeJournal(journal)
      let published = false
      let jobsStopped = false
      let stagedConnection: Database.Database | null = null
      const retentionProofs: RestoreRetentionProof[] = []
      try {
        await ensureDiskSpace(dirname(target), source.manifest.totalSize + 16 * 1024 * 1024)
        await mkdir(stage, { recursive: true, mode: 0o700 })
        await verifySource(source, signal, stage, input.includeProfile)
        const restored = openBackupKnowledgeDatabase(join(stage, 'jiwei.db'))
        stagedConnection = restored
        try {
          if (migrationCount(restored) !== source.manifest.knowledgeVersion || restored.pragma('quick_check', { simple: true }) !== 'ok')
            throw new Error(tr('知识库数据库版本或完整性校验失败', 'The vault database failed version or integrity checks'))
          migrate(drizzle(restored), {
            migrationsFolder: app.isPackaged ? join(process.resourcesPath, 'migrations') : join(app.getAppPath(), 'resources/migrations')
          })
          backfillLegacyRepresentations(restored)
          try {
            reconcileRestorePolicy(restored, policy, input.mode)
            retentionProofs.push(...(await reconcileRestoredIndependentMediaReferences(restored, policy, input.mode)))
            retentionProofs.push(...reconcileRestoredTraces(restored, policy))
            retentionProofs.push(...reconcileRestoredClaims(restored, policy))
            retentionProofs.push(...reconcileRestoredDuplicateGovernance(restored, policy))
            retentionProofs.push(...reconcileRestoredEvaluationBodies(restored, policy))
            retentionProofs.push(...reconcileRestoredIssueResolutions(restored, policy))
            retentionProofs.push(...(await reconcileRestoredJudgeStudies(restored, policy)))
            retentionProofs.push(...(await reconcileRestoredJudgeHumanReviews(restored, policy)))
          } catch (error) {
            if (error instanceof Error && error.message === 'RESTORE_PRIVACY_PROVENANCE_CHANGED')
              throw new Error(
                tr(
                  '当前知识库未改变。备份与当前私有来源的归属记录不同，请先核对来源权限后重新恢复。',
                  'Your current vault was not changed. Backup and current private-source provenance differ. Review source permissions before restoring.'
                ),
                { cause: error }
              )
            throw error
          }
          if (restored.prepare("SELECT 1 FROM sqlite_master WHERE name='translation_cache'").get())
            restored.exec('DELETE FROM translation_cache')
          restored
            .prepare("DELETE FROM meta WHERE key IN ('backup.external.files','backup.external.last','backup.external.unavailable')")
            .run()
          if (!journal.vault) restored.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('vault_id',?)").run(policy.contentOriginId)
          if (journal.vault) {
            const set = restored.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)')
            forkVaultIdentity(restored)
            set.run('vault_name', journal.vault.name)
          }
          validateBackupKnowledgeDatabase(restored)
          restored.pragma('wal_checkpoint(TRUNCATE)')
        } catch (error) {
          restored.close()
          stagedConnection = null
          throw error
        }
        if (input.includeProfile && source.manifest.includeProfile) {
          const db = new Database(join(stage, 'profile/memory.db'), { readonly: true })
          try {
            if (
              migrationCount(db) !== source.manifest.profileVersion ||
              db.pragma('user_version', { simple: true }) !== source.manifest.profileLegacyVersion ||
              db.pragma('quick_check', { simple: true }) !== 'ok'
            )
              throw new Error(tr('个人档案数据库校验失败', 'The profile database failed verification'))
          } finally {
            db.close()
          }
          journal.profileBackup = join(app.getPath('userData'), 'profile', `pre-restore-${Date.now()}.db`)
          await profileDb().backup(journal.profileBackup)
          journal.profileStage = profileDbPath() + '.restoring'
          await copySafeFile(join(stage, 'profile/memory.db'), journal.profileStage, signal)
        }
        if (input.mode === 'replace') {
          backupOperation.value.message = tr('正在保存恢复前的完整备份', 'Saving a full backup before restoring')
          await requestRendererSessionEnd('restart')
          await requestRendererFlush()
          await makeSnapshot('pre-restore', true, signal)
        }
        signal.throwIfAborted()
        journal.phase = 'prepared'
        writeJournal(journal)
        // 发布阶段不可取消，SQLite 关闭后由持久化日志保证重启回退或完成。
        if (input.mode === 'replace' || journal.profileStage) {
          await stopJobsAndWait()
          jobsStopped = true
        }
        if (input.mode === 'replace') flushAll()
        // No asynchronous yield remains between these fresh owner/deadline
        // checks and atomic directory publication. An older ACL fingerprint
        // cannot resurrect bytes erased during renderer flush or backup I/O.
        let earliestDeadline = Infinity
        try {
          for (const proof of retentionProofs) {
            proof.assertCurrent()
            if (proof.validUntil !== null) earliestDeadline = Math.min(earliestDeadline, proof.validUntil)
          }
        } catch (cause) {
          throw new Error('RESTORE_RETENTION_CHANGED', { cause })
        }
        policy.assertCurrent()
        // Staged comparison owners are checked against their real parents at
        // this final barrier, after all asynchronous preparation has finished.
        stagedConnection.close()
        stagedConnection = null
        if (input.mode === 'replace') closeDatabase()
        // Policy hashing and SQLite checkpointing can take time even without
        // yielding. Check the clock at the directory-commit boundary itself.
        if (Date.now() >= earliestDeadline) throw new Error('RESTORE_RETENTION_CHANGED')
        if (input.mode === 'replace') {
          renameSync(target, journal.previous!)
        }
        renameSync(stage, target)
        published = true
        journal.phase = 'published'
        writeJournal(journal)
        if (journal.profileStage) {
          closeProfileDb()
          await rm(profileDbPath() + '-wal', { force: true })
          await rm(profileDbPath() + '-shm', { force: true })
          await rename(journal.profileStage, profileDbPath())
        }
        await retainPrevious(journal)
        registerRestoredVault(journal)
        await rm(journalFile(), { force: true })
        previews.delete(input.token)
        restoredVault = journal.vault ?? { id: randomUUID(), name: source.manifest.vault, path: target }
        if (input.mode === 'replace') {
          app.relaunch()
          app.exit(0)
        }
        return restoredVault
      } catch (error) {
        stagedConnection?.close()
        if (!published) {
          if (journal.previous && existsSync(journal.previous) && !existsSync(target)) await rename(journal.previous, target)
          await rm(stage, { recursive: true, force: true })
          if (journal.profileStage) await rm(journal.profileStage, { force: true })
          await rm(journalFile(), { force: true })
        }
        throw error
      } finally {
        if (jobsStopped && (input.mode === 'new' || !published)) {
          if (input.mode === 'replace') await openDatabase()
          startJobs()
        }
      }
    },
    tr('知识库已恢复。可以立即切换，或稍后在知识库列表中打开。', 'Vault restored. Switch now, or open it later from the vault list.')
  )
}
