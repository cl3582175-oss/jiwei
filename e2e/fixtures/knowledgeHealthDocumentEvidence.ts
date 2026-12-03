import physicalFs from 'original-fs'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { configureInstalledDocumentParser, documentComponent } from '../../src/main/services/parsers/documentJobs'
import { configureInstalledCodeParser } from '../../src/main/services/parsers/codeJobs'

/** Disposable E2E setup. Reuses production installation/configuration; it adds no
 * main-process API or authority. The actual bridge retry issues the queue intent. */
export async function prepareDocumentEvidence(
  dbPath: string,
  vaultId: string,
  componentSource: string,
  sourceId: string,
  family: 'document' | 'code' = 'document'
) {
  await installDocumentEvidenceComponents(componentSource)
  const db = openKnowledgeConnection(dbPath)
  try {
    const configure = family === 'code' ? configureInstalledCodeParser : configureInstalledDocumentParser
    const profileId = await configure({ connection: db, vaultId })
    const id = uuidv7(),
      now = Date.now()
    // A retained pre-upgrade failed job has no input authority. jobs.retry must
    // recapture it through the real registered kind and actual live source.
    db.prepare("INSERT INTO jobs(id,kind,payload,status,run_after,created_at,updated_at) VALUES(?,?,?,'failed',?,?,?)").run(
      id,
      family === 'code' ? 'code-parse' : 'document-parse',
      JSON.stringify({ sourceId }),
      now,
      now,
      now
    )
    return { id, profileId }
  } finally {
    db.close()
  }
}

export async function installDocumentEvidenceComponents(componentSource: string) {
  const component = documentComponent()
  const lifecycle = async (work: () => Promise<void>) => {
    const deadline = Date.now() + 60_000
    for (;;) {
      try {
        return await work()
      } catch (error) {
        if (!(error instanceof Error) || !['RESOURCE_BUSY', 'DOCUMENT_WORKER_BUSY'].includes(error.message) || Date.now() >= deadline)
          throw error
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
  }
  for (const store of [component.store, component.nativeStore]) {
    if (existsSync(join(store.root, store.profile.inventoryHash))) {
      await lifecycle(async () => {
        const lease = await store.acquire()
        await lease.release()
      })
      continue
    }
    const staging = join(component.store.root, 'staging-' + uuidv7())
    await physicalFs.promises.cp(join(componentSource, store.profile.inventoryHash), staging, {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
      mode: physicalFs.constants.COPYFILE_FICLONE
    })
    await lifecycle(() => store.installPrepared(staging))
  }
}

export async function inspectDocumentEvidence(dbPath: string, jobId: string) {
  const db = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    const job = db.prepare('SELECT status,result,error FROM jobs WHERE id=?').get(jobId)
    const stage = db
      .prepare(
        "SELECT status,started_at,ended_at,count,reason_code FROM processing_stage_events WHERE job_id=? AND stage='parse' ORDER BY rowid DESC LIMIT 1"
      )
      .get(jobId)
    const proof = db.prepare('SELECT generation FROM job_input_proofs WHERE job_id=?').get(jobId)
    const root = documentComponent().store.root
    return {
      job,
      stage,
      proof,
      leases: (await readdir(root)).filter((name) => name.startsWith('lease-')),
      scratch: await readdir(join(root, 'jobs'))
    }
  } finally {
    db.close()
  }
}
