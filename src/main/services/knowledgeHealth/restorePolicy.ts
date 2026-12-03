import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { getSqlite } from '../../db'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { registeredVaultId } from '../vaultIdentity'
import { vaultId as contentVaultId } from '../device'
import { createKnowledgeAccess, createStagedRetentionPolicy } from './access'
import { parsePayloadScopeKey } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { privateAttachmentsOf, canUseNote } from '../notePrivacy'
import { canReadSource, attachmentOwner } from '../attachmentsAccess'

const vaultIdentity = (db: Database.Database): string | null =>
  (db.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string } | undefined)?.value ?? null
// Existing relational permission owners, not a second ACL or restore grant table.
const policyTables = [
  'access_policy_revision',
  'source_input_epochs',
  'sources',
  'notes',
  'proposals',
  'conversation_attachments',
  'conversations',
  'decisions',
  'chat_projects',
  'project_sources',
  'released_attachments',
  'providers',
  'settings',
  'independent_media_references'
] as const
function fingerprint(db: Database.Database): string {
  const digest = createHash('sha256')
  digest.update(JSON.stringify(vaultIdentity(db)))
  for (const table of policyTables) {
    // Stable row ordering; hashes never leave main or enter audit/log output.
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) digest.update(JSON.stringify(row))
  }
  return digest.digest('hex')
}
export interface RestorePolicy {
  connection: Database.Database
  vaultId: string
  contentOriginId: string
  assertCurrent(): void
}
/** Local Main proof retained only across the restore's asynchronous preparation.
 * It grants no read/export access and is checked again at publication. */
export interface RestoreRetentionProof {
  assertCurrent(): void
  validUntil: number | null
}
export function captureRestorePolicy(): RestorePolicy {
  const connection = getSqlite()
  assertKnowledgeConnection(connection)
  const vaultId = registeredVaultId(connection)
  const access = createKnowledgeAccess(connection, vaultId)
  access.policyStamp()
  const contentOriginId = contentVaultId(connection)
  const captured = fingerprint(connection)
  const assertCurrent = (): void => {
    if (connection !== getSqlite()) throw new Error('RESTORE_POLICY_CHANGED')
    access.policyStamp()
    if (fingerprint(connection) !== captured) throw new Error('RESTORE_POLICY_CHANGED')
  }
  return { connection, vaultId, contentOriginId, assertCurrent }
}

/** Content rollback never rolls permissions back. Call only on the private stage
 * after migration, and check the same captured live policy again at publication. */
export function reconcileRestorePolicy(staged: Database.Database, policy: RestorePolicy, mode: 'new' | 'replace'): void {
  policy.assertCurrent()
  assertKnowledgeConnection(staged)
  const live = policy.connection
  const sameOrigin = vaultIdentity(staged) === policy.contentOriginId
  staged.transaction(() => {
    // A historical release must not undo current private provenance.
    for (const row of staged.prepare('SELECT source_id FROM released_attachments').all() as { source_id: string }[]) {
      if (!sameOrigin || !live.prepare('SELECT 1 FROM released_attachments WHERE source_id=?').get(row.source_id))
        staged.prepare('DELETE FROM released_attachments WHERE source_id=?').run(row.source_id)
    }
    for (const kind of ['sources', 'notes'] as const) {
      for (const row of staged.prepare(`SELECT id FROM ${kind}`).all() as { id: string }[]) {
        const current = sameOrigin
          ? (live.prepare(`SELECT * FROM ${kind} WHERE id=?`).get(row.id) as
              { deleted_at: number | null; ai_excluded: number; user_ai_excluded?: number; space?: string } | undefined)
          : undefined
        if (sameOrigin && (!current || current.deleted_at !== null || current.ai_excluded || current.user_ai_excluded)) {
          const explicitDenial = !current || current.deleted_at !== null || current.user_ai_excluded
          staged
            .prepare(`UPDATE ${kind} SET ai_excluded=1${kind === 'notes' && explicitDenial ? ',user_ai_excluded=1' : ''} WHERE id=?`)
            .run(row.id)
        }
        if (kind === 'sources' && current?.space === 'attachment')
          staged.prepare("UPDATE sources SET space='attachment',ai_excluded=1 WHERE id=?").run(row.id)
        // A rollback that predates private-derived note provenance must not expose it.
        if (kind === 'notes' && sameOrigin && current) {
          const liveOrigins = privateAttachmentsOf(row.id, live)
          if (liveOrigins.length) staged.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(row.id)
        }
      }
    }
    // Keep historical attachment rows (and their private taint), revoke active use.
    for (const row of staged.prepare('SELECT conversation_id,source_id FROM conversation_attachments WHERE removed_at IS NULL').all() as {
      conversation_id: string
      source_id: string
    }[]) {
      const current =
        sameOrigin &&
        live
          .prepare('SELECT 1 FROM conversation_attachments WHERE conversation_id=? AND source_id=? AND removed_at IS NULL')
          .get(row.conversation_id, row.source_id)
      const owner = current ? attachmentOwner(row.conversation_id, live) : null
      if (!current || !owner || owner.incognito || !canReadSource(row.source_id, row.conversation_id, live))
        staged
          .prepare('UPDATE conversation_attachments SET removed_at=? WHERE conversation_id=? AND source_id=?')
          .run(Date.now(), row.conversation_id, row.source_id)
    }
    for (const row of staged.prepare("SELECT project_id,item_type,item_id,origin FROM project_sources WHERE origin<>'library'").all() as {
      project_id: string
      item_type: string
      item_id: string
      origin: string
    }[]) {
      const current =
        sameOrigin &&
        live
          .prepare(
            `SELECT 1 FROM project_sources ps JOIN chat_projects p ON p.id=ps.project_id AND p.deleted_at IS NULL WHERE ps.project_id=? AND ps.item_type=? AND ps.item_id=? AND ps.origin=?`
          )
          .get(row.project_id, row.item_type, row.item_id, row.origin)
      // Removing the live relation does not remove sources, messages or provenance.
      if (!current)
        staged
          .prepare('DELETE FROM project_sources WHERE project_id=? AND item_type=? AND item_id=?')
          .run(row.project_id, row.item_type, row.item_id)
    }
    for (const row of staged.prepare('SELECT id,project_id FROM conversations WHERE project_id IS NOT NULL').all() as {
      id: string
      project_id: string
    }[]) {
      if (
        !sameOrigin ||
        !live
          .prepare('SELECT 1 FROM conversations WHERE id=? AND project_id=? AND deleted_at IS NULL AND incognito=0')
          .get(row.id, row.project_id)
      )
        staged.prepare('UPDATE conversations SET project_id=NULL WHERE id=?').run(row.id)
    }
    for (const row of staged.prepare('SELECT id FROM notes').all() as { id: string }[]) {
      if (privateAttachmentsOf(row.id, staged).length) staged.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(row.id)
    }
    if (sameOrigin) {
      const contexts = [
        null,
        ...(
          staged
            .prepare('SELECT id FROM conversations WHERE deleted_at IS NULL UNION SELECT id FROM decisions WHERE deleted_at IS NULL')
            .all() as { id: string }[]
        ).map((row) => row.id)
      ]
      for (const row of staged.prepare('SELECT id FROM notes').all() as { id: string }[]) {
        if (!live.prepare('SELECT 1 FROM notes WHERE id=? AND deleted_at IS NULL').get(row.id)) continue
        const restoredOrigins = new Set(privateAttachmentsOf(row.id, staged))
        if (
          privateAttachmentsOf(row.id, live).some((id) => !restoredOrigins.has(id)) &&
          contexts.some((context) => canUseNote(row.id, context, staged))
        )
          throw new Error('RESTORE_PRIVACY_PROVENANCE_CHANGED')
      }
    }
    // Reconcile derived retention using the stored lifecycle plus actual live
    // owners. Never remove original source/note bytes or immutable identities.
    const retainPayload = createStagedRetentionPolicy(staged)
    for (const row of staged.prepare('SELECT DISTINCT scope_key FROM derived_payloads').all() as { scope_key: string }[]) {
      const [kind, id, lifecycle] = parsePayloadScopeKey(row.scope_key)
      if (kind !== 'note' && kind !== 'source') continue // unknown run producer contract stays unreadable
      const retained = retainPayload({ rootType: kind, rootId: id, lifecycle })
      if (!retained) purgeDerivedScope(staged, { rootType: kind, rootId: id, lifecycle })
    }
    if (mode === 'replace') {
      staged.exec('DELETE FROM providers')
      const columns = (staged.pragma('table_info(providers)') as { name: string }[]).map((row) => row.name)
      const insert = staged.prepare(`INSERT INTO providers(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`)
      for (const row of live.prepare('SELECT * FROM providers').all() as Record<string, unknown>[])
        insert.run(...columns.map((column) => row[column] ?? null))
      for (const key of ['ai', 'retrieval']) {
        staged.prepare('DELETE FROM settings WHERE key=?').run(key)
        const row = live.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined
        if (row) staged.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(key, row.value)
      }
    } else {
      staged.exec('UPDATE providers SET enabled=0,api_key_enc=NULL')
      // Existing defaults select no cloud model/provider. Immutable embedding
      // identities remain historical, with real unavailable/fallback behavior.
      staged.prepare("DELETE FROM settings WHERE key IN ('ai','retrieval')").run()
    }
    // Diagnostic retention is current user consent, including an explicit off
    // value. Content restore cannot reactivate the archive's older consent.
    const retentionKey = 'knowledgeHealth.traceRetention.v1'
    staged.prepare('DELETE FROM settings WHERE key=?').run(retentionKey)
    const retention = live.prepare('SELECT value FROM settings WHERE key=?').get(retentionKey) as { value: string } | undefined
    if (retention) staged.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(retentionKey, retention.value)
    // Epochs are connection-local monotone counters; the schema permits exactly
    // one step. Fresh attested connections invalidate all captured old receipts.
    staged.prepare('UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1').run()
  })()
}
