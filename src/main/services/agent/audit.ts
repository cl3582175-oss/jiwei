import { and, desc, eq, inArray, lt, or } from 'drizzle-orm'
import { open, unlink } from 'node:fs/promises'
import { renameSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { getDb, getSqlite } from '../../db'
import { agentAudit, meta } from '../../db/schema'
import { newId } from '../../lib/ids'
import { emit } from '../../events'
import type { AuditEntry } from '@shared/agent'
import { auditCallerFilter, publicAudit, storedAudit, type AuditWrite, type StoredAudit } from './auditMetadata'
import { payloadHash } from '../../db/derivedPayloads'

// 审计日志：助手每次调用工具、外部应用每次通过 MCP 访问积微，都记一条。
// 只持久化固定操作元数据；调用方传入的描述、参数、返回正文和原始异常不进入日志。

const KEEP_DAYS = 180
const IDENTITY_KEY = 'agent.audit.identity.v1'
function identityKey(db: ReturnType<typeof getDb>): string | undefined {
  const value = db.select().from(meta).where(eq(meta.key, IDENTITY_KEY)).get()?.value
  if (value !== undefined && !/^[a-f0-9]{64}$/.test(value)) throw new Error('AUDIT_IDENTITY_UNAVAILABLE')
  return value
}
let lastEmit = 0
export function audit(entry: AuditWrite): void {
  const db = getDb()
  db.transaction((tx) => {
    let key = identityKey(tx)
    if (!key) {
      // A private per-vault pseudonymization key, never exported with events.
      // Plain source-derived names are not public dictionary-testable hashes.
      key = randomBytes(32).toString('hex')
      tx.insert(meta).values({ key: IDENTITY_KEY, value: key }).run()
    }
    tx.insert(agentAudit)
      .values(storedAudit(newId(), entry, key))
      .run()
  })
  if (Date.now() - lastEmit > 500) {
    lastEmit = Date.now()
    emit('agent:audit', {})
  }
}

function* auditRows(db: ReturnType<typeof getDb>) {
  let cursor: Pick<StoredAudit, 'at' | 'id'> | null = null
  for (;;) {
    const rows = db
      .select()
      .from(agentAudit)
      .where(cursor ? or(lt(agentAudit.at, cursor.at), and(eq(agentAudit.at, cursor.at), lt(agentAudit.id, cursor.id))) : undefined)
      .orderBy(desc(agentAudit.at), desc(agentAudit.id))
      .limit(200)
      .all()
    yield* rows
    if (rows.length < 200) return
    cursor = rows[rows.length - 1]
  }
}

export function listAudit(q: { caller?: string; limit?: number } = {}): AuditEntry[] {
  const limit = q.limit ?? 200,
    db = getDb(),
    caller = q.caller ? auditCallerFilter(q.caller, identityKey(db)) : null,
    result: AuditEntry[] = []
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100000) throw new Error('INVALID_AUDIT_PAGE')
  // Legacy caller text is never returned, including by filtering. Apply the
  // same projection before pagination so old rows cannot consume a page.
  for (const row of auditRows(db)) {
    const projected = publicAudit(row)
    if (!caller || caller === projected.caller) result.push(projected)
    if (result.length === limit) break
  }
  return result
}

/** 出现过的调用方（用于筛选） */
export function auditCallers(): string[] {
  const callers = new Set<string>()
  for (const row of auditRows(getDb())) callers.add(publicAudit(row).caller)
  return [...callers].sort()
}

/** Prepare before opening the native save dialog. Both its selected rows and
 * actual database owner must still exist unchanged when publishing the file.
 * Old content never enters the serialized export, even before permission changes. */
export function prepareAuditExport() {
  const connection = getSqlite(),
    db = getDb(),
    rows = db.select().from(agentAudit).orderBy(desc(agentAudit.at), desc(agentAudit.id)).limit(100000).all(),
    hashes = new Map(rows.map((row) => [row.id, payloadHash(JSON.stringify(row))])),
    bytes = JSON.stringify(rows.map(publicAudit), null, 2)
  const assertCurrent = () => {
    if (!connection.open || getSqlite() !== connection || getDb() !== db) throw new Error('AUDIT_EXPORT_OWNER_CHANGED')
    const ids = [...hashes.keys()]
    for (let start = 0; start < ids.length; start += 200) {
      const selected = ids.slice(start, start + 200),
        current = db.select().from(agentAudit).where(inArray(agentAudit.id, selected)).all()
      if (current.length !== selected.length || current.some((row) => hashes.get(row.id) !== payloadHash(JSON.stringify(row))))
        throw new Error('AUDIT_EXPORT_CHANGED')
    }
  }
  assertCurrent()
  return {
    async write(file: string): Promise<string> {
      let temporary: string | null = null,
        handle: Awaited<ReturnType<typeof open>> | null = null,
        created = false
      try {
        assertCurrent()
        temporary = join(dirname(file), '.' + basename(file) + '.' + newId() + '.tmp')
        handle = await open(temporary, 'wx', 0o600)
        created = true
        assertCurrent()
        await handle.writeFile(bytes, 'utf8')
        await handle.sync()
        await handle.close()
        handle = null
        assertCurrent()
        // No async boundary between the last ownership check and atomic publish.
        renameSync(temporary, file)
        created = false
        return file
      } catch (error) {
        const code =
          error instanceof Error && ['AUDIT_EXPORT_OWNER_CHANGED', 'AUDIT_EXPORT_CHANGED'].includes(error.message)
            ? error.message
            : 'AUDIT_EXPORT_FAILED'
        // eslint-disable-next-line preserve-caught-error -- Filesystem errors/causes can contain private paths or source data.
        throw new Error(code)
      } finally {
        await handle?.close().catch(() => {})
        if (created && temporary) await unlink(temporary).catch(() => {})
      }
    }
  }
}

export function clearAudit(): void {
  getDb().delete(agentAudit).run()
  emit('agent:audit', {})
}

export function pruneAudit(): void {
  getDb()
    .delete(agentAudit)
    .where(and(lt(agentAudit.at, Date.now() - KEEP_DAYS * 86_400_000)))
    .run()
}
