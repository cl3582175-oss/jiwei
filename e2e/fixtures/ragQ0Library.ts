import type { ElectronApplication, Page } from '@playwright/test'
import type Database from 'better-sqlite3'
import type { Q0IndexState } from './ragQ0'

/** Metadata-only observation of the actual isolated application database.
 * No body, provider, grant, revision or active pointer is written here. */
export async function readQ0IndexState(app: ElectronApplication, directory: string, packageFile: string): Promise<Q0IndexState> {
  return app.evaluate(
    ({ app: electronApp }, input) => {
      const fs = process.getBuiltinModule('fs'),
        path = process.getBuiltinModule('path'),
        os = process.getBuiltinModule('os')
      const directory = fs.realpathSync(input.directory)
      if (directory !== fs.realpathSync(electronApp.getPath('userData')) || !directory.startsWith(fs.realpathSync(os.tmpdir()) + path.sep))
        throw new Error('Q0_TEMP_LIBRARY_REQUIRED')
      const data = path.join(directory, 'data'),
        config = JSON.parse(fs.readFileSync(path.join(directory, 'jiwei-config.json'), 'utf8'))
      if (fs.realpathSync(config.dataDir) !== fs.realpathSync(data)) throw new Error('Q0_LIBRARY_DATABASE_MISMATCH')
      const Sqlite = process.getBuiltinModule('module').createRequire(input.packageFile)('better-sqlite3') as typeof Database
      const connection = new Sqlite(path.join(data, 'jiwei.db'), { readonly: true, fileMustExist: true })
      try {
        return connection.transaction(() => {
          const selected = connection
            .prepare(
              `SELECT m.id manifestId,m.member_hash memberHash,m.embedding_profile_id profileId,
          m.compatibility_epoch compatibilityEpoch FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id
          WHERE a.key='retrieval'`
            )
            .get() as Omit<Q0IndexState, 'roots'> | undefined
          if (!selected) throw new Error('Q0_FROZEN_INDEX_REQUIRED')
          const roots = connection
            .prepare(
              `SELECT r.root_type type,r.root_id id,r.id revisionId FROM index_manifest_entries e
          JOIN representation_revisions r ON r.id=e.revision_id WHERE e.manifest_id=? ORDER BY r.root_type,r.root_id`
            )
            .all(selected.manifestId) as Q0IndexState['roots']
          return { ...selected, roots }
        })()
      } finally {
        connection.close()
      }
    },
    { directory, packageFile }
  )
}

/** Existing product cancellation; a frozen evaluation never builds a replacement
 * behind its selected active index. Unrelated job kinds remain untouched. */
export async function cancelQ0Builders(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const canceled: string[] = []
    for (const job of await window.jiwei.jobs.list()) {
      if (job.kind !== 'ingest.project' || !['queued', 'running'].includes(job.status)) continue
      await window.jiwei.jobs.cancel(job.id)
      canceled.push(job.id)
    }
    return canceled
  })
}
