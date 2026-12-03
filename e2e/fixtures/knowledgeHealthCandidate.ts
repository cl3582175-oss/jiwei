import { app } from 'electron'
import { resolve, sep } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { openDatabase, closeDatabase, getSqlite, dataDir } from '../../src/main/db'
import { stopJobs } from '../../src/main/services/jobs'
import { registerIngestJob, enqueueIndexCandidate, enqueueIndexCandidatePublication } from '../../src/main/services/ai/ingestIndex'
import type { IndexCandidateReceipt } from '../../src/shared/ragCore'
import { payloadHash } from '../../src/main/db/derivedPayloads'

async function withIsolatedVault<T>(directory: string, work: () => T): Promise<T> {
  if (resolve(app.getPath('userData')) !== resolve(directory) || !resolve(dataDir()).startsWith(resolve(directory) + sep))
    throw new Error('ISOLATED_CANDIDATE_TEST_VAULT_REQUIRED')
  await openDatabase()
  // This helper's separately bundled queue never runs jobs. Enqueued rows are
  // consumed by the real application and its registered services/worker/model.
  stopJobs()
  try {
    return work()
  } finally {
    closeDatabase()
  }
}

export function queueCandidate(directory: string, sourceId: string, rootType: 'source' | 'note' = 'source') {
  return withIsolatedVault(directory, () => {
    registerIngestJob()
    return enqueueIndexCandidate({ type: rootType, id: sourceId })
  })
}

export function setIndexWriteFault(directory: string, enabled: boolean) {
  return withIsolatedVault(directory, () => {
    const db = getSqlite()
    if (enabled)
      db.exec(`CREATE TRIGGER controlled_index_write_failure BEFORE INSERT ON index_revision_entries
      BEGIN SELECT RAISE(ABORT,'CONTROLLED_INDEX_WRITE_FAILURE'); END;`)
    else db.exec('DROP TRIGGER controlled_index_write_failure')
  })
}

/** Deterministic queued scheduling uses the real run_after field. The test
 * still pauses/resumes/cancels through the actual main-window task API. */
export function deferCorrectionJobs(directory: string, enabled: boolean) {
  return withIsolatedVault(directory, () => {
    const db = getSqlite()
    if (enabled)
      db.exec(`CREATE TRIGGER controlled_correction_schedule AFTER INSERT ON governance_actions WHEN NEW.record_type='draft_confirmation'
      BEGIN UPDATE jobs SET run_after=NEW.created_at+3600000 WHERE id=NEW.job_id; END;`)
    else db.exec('DROP TRIGGER controlled_correction_schedule')
  })
}

/** Creates actual evaluation membership metadata in the isolated vault, not a
 * score, attestation, gate approval or model result. */
export function addRelatedCase(directory: string, root: { vaultId: string; entityType: 'source'; entityId: string }) {
  return withIsolatedVault(directory, () =>
    getSqlite().transaction(() => {
      const db = getSqlite(),
        dataset = uuidv7(),
        version = uuidv7(),
        id = uuidv7()
      db.prepare("INSERT INTO eval_datasets(id,name,created_at,updated_at) VALUES(?,'Correction concurrency',1,1)").run(dataset)
      db.prepare(
        "INSERT INTO eval_dataset_versions(id,dataset_id,version,collection_hash,state,annotation_provenance,created_at) VALUES(?,?,1,?,'draft','{}',1)"
      ).run(version, dataset, payloadHash('[]'))
      db.prepare(
        "INSERT INTO eval_cases(id,version_id,scenario,format,scope,expected_atom_refs,must_pass,author,status,availability,created_at) VALUES(?,?,'lookup','text',?,'[]',0,'isolated-e2e','user_draft','available',1)"
      ).run(id, version, JSON.stringify([root]))
      return id
    })()
  )
}

export function queueUnapprovedPublication(directory: string, candidate: IndexCandidateReceipt) {
  return withIsolatedVault(directory, () => {
    registerIngestJob()
    // Nonexistent approvals must be rejected, without seeding a fake score.
    const ref = () => ({ vaultId: candidate.manifest.vaultId, id: uuidv7() })
    return enqueueIndexCandidatePublication({ candidate, gateRun: ref(), preview: ref() })
  })
}

export function inspectCandidate(directory: string, jobId?: string) {
  return withIsolatedVault(directory, () => {
    const db = getSqlite(),
      active = db.prepare('SELECT manifest_id,sequence FROM active_index').get() as {
        manifest_id: string
        sequence: number
      },
      job = jobId
        ? (db.prepare('SELECT status,error,result FROM jobs WHERE id=?').get(jobId) as {
            status: string
            error: string | null
            result: string | null
          })
        : null,
      candidate = job?.result ? (JSON.parse(job.result) as IndexCandidateReceipt) : null
    return {
      active,
      job,
      candidate,
      servingRevisions: db.prepare('SELECT root_id,revision_id FROM index_manifest_entries WHERE manifest_id=?').all(active.manifest_id),
      candidateLineage: candidate
        ? db
            .prepare(
              `SELECT m.root_id,m.revision_id,r.parent_revision_id,r.origin
        FROM index_manifest_entries m JOIN representation_revisions r ON r.id=m.revision_id WHERE m.manifest_id=?`
            )
            .all(candidate.manifest.id)
        : [],
      publications: (db.prepare('SELECT COUNT(*) n FROM index_publications').get() as { n: number }).n,
      candidateState: candidate ? db.prepare('SELECT state,purpose FROM index_manifests WHERE id=?').get(candidate.manifest.id) : null,
      correctionVectors: jobId
        ? (() => {
            const row = db
              .prepare(
                `SELECT a.result FROM safe_audit_payloads a JOIN draft_change_confirmations c ON c.preview_id=json_extract(a.safe_ref,'$.previewId')
          WHERE c.job_id=? AND a.action='health_correction_vectors' ORDER BY a.created_at DESC LIMIT 1`
              )
              .get(jobId) as { result: string } | undefined
            return row ? (JSON.parse(row.result) as { reused: number; encoded: number; projections: number }) : null
          })()
        : null,
      correctionRevisionCount: jobId
        ? (
            db
              .prepare(
                `SELECT count(*) n FROM representation_revisions r
        JOIN draft_change_plans p ON p.revision_id=r.id JOIN draft_change_confirmations c ON c.preview_id=p.preview_id WHERE c.job_id=?`
              )
              .get(jobId) as { n: number }
          ).n
        : 0,
      correctionManifestCount: jobId
        ? (
            db
              .prepare(
                `SELECT count(*) n FROM index_manifests m
        JOIN draft_change_plans p ON p.candidate_manifest_id=m.id JOIN draft_change_confirmations c ON c.preview_id=p.preview_id WHERE c.job_id=?`
              )
              .get(jobId) as { n: number }
          ).n
        : 0,
      correctionConfirmations: jobId
        ? (db.prepare('SELECT count(*) n FROM draft_change_confirmations WHERE job_id=?').get(jobId) as { n: number }).n
        : 0
    }
  })
}
