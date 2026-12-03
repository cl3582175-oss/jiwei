import type { KnowledgeHealthApp } from './knowledgeHealthApp'

// Generated disposable databases, guarded SQLite inserts, real registry and readonly readers.
export async function registeredFixture(health: KnowledgeHealthApp) {
  return health.app.evaluate(async ({ app }) => {
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path'),
      crypto = process.getBuiltinModule('crypto')
    const { createRequire } = process.getBuiltinModule('module')
    const configPath = path.join(app.getPath('userData'), 'jiwei-config.json')
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const db = new Database(path.join(config.dataDir, 'jiwei.db'))
    const issueId = '019a0000-0000-7000-8000-000000000020'
    try {
      // Match registerPayloadFunctions: SQLite functions belong to this writable
      // fixture connection, not the application's separately initialized connection.
      db.function('rag_sha256', { deterministic: true }, (bytes: unknown) => {
        if (!(bytes instanceof Uint8Array) && typeof bytes !== 'string') throw new Error('PAYLOAD_BYTES_REQUIRED')
        return crypto.createHash('sha256').update(bytes).digest('hex')
      })
      db.exec(
        "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('cross-clone-source','registered reader native fixture','document','library',1,1,1)"
      )
      db.exec(
        "INSERT INTO health_checks(id,root_type,root_id,detector_version,checked_at,result_state,created_at) VALUES('cross-clone-check','source','cross-clone-source','health-local-v1',1,'unknown',1)"
      )
      db.prepare(
        "INSERT INTO health_issues(id,check_id,root_type,root_id,category,severity,detector_origin,review_status,resolution,availability,created_at,updated_at,reason_code,version,identity_key) VALUES(?,'cross-clone-check','source','cross-clone-source','processing','error','detector','unreviewed','open','available',1,1,'PROCESSING_FAILED',0,'cross-clone-issue')"
      ).run(issueId)
      const clone = path.join(app.getPath('userData'), 'registered-clone')
      fs.mkdirSync(clone)
      await db.backup(path.join(clone, 'jiwei.db'))
      const old = path.join(app.getPath('userData'), 'old-schema')
      fs.mkdirSync(old)
      const oldDb = new Database(path.join(old, 'jiwei.db'))
      oldDb.exec('CREATE TABLE old_schema(id TEXT)')
      oldDb.close()
      config.vaults.push(
        { id: 'registered-clone', name: 'Fixture Clone', path: clone },
        { id: 'old-schema', name: 'Old Schema', path: old },
        { id: 'offline-fixture', name: 'Offline', path: path.join(app.getPath('userData'), 'offline') }
      )
      fs.writeFileSync(configPath, JSON.stringify(config))
      return {
        activeId: config.vaults.find((v: { path: string }) => v.path === config.dataDir).id as string,
        issueId,
        cloneHash: crypto
          .createHash('sha256')
          .update(fs.readFileSync(path.join(clone, 'jiwei.db')))
          .digest('hex')
      }
    } finally {
      db.close()
    }
  })
}
