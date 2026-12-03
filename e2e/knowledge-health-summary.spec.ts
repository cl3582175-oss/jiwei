import { test, expect } from './fixtures/knowledgeHealthApp'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Actual native bridge, importer, failing PDF parser, durable check/review and reopen.
// Malformed bytes are a generated engineering fixture, never a user original.
test('native health check lists real failed source, independent issues and durable review CAS', async ({ health }) => {
  test.setTimeout(120_000)
  const input = join(health.directory, 'inputs', 'invalid-health.pdf')
  await writeFile(input, 'This is deliberately not a PDF document.\n')
  const imported = await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), input)
  expect(imported.imported).toHaveLength(1)
  const sourceId = imported.imported[0].id
  const vault = (await health.page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!
  const ref = { vaultId: vault.id, entityType: 'source' as const, entityId: sourceId }
  await expect
    .poll(async () => (await health.page.evaluate(() => window.jiwei.jobs.list())).find((j) => j.key === `segment:${sourceId}`)?.status, {
      timeout: 60_000
    })
    .toBe('failed')
  await health.app.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('module'),
      fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path')
    const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const db = new Database(path.join(config.dataDir, 'jiwei.db'))
    try {
      db.exec(
        "CREATE TRIGGER health_test_hold_check AFTER INSERT ON jobs WHEN NEW.kind='knowledge.health_check' BEGIN UPDATE jobs SET run_after=9999999999999 WHERE id=NEW.id; END"
      )
    } finally {
      db.close()
    }
  })
  const check = await health.page.evaluate(
    (ref) =>
      window.jiwei.knowledgeHealth.startCheck({
        scope: { type: 'current' },
        selection: { type: 'ids', refs: [ref, ref] },
        detectorSet: ['processing', 'coverage']
      }),
    ref
  )
  expect(check).toMatchObject({ ok: true, data: { actualTargets: [ref], status: 'queued' } })
  if (!check.ok) throw new Error('Expected real queued check')
  await health.restart()
  await health.app.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('module'),
      fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path')
    const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const db = new Database(path.join(config.dataDir, 'jiwei.db'))
    try {
      db.exec('DROP TRIGGER health_test_hold_check')
    } finally {
      db.close()
    }
  })
  expect((await health.page.evaluate(() => window.jiwei.jobs.list())).find((j) => j.id === check.data.jobId)?.status).toBe('queued')
  await health.page.evaluate((id) => window.jiwei.jobs.runNow(id), check.data.jobId)

  await expect
    .poll(async () => (await health.page.evaluate(() => window.jiwei.jobs.list())).find((j) => j.id === check.data.jobId)?.status)
    .toBe('done')
  const listing = { scope: { type: 'current' as const }, filters: {} }
  const sources = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.listSources(input), listing)
  expect(sources).toMatchObject({ ok: true, data: { items: expect.arrayContaining([expect.objectContaining({ ref, status: 'failed' })]) } })
  const detail = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), ref)
  expect(detail).toMatchObject({
    ok: true,
    data: {
      status: 'failed',
      issueCount: { state: 'unknown', value: null },
      coverageMeasurements: expect.arrayContaining([
        expect.objectContaining({
          metric: 'vector_index',
          value: { state: 'unknown', value: null, reasonCode: 'CURRENT_INDEX_NOT_ATTESTED' }
        })
      ])
    }
  })
  const issues = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.listIssues(input), listing)
  if (!issues.ok) throw new Error('Expected authorized issue list')
  expect(issues.data.total).toMatchObject({ state: 'unknown', value: null })
  const issue = issues.data.items.find((i) => i.ref.entityId === sourceId && i.reasonCode === 'PROCESSING_FAILED')!
  expect(issue).toBeDefined()
  expect(
    await health.page.evaluate(
      (issue) =>
        window.jiwei.knowledgeHealth.reviewIssue({
          scope: { type: 'current' },
          ref: issue.ref,
          issueId: issue.id,
          expectedVersion: issue.version,
          decision: 'deferred'
        }),
      issue
    )
  ).toMatchObject({ ok: true, data: { version: issue.version + 1 } })
  expect(
    await health.page.evaluate(
      (issue) =>
        window.jiwei.knowledgeHealth.reviewIssue({
          scope: { type: 'current' },
          ref: issue.ref,
          issueId: issue.id,
          expectedVersion: issue.version,
          decision: 'dismissed'
        }),
      issue
    )
  ).toMatchObject({ ok: false, error: { code: 'DRAFT_CONFLICT' } })
  await health.restart()
  const rerun = await health.page.evaluate(
    (ref) =>
      window.jiwei.knowledgeHealth.startCheck({
        scope: { type: 'current' },
        selection: { type: 'ids', refs: [ref] },
        detectorSet: ['processing']
      }),
    ref
  )
  expect(rerun).toMatchObject({ ok: true, data: { status: 'queued' } })
  if (!rerun.ok) throw new Error('Expected real queued rerun')
  await expect
    .poll(async () => (await health.page.evaluate(() => window.jiwei.jobs.list())).find((j) => j.id === rerun.data.jobId)?.status)
    .toBe('done')
  const after = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.listIssues(input), listing)
  expect(after).toMatchObject({
    ok: true,
    data: {
      items: expect.arrayContaining([
        expect.objectContaining({
          id: issue.id,
          reviewStatus: 'deferred',
          resolution: 'open',
          version: issue.version + 1,
          checkedAt: issue.checkedAt
        })
      ])
    }
  })
  expect(await health.page.evaluate((input) => window.jiwei.knowledgeHealth.summary(input), listing)).toMatchObject({
    ok: true,
    data: {
      vaults: [
        expect.objectContaining({
          sourceCounts: expect.arrayContaining([{ status: 'failed', count: { state: 'known', value: 1, unit: 'source' } }])
        })
      ]
    }
  })
})
