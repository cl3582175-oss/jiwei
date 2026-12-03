import { app } from 'electron'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash } from '../../src/main/db/derivedPayloads'
import { newId } from '../../src/main/lib/ids'

function ownedFile(directory: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('ISOLATED_AUDIT_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('ISOLATED_AUDIT_DATABASE_REQUIRED')
  return join(config.dataDir, 'jiwei.db')
}

/** Explicit fixture construction, never a product migration or read observer.
 * Copies the old title/body shape only after an actual successful MCP read. */
export function seedLegacyAudit(directory: string, noteId: string, clientId: string, actualBody: string) {
  const connection = openKnowledgeConnection(ownedFile(directory))
  try {
    return connection.transaction(() => {
      const note = connection.prepare('SELECT title FROM notes WHERE id=?').get(noteId) as { title: string } | undefined,
        client = connection.prepare('SELECT name FROM mcp_clients WHERE id=? AND enabled=1').get(clientId) as { name: string } | undefined,
        observed = connection.prepare("SELECT id FROM agent_audit WHERE tool='resource:note' AND status='ok' LIMIT 1").get()
      if (!note || !client || !observed || !actualBody.trim()) throw new Error('ACTUAL_MCP_AUDIT_INPUT_REQUIRED')
      const id = newId()
      connection
        .prepare(
          "INSERT INTO agent_audit(id,at,caller,tool,level,summary,status,detail,duration_ms) VALUES(?,? ,?,'resource:note','read',?,'ok',?,0)"
        )
        .run(id, Date.now(), 'mcp:' + client.name, 'Read note ' + note.title, actualBody.slice(0, 500))
      const row = connection.prepare('SELECT * FROM agent_audit WHERE id=?').get(id)
      return { kind: 'legacy-audit-fixture-v1', id, changedRows: 1, rawHash: payloadHash(JSON.stringify(row)) }
    })()
  } finally {
    connection.close()
  }
}

/** Attested read-only inspection of raw retained rows, independent of the safe
 * public API projection. This function performs no seed, migration or writes. */
export function inspectAuditRecords(directory: string) {
  const connection = openKnowledgeConnection(ownedFile(directory), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      rows = (
        connection.prepare('SELECT * FROM agent_audit ORDER BY at,id').all() as { id: string; summary: string; detail: string | null }[]
      ).map((row) => ({ ...row, rawHash: payloadHash(JSON.stringify(row)) })),
      detachedPayloads = connection.prepare('SELECT count(*) n FROM safe_audit_payloads WHERE agent_audit_id IS NOT NULL').get()
    return {
      rows,
      detachedPayloads,
      readonly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}
