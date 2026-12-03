import { app } from 'electron'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash } from '../../src/main/db/derivedPayloads'
import { storedAssetPath } from '../../src/main/services/assetPaths'
import { IndexCandidateReceiptSchema } from '../../src/shared/ragCore'

/** Independent read-only observation. This helper cannot manufacture a score,
 * review, permission, matrix cell, run, or publication. */
export function inspectEvaluationStorage(directory: string, sourceId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('EVALUATION_NATIVE_WRONG_APP')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')),
    data = realpathSync(join(directory, 'data'))
  if (realpathSync(config.dataDir) !== data) throw new Error('EVALUATION_NATIVE_WRONG_DATABASE')
  const vault = config.vaults.find((item: { path: string }) => realpathSync(item.path) === data)
  if (!vault) throw new Error('EVALUATION_NATIVE_UNREGISTERED_DATABASE')
  const connection = openKnowledgeConnection(join(data, 'jiwei.db'), { readonly: true })
  try {
    return connection.transaction(() => {
      const changesBefore = connection.prepare('SELECT total_changes() n').get(),
        source = connection.prepare('SELECT asset_id FROM sources WHERE id=?').get(sourceId) as { asset_id: string },
        asset = connection.prepare('SELECT ext FROM assets WHERE id=?').get(source.asset_id) as { ext: string },
        original = readFileSync(storedAssetPath(join(data, 'assets'), source.asset_id, asset.ext)),
        plans = connection
          .prepare(
            'SELECT id,dataset_hash,plan_hash,matrix_hash,metric_version,result_kind,frozen_at FROM eval_plans ORDER BY created_at,id'
          )
          .all() as {
          id: string
          dataset_hash: string
          plan_hash: string
          matrix_hash: string
          metric_version: string
          result_kind: string
          frozen_at: number
        }[],
        cells = connection.prepare('SELECT id,plan_id,case_id,configuration_id,repetition FROM eval_expected_matrix ORDER BY id').all(),
        runs = connection
          .prepare('SELECT id,eval_plan_id,status,job_id,generation_reserved_calls,judge_reserved_calls FROM eval_runs ORDER BY rowid')
          .all() as {
          id: string
          eval_plan_id: string
          status: string
          job_id: string
          generation_reserved_calls: number | null
          judge_reserved_calls: number | null
        }[],
        executions = connection
          .prepare('SELECT id,run_id,matrix_cell_id,status,message_id,answer_hash FROM eval_execution_attempts ORDER BY rowid')
          .all() as {
          id: string
          run_id: string
          matrix_cell_id: string
          status: string
          message_id: string | null
          answer_hash: string | null
        }[],
        scoring = connection
          .prepare(
            'SELECT id,execution_attempt_id,status,judge_reserved_calls,raw_judgment_payload_id,raw_judgment_hash FROM eval_scoring_attempts ORDER BY rowid'
          )
          .all() as {
          id: string
          execution_attempt_id: string
          status: string
          judge_reserved_calls: number | null
          raw_judgment_payload_id: string | null
          raw_judgment_hash: string | null
        }[],
        results = connection
          .prepare(
            'SELECT id,matrix_cell_id,execution_attempt_id,status,case_verdict,effective_score,result_kind FROM eval_case_results ORDER BY completion_sequence'
          )
          .all() as {
          id: string
          matrix_cell_id: string
          execution_attempt_id: string
          status: string
          case_verdict: string
          effective_score: number | null
          result_kind: string
        }[],
        studies = connection.prepare('SELECT id,availability,attestation_payload_id FROM eval_judge_studies ORDER BY rowid').all() as {
          id: string
          availability: string
          attestation_payload_id: string | null
        }[],
        reviews = connection
          .prepare(
            'SELECT id,study_id,execution_attempt_id,version,availability,basis_payload_id FROM eval_judge_human_reviews ORDER BY rowid'
          )
          .all() as {
          id: string
          study_id: string
          execution_attempt_id: string
          version: number
          availability: string
          basis_payload_id: string | null
        }[]
      const candidates = (
        connection
          .prepare(
            "SELECT c.job_id,j.result FROM draft_change_confirmations c JOIN jobs j ON j.id=c.job_id WHERE j.status='done' AND j.result IS NOT NULL ORDER BY c.created_at,c.job_id"
          )
          .all() as { job_id: string; result: string }[]
      ).map((row) => ({ jobId: row.job_id, candidate: IndexCandidateReceiptSchema.parse(JSON.parse(row.result)) }))
      return {
        vaultId: vault.id as string,
        originalHash: payloadHash(original),
        originalBytes: original.length,
        activeHash: payloadHash(JSON.stringify(connection.prepare('SELECT * FROM active_index ORDER BY key').all())),
        plans,
        cells,
        matrixRowsHash: payloadHash(JSON.stringify(cells)),
        runs,
        executions,
        scoring,
        results,
        studies,
        reviews,
        candidates,
        publicationCount: (connection.prepare('SELECT count(*) n FROM index_publications').get() as { n: number }).n,
        connectionReadOnly: connection.readonly,
        changesBefore,
        changesAfter: connection.prepare('SELECT total_changes() n').get()
      }
    })()
  } finally {
    connection.close()
  }
}
