import { realpathSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import {
  DOCUMENT_PROFILE,
  DOCUMENT_PROFILE_HASH,
  NATIVE_DOCUMENT_PROFILE_HASH,
  DOCUMENT_PIPELINE_HASH
} from '../../src/main/services/parsers/documentRuntime'
import { JobAttemptFailureSchema } from '../../src/main/services/jobAttemptDiagnostics'
import { readRecipeSelection } from '../../src/main/services/knowledgeHealth/processingRecipe'

export { assertSemanticEmbeddingResources } from './ragSemanticEvidence'
export { installDocumentEvidenceComponents } from './knowledgeHealthDocumentEvidence'

/** Observe only this process's disposable library. No source bodies, queue
 * writes, reconstructed diagnostics or repaired execution records are allowed. */
export function inspectDocumentCpuJob(directory: string, sourceId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('CPU_DIAGNOSTIC_OWNER_REQUIRED')
  const configuration = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as { dataDir: string }
  if (realpathSync(configuration.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('CPU_DIAGNOSTIC_VAULT_REQUIRED')
  const connection = openKnowledgeConnection(join(configuration.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      job = connection
        .prepare(
          `SELECT id,status,error,result,attempts,progress,created_at createdAt,updated_at updatedAt
          FROM jobs WHERE kind='ingest.project' AND json_extract(payload,'$.type')='source'
          AND json_extract(payload,'$.id')=? ORDER BY created_at DESC,id DESC LIMIT 1`
        )
        .get(sourceId) as
        | {
            id: string
            status: string
            error: string | null
            result: string | null
            attempts: number
            progress: number
            createdAt: number
            updatedAt: number
          }
        | undefined,
      original = connection.prepare('SELECT id,asset_id assetId FROM sources WHERE id=?').get(sourceId) as
        { id: string; assetId: string } | undefined,
      active = connection.prepare("SELECT manifest_id manifestId,sequence FROM active_index WHERE key='retrieval'").get() as
        { manifestId: string; sequence: number } | undefined,
      revisions = connection
        .prepare("SELECT id FROM representation_revisions WHERE root_type='source' AND root_id=? ORDER BY id")
        .all(sourceId),
      providers = (connection.prepare('SELECT count(*) n FROM providers').get() as { n: number }).n,
      usage = (connection.prepare('SELECT count(*) n FROM ai_usage').get() as { n: number }).n,
      processing = job
        ? connection
            .prepare(
              `SELECT stage,status,started_at startedAt,ended_at endedAt,count,reason_code reasonCode
              FROM processing_stage_events WHERE root_type='source' AND root_id=? AND job_id=? AND attempt=? ORDER BY rowid`
            )
            .all(sourceId, job.id, job.attempts)
        : [],
      changesAfter = connection.prepare('SELECT total_changes() n').get()
    let documentConfigured = false
    try {
      const selection = readRecipeSelection(connection, 'document-projection-v1')
      if (selection.config.algorithm === 'document-structure') {
        const profile = connection.prepare('SELECT profile_hash FROM parser_profiles WHERE id=?').get(selection.config.parserProfileId) as
          { profile_hash: string } | undefined
        documentConfigured = profile?.profile_hash === DOCUMENT_PIPELINE_HASH
      }
    } catch {
      // An absent or invalid recipe must stop the diagnostic before a large
      // import, rather than waiting for a parser that was never configured.
    }
    const diagnostic = JobAttemptFailureSchema.safeParse(
      (() => {
        try {
          return job?.result ? (JSON.parse(job.result) as unknown) : null
        } catch {
          return null
        }
      })()
    )
    return {
      // An unknown business result is not a diagnostic and must not be copied
      // into this observer's snapshots as arbitrary parser text.
      job: job
        ? {
            ...job,
            result: diagnostic.success ? diagnostic.data : null,
            resultState: job.result === null ? 'missing' : diagnostic.success ? 'diagnostic' : 'other'
          }
        : null,
      original: original ?? null,
      active: active ?? null,
      revisions,
      providers,
      usage,
      processing,
      documentConfigured,
      componentProfiles: { docling: DOCUMENT_PROFILE_HASH, native: NATIVE_DOCUMENT_PROFILE_HASH },
      readonly: connection.readonly,
      changesBefore,
      changesAfter,
      limits: {
        cpuSeconds: DOCUMENT_PROFILE.limits.cpuSeconds,
        wallMs: DOCUMENT_PROFILE.limits.wallMs,
        rssBytes: DOCUMENT_PROFILE.limits.rssBytes
      }
    }
  } finally {
    connection.close()
  }
}
