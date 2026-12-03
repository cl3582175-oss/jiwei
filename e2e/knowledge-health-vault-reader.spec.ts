import { test, expect } from './fixtures/knowledgeHealthApp'
import { registeredFixture } from './fixtures/knowledgeHealthRegisteredVaults'

// Generated isolated databases; real preload/IPC and the built Electron utility reader.
// This proves the metadata projection, not foreign derived representation coverage.

test('native registered readonly bridge preserves cloned identities, partial statistics and foreign database bytes', async ({ health }) => {
  const fixture = await registeredFixture(health)
  const input = { scope: { type: 'all-accessible' as const }, filters: { search: 'registered reader native fixture' } }
  const sources = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.listSources(input), input)
  expect(sources).toMatchObject({
    ok: true,
    data: {
      total: { state: 'unknown', reasonCode: 'INCOMPLETE_VAULTS' },
      items: expect.arrayContaining([
        expect.objectContaining({ ref: { vaultId: fixture.activeId, entityType: 'source', entityId: 'cross-clone-source' } }),
        expect.objectContaining({ ref: { vaultId: 'registered-clone', entityType: 'source', entityId: 'cross-clone-source' } })
      ]),
      unavailableVaults: expect.arrayContaining([
        { vaultId: 'old-schema', reasonCode: 'SCHEMA_INCOMPATIBLE' },
        { vaultId: 'offline-fixture', reasonCode: 'VAULT_UNAVAILABLE' }
      ])
    }
  })
  const summary = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.summary(input), input)
  expect(summary).toMatchObject({
    ok: true,
    data: {
      vaults: expect.arrayContaining([
        {
          vaultId: 'registered-clone',
          sourceCounts: expect.any(Array),
          formatCounts: [{ format: 'document', count: { state: 'known', value: 1, unit: 'source' } }],
          issueCount: { state: 'unknown', value: null, reasonCode: 'NOT_ALL_CHECKED' },
          checkedAt: { state: 'known', value: 1, unit: 'ms' },
          tasks: [],
          tasksAvailability: { state: 'unavailable', value: null, reasonCode: 'READ_ONLY_TASK_OWNER_UNAVAILABLE' }
        }
      ])
    }
  })
  const ref = { vaultId: 'registered-clone', entityType: 'source' as const, entityId: 'cross-clone-source' }
  expect(await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), ref)).toMatchObject({
    ok: true,
    data: {
      ref,
      nativeRisks: [{ id: fixture.issueId, ref, reviewStatus: 'unreviewed' }],
      evidenceAvailability: { state: 'unavailable', reasonCode: 'READ_ONLY_EVIDENCE_UNAVAILABLE' },
      actions: expect.arrayContaining([{ action: 'check', enabled: false, reasonCode: 'READ_ONLY_SCOPE' }])
    }
  })
  expect(
    await health.page.evaluate(
      ({ ref, issueId }) =>
        window.jiwei.knowledgeHealth.reviewIssue({ scope: { type: 'current' }, ref, issueId, expectedVersion: 0, decision: 'confirmed' }),
      { ref, issueId: fixture.issueId }
    )
  ).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(
    await health.page.evaluate(
      (ref) =>
        window.jiwei.knowledgeHealth.startCheck({
          scope: { type: 'all-accessible' },
          selection: { type: 'ids', refs: [ref] },
          detectorSet: ['processing']
        }),
      { ...ref, vaultId: fixture.activeId }
    )
  ).toMatchObject({ ok: false, error: { code: 'READ_ONLY_SCOPE' } })
  const after = await health.app.evaluate(({ app }) => {
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path'),
      crypto = process.getBuiltinModule('crypto')
    const { createRequire } = process.getBuiltinModule('module')
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    const result = config.vaults.slice(0, 2).map((v: { path: string }) => {
      const db = new Database(path.join(v.path, 'jiwei.db'), { readonly: true })
      try {
        return db.prepare("SELECT review_status,version FROM health_issues WHERE identity_key='cross-clone-issue'").get()
      } finally {
        db.close()
      }
    })
    return {
      result,
      cloneHash: crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(app.getPath('userData'), 'registered-clone', 'jiwei.db')))
        .digest('hex')
    }
  })
  expect(after).toEqual({
    cloneHash: fixture.cloneHash,
    result: [
      { review_status: 'unreviewed', version: 0 },
      { review_status: 'unreviewed', version: 0 }
    ]
  })
  await expect
    .poll(() => health.app.evaluate(({ app }) => app.getAppMetrics().filter((p) => p.name === 'jiwei-health-reader').length))
    .toBe(0)
})

test('native utility process times out blocked SQLite, keeps main responsive and exits before releasing its resources', async ({
  health
}) => {
  test.setTimeout(30_000)
  await registeredFixture(health)
  await health.app.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('module'),
      path = process.getBuiltinModule('path')
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const lock = new Database(path.join(app.getPath('userData'), 'registered-clone', 'jiwei.db'))
    lock.pragma('journal_mode=DELETE')
    lock.exec('BEGIN EXCLUSIVE')
    ;(globalThis as unknown as { healthReadFixtureLock: typeof lock }).healthReadFixtureLock = lock
  })
  try {
    const start = performance.now()
    const pending = health.page.evaluate(() =>
      window.jiwei.knowledgeHealth.listSources({ scope: { type: 'vault', vaultId: 'registered-clone' }, filters: {} })
    )
    await expect
      .poll(() => health.app.evaluate(({ app }) => app.getAppMetrics().filter((p) => p.name === 'jiwei-health-reader').length))
      .toBe(1)
    expect(await health.app.evaluate(() => 1 + 1)).toBe(2)
    expect(await pending).toMatchObject({
      ok: true,
      data: { items: [], total: { state: 'unknown' }, unavailableVaults: [{ vaultId: 'registered-clone', reasonCode: 'READ_TIMEOUT' }] }
    })
    expect(performance.now() - start).toBeLessThan(6500)
    await expect
      .poll(() => health.app.evaluate(({ app }) => app.getAppMetrics().filter((p) => p.name === 'jiwei-health-reader').length))
      .toBe(0)
  } finally {
    await health.app.evaluate(() => {
      const holder = globalThis as unknown as { healthReadFixtureLock?: { exec(sql: string): void; close(): void } }
      holder.healthReadFixtureLock?.exec('ROLLBACK')
      holder.healthReadFixtureLock?.close()
      delete holder.healthReadFixtureLock
    })
  }
  expect(
    await health.page.evaluate(() =>
      window.jiwei.knowledgeHealth.listSources({
        scope: { type: 'vault', vaultId: 'registered-clone' },
        filters: { search: 'registered reader native fixture' }
      })
    )
  ).toMatchObject({ ok: true, data: { total: { state: 'known', value: 1 }, unavailableVaults: [] } })
})
