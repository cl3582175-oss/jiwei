import type Database from 'better-sqlite3'
import { assertKnowledgeConnection } from '../db/knowledgeConnection'
import { hostname, userInfo } from 'os'
import { app } from 'electron'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../db'
import { devices, meta, users } from '../db/schema'
import { newId } from '../lib/ids'
import type { Profile } from '@shared/types'

// 身份：一个知识库里可以有多个用户（协作），每个用户有多台设备。
// 各表的 updated_by 记录设备 ID，通过 devices 表对应到用户。

let cachedDevice: string | null = null
let cachedUser: string | null = null

function metaGet(key: string): string | null {
  return getDb().select().from(meta).where(eq(meta.key, key)).get()?.value ?? null
}

function metaSet(key: string, value: string): void {
  getDb().insert(meta).values({ key, value }).onConflictDoUpdate({ target: meta.key, set: { value } }).run()
}

/** 本机设备 ID：首次启动生成 */
export function deviceId(): string {
  if (cachedDevice) return cachedDevice
  // 本机身份不随知识库复制；恢复到新的 userData 必须拥有独立的钥匙串条目。
  const file = join(app.getPath('userData'), 'device-id')
  try {
    const id = readFileSync(file, 'utf8').trim()
    if (!/^[\w-]{1,128}$/.test(id)) throw new Error('invalid device')
    cachedDevice = id
  } catch {
    cachedDevice = newId()
    writeFileSync(file, cachedDevice, { mode: 0o600 })
  }
  return cachedDevice
}

/** Current identity observation for read-only authority checks. Startup alone
 * may initialize identity; a reader never generates or persists a user. */
export function readCurrentUserId(): string | null {
  return cachedUser ?? metaGet('user_id')
}

/** 本机当前用户 ID */
export function userId(): string {
  if (cachedUser) return cachedUser
  cachedUser = metaGet('user_id') ?? newId()
  metaSet('user_id', cachedUser)
  return cachedUser
}

/** 启动时确保用户与设备记录存在，并更新最后在线时间 */
export function ensureIdentity(): void {
  const db = getDb()
  const now = Date.now()
  const uid = userId()
  const did = deviceId()
  if (!db.select().from(users).where(eq(users.id, uid)).get()) {
    const name = (() => {
      try {
        return userInfo().username || 'Me'
      } catch {
        return 'Me'
      }
    })()
    db.insert(users).values({ id: uid, name, createdAt: now, updatedAt: now, updatedBy: did }).run()
  }
  db.insert(devices)
    .values({ id: did, userId: uid, name: hostname(), platform: process.platform, createdAt: now, lastSeenAt: now })
    .onConflictDoUpdate({ target: devices.id, set: { lastSeenAt: now, name: hostname() } })
    .run()
}

export function getProfile(): Profile {
  const db = getDb()
  const u = db.select().from(users).where(eq(users.id, userId())).get()
  const d = db.select().from(devices).where(eq(devices.id, deviceId())).get()
  return { userId: userId(), name: u?.name ?? '', deviceId: deviceId(), deviceName: d?.name ?? hostname() }
}

export function setProfileName(name: string): Profile {
  getDb().update(users).set({ name: name.trim(), updatedAt: Date.now(), updatedBy: deviceId() }).where(eq(users.id, userId())).run()
  return getProfile()
}

/** 知识库 ID：写在库内，文件夹移动后身份不变 */
export function vaultId(connection: Database.Database = getSqlite()): string {
  assertKnowledgeConnection(connection)
  const existing = (connection.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string } | undefined)?.value
  return existing ?? forkVaultIdentity(connection)
}

/** A restored copy has a new native content origin, distinct from its boot registry ID.
 * Immutable historical evidence identities are deliberately not rewritten. */
export function forkVaultIdentity(connection: Database.Database): string {
  assertKnowledgeConnection(connection)
  const id = newId()
  connection.prepare("INSERT INTO meta(key,value) VALUES('vault_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(id)
  return id
}

export function vaultName(): string | null {
  return metaGet('vault_name')
}

export function setVaultName(name: string): void {
  metaSet('vault_name', name)
}
