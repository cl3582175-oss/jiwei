import { app } from 'electron'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { readAnswerFeedback } from '../../src/main/services/knowledgeHealth/feedback'
import { payloadHash } from '../../src/main/db/derivedPayloads'
import { chatStorage } from '../../src/main/services/ai/chatStorage'

/** Attested observation of real IPC output. It cannot create a message, source,
 * feedback, diagnostic run, or evaluation dataset, and performs no cleanup. */
export function inspectAnswerFeedback(directory: string, messageId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('FEEDBACK_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('FEEDBACK_WRONG_DATABASE')
  const vault = config.vaults.find((item: { path: string }) => realpathSync(item.path) === realpathSync(config.dataDir))
  if (!vault) throw new Error('FEEDBACK_REGISTERED_VAULT_REQUIRED')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      records = readAnswerFeedback(connection, vault.id, messageId),
      rows = connection
        .prepare('SELECT id,message_id,run_id,type,issue_id,availability FROM answer_feedback WHERE message_id=? ORDER BY created_at,id')
        .all(messageId) as {
        id: string
        message_id: string
        run_id: string | null
        type: string
        issue_id: string | null
        availability: string
      }[],
      issues = connection
        .prepare(
          `SELECT i.id,i.root_type,i.root_id,i.detector_origin,i.review_status,i.resolution
        FROM health_issues i JOIN answer_feedback f ON f.issue_id=i.id WHERE f.message_id=? ORDER BY f.created_at,f.id`
        )
        .all(messageId) as {
        id: string
        root_type: string
        root_id: string
        detector_origin: string
        review_status: string
        resolution: string
      }[],
      count = (table: string) => (connection.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n
    return {
      vaultId: vault.id,
      messageHash: (() => {
        const message = connection.prepare("SELECT content,citations,status FROM messages WHERE id=? AND role='assistant'").get(messageId)
        return message ? payloadHash(JSON.stringify(message)) : null
      })(),
      webSnapshots: connection
        .prepare(
          `SELECT e.id,e.body_payload_id,e.auxiliary_payload_id,e.availability
        FROM evidence_snapshots e JOIN citation_entries c ON c.evidence_id=e.id
        WHERE c.scope_type='message' AND c.scope_id=? AND e.root_type='web' ORDER BY e.id`
        )
        .all(messageId) as {
        id: string
        body_payload_id: string | null
        auxiliary_payload_id: string | null
        availability: string
      }[],
      records,
      rows,
      issues,
      feedbackPayloads: (
        connection
          .prepare("SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[1]') LIKE 'answer_feedback:%'")
          .get() as { n: number }
      ).n,
      runCount: count('rag_runs'),
      evaluationDatasets: count('eval_datasets'),
      evaluationCases: connection.prepare('SELECT id,status,availability,expected_atom_refs,must_pass FROM eval_cases ORDER BY id').all(),
      evaluationVersions: connection.prepare('SELECT id,version,state,frozen_at FROM eval_dataset_versions ORDER BY version').all(),
      evaluationDraftPayloads: (
        connection
          .prepare("SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[2]')='feedback-evaluation-draft-v1'")
          .get() as { n: number }
      ).n,
      evaluationAtoms: count('eval_evidence_atoms'),
      evaluationPlans: count('eval_plans'),
      evaluationRuns: count('eval_runs'),
      publications: count('index_publications'),
      settingsHash: payloadHash(JSON.stringify(connection.prepare('SELECT * FROM settings ORDER BY key').all())),
      sourcesHash: payloadHash(
        JSON.stringify(connection.prepare('SELECT id,title,ai_excluded,space,deleted_at,updated_at FROM sources ORDER BY id').all())
      ),
      connectionReadOnly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    chatStorage(connection).close()
    connection.close()
  }
}
