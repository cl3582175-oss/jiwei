import { app } from 'electron'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash } from '../../src/main/db/derivedPayloads'
import { parseTracePayload, MAX_TRACE_RUN_BYTES } from '../../src/main/services/knowledgeHealth/tracePayloadRead'
import { inspectEvaluationStorage } from './knowledgeHealthEvaluationEvidence'
import { inspectSemanticPhysical } from './ragSemanticEvidence'
export { prepareSemanticEmbeddingResources } from './ragSemanticEvidence'

/** Read-only observations of the same retained Q8 vault after it becomes
 * foreign. This helper never initializes identity, model controls or readers. */
export function inspectForeignAnswerStorage(directory: string, sourceVaultId: string, currentVaultId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('Q8_FOREIGN_WRONG_APP')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as {
      dataDir: string
      vaults: { id: string; path: string }[]
    },
    source = config.vaults.filter((vault) => vault.id === sourceVaultId),
    current = config.vaults.filter((vault) => vault.id === currentVaultId)
  if (
    source.length !== 1 ||
    current.length !== 1 ||
    sourceVaultId === currentVaultId ||
    realpathSync(config.dataDir) !== realpathSync(current[0].path) ||
    realpathSync(source[0].path) !== realpathSync(join(directory, 'data')) ||
    realpathSync(current[0].path) === realpathSync(source[0].path)
  )
    throw new Error('Q8_FOREIGN_WRONG_REGISTRY')
  const observe = (path: string) => {
    const connection = openKnowledgeConnection(join(path, 'jiwei.db'), { readonly: true })
    try {
      return connection.transaction(() => {
        const changesBefore = connection.prepare('SELECT total_changes() n').get() as { n: number },
          actor = connection.prepare("SELECT value FROM meta WHERE key='user_id'").get() as { value: string } | undefined,
          required = [
            'eval_plans',
            'eval_expected_matrix',
            'eval_runs',
            'eval_execution_attempts',
            'eval_scoring_attempts',
            'eval_case_results',
            'answer_feedback',
            'health_issues',
            'health_issue_resolution_previews',
            'health_issue_resolution_receipts',
            'jobs',
            'rag_runs',
            'messages',
            'conversations',
            'index_publications',
            'derived_payloads'
          ],
          tables = (connection.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[])
            .map((row) => row.name)
            .filter((name) => name.startsWith('eval_') || required.includes(name))
        if (!actor?.value || required.some((name) => !tables.includes(name))) throw new Error('Q8_FOREIGN_NATIVE_STATE_REQUIRED')
        const rows: Record<string, { count: number; hash: string }> = {}
        for (const table of tables) {
          if (!/^[a-z_]+$/.test(table)) throw new Error('Q8_FOREIGN_UNEXPECTED_TABLE')
          const hash = createHash('sha256')
          let count = 0
          for (const row of connection.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).iterate()) {
            hash.update(JSON.stringify(row)).update('\n')
            count++
          }
          rows[table] = { count, hash: hash.digest('hex') }
        }
        const results = connection
          .prepare(
            'SELECT id,matrix_cell_id,execution_attempt_id,status,case_verdict,effective_score,result_kind FROM eval_case_results ORDER BY completion_sequence'
          )
          .all() as ReturnType<typeof inspectEvaluationStorage>['results']
        const jobs = (
          connection.prepare('SELECT id,kind,status,progress,attempts,error,dedupe_key,payload,result FROM jobs ORDER BY rowid').all() as {
            id: string
            kind: string
            status: string
            progress: number
            attempts: number
            error: string | null
            dedupe_key: string | null
            payload: string
            result: string | null
          }[]
        ).map(({ payload, result, dedupe_key, ...job }) => ({
          ...job,
          key: dedupe_key,
          payloadHash: payloadHash(payload),
          resultHash: result === null ? null : payloadHash(result)
        }))
        const indexStartup = connection
          .prepare(
            `
          SELECT (SELECT count(*) FROM notes) AS notes,
                 (SELECT count(*) FROM sources) AS sources,
                 (SELECT count(*) = 8 FROM processing_recipe_selection WHERE selector IN (
                   'native-projection-v1','text-projection-v1','table-projection-v1','document-projection-v1',
                   'pdf-projection-v1','code-projection-v1','recognition-projection-v1','subtitles-projection-v1'
                 )) AS configured
        `
          )
          .get() as { notes: number; sources: number; configured: number }
        return {
          actorId: actor.value,
          rows,
          results,
          jobs,
          indexStartup: { ...indexStartup, configured: indexStartup.configured === 1 },
          connectionReadOnly: connection.readonly,
          changesBefore,
          changesAfter: connection.prepare('SELECT total_changes() n').get() as { n: number }
        }
      })()
    } finally {
      connection.close()
    }
  }
  return { source: observe(source[0].path), current: observe(current[0].path) }
}

/** Observations only. A second module graph must never act as Main's queue,
 * writer, scorer, permission owner or publication service. */
export function inspectPublicationStorage(directory: string, sourceId: string, messageId?: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('PUBLICATION_NATIVE_WRONG_APP')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')),
    data = realpathSync(join(directory, 'data')),
    vault = config.vaults.find((item: { path: string }) => realpathSync(item.path) === data)
  if (realpathSync(config.dataDir) !== data || !vault) throw new Error('PUBLICATION_NATIVE_WRONG_DATABASE')
  const dbPath = join(data, 'jiwei.db'),
    evaluation = inspectEvaluationStorage(directory, sourceId),
    physical = inspectSemanticPhysical(dbPath, { vaultId: vault.id, entityType: 'source', entityId: sourceId }),
    db = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    return db.transaction(() => {
      const before = db.prepare('SELECT total_changes() n').get(),
        active = db
          .prepare(
            `SELECT a.manifest_id,a.sequence,m.state,m.lexical_binding,m.vector_binding,e.revision_id
             FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id
             JOIN index_manifest_entries e ON e.manifest_id=m.id
             WHERE a.key='retrieval' AND e.root_type='source' AND e.root_id=?`
          )
          .get(sourceId) as {
          manifest_id: string
          sequence: number
          state: string
          lexical_binding: string
          vector_binding: string
          revision_id: string
        },
        textRecipe = db
          .prepare(
            `SELECT r.recipe_id AS retainedId, s.recipe_id AS selectedId,
              json_extract(b.config,'$.embeddingProfileId') AS retainedProfile,
              json_extract(p.config,'$.embeddingProfileId') AS selectedProfile
             FROM representation_revisions r JOIN processing_recipes b ON b.id=r.recipe_id
             JOIN processing_recipe_selection s ON s.selector='text-projection-v1'
             JOIN processing_recipes p ON p.id=s.recipe_id WHERE r.id=?`
          )
          .get(active.revision_id) as {
          retainedId: string
          selectedId: string
          retainedProfile: string | null
          selectedProfile: string | null
        },
        chunks = db
          .prepare(
            `SELECT c.id,c.revision_id,c.content_hash,d.bytes FROM retrieval_chunk_revisions c
             LEFT JOIN derived_payloads d ON d.id=c.body_payload_id
             WHERE c.revision_id=? AND c.enabled=1 ORDER BY c.ordinal,c.id`
          )
          .all(active.revision_id) as { id: string; revision_id: string; content_hash: string; bytes: Buffer | null }[],
        lexical = db
          .prepare(
            `SELECT e.id,e.chunk_revision_id,e.state,f.rowid live_rowid
             FROM manifest_lexical_members m JOIN lexical_index_entries e ON e.id=m.lexical_entry_id
             JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
             LEFT JOIN rag_lexical_fts f ON f.rowid=e.fts_rowid
             WHERE m.manifest_id=? AND c.revision_id=? ORDER BY e.id`
          )
          .all(active.manifest_id, active.revision_id) as {
          id: string
          chunk_revision_id: string
          state: string
          live_rowid: number | null
        }[],
        vectors = db
          .prepare(
            `SELECT e.id,e.projection_id,e.chunk_revision_id,e.state FROM manifest_projection_members m
             JOIN index_revision_entries e ON e.id=m.index_entry_id
             JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
             WHERE m.manifest_id=? AND c.revision_id=? ORDER BY e.id`
          )
          .all(active.manifest_id, active.revision_id) as { id: string; projection_id: string; chunk_revision_id: string; state: string }[],
        publications = db
          .prepare(
            `SELECT p.id,p.from_manifest_id,p.to_manifest_id,p.reason,p.gate_run_id,p.preview_id,p.rollback_of,
                    g.eval_run_id,g.policy_id,g.decision gate_decision
             FROM index_publications p LEFT JOIN quality_gate_runs g ON g.id=p.gate_run_id ORDER BY p.rowid`
          )
          .all() as {
          id: string
          from_manifest_id: string | null
          to_manifest_id: string
          reason: string
          gate_run_id: string | null
          preview_id: string | null
          rollback_of: string | null
          eval_run_id: string | null
          policy_id: string | null
          gate_decision: string | null
        }[],
        traceRows = messageId
          ? (db
              .prepare(
                `SELECT id,manifest_id,status,availability,trace_hash,trace_payload_id FROM rag_runs
                 WHERE message_id=? ORDER BY rowid`
              )
              .all(messageId) as {
              id: string
              manifest_id: string | null
              status: string
              availability: string
              trace_hash: string | null
              trace_payload_id: string | null
            }[])
          : [],
        traces = traceRows.map((row) => {
          if (!row.trace_payload_id || !row.trace_hash) return { ...row, payload: null }
          const length = db.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=?').get(row.trace_payload_id) as
            { n: number } | undefined
          if (!length || length.n > MAX_TRACE_RUN_BYTES) throw new Error('PUBLICATION_TRACE_OUT_OF_BOUNDS')
          const value = db.prepare('SELECT bytes FROM derived_payloads WHERE id=?').get(row.trace_payload_id) as { bytes: Buffer }
          if (payloadHash(value.bytes) !== row.trace_hash) throw new Error('PUBLICATION_TRACE_HASH_MISMATCH')
          return { ...row, payload: parseTracePayload(JSON.parse(value.bytes.toString())) }
        })
      return {
        evaluation,
        physical,
        textRecipe,
        active: {
          manifestId: active.manifest_id,
          sequence: active.sequence,
          revisionId: active.revision_id,
          state: active.state,
          lexicalBinding: JSON.parse(active.lexical_binding),
          vectorBinding: JSON.parse(active.vector_binding)
        },
        chunks: chunks.map(({ bytes, ...row }) => ({
          ...row,
          text: bytes?.toString() ?? null,
          hashMatches: !!bytes && payloadHash(bytes) === row.content_hash
        })),
        lexical,
        vectors,
        publications,
        traces,
        connectionReadOnly: db.readonly,
        changesBefore: before,
        changesAfter: db.prepare('SELECT total_changes() n').get()
      }
    })()
  } finally {
    db.close()
  }
}

/** Metadata and retained raw bytes only: never reconstruct Main's evaluation,
 * judge, feedback or resolution owners through a second module graph. */
export function inspectIssueResolutionResumeStorage(directory: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('Q8_RESUME_WRONG_APP')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as { dataDir: string },
    data = realpathSync(join(directory, 'data'))
  if (realpathSync(config.dataDir) !== data) throw new Error('Q8_RESUME_ORIGINAL_VAULT_MUST_BE_CURRENT')
  const db = openKnowledgeConnection(join(data, 'jiwei.db'), { readonly: true })
  try {
    const metadata = db.transaction(() => {
      const before = db.prepare('SELECT total_changes() n').get(),
        sources = db.prepare('SELECT id FROM sources WHERE deleted_at IS NULL ORDER BY id').all() as { id: string }[],
        feedback = db
          .prepare(
            `SELECT f.id feedbackId,f.issue_id issueId,f.run_id runRef,f.message_id messageId,
                    m.conversation_id conversationId,m.content,m.status
             FROM answer_feedback f JOIN messages m ON m.id=f.message_id
             WHERE f.availability='available' ORDER BY f.id`
          )
          .all() as {
          feedbackId: string
          issueId: string | null
          runRef: string | null
          messageId: string
          conversationId: string
          content: string
          status: string
        }[],
        verification = db
          .prepare(
            `SELECT r.id runId,r.message_id messageId,m.conversation_id conversationId,m.content,m.status
             FROM rag_runs r JOIN messages m ON m.id=r.message_id
             WHERE r.availability='available' AND NOT EXISTS(SELECT 1 FROM eval_execution_attempts e WHERE e.message_id=m.id)
               AND NOT EXISTS(SELECT 1 FROM answer_feedback f WHERE f.message_id=m.id) ORDER BY r.rowid`
          )
          .all() as { runId: string; messageId: string; conversationId: string; content: string; status: string }[]
      if (sources.length !== 1 || feedback.length !== 1 || verification.length !== 1)
        throw new Error('Q8_RESUME_UNIQUE_ACTUAL_OWNERS_REQUIRED')
      const rawJudgments = (
        db
          .prepare(
            `SELECT s.id,s.execution_attempt_id,s.raw_judgment_hash,d.bytes FROM eval_scoring_attempts s
             JOIN derived_payloads d ON d.id=s.raw_judgment_payload_id ORDER BY s.rowid`
          )
          .all() as { id: string; execution_attempt_id: string; raw_judgment_hash: string; bytes: Buffer }[]
      ).map((row) => {
        if (row.bytes.length > 2 * 1024 * 1024 || payloadHash(row.bytes) !== row.raw_judgment_hash)
          throw new Error('Q8_RESUME_RAW_JUDGMENT_HASH_MISMATCH')
        const value = z
          .object({
            schemaVersion: z.literal('evaluation-scoring-payload-v1'),
            retention: z.object({
              vaultId: z.string(),
              planId: z.string(),
              planHash: z.string(),
              executionAttemptId: z.string(),
              scoringAttemptId: z.string(),
              matrixCellId: z.string(),
              answerHash: z.string(),
              datasetHash: z.string()
            }),
            verdict: z.object({ status: z.literal('complete'), caseVerdict: z.literal('pass') }),
            rawJudgment: z.object({
              protocol: z.literal('knowledge-answer-judge-v1'),
              scoringAttemptId: z.string(),
              planId: z.string(),
              planHash: z.string(),
              datasetHash: z.string(),
              answerHash: z.string(),
              text: z.string().min(1),
              transportAttempts: z.array(z.object({ sendStatus: z.literal('accepted') })).length(1)
            })
          })
          .parse(JSON.parse(row.bytes.toString()))
        if (
          value.retention.scoringAttemptId !== row.id ||
          value.retention.executionAttemptId !== row.execution_attempt_id ||
          value.rawJudgment.scoringAttemptId !== row.id ||
          value.rawJudgment.planId !== value.retention.planId ||
          value.rawJudgment.planHash !== value.retention.planHash ||
          value.rawJudgment.datasetHash !== value.retention.datasetHash ||
          value.rawJudgment.answerHash !== value.retention.answerHash
        )
          throw new Error('Q8_RESUME_RAW_JUDGMENT_OWNER_MISMATCH')
        return {
          id: row.id,
          payloadHash: row.raw_judgment_hash,
          retention: value.retention,
          protocol: value.rawJudgment.protocol,
          textHash: payloadHash(value.rawJudgment.text),
          acceptedJudgeSends: value.rawJudgment.transportAttempts.length
        }
      })
      return {
        sourceId: sources[0].id,
        feedback: feedback[0],
        verification: verification[0],
        rawJudgments,
        connectionReadOnly: db.readonly,
        changesBefore: before,
        changesAfter: db.prepare('SELECT total_changes() n').get()
      }
    })()
    return { ...metadata, state: inspectPublicationStorage(directory, metadata.sourceId, metadata.verification.messageId) }
  } finally {
    db.close()
  }
}
export { inspectGovernanceContinuation } from './knowledgeHealthGovernanceContinuationEvidence'
