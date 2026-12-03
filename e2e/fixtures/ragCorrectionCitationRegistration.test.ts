import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'

const fixture = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getLocale: () => 'en', getAppPath: () => process.cwd(), isPackaged: false, once() {}, on() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { publishSelectedCorpus } from '../../src/main/services/ai/__tests__/selectedRetrievalFixture'
import { formulaRelationBody } from './ragStalePreview'
import {
  prepareNativeCorrectionCitationRegistration,
  registerNativeCorrectionCitation,
  inspectNativeCorrectionCitationImpact,
  closeNativeCorrectionCitationRegistrations
} from './ragCorrectionCitationRegistration'

const vaultId = 'citation-registration-fixture',
  sourceId = 'source'
let connection: Database.Database, revisionId: string
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-correction-citation-owner-'))
  const data = join(fixture.directory, 'data')
  mkdirSync(data)
  connection = openKnowledgeConnection(join(data, 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  writeFileSync(join(fixture.directory, 'jiwei-config.json'), JSON.stringify({ dataDir: data, vaults: [{ id: vaultId, path: data }] }))
  connection
    .prepare(
      "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,'Fixture source','file','library',0,1,1,1)"
    )
    .run(sourceId)
  // Offline owner test only: this real stored lexical fixture is not an
  // ordinary-import, installed-model or native acceptance substitute.
  publishSelectedCorpus(connection, vaultId, [
    {
      root: { vaultId, entityType: 'source', entityId: sourceId },
      units: [
        {
          nativeId: 'body',
          text: formulaRelationBody,
          location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' }
        }
      ]
    }
  ])
  revisionId = (
    connection.prepare("SELECT revision_id FROM index_manifest_entries WHERE root_type='source' AND root_id=?").get(sourceId) as {
      revision_id: string
    }
  ).revision_id
})
afterEach(async () => {
  await closeNativeCorrectionCitationRegistrations(fixture.directory)
  connection.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('registers two genuine unsent snapshots while keeping all non-impact preview bindings and message context unchanged', async () => {
  const owner = await prepareNativeCorrectionCitationRegistration(fixture.directory, sourceId, revisionId),
    first = await registerNativeCorrectionCitation(fixture.directory, owner.ownerId),
    before = await inspectNativeCorrectionCitationImpact(fixture.directory, sourceId, revisionId),
    messageBefore = connection.prepare('SELECT * FROM messages WHERE id=?').get(owner.messageId),
    second = await registerNativeCorrectionCitation(fixture.directory, owner.ownerId),
    after = await inspectNativeCorrectionCitationImpact(fixture.directory, sourceId, revisionId)
  expect(first).toMatchObject({
    n: 1,
    revisionId,
    namespace: { state: 'not_collected', reasonCode: 'LEDGER_METADATA_NOT_COLLECTED' },
    impact: { observedCitationCount: 1 }
  })
  expect(second).toMatchObject({ n: 2, revisionId, namespace: { state: 'not_collected' }, impact: { observedCitationCount: 2 } })
  expect(second.evidenceId).not.toBe(first.evidenceId)
  expect(second.impact.hash).not.toBe(first.impact.hash)
  expect(before).toMatchObject({
    readonly: true,
    totalChanges: { before: 0, after: 0 },
    observedCitationCount: 1,
    sends: { modelAttempts: 0, sendMembers: 0, finalLinks: 0 }
  })
  expect(after.bindings).toEqual(before.bindings)
  expect(after.sends).toEqual(before.sends)
  expect(after.observedCitationCount).toBe(2)
  expect(after.entries.every((entry) => entry.messageId === owner.messageId && entry.revisionId === revisionId)).toBe(true)
  expect(connection.prepare('SELECT * FROM messages WHERE id=?').get(owner.messageId)).toEqual(messageBefore)
  await closeNativeCorrectionCitationRegistrations(fixture.directory)
  expect(
    connection.prepare('SELECT content,context,status,provider_id,model,usage,citations FROM messages WHERE id=?').get(owner.messageId)
  ).toEqual({ content: '', context: null, status: 'stopped', provider_id: null, model: null, usage: null, citations: null })
  expect(connection.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
})

it('rejects a different revision before creating an output owner or any persistent write', async () => {
  const before = connection.prepare('SELECT total_changes() n').get(),
    dataVersion = connection.pragma('data_version', { simple: true })
  await expect(prepareNativeCorrectionCitationRegistration(fixture.directory, sourceId, uuidv7())).rejects.toThrow(
    'CITATION_REGISTRATION_CURRENT_IMPORTED_REVISION_REQUIRED'
  )
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(connection.pragma('data_version', { simple: true })).toBe(dataVersion)
  expect(connection.prepare('SELECT count(*) n FROM conversations').get()).toEqual({ n: 0 })
  expect(connection.prepare('SELECT count(*) n FROM citation_entries').get()).toEqual({ n: 0 })
})
