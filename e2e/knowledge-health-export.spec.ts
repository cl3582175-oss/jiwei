import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { test, expect } from './fixtures/knowledgeHealthApp'

test('real health export bridge: safe default, native cancel, revoke and truthful absent evidence', async ({ health }) => {
  test.setTimeout(60_000)
  const imported = await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), health.files.markdown)
  expect(imported.imported).toHaveLength(1)
  const sourceId = imported.imported[0].id
  await expect
    .poll(() => health.page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), sourceId))
    .toBeGreaterThan(0)
  await expect
    .poll(() =>
      health.page.evaluate(
        (id) =>
          window.jiwei.jobs
            .list()
            .then((rows) => rows.filter((row) => row.key?.includes(id) && ['queued', 'running'].includes(row.status)).length),
        sourceId
      )
    )
    .toBe(0)
  const vault = (await health.page.evaluate(() => window.jiwei.vaults.list())).find((item) => item.active)!
  expect(vault).toBeTruthy()
  const input = {
    vaultId: vault.id,
    targetRef: { type: 'source' as const, ref: { vaultId: vault.id, entityType: 'source' as const, entityId: sourceId } },
    phase: { type: 'preview' as const }
  }
  const preview = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.export(input), input)
  expect(preview.ok && preview.data.state === 'preview' && preview.data.mode).toBe('safe_summary')
  if (!preview.ok || preview.data.state !== 'preview') throw new Error('Expected real export preview')
  const file = join(health.directory, 'health-summary.json')
  await health.app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: file })) as typeof dialog.showSaveDialog
  }, file)
  const request = {
    ...input,
    phase: { type: 'confirm' as const, previewToken: preview.data.preview.previewToken, idempotencyKey: randomUUID() }
  }
  const exported = await health.page.evaluate((request) => window.jiwei.knowledgeHealth.export(request), request)
  expect(exported.ok && exported.data.state).toBe('exported')
  const output = readFileSync(file, 'utf8')
  expect(JSON.parse(output).mode).toBe('safe_summary')
  expect(output).not.toContain('间隔复习帮助保持记忆')
  expect(output).not.toContain(sourceId)
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(await health.page.evaluate((request) => window.jiwei.knowledgeHealth.export(request), request)).toEqual(exported)

  const canceledFile = join(health.directory, 'canceled-summary.json')
  const canceledPreview = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.export(input), input)
  if (!canceledPreview.ok || canceledPreview.data.state !== 'preview') throw new Error('Expected cancel preview')
  await health.app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = (async () => ({ canceled: true, filePath: file })) as typeof dialog.showSaveDialog
  }, canceledFile)
  expect(
    await health.page.evaluate((request) => window.jiwei.knowledgeHealth.export(request), {
      ...input,
      phase: { type: 'confirm', previewToken: canceledPreview.data.preview.previewToken, idempotencyKey: randomUUID() }
    })
  ).toEqual({ ok: true, data: { state: 'canceled' } })
  expect(existsSync(canceledFile)).toBe(false)
  expect(readdirSync(health.directory).some((name) => name.startsWith('.jiwei-health-'))).toBe(false)

  // Ordinary ingestion has no real trace/evidence snapshot producer yet. Do not
  // synthesize T005 snapshots to claim product full-evidence availability.
  const full = await health.page.evaluate(
    (input) => window.jiwei.knowledgeHealth.export({ ...input, mode: 'full_authorized_evidence' }),
    input
  )
  if (!full.ok || full.data.state !== 'preview') throw new Error('Expected explicit full-mode preview')
  expect(full.data.evidenceCount).toBe(0)
  expect(
    await health.page.evaluate((request) => window.jiwei.knowledgeHealth.export(request), {
      ...input,
      mode: 'full_authorized_evidence',
      phase: { type: 'confirm', previewToken: full.data.preview.previewToken, idempotencyKey: randomUUID() }
    })
  ).toMatchObject({ ok: false, error: { code: 'NO_PAYLOAD' } })

  const stale = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.export(input), input)
  if (!stale.ok || stale.data.state !== 'preview') throw new Error('Expected revocation preview')
  await health.page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
  expect(
    await health.page.evaluate((request) => window.jiwei.knowledgeHealth.export(request), {
      ...input,
      phase: { type: 'confirm', previewToken: stale.data.preview.previewToken, idempotencyKey: randomUUID() }
    })
  ).toMatchObject({ ok: false })
  expect(existsSync(canceledFile)).toBe(false)
})
