import { app } from 'electron'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash, readDerivedPayload } from '../../src/main/db/derivedPayloads'
import type { WorkPreview } from '../../src/shared/knowledgeHealth'
import type { ReexecutionJobResult } from '../../src/main/services/knowledgeHealth/workService'

/** Read-only observation of the actual isolated application's queue and rows.
 * It cannot seed a run, consume a preview, grant access, or start a model. */
export function inspectReexecution(directory: string, messageId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('REEXECUTION_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('REEXECUTION_WRONG_DATABASE')
  const vault = config.vaults.find((item: { path: string }) => realpathSync(item.path) === realpathSync(config.dataDir))
  if (!vault) throw new Error('REEXECUTION_REGISTERED_VAULT_REQUIRED')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    return connection.transaction(() => {
      const changesBefore = connection.prepare('SELECT total_changes() n').get(),
        original = connection.prepare('SELECT * FROM rag_runs WHERE message_id=? ORDER BY created_at,id').all(messageId) as {
          id: string
        }[]
      if (original.length !== 1) throw new Error('REEXECUTION_ACTUAL_CHAT_RUN_REQUIRED')
      const originalRunId = original[0].id,
        originalRows = {
          run: original[0],
          message: connection.prepare('SELECT id,conversation_id,content,citations,status,context FROM messages WHERE id=?').get(messageId),
          stages: connection.prepare('SELECT * FROM rag_stage_events WHERE run_id=? ORDER BY sequence,id').all(originalRunId),
          queryPlans: connection.prepare('SELECT * FROM rag_query_plans WHERE run_id=? ORDER BY id').all(originalRunId),
          contexts: connection.prepare('SELECT * FROM rag_context_plans WHERE run_id=? ORDER BY attempt,step,id').all(originalRunId),
          attempts: connection.prepare('SELECT * FROM model_evidence_attempts WHERE run_id=? ORDER BY attempt,step,id').all(originalRunId),
          payloads: connection
            .prepare(
              "SELECT id,scope_key,content_hash FROM derived_payloads WHERE json_extract(scope_key,'$[0]')='run' AND json_extract(scope_key,'$[1]')=? ORDER BY id"
            )
            .all(originalRunId)
        },
        previews = (
          connection
            .prepare(
              "SELECT id,consumed_at,expires_at,availability,impact_payload_id,content_hash FROM change_previews WHERE action='reexecute' ORDER BY created_at,id"
            )
            .all() as {
            id: string
            consumed_at: number | null
            expires_at: number
            availability: string
            impact_payload_id: string | null
            content_hash: string
          }[]
        ).map((row) => {
          const bytes = row.impact_payload_id
            ? readDerivedPayload(connection, row.impact_payload_id, {
                ownerType: 'artifact',
                ownerId: `change_preview:${row.id}`,
                lifecycle: 'work-preview-v1'
              })
            : null
          if (bytes && payloadHash(bytes) !== row.content_hash) throw new Error('REEXECUTION_PREVIEW_HASH_MISMATCH')
          const frozen = bytes ? (JSON.parse(bytes.toString()) as { version: string; vaultId: string; preview: WorkPreview }) : null
          if (
            frozen &&
            (frozen.version !== 'knowledge-reexecution-v1' || frozen.vaultId !== vault.id || frozen.preview.previewToken !== row.id)
          )
            throw new Error('REEXECUTION_PREVIEW_OWNER_MISMATCH')
          return {
            id: row.id,
            consumedAt: row.consumed_at,
            expiresAt: row.expires_at,
            availability: row.availability,
            payloadAttached: !!bytes,
            preview: frozen?.preview ?? null
          }
        }),
        jobs = (
          connection
            .prepare(
              `SELECT j.id,j.status,j.result,c.preview_id FROM jobs j
              LEFT JOIN knowledge_work_confirmations c ON c.job_id=j.id
              WHERE j.kind='knowledge.reexecute' ORDER BY j.created_at,j.id`
            )
            .all() as { id: string; status: string; result: string | null; preview_id: string | null }[]
        ).map((row) => ({
          id: row.id,
          status: row.status,
          previewId: row.preview_id,
          result: row.result ? (JSON.parse(row.result) as ReexecutionJobResult) : null
        })),
        sources = connection.prepare('SELECT id,title,ai_excluded,space,deleted_at,updated_at FROM sources ORDER BY id').all() as {
          id: string
        }[]
      return {
        vaultId: vault.id as string,
        originalRunId,
        originalRowsHash: payloadHash(JSON.stringify(originalRows)),
        activeHash: payloadHash(JSON.stringify(connection.prepare('SELECT * FROM active_index ORDER BY key').all())),
        sourcesHash: payloadHash(JSON.stringify(sources)),
        sourceIds: sources.map((source) => source.id),
        runCount: (connection.prepare('SELECT count(*) n FROM rag_runs').get() as { n: number }).n,
        // This table stores formal citation associations. A diagnostic work
        // answer has its actual attempts in the retained run, without claiming
        // a message citation ledger. Usage counts both actual generations.
        formalCitationAttemptCount: (connection.prepare('SELECT count(*) n FROM model_evidence_attempts').get() as { n: number }).n,
        usageCount: (connection.prepare('SELECT count(*) n FROM ai_usage').get() as { n: number }).n,
        confirmationCount: (connection.prepare('SELECT count(*) n FROM knowledge_work_confirmations').get() as { n: number }).n,
        previews,
        jobs,
        connectionReadOnly: connection.readonly,
        changesBefore,
        changesAfter: connection.prepare('SELECT total_changes() n').get()
      }
    })()
  } finally {
    connection.close()
  }
}
