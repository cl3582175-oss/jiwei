import { test, expect } from './fixtures/knowledgeHealthApp'

// Native bridge + real import/parse + persisted scheduler state. A fixture trigger
// defers runAfter on the genuine queued reparse job; pause/resume themselves
// must go through the production IPC. No real profile, model or network required.
test('native health task pause survives restart and explicit resume produces a new parse attempt', async ({ health }) => {
  test.setTimeout(90_000)
  let page = health.page
  const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), health.files.markdown)
  const sourceId = imported.imported[0].id
  const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((entry) => entry.active)!
  await expect
    .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.key === `segment:${sourceId}`)?.status)
    .toBe('done')
  const firstJob = (await page.evaluate(() => window.jiwei.jobs.list())).find((entry) => entry.key === `segment:${sourceId}`)!
  await health.app.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('module')
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path')
    const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const db = new Database(path.join(config.dataDir, 'jiwei.db'))
    try {
      const until = Date.now() + 60_000
      db.exec(
        `CREATE TRIGGER health_test_defer_parse AFTER INSERT ON jobs WHEN NEW.kind='source.segment' BEGIN UPDATE jobs SET run_after=${until} WHERE id=NEW.id AND status='queued'; END`
      )
      // enqueueSegment's ordinary explicit-read path calls runJobNow after adding upgrade=false.
      // Hold that scheduling timestamp too, without changing status, payload or proof.
      db.exec(
        `CREATE TRIGGER health_test_hold_parse AFTER UPDATE OF run_after ON jobs WHEN NEW.kind='source.segment' AND NEW.status='queued' AND NEW.run_after<${until} BEGIN UPDATE jobs SET run_after=${until} WHERE id=NEW.id; END`
      )
    } finally {
      db.close()
    }
  })
  await page.evaluate((id) => window.jiwei.sources.retry(id), sourceId)
  const job = (await page.evaluate(() => window.jiwei.jobs.list())).find(
    (entry) => entry.key === `segment:${sourceId}` && entry.id !== firstJob.id
  )!
  expect(job.status).toBe('queued')
  await health.app.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('module')
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path')
    const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const db = new Database(path.join(config.dataDir, 'jiwei.db'))
    try {
      db.exec('DROP TRIGGER health_test_defer_parse; DROP TRIGGER health_test_hold_parse')
    } finally {
      db.close()
    }
  })
  expect(
    await page.evaluate(({ vaultId, jobId }) => window.jiwei.knowledgeHealth.taskAction({ vaultId, jobId, action: 'pause' }), {
      vaultId: vault.id,
      jobId: job.id
    })
  ).toMatchObject({ ok: true, data: { status: 'paused', checkpointId: null } })
  await health.restart()
  page = health.page
  expect((await page.evaluate(() => window.jiwei.jobs.list())).find((entry) => entry.id === job.id)?.status).toBe('paused')
  await page.getByRole('button', { name: '后台任务', exact: true }).click()
  await expect(page.getByTestId(`job-${job.id}`)).toContainText('已暂停')
  expect(
    await page.evaluate(({ vaultId, jobId }) => window.jiwei.knowledgeHealth.taskAction({ vaultId, jobId, action: 'resume' }), {
      vaultId: vault.id,
      jobId: job.id
    })
  ).toMatchObject({ ok: true, data: { status: 'queued' } })
  await expect
    .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((entry) => entry.id === job.id)?.status)
    .toBe('done')
  const facts = await health.app.evaluate(({ app }, jobId) => {
    const { createRequire } = process.getBuiltinModule('module')
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path')
    const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const db = new Database(path.join(config.dataDir, 'jiwei.db'), { readonly: true })
    try {
      return db
        .prepare('SELECT stage,status,attempt,count,reason_code FROM processing_stage_events WHERE job_id=? ORDER BY created_at,id')
        .all(jobId)
    } finally {
      db.close()
    }
  }, job.id)
  expect(facts.filter((fact: { status: string }) => fact.status === 'ready')).toEqual([
    expect.objectContaining({ stage: 'parse', attempt: 1, reason_code: 'LEGACY_PARSE' })
  ])
  expect(facts.every((fact: { stage: string }) => fact.stage === 'parse')).toBe(true)
})
