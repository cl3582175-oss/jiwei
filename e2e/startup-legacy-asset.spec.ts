import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const userData = mkdtempSync(join(tmpdir(), 'jiwei-legacy-asset-'))
let app: ElectronApplication | undefined

test.afterAll(async () => {
  await app?.close()
})

async function launch() {
  return electron.launch({
    args: ['.', `--user-data-dir=${userData}`],
    env: {
      ...process.env,
      JIWEI_LANG: 'zh-CN',
      JIWEI_SKIP_ONBOARDING: '1',
      JIWEI_IMPORT_PROVIDERS_FROM: ''
    }
  })
}

test('opens an existing vault with a composite note-image legacy reference', async () => {
  app = await launch()
  let page = await app.firstWindow()
  await page.waitForSelector('nav')

  const legacyId = await app.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('module')
    const { join } = process.getBuiltinModule('path')
    const { randomUUID } = process.getBuiltinModule('crypto')
    const { createHash } = process.getBuiltinModule('crypto')
    const req = createRequire(join(app.getAppPath(), 'package.json'))
    const Database = req('better-sqlite3') as typeof import('better-sqlite3')
    const db = new Database(join(app.getPath('userData'), 'data/jiwei.db'))
    try {
      db.function('rag_sha256', { deterministic: true }, (value: string | Uint8Array) =>
        createHash('sha256').update(value).digest('hex')
      )
      const now = Date.now(),
        revisionId = randomUUID(),
        legacyId = `${randomUUID()}:${randomUUID()}:${'a'.repeat(64)}`
      db.prepare(
        "INSERT INTO representation_revisions(id,root_type,root_id,origin,source_epoch,content_hash,author,reason,created_at,updated_at,availability) VALUES(?,'note',?,'legacy',0,?,'machine','LEGACY_ASSET_FIXTURE',?,?,'available')"
      ).run(revisionId, randomUUID(), 'b'.repeat(64), now, now)
      db.prepare(
        "INSERT INTO source_content_inventory(id,revision_id,native_spans,measurement_unit,denominator_state,represented,lexical_indexed,vector_indexed,excluded,unavailable,reason_code,created_at) VALUES(?,?,'[]','unit','unknown',?,'[]','[]','[]','[]','LEGACY_ASSET_FIXTURE',?)"
      ).run(randomUUID(), revisionId, JSON.stringify([{ legacyType: 'asset', legacyId }]), now)
      return legacyId
    } finally {
      db.close()
    }
  })
  expect(legacyId).toHaveLength(138)

  await app.close()
  app = await launch()
  page = await app.firstWindow()
  await page.waitForSelector('nav')
  expect(await page.locator('nav').isVisible()).toBe(true)

  const stored = await app.evaluate(({ app }, expected) => {
    const { createRequire } = process.getBuiltinModule('module')
    const { join } = process.getBuiltinModule('path')
    const req = createRequire(join(app.getAppPath(), 'package.json'))
    const Database = req('better-sqlite3') as typeof import('better-sqlite3')
    const db = new Database(join(app.getPath('userData'), 'data/jiwei.db'), { readonly: true })
    try {
      return db
        .prepare("SELECT length(json_extract(represented,'$[0].legacyId')) length FROM source_content_inventory WHERE json_extract(represented,'$[0].legacyId')=?")
        .get(expected) as { length: number } | undefined
    } finally {
      db.close()
    }
  }, legacyId)
  expect(stored).toEqual({ length: 138 })
})
