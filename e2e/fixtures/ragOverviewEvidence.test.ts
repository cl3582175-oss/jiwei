import { afterAll, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fixture = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {} },
  dialog: {}
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { closeDatabase, openDatabase } from '../../src/main/db'
import { sourceDetail } from '../../src/main/services/knowledgeHealth/summary'
import { installOverviewEvidence } from './knowledgeHealthOverviewEvidence'
fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-overview-evidence-'))
const vault = join(fixture.dir, 'vault')
afterAll(() => {
  closeDatabase()
  rmSync(fixture.dir, { recursive: true, force: true })
})
it('generated native fixture passes production storage/read guards and carries real units, issue locations and four capability combinations', async () => {
  mkdirSync(vault)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: vault, vaults: [{ id: 'generated', name: 'Generated', path: vault }] })
  )
  await openDatabase()
  const cases = await installOverviewEvidence(join(vault, 'jiwei.db'), 'generated')
  for (const entry of cases) {
    const detail = await sourceDetail({ ref: entry.ref })
    expect(detail).toMatchObject({
      ok: true,
      data: {
        activeRevisionId: entry.revisionId,
        capabilities: entry.capabilities,
        nativeRisks: [expect.any(Object), expect.any(Object), expect.any(Object)]
      }
    })
    if (!detail.ok) throw new Error('FIXTURE_DETAIL_UNAVAILABLE')
    expect(detail.data.inventory[0].expected).toMatchObject({
      state: 'known',
      value: expect.arrayContaining([expect.objectContaining({ location: expect.objectContaining({ kind: 'block', precision: 'unit' }) })])
    })
    expect(detail.data.inventory[0].unknown.spans).toHaveLength(1)
    expect(detail.data.inventory[0].unavailable.spans).toHaveLength(1)
    expect(detail.data.inventory[0].explicitlyExcluded.spans).toHaveLength(1)
    expect(detail.data.nativeRisks.map((issue) => issue.location?.validationStatus)).toEqual(['verified', 'verified', 'unverified'])
  }
})
