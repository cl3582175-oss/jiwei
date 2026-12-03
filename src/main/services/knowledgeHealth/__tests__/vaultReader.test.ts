import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, copyFileSync, readFileSync, symlinkSync, linkSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fixture = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  utilityProcess: { fork: () => reader.fork() },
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
import { closeDatabase, getSqlite, openDatabase } from '../../../db'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { assertRegisteredRead, readHealthRegistry, registryDigest } from '../vaultRegistryRead'
import {
  readSourceEvidence,
  SourceEvidenceOwnerSchema,
  SourceEvidenceRecordSchema,
  sourceEvidenceHash,
  sourceEvidenceKey,
  sourceEvidenceOwnerKey,
  sourceEvidenceState
} from '../../sourceEvidenceRead'
import { v7 as uuidv7 } from 'uuid'
import { EvidenceDependencyGraphSchema, INPUT_LINEAGE_PROTOCOL } from '@shared/ragCore'
import { summary, listSources, sourceDetail } from '../summary'
import { governanceView } from '../governanceView'
import { userId } from '../../device'
import { readRegisteredSnapshot } from '../registeredReadSnapshot'
import { lineage, history } from '../governanceService'
import type { GovernanceReader } from '../governance'
import { createForeignVaultReaderFixture } from './foreignVaultReaderFixture'
fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-vault-reader-'))
const active = join(fixture.dir, 'active'),
  clone = join(fixture.dir, 'clone')
let reader: Awaited<ReturnType<typeof createForeignVaultReaderFixture>>
beforeAll(async () => {
  mkdirSync(active)
  mkdirSync(clone)
  reader = await createForeignVaultReaderFixture(fixture.dir)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: active, vaults: [{ id: 'active', name: 'Active', path: active }] })
  )
  await openDatabase()
  getSqlite().exec(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('same-id','visible clone identity','document','library',1,1,1)"
  )
  getSqlite()
    .prepare(
      "INSERT INTO health_checks(id,root_type,root_id,detector_version,checked_at,result_state,created_at) VALUES('check-id','source','same-id','health-local-v1',1,'unknown',1)"
    )
    .run()
  getSqlite()
    .prepare(
      "INSERT INTO health_issues(id,check_id,root_type,root_id,category,severity,detector_origin,review_status,resolution,availability,created_at,updated_at,reason_code,version,identity_key) VALUES(?,'check-id','source','same-id','processing','error','detector','unreviewed','open','available',1,1,'PROCESSING_FAILED',0,'fixture-issue')"
    )
    .run(issueId)
  getSqlite().pragma('wal_checkpoint(TRUNCATE)')
  copyFileSync(join(active, 'jiwei.db'), join(fixture.dir, 'seed.db'))
  copyFileSync(join(active, 'jiwei.db'), join(clone, 'jiwei.db'))
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: active,
      vaults: [
        { id: 'active', name: 'Active', path: active },
        { id: 'clone', name: 'Clone', path: clone }
      ]
    })
  )
})
beforeEach(() => {
  for (const suffix of ['', '-wal', '-shm']) rmSync(join(clone, 'jiwei.db' + suffix), { force: true })
  copyFileSync(join(fixture.dir, 'seed.db'), join(clone, 'jiwei.db'))
  setRegistry()
})
afterEach(async () => {
  await reader.waitForIdle()
})
afterAll(() => {
  closeDatabase()
  rmSync(fixture.dir, { recursive: true, force: true })
})
it('keeps the actual isolated read bundle free from live Main database, browser, queue and model execution owners', () => {
  expect(
    reader.imports.filter((file) =>
      /(?:\/services\/browser\/|\/services\/recording\.ts$|\/db\/index\.ts$|\/ai\/requestReadSession\.ts$|\/knowledgeHealth\/evaluationExecution\.ts$|\/ai\/embedding\.ts$)/.test(
        file
      )
    )
  ).toEqual([])
})
it.each(['conflicts', 'gaps'] as const)('reads an actual empty registered %s collection with an unknown total', async (kind) => {
  userId()
  const current = getSqlite(),
    before = current.prepare('SELECT total_changes() n').get(),
    foreignBefore = hashFile(join(clone, 'jiwei.db'))
  const result = await governanceView({ scope: { type: 'vault', vaultId: 'clone' }, filters: {}, kind })
  expect(result).toMatchObject({
    ok: true,
    data: {
      state: 'complete',
      synchronization: 'current',
      reasonCode: null,
      items: {
        items: [],
        nextCursor: null,
        total: { state: 'unknown', value: null },
        unavailableVaults: []
      }
    }
  })
  expect(current.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(foreignBefore)
  expect(getSqlite()).toBe(current)
})
it('reads an actual empty registered duplicate collection without treating its unknown total as zero', async () => {
  userId()
  const duplicate = await import('../governanceService'),
    current = getSqlite(),
    before = current.prepare('SELECT total_changes() n').get(),
    foreignBefore = hashFile(join(clone, 'jiwei.db'))
  expect(await duplicate.readDuplicateGroups({ vaultId: 'clone' })).toMatchObject({
    ok: true,
    data: { vaultId: 'clone', items: [], page: { returned: 0, nextCursor: null } }
  })
  expect(await governanceView({ scope: { type: 'vault', vaultId: 'clone' }, filters: {}, kind: 'duplicates' })).toMatchObject({
    ok: true,
    data: { state: 'complete', synchronization: 'current', items: { items: [], total: { state: 'unknown', value: null } } }
  })
  expect(current.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(foreignBefore)
  expect(getSqlite()).toBe(current)
})
it('rejects foreign governance writes before substituting the active database', async () => {
  userId()
  const duplicate = await import('../governanceService'),
    claim = await import('../evidenceService'),
    gap = await import('../gaps'),
    definition = await import('../evaluationService'),
    id = uuidv7(),
    current = getSqlite(),
    before = current.prepare('SELECT total_changes() n').get(),
    foreignBefore = hashFile(join(clone, 'jiwei.db'))
  const reads: [string, () => Promise<unknown>][] = [
    [
      'duplicate preview',
      () =>
        duplicate.previewDuplicateReview({
          vaultId: 'clone',
          action: { action: 'undo_review', groupId: id, expectedVersion: 1, eventId: id }
        })
    ],
    ['duplicate confirm', () => duplicate.confirmDuplicateReview({ vaultId: 'clone', previewToken: id, idempotencyKey: uuidv7() })],
    ['claim preview', () => claim.previewClaimReview({ vaultId: 'clone', action: { action: 'compare_claims', claimIds: [id, uuidv7()] } })],
    ['claim confirm', () => claim.confirmClaimReview({ vaultId: 'clone', previewToken: id, idempotencyKey: uuidv7() })],
    ['claim work', () => claim.prepareClaimModelWork({ vaultId: 'clone', claimId: id })],
    ['gap collection', () => gap.collectKnowledgeGaps({ vaultId: 'clone', runIds: [id] })],
    [
      'evaluation configuration',
      () =>
        definition.configureEvaluationDefinition({
          vaultId: 'clone',
          judgeTarget: { providerId: 'configured-provider', model: 'configured-model', effort: 'off' },
          generationBudget: { maxModelCalls: 1, maxTokens: 1, maxDurationMs: 1000, maxCost: 1, currency: 'USD' },
          judgeBudget: { maxModelCalls: 1, maxTokens: 1, maxDurationMs: 1000, maxCost: 1, currency: 'USD' }
        })
    ]
  ]
  for (const [label, read] of reads) expect(await read(), label).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(current.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(foreignBefore)
  expect(getSqlite()).toBe(current)
})
it('lists same source UUID independently under both registered vault identities', async () => {
  const result = await listSources({ scope: { type: 'all-accessible' }, filters: {} })
  expect(result).toMatchObject({
    ok: true,
    data: {
      total: { state: 'known', value: 2 },
      items: [
        { ref: { vaultId: 'active', entityType: 'source', entityId: 'same-id' } },
        { ref: { vaultId: 'clone', entityType: 'source', entityId: 'same-id' } }
      ]
    }
  })
})
it('reports independent never-checked statistics for both readable registered clones', async () => {
  const result = await summary({ scope: { type: 'all-accessible' }, filters: {} })
  expect(result).toMatchObject({
    ok: true,
    data: {
      vaults: [
        { vaultId: 'active', issueCount: { state: 'unknown', value: null } },
        { vaultId: 'clone', issueCount: { state: 'unknown', value: null } }
      ],
      unavailableVaults: []
    }
  })
})

// The outer test allows the reader's full five-second budget to elapse before checking its result.
it('reads the same source ID as independent graph roots from both actual registered domain owners without writes', async () => {
  userId()
  const connection = getSqlite(),
    before = connection.prepare('SELECT total_changes() n').get(),
    foreign = readFileSync(join(clone, 'jiwei.db')),
    result = await governanceView({ scope: { type: 'all-accessible' }, filters: {}, kind: 'graph_layers' })
  expect(result).toMatchObject({
    ok: true,
    data: {
      state: 'partial',
      synchronization: 'unknown',
      reasonCode: 'LINEAGE_COVERAGE_PARTIAL',
      items: {
        total: { state: 'unknown', value: null },
        unavailableVaults: [],
        nextCursor: null,
        items: [
          { type: 'graph_layers', refs: [{ vaultId: 'active', entityType: 'source', entityId: 'same-id' }], edges: [] },
          { type: 'graph_layers', refs: [{ vaultId: 'clone', entityType: 'source', entityId: 'same-id' }], edges: [] }
        ]
      }
    }
  })
  expect(getSqlite()).toBe(connection)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(readFileSync(join(clone, 'jiwei.db')).equals(foreign), 'foreign database bytes changed').toBe(true)
}, 10_000)

import { reviewIssue } from '../issues'
import { startCheck } from '../checks'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
const issueId = '019a0000-0000-7000-8000-000000000020'
it('rejects all-accessible review intent before a clone issue can mutate current state', async () => {
  const result = await reviewIssue({
    scope: { type: 'all-accessible' },
    ref: { vaultId: 'active', entityType: 'source', entityId: 'same-id' },
    issueId,
    expectedVersion: 0,
    decision: 'confirmed'
  } as unknown as HealthInput<'reviewIssue'>)
  expect(result).toMatchObject({ ok: false, error: { code: 'READ_ONLY_SCOPE' } })
})
it('rejects all-accessible check intent even if every supplied root happens to be active', async () => {
  expect(
    await startCheck({
      scope: { type: 'all-accessible' },
      selection: { type: 'ids', refs: [{ vaultId: 'active', entityType: 'source', entityId: 'same-id' }] },
      detectorSet: ['processing']
    } as unknown as HealthInput<'startCheck'>)
  ).toMatchObject({ ok: false, error: { code: 'READ_ONLY_SCOPE' } })
})

import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { addAttachmentOrigins } from '../../../lib/attachmentOrigins'
import { jsonToYState } from '../../../lib/yjson'
import { listIssues } from '../issues'
function setRegistry(extra: { id: string; name: string; path: string }[] = []) {
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: active,
      vaults: [{ id: 'active', name: 'Active', path: active }, { id: 'clone', name: 'Clone', path: clone }, ...extra]
    })
  )
}
function mutateClone(run: (db: Database.Database) => void) {
  const db = new Database(join(clone, 'jiwei.db'))
  registerPayloadFunctions(db)
  try {
    run(db)
    db.pragma('wal_checkpoint(TRUNCATE)')
  } finally {
    db.close()
  }
}
const hashFile = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const foreign = { scope: { type: 'vault' as const, vaultId: 'clone' }, filters: {} }
function snapshotReader() {
  const configFile = join(fixture.dir, 'jiwei-config.json'),
    stamp = registryDigest(readHealthRegistry(configFile)),
    connection = openKnowledgeConnection(join(clone, 'jiwei.db'), { readonly: true })
  connection.pragma('query_only=ON')
  return { connection, assert: () => assertRegisteredRead(connection, configFile, 'clone', stamp) }
}

it('keeps quiet one-shot read freshness stable across close/reopen and an empty WAL lifecycle', () => {
  const before = hashFile(join(clone, 'jiwei.db')),
    read = () => {
      const { connection, assert } = snapshotReader()
      try {
        return readRegisteredSnapshot(connection, assert, () => connection.prepare("SELECT title FROM sources WHERE id='same-id'").get())
      } finally {
        connection.close()
      }
    },
    first = read(),
    second = read()
  expect(first.value).toEqual(second.value)
  expect(first.changeStamp).toBe(second.changeStamp)
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(before)
})

it('rejects an overlapping real WAL commit and observes checkpoint/removal without read-side writes', () => {
  const { connection, assert } = snapshotReader(),
    writer = openKnowledgeConnection(join(clone, 'jiwei.db'))
  registerPayloadFunctions(writer)
  writer.pragma('journal_mode=WAL')
  try {
    const initial = readRegisteredSnapshot(connection, assert, () =>
      connection.prepare("SELECT title FROM sources WHERE id='same-id'").get()
    )
    expect(() =>
      readRegisteredSnapshot(connection, assert, () => {
        const old = connection.prepare("SELECT title FROM sources WHERE id='same-id'").get()
        writer.prepare("UPDATE sources SET title='Actual concurrent WAL commit' WHERE id='same-id'").run()
        expect(connection.prepare("SELECT title FROM sources WHERE id='same-id'").get()).toEqual(old)
        return old
      })
    ).toThrow('STALE_INPUT')
    const committed = readRegisteredSnapshot(connection, assert, () =>
      connection.prepare("SELECT title FROM sources WHERE id='same-id'").get()
    )
    expect(committed.value).toEqual({ title: 'Actual concurrent WAL commit' })
    expect(committed.walState).toBe('frames')
    expect(committed.changeStamp).not.toBe(initial.changeStamp)
    writer.pragma('wal_checkpoint(TRUNCATE)')
    const checkpointed = readRegisteredSnapshot(connection, assert, () =>
      connection.prepare("SELECT title FROM sources WHERE id='same-id'").get()
    )
    expect(checkpointed.walState).not.toBe('frames')
    expect(checkpointed.changeStamp).not.toBe(committed.changeStamp)
    writer.close()
    connection.close()
    const reopened = snapshotReader()
    try {
      const quiet = readRegisteredSnapshot(reopened.connection, reopened.assert, () =>
        reopened.connection.prepare("SELECT title FROM sources WHERE id='same-id'").get()
      )
      expect(quiet.value).toEqual(checkpointed.value)
      expect(quiet.changeStamp).toBe(checkpointed.changeStamp)
    } finally {
      reopened.connection.close()
    }
  } finally {
    if (writer.open) writer.close()
    if (connection.open) connection.close()
  }
  expect(() => readRegisteredSnapshot(connection, assert, () => null)).toThrow('READ_ONLY_SCOPE')
})

it('refuses the old attested reader after in-place replacement and distinguishes the newly opened physical file', () => {
  const { connection, assert } = snapshotReader()
  let previous: string
  try {
    previous = readRegisteredSnapshot(connection, assert, () => null).changeStamp
    const replacement = join(clone, 'replacement.db')
    copyFileSync(join(fixture.dir, 'seed.db'), replacement)
    renameSync(replacement, join(clone, 'jiwei.db'))
    expect(() => readRegisteredSnapshot(connection, assert, () => null)).toThrow('UNTRUSTED_VAULT')
  } finally {
    connection.close()
  }
  const reopened = snapshotReader()
  try {
    expect(readRegisteredSnapshot(reopened.connection, reopened.assert, () => null).changeStamp).not.toBe(previous!)
  } finally {
    reopened.connection.close()
  }
})

it('rechecks actual readonly source-receipt namespace after registry drift and refuses a closed connection', () => {
  mutateClone((db) => {
    const owner = SourceEvidenceOwnerSchema.parse({
        version: 'source-evidence-owner-v1',
        vaultId: 'clone',
        sourceId: 'same-id',
        receiptId: uuidv7()
      }),
      graph = EvidenceDependencyGraphSchema.parse({
        artifactRef: uuidv7(),
        inputProtocol: INPUT_LINEAGE_PROTOCOL,
        completeness: 'complete',
        dependencies: []
      }),
      inputUrls: string[] = [],
      saved = SourceEvidenceRecordSchema.parse({
        ...owner,
        version: 'source-evidence-v1',
        payloadHash: sourceEvidenceHash(sourceEvidenceState(db, 'same-id')),
        graph,
        graphHash: sourceEvidenceHash(graph),
        inputUrls,
        inputUrlsHash: sourceEvidenceHash(inputUrls)
      })
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(sourceEvidenceKey('same-id'), JSON.stringify(saved))
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(sourceEvidenceOwnerKey('same-id'), JSON.stringify(owner))
  })
  const configFile = join(fixture.dir, 'jiwei-config.json'),
    stamp = registryDigest(readHealthRegistry(configFile)),
    connection = openKnowledgeConnection(join(clone, 'jiwei.db'), { readonly: true }),
    before = hashFile(join(clone, 'jiwei.db')),
    assertNamespace = (vaultId: string) => {
      if (!connection.open || !connection.readonly) throw new Error('READ_ONLY_SCOPE')
      if (vaultId !== 'clone') throw new Error('RESTRICTED')
      assertRegisteredRead(connection, configFile, vaultId, stamp)
    }
  try {
    expect(readSourceEvidence(connection, 'same-id', assertNamespace).graph?.completeness).toBe('complete')
    writeFileSync(configFile, JSON.stringify({ dataDir: active, vaults: [{ id: 'active', name: 'Active', path: active }] }))
    expect(readSourceEvidence(connection, 'same-id', assertNamespace).graph?.completeness).toBe('legacy_unknown')
    expect(hashFile(join(clone, 'jiwei.db'))).toBe(before)
  } finally {
    connection.close()
    setRegistry()
  }
  expect(() => readSourceEvidence(connection, 'same-id', assertNamespace)).toThrow()
})
it('preserves foreign database bytes and current connection while reading real metadata and issue state', async () => {
  const before = hashFile(join(clone, 'jiwei.db')),
    opened = getSqlite(),
    changes = opened.prepare('SELECT total_changes() AS n').get()
  const detail = await sourceDetail({ ref: { vaultId: 'clone', entityType: 'source', entityId: 'same-id' } })
  expect(detail).toMatchObject({
    ok: true,
    data: {
      ref: { vaultId: 'clone', entityId: 'same-id' },
      sourceEpoch: expect.any(Number),
      nativeRisks: [{ id: issueId, reviewStatus: 'unreviewed', reasonCode: 'PROCESSING_FAILED' }],
      evidenceAvailability: { state: 'unavailable', reasonCode: 'READ_ONLY_EVIDENCE_UNAVAILABLE' },
      actions: expect.arrayContaining([{ action: 'check', enabled: false, reasonCode: 'READ_ONLY_SCOPE' }])
    }
  })
  expect(await listIssues(foreign)).toMatchObject({
    ok: true,
    data: { items: [{ id: issueId, ref: { vaultId: 'clone', entityId: 'same-id' } }], total: { state: 'unknown' } }
  })
  expect(getSqlite()).toBe(opened)
  expect(opened.prepare('SELECT total_changes() AS n').get()).toEqual(changes)
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(before)
})
it('keeps offline and incompatible libraries separate from measured empty sources', async () => {
  const old = join(fixture.dir, 'old')
  mkdirSync(old, { recursive: true })
  const db = new Database(join(old, 'jiwei.db'))
  db.exec('CREATE TABLE old_schema(id TEXT)')
  db.close()
  const before = hashFile(join(old, 'jiwei.db'))
  setRegistry([
    { id: 'offline', name: 'Offline', path: join(fixture.dir, 'missing') },
    { id: 'old', name: 'Old', path: old }
  ])
  expect(await summary({ scope: { type: 'all-accessible' }, filters: {} })).toMatchObject({
    ok: true,
    data: {
      vaults: [{ vaultId: 'active' }, { vaultId: 'clone' }],
      unavailableVaults: [
        { vaultId: 'offline', reasonCode: 'VAULT_UNAVAILABLE' },
        { vaultId: 'old', reasonCode: 'SCHEMA_INCOMPATIBLE' }
      ]
    }
  })
  expect(await listSources({ scope: { type: 'all-accessible' }, filters: {} })).toMatchObject({
    ok: true,
    data: {
      items: expect.any(Array),
      total: { state: 'unknown', value: null, reasonCode: 'INCOMPLETE_VAULTS' },
      unavailableVaults: expect.arrayContaining([{ vaultId: 'old', reasonCode: 'SCHEMA_INCOMPATIBLE' }])
    }
  })
  expect(hashFile(join(old, 'jiwei.db'))).toBe(before)
})
it('rejects an unregistered ID or duplicate physical registration without trusting embedded vault UUID', async () => {
  expect(await listSources({ ...foreign, scope: { type: 'vault', vaultId: 'unknown' } })).toMatchObject({
    ok: false,
    error: { code: 'VAULT_UNAVAILABLE' }
  })
  const alias = join(fixture.dir, 'alias')
  symlinkSync(clone, alias)
  setRegistry([{ id: 'alias', name: 'Duplicate', path: alias }])
  expect(await listSources(foreign)).toMatchObject({
    ok: true,
    data: {
      items: [],
      total: { state: 'unknown', value: null },
      unavailableVaults: [{ vaultId: 'clone', reasonCode: 'VAULT_UNAVAILABLE' }]
    }
  })
})
it('uses actual note provenance and private source policy before totals, preserving excluded public metadata', async () => {
  mutateClone((db) => {
    db.exec(
      "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('private','secret private','document','attachment',0,1,1,1),('excluded','safe excluded','document','library',1,1,1,1)"
    )
    db.exec("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('private-note','secret derived',1,1,1,1)")
    const original = jsonToYState({ type: 'doc', content: [] })
    db.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(
      'private-note',
      Buffer.from(addAttachmentOrigins(original, ['private'])!)
    )
  })
  const result = await listSources(foreign)
  expect(result).toMatchObject({
    ok: true,
    data: {
      total: { state: 'known', value: 2 },
      items: expect.arrayContaining([
        {
          ref: { vaultId: 'clone', entityType: 'source', entityId: 'excluded' },
          privacy: 'ai_excluded',
          title: 'safe excluded',
          format: 'document',
          sourceKind: 'document',
          capabilities: expect.any(Object),
          stages: [],
          status: 'unknown',
          issueCount: expect.any(Object),
          checkedAt: expect.any(Object)
        }
      ])
    }
  })
  expect(JSON.stringify(result)).not.toContain('secret')
  expect(await listSources({ ...foreign, filters: { search: 'secret' } })).toMatchObject({
    ok: true,
    data: { total: { state: 'known', value: 0 }, items: [] }
  })
  expect(
    await sourceDetail({ ref: { vaultId: 'clone', entityType: 'source', entityId: 'private' }, conversationId: 'live-current-owner' })
  ).toMatchObject({ ok: false, error: { code: 'READ_ONLY_SCOPE' } })
})
it('rejects foreign and all-accessible review/check writes on actual identical issue IDs without touching either database', async () => {
  const ref = { vaultId: 'clone', entityType: 'source' as const, entityId: 'same-id' },
    before = hashFile(join(clone, 'jiwei.db'))
  const current = getSqlite().prepare('SELECT review_status,version FROM health_issues WHERE id=?').get(issueId)
  expect(
    await reviewIssue({ scope: { type: 'vault', vaultId: 'clone' }, ref, issueId, decision: 'confirmed', expectedVersion: 0 })
  ).toMatchObject({ ok: false, error: { code: 'READ_ONLY_SCOPE' } })
  expect(await reviewIssue({ scope: { type: 'current' }, ref, issueId, decision: 'confirmed', expectedVersion: 0 })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  expect(
    await reviewIssue({
      scope: { type: 'all-accessible' },
      ref: { ...ref, vaultId: 'active' },
      issueId,
      decision: 'confirmed',
      expectedVersion: 0
    })
  ).toMatchObject({ ok: false, error: { code: 'READ_ONLY_SCOPE' } })
  expect(
    await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  ).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(getSqlite().prepare('SELECT review_status,version FROM health_issues WHERE id=?').get(issueId)).toEqual(current)
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(before)
})
it('rejects revoked metadata between sample and aggregate return using the final real policy/state read', async () => {
  const result = await reader.afterSample(
    'clone',
    () => listSources(foreign),
    () => mutateClone((db) => db.prepare("UPDATE sources SET space='attachment' WHERE id='same-id'").run())
  )
  expect(result).toMatchObject({
    ok: true,
    data: { items: [], total: { state: 'unknown' }, unavailableVaults: [{ vaultId: 'clone', reasonCode: 'STALE_INPUT' }] }
  })
})
it('rejects stale cursors after a causal processing event and refuses readonly filter receipts for checks', async () => {
  const input = { scope: { type: 'all-accessible' as const }, filters: {}, pageSize: 1 }
  const first = await listSources(input)
  if (!first.ok || !first.data.nextCursor || !first.data.filterSnapshotId) throw new Error('Expected real pagination')
  expect(
    await startCheck({
      scope: { type: 'current' },
      selection: { type: 'filter', filterSnapshotId: first.data.filterSnapshotId },
      detectorSet: ['processing']
    })
  ).toMatchObject({ ok: false, error: { code: 'READ_ONLY_SCOPE' } })
  expect(await listSources({ ...input, cursor: first.data.nextCursor })).toMatchObject({
    ok: true,
    data: { items: [{ ref: { vaultId: 'clone' } }] }
  })
  mutateClone((db) =>
    db.exec(
      "INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,created_at) VALUES('event','source','same-id','job',1,'parse','failed',1)"
    )
  )
  expect(await listSources({ ...input, cursor: first.data.nextCursor })).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
})
it('keeps current-vault review CAS real while refusing a mismatched root binding', async () => {
  const ref = { vaultId: 'active', entityType: 'source' as const, entityId: 'same-id' }
  expect(
    await reviewIssue({
      scope: { type: 'current' },
      ref: { ...ref, entityId: 'other-source' },
      issueId,
      decision: 'deferred',
      expectedVersion: 0
    })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(await reviewIssue({ scope: { type: 'current' }, ref, issueId, decision: 'deferred', expectedVersion: 0 })).toMatchObject({
    ok: true,
    data: { version: 1, decision: 'deferred' }
  })
  expect(await reviewIssue({ scope: { type: 'current' }, ref, issueId, decision: 'confirmed', expectedVersion: 0 })).toMatchObject({
    ok: false,
    error: { code: 'DRAFT_CONFLICT' }
  })
  expect(getSqlite().prepare('SELECT review_status,version FROM health_issues WHERE id=?').get(issueId)).toEqual({
    review_status: 'deferred',
    version: 1
  })
})

it('reads more than two registered clones without retaining child slots behind a batch barrier', async () => {
  const extras = ['third', 'fourth', 'fifth'].map((id) => {
    const path = join(fixture.dir, id)
    mkdirSync(path, { recursive: true })
    copyFileSync(join(fixture.dir, 'seed.db'), join(path, 'jiwei.db'))
    return { id, path, name: id }
  })
  setRegistry(extras)
  expect(await listSources({ scope: { type: 'all-accessible' }, filters: {} })).toMatchObject({
    ok: true,
    data: { total: { state: 'known', value: 5 }, unavailableVaults: [] }
  })
  expect(reader.live.size).toBe(0)
})
it('uses the original monotonic deadline across actual SQLite contention and excludes earlier revoked results', async () => {
  const locked = new Database(join(clone, 'jiwei.db'))
  locked.pragma('journal_mode=DELETE')
  locked.exec('BEGIN EXCLUSIVE')
  const started = performance.now()
  let ticks = 0
  const timer = setInterval(() => ticks++, 25)
  try {
    const pending = listSources({ scope: { type: 'all-accessible' }, filters: {} })
    await new Promise((resolve) => setTimeout(resolve, 250))
    getSqlite().prepare("UPDATE sources SET space='attachment' WHERE id='same-id'").run()
    const result = await pending
    expect(performance.now() - started).toBeLessThan(5900)
    expect(ticks).toBeGreaterThan(20)
    expect(result).toMatchObject({
      ok: true,
      data: {
        items: [],
        total: { state: 'unknown' },
        unavailableVaults: expect.arrayContaining([{ vaultId: 'clone', reasonCode: 'READ_TIMEOUT' }])
      }
    })
    expect(JSON.stringify(result)).not.toContain('visible clone identity')
    await reader.waitForIdle()
  } finally {
    clearInterval(timer)
    locked.exec('ROLLBACK')
    locked.close()
    getSqlite().prepare("UPDATE sources SET space='library' WHERE id='same-id'").run()
  }
}, 10_000)
it('invalidates actual registry changes after a successful sample without releasing stale metadata', async () => {
  const result = await reader.afterSample(
    'clone',
    () => listSources(foreign),
    () =>
      writeFileSync(
        join(fixture.dir, 'jiwei-config.json'),
        JSON.stringify({ dataDir: active, vaults: [{ id: 'active', name: 'Active', path: active }] })
      )
  )
  expect(result).toMatchObject({ ok: false, error: { code: 'PERMISSION_CHANGED' } })
})
it('cancels real in-flight child readers when the current connection owner closes', async () => {
  const result = await reader.afterSample('clone', () => listSources(foreign), closeDatabase)
  expect(result).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  await reader.waitForIdle()
  await openDatabase()
})
it('fails closed on a missing real source epoch and never invents a detail version', async () => {
  mutateClone((db) =>
    db.exec("DROP TRIGGER source_epoch_no_delete; DELETE FROM source_input_epochs WHERE root_type='source' AND root_id='same-id'")
  )
  expect(await sourceDetail({ ref: { vaultId: 'clone', entityType: 'source', entityId: 'same-id' } })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
})
it('rechecks proposal-derived privacy after sampling even when policy and source epochs do not change', async () => {
  mutateClone((db) => {
    db.exec(
      "INSERT INTO notes(id,title,ai_excluded,learned_at,edited_at,created_at,updated_at) VALUES('previously-public','title becomes restricted',1,1,1,1,1)"
    )
    db.exec(
      "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('private-origin','private origin','document','attachment',1,1,1)"
    )
  })
  const epochs = () => {
    const db = new Database(join(clone, 'jiwei.db'), { readonly: true })
    try {
      return {
        policy: db.prepare('SELECT epoch FROM access_policy_revision').all(),
        source: db.prepare('SELECT * FROM source_input_epochs ORDER BY root_id').all()
      }
    } finally {
      db.close()
    }
  }
  const before = epochs()
  const result = await reader.afterSample(
    'clone',
    () => listSources(foreign),
    () => {
      mutateClone((db) =>
        db
          .prepare(
            "INSERT INTO proposals(id,note_id,title,ops,op_status,created_at) VALUES('proposal','previously-public','fixture',?,'{}',1)"
          )
          .run(JSON.stringify({ attachmentSourceIds: ['private-origin'] }))
      )
      expect(epochs()).toEqual(before)
    }
  )
  expect(result).toMatchObject({
    ok: true,
    data: { items: [], total: { state: 'unknown' }, unavailableVaults: [{ vaultId: 'clone', reasonCode: 'STALE_INPUT' }] }
  })
  expect(JSON.stringify(result)).not.toContain('title becomes restricted')
})

it('rejects duplicate physical hard links and malformed registered authority without opening arbitrary paths', async () => {
  const linked = join(fixture.dir, 'hardlink')
  mkdirSync(linked)
  linkSync(join(clone, 'jiwei.db'), join(linked, 'jiwei.db'))
  setRegistry([{ id: 'linked', name: 'Linked', path: linked }])
  expect(await listSources(foreign)).toMatchObject({
    ok: true,
    data: { items: [], unavailableVaults: [{ vaultId: 'clone', reasonCode: 'VAULT_UNAVAILABLE' }] }
  })
  writeFileSync(join(fixture.dir, 'jiwei-config.json'), '{malformed')
  expect(await listSources(foreign)).toMatchObject({ ok: false, error: { code: 'VAULT_UNAVAILABLE' } })
})
it('rejects a modern-looking incompatible health table without migration or repair', async () => {
  mutateClone((db) => db.exec('ALTER TABLE health_issues RENAME COLUMN reason_code TO old_reason'))
  const before = hashFile(join(clone, 'jiwei.db'))
  expect(await listSources(foreign)).toMatchObject({
    ok: true,
    data: { items: [], total: { state: 'unknown' }, unavailableVaults: [{ vaultId: 'clone', reasonCode: 'SCHEMA_INCOMPATIBLE' }] }
  })
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(before)
})
it('keeps current-vault detail on its genuine active owner when the boot registry omits the optional dataDir', async () => {
  const registry = JSON.parse(readFileSync(join(fixture.dir, 'jiwei-config.json'), 'utf8'))
  delete registry.dataDir
  writeFileSync(join(fixture.dir, 'jiwei-config.json'), JSON.stringify(registry))
  expect(await sourceDetail({ ref: { vaultId: 'active', entityType: 'source', entityId: 'same-id' } })).toMatchObject({
    ok: true,
    data: { actions: expect.arrayContaining([{ action: 'check', enabled: true, reasonCode: null }]) }
  })
})

it('uses full readonly membership for formats and globally prioritizes foreign issues before pagination', async () => {
  const urgent = '019b0000-0000-7000-8000-000000000060'
  // Independent active observation: earlier tests legitimately review the seed issue.
  getSqlite()
    .prepare(
      "INSERT INTO health_issues(id,check_id,root_type,root_id,category,severity,detector_origin,review_status,resolution,availability,created_at,updated_at,reason_code,version) VALUES(?,'check-id','source','same-id','processing','error','detector','unreviewed','open','available',1,1,'PROCESSING_FAILED',0)"
    )
    .run(urgent)
  mutateClone((db) => {
    for (let i = 0; i < 61; i++) {
      db.prepare(
        "INSERT INTO sources(id,title,kind,space,original_name,accessed_at,created_at,updated_at) VALUES(?,?,'document','library',?,1,1,1)"
      ).run(`format-${i}`, `Generated ${i}`, i < 55 ? 'local.pdf' : 'local.docx')
      db.prepare(
        "INSERT INTO health_issues(id,check_id,root_type,root_id,category,severity,detector_origin,review_status,resolution,availability,created_at,updated_at,reason_code,version) VALUES(?,'check-id','source','same-id','processing',?,'detector','unreviewed','open','available',1,1,'PROCESSING_FAILED',0)"
      ).run(`019b0000-0000-7000-8000-${String(i).padStart(12, '0')}`, i === 60 ? 'error' : 'info')
    }
    db.prepare(
      "INSERT INTO sources(id,title,kind,space,original_name,accessed_at,created_at,updated_at) VALUES('private-extra','private','document','attachment','hidden.xlsx',1,1,1)"
    ).run()
  })
  const before = hashFile(join(clone, 'jiwei.db'))
  const result = await summary(foreign)
  expect(result).toMatchObject({
    ok: true,
    data: {
      vaults: [
        {
          vaultId: 'clone',
          formatCounts: [
            { format: 'document', count: { value: 1, unit: 'source' } },
            { format: 'docx', count: { value: 6, unit: 'source' } },
            { format: 'pdf', count: { value: 55, unit: 'source' } }
          ],
          tasksAvailability: { state: 'unavailable' }
        }
      ]
    }
  })
  const page = await listIssues({ scope: { type: 'all-accessible' }, filters: {}, pageSize: 50 })
  if (!page.ok) throw new Error('Expected registered list')
  expect(page.data.items).toHaveLength(50)
  expect(page.data.items.slice(0, 3)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: urgent, ref: { vaultId: 'active', entityType: 'source', entityId: 'same-id' } }),
      expect.objectContaining({ id: urgent, ref: { vaultId: 'clone', entityType: 'source', entityId: 'same-id' } })
    ])
  )
  expect(page.data.nextCursor).not.toBeNull()
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(before)
})

it('reads actual foreign body evidence through isolated readonly children without current-vault substitution or writes', async () => {
  const { registeredPreview } = await import('../vaultReader')
  mutateClone((db) =>
    db.exec(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,text,locator,hash,created_at,updated_at) VALUES('foreign-segment','same-id',0,'paragraph','Foreign only body','{}','fixture',1,1)"
    )
  )
  const before = hashFile(join(clone, 'jiwei.db')),
    opened = getSqlite(),
    input = { ref: { vaultId: 'clone', entityType: 'source' as const, entityId: 'same-id' }, view: 'machine' as const }
  const result = await registeredPreview({ input })
  expect(result.preview?.view).toMatchObject({
    ref: input.ref,
    revisionId: null,
    identity: { kind: 'captured_current' },
    reading: { rows: [{ id: 'foreign-segment', text: 'Foreign only body' }] }
  })
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(before)
  expect(getSqlite()).toBe(opened)
  expect(opened.prepare("SELECT * FROM source_segments WHERE id='foreign-segment'").get()).toBeUndefined()
  mutateClone((db) => db.exec("UPDATE sources SET space='attachment' WHERE id='same-id'"))
  await expect(registeredPreview({ input, expected: result.preview!.binding })).rejects.toThrow('RESTRICTED')
})

async function seedForeignGovernance(extraRevisions = 25) {
  const ref = { vaultId: 'clone', entityType: 'source' as const, entityId: 'same-id' },
    actor = userId(),
    revisions: string[] = [],
    citationId = uuidv7(),
    configFile = join(fixture.dir, 'jiwei-config.json'),
    originalRegistry = readFileSync(configFile)
  let db: Database.Database
  let foreignRunId: string
  let expected: ReturnType<GovernanceReader['lineage']>
  // Seed through a fresh selected Main module graph, as on relaunch. The DB
  // owner's dataDir is intentionally immutable for one process lifetime.
  // Registered reads below keep the original active graph and never switch it.
  closeDatabase()
  writeFileSync(configFile, JSON.stringify({ ...JSON.parse(originalRegistry.toString()), dataDir: clone }))
  let producer: typeof import('../../../db') | undefined
  try {
    vi.resetModules()
    producer = await import('../../../db')
    await producer.openDatabase()
    db = producer.getSqlite()
    const [
      { publishSelectedFixture },
      { representationBundle },
      { RepresentationStore },
      { createRequestReadSession },
      { retrieve },
      { beginChatTrace },
      { GovernanceReader },
      { registerPayloadFunctions, putDerivedPayload, payloadHash, payloadScopeKey }
    ] = await Promise.all([
      import('../../ai/__tests__/selectedRetrievalFixture'),
      import('../../ai/__tests__/representationFixture'),
      import('../../ai/representationStore'),
      import('../../ai/requestReadSession'),
      import('../../ai/retrieve'),
      import('../traces'),
      import('../governance'),
      import('../../../db/derivedPayloads')
    ])
    registerPayloadFunctions(db)
    db.exec(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,text,locator,hash,created_at,updated_at) VALUES('foreign-lineage-segment','same-id',0,'paragraph','Foreign lineage body','{}','fixture',1,1)"
    )
    db.exec(
      "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('foreign-other-input','Other actual requested source','file','library',1,1,1)"
    )
    const otherInput = { vaultId: 'clone', entityType: 'source' as const, entityId: 'foreign-other-input' }
    const selected = publishSelectedFixture(db, 'clone', ref, 'foreign-lineage-segment', 'Foreign lineage body'),
      store = new RepresentationStore({ connection: db, vaultId: 'clone' })
    const evidenceId = uuidv7(),
      body = putDerivedPayload(db, selected.bundle.scope, Buffer.from('Foreign lineage body'))
    db.exec(
      "INSERT INTO conversations(id,created_at,updated_at) VALUES('foreign-public-chat',1,1); INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('foreign-public-message','foreign-public-chat','assistant','FOREIGN_PRIVATE_ANSWER_NEVER_METADATA','done',1,1)"
    )
    db.prepare(
      `INSERT INTO evidence_snapshots(id,payload_scope_key,vault_id,root_type,root_id,revision_id,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,availability,created_at)
      VALUES(?,?,'clone','source','same-id',?,'machine',?,?,'data','{}','{}',?,'available',1)`
    ).run(
      evidenceId,
      payloadScopeKey(selected.bundle.scope),
      selected.bundle.revision.id,
      JSON.stringify(selected.bundle.sourceIR.nodes[0].nativeRefs),
      payloadHash('Foreign lineage body'),
      body
    )
    db.prepare(
      "INSERT INTO citation_entries(id,scope_type,scope_id,citation_no,evidence_id,content_hash,retired,created_at) VALUES(?,'message','foreign-public-message',1,?,?,0,1)"
    ).run(citationId, evidenceId, payloadHash('Foreign lineage body'))
    const questionId = uuidv7()
    db.prepare(
      "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES(?,'foreign-public-chat','user','Foreign lineage body','done',1,1)"
    ).run(questionId)
    db.prepare("UPDATE messages SET context=? WHERE id='foreign-public-message'").run(JSON.stringify({ userMessageId: questionId }))
    const session = createRequestReadSession(
      { connection: db, vaultId: 'clone' },
      {
        requestedHardScope: [ref, otherInput],
        currentSupplements: [],
        conversationId: 'foreign-public-chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      { query: { text: 'Foreign lineage body' } }
    )
    const trace = beginChatTrace(session, 'foreign-public-message', payloadHash('foreign-captured-query-configuration'), () => [
      ref,
      otherInput
    ])
    try {
      const result = await retrieve('Foreign lineage body', { type: 'all' }, 8, {}, undefined, undefined, {
        readSession: session,
        traceSink: { emit: trace.retrieval }
      })
      expect(result.method).toBe('lexical')
      expect(result.hits.length).toBeGreaterThan(0)
      const finished = trace.finish('done')
      expect(finished.retentionState).toBe('available')
      foreignRunId = finished.runId
    } finally {
      session.release()
    }
    revisions.push(selected.bundle.revision.id)
    for (let index = 0; index < extraRevisions; index++) {
      const bundle = representationBundle(db, 'clone', { root: ref, nativeId: 'foreign-lineage-segment' })
      bundle.scope = selected.bundle.scope
      bundle.sourceIR.nodes[0].nativeRefs[0].location = {
        kind: 'native',
        recordId: 'foreign-lineage-segment',
        precision: 'unit',
        revisionId: bundle.revision.id,
        validationStatus: 'verified'
      }
      bundle.units[0].stableOwner = { type: 'segment', id: 'foreign-lineage-segment' }
      bundle.nativeMappings[0] = { nodeId: bundle.sourceIR.nodes[0].id, type: 'segment', id: 'foreign-lineage-segment' }
      store.writeRevision(bundle)
      revisions.push(bundle.revision.id)
    }
    expected = new GovernanceReader(db, 'clone', actor).lineage({ ref })
    db.pragma('wal_checkpoint(TRUNCATE)')
  } finally {
    producer?.closeDatabase()
    writeFileSync(configFile, originalRegistry)
    await openDatabase()
  }
  return { ref, actor, revisions, citationId, foreignRunId: foreignRunId!, expected: expected! }
}

// Each of the six dependent calls has its own five-second production budget.
it('reads real foreign revision and publication lineage through isolated owners and keeps continuations in Main', async () => {
  const { ref, revisions, citationId, foreignRunId, expected } = await seedForeignGovernance()
  const before = hashFile(join(clone, 'jiwei.db')),
    opened = getSqlite(),
    changes = opened.prepare('SELECT total_changes() n').get(),
    first = await lineage({ ref })
  expect(first.ok, first.ok ? 'Foreign lineage available' : first.error.code).toBe(true)
  expect(first).toMatchObject({ ok: true, data: { subject: { visibility: 'available' }, items: expected!.items } })
  if (!first.ok || !first.data.nextCursor) throw new Error('Expected a genuine foreign continuation')
  expect(first.data.nextCursor).not.toBe(expected!.nextCursor)
  const next = await lineage({ ref, cursor: first.data.nextCursor })
  if (!next.ok) throw new Error(JSON.stringify(next))
  expect(next.data.items.length).toBeGreaterThan(0)
  expect(next.data.items.some((item) => first.data.items.some((previous) => previous.id === item.id))).toBe(false)
  expect([...first.data.items, ...next.data.items]).toContainEqual(
    expect.objectContaining({
      to: { type: 'citation', vaultId: 'clone', citationEntryId: citationId, scopeType: 'message', scopeId: 'foreign-public-message' },
      relation: 'contains',
      reasonCode: 'REGISTRATION_NOT_ACTUAL_CITATION_PROOF'
    })
  )
  expect([...first.data.items, ...next.data.items].some((item) => item.relation === 'cited_by')).toBe(false)
  expect(
    [...first.data.items, ...next.data.items].some((item) => item.to.type === 'run' && item.to.runId === foreignRunId!),
    'Actual retained foreign run must be independently readable'
  ).toBe(true)
  expect([...first.data.items, ...next.data.items]).toContainEqual(
    expect.objectContaining({
      to: { type: 'run', vaultId: 'clone', runId: foreignRunId! },
      relation: 'bound_to',
      reasonCode: 'FIXED_MANIFEST_NOT_SOURCE_USE_PROOF'
    })
  )
  expect(
    [...first.data.items, ...next.data.items].some(
      (item) => item.relation === 'retrieved_in' && item.to.type === 'run' && item.to.runId === foreignRunId!
    )
  ).toBe(true)
  expect(JSON.stringify([first, next])).not.toMatch(/Foreign lineage body|visible clone identity|FOREIGN_PRIVATE_ANSWER_NEVER_METADATA/)
  const past = await history({ ref })
  expect(past).toMatchObject({ ok: true, data: { items: expect.arrayContaining([expect.objectContaining({ action: 'parse' })]) } })
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(before)
  expect(opened.prepare('SELECT total_changes() n').get()).toEqual(changes)
  expect(opened.prepare('SELECT 1 FROM representation_revisions WHERE id=?').get(revisions[0])).toBeUndefined()
  mutateClone((connection) => connection.exec("UPDATE sources SET ai_excluded=1 WHERE id='foreign-other-input'"))
  const related = await lineage({ ref, revisionId: revisions[0] })
  expect(related).toMatchObject({
    ok: true,
    data: {
      subject: { visibility: 'available' },
      coverage: { reasonCodes: expect.arrayContaining(['RELATED_RECORDS_NOT_DISCLOSED']) },
      nextCursor: null
    }
  })
  expect(JSON.stringify(related)).not.toContain(foreignRunId!)
  expect(opened.prepare('SELECT total_changes() n').get()).toEqual(changes)
  mutateClone((connection) => connection.exec("UPDATE sources SET ai_excluded=1 WHERE id='same-id'"))
  expect(await lineage({ ref, cursor: first.data.nextCursor })).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(await lineage({ ref })).toMatchObject({
    ok: true,
    data: { subject: { visibility: 'restricted' }, items: [], total: { state: 'unknown' } }
  })
}, 35_000)

it('rejects a foreign governance result when its source is revoked between the actual sample and verification children', async () => {
  userId()
  const ref = { vaultId: 'clone', entityType: 'source' as const, entityId: 'same-id' }
  const result = await reader.afterSample(
    'clone',
    () => lineage({ ref }),
    () => mutateClone((connection) => connection.exec("UPDATE sources SET ai_excluded=1 WHERE id='same-id'"))
  )
  expect(result).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
})

it('applies one graph node budget across actual vaults and resumes the unconsumed namespace without repeating a root', async () => {
  userId()
  const input = { scope: { type: 'all-accessible' as const }, filters: {}, kind: 'graph_layers' as const, nodeLimit: 1 },
    opened = getSqlite(),
    before = opened.prepare('SELECT total_changes() n').get(),
    foreignBefore = hashFile(join(clone, 'jiwei.db')),
    first = await governanceView(input)
  expect(first).toMatchObject({
    ok: true,
    data: {
      state: 'partial',
      reasonCode: 'GRAPH_NODE_LIMIT',
      items: { items: [{ refs: [{ vaultId: 'active', entityId: 'same-id' }], edges: [] }], unavailableVaults: [] }
    }
  })
  if (!first.ok || !first.data.items.nextCursor) throw new Error('Expected global graph continuation')
  const cursor = first.data.items.nextCursor,
    next = await governanceView({ ...input, cursor })
  expect(next).toMatchObject({
    ok: true,
    data: { items: { items: [{ refs: [{ vaultId: 'clone', entityId: 'same-id' }], edges: [] }], nextCursor: null } }
  })
  expect(await governanceView({ ...input, filters: { search: 'visible' }, cursor })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  expect(await governanceView({ ...input, nodeLimit: 2, cursor })).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(opened.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(foreignBefore)
  expect(getSqlite()).toBe(opened)
  closeDatabase()
  await openDatabase()
  expect(await governanceView({ ...input, cursor })).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
})

it('renders actual foreign revision and retained-run graph edges and rejects a continued graph after indirect input revocation', async () => {
  const { ref, revisions, foreignRunId } = await seedForeignGovernance(1),
    input = { ...foreign, filters: { search: 'visible clone identity' }, kind: 'graph_layers' as const },
    opened = getSqlite(),
    before = opened.prepare('SELECT total_changes() n').get(),
    foreignBefore = hashFile(join(clone, 'jiwei.db')),
    result = await governanceView(input)
  expect(result.ok, JSON.stringify(result)).toBe(true)
  if (!result.ok) throw new Error(result.error.code)
  expect(result.data.items.unavailableVaults).toEqual([])
  expect(result.data.items.items).toHaveLength(1)
  const graph = result.data.items.items[0]
  if (graph.type !== 'graph_layers') throw new Error('Expected actual graph item')
  expect(graph.refs).toEqual([ref])
  expect(graph.edges).toContainEqual(
    expect.objectContaining({ to: { type: 'revision', ref, revisionId: revisions[0] }, relation: 'derived_from' })
  )
  expect(graph.edges).toContainEqual(
    expect.objectContaining({ to: { type: 'run', vaultId: 'clone', runId: foreignRunId }, relation: 'retrieved_in' })
  )
  expect(graph.edges.some((edge) => edge.relation === 'cited_by')).toBe(false)
  expect(JSON.stringify(result)).not.toMatch(/Foreign lineage body|visible clone identity|FOREIGN_PRIVATE_ANSWER_NEVER_METADATA/)
  expect(opened.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(hashFile(join(clone, 'jiwei.db'))).toBe(foreignBefore)

  const paged = await governanceView({ ...foreign, kind: 'graph_layers', pageSize: 1 })
  if (!paged.ok || !paged.data.items.nextCursor) throw new Error('Expected actual source-row continuation')
  mutateClone((connection) => connection.exec("UPDATE sources SET ai_excluded=1 WHERE id='foreign-other-input'"))
  expect(await governanceView({ ...foreign, kind: 'graph_layers', pageSize: 1, cursor: paged.data.items.nextCursor })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  const current = await governanceView(input)
  expect(current).toMatchObject({ ok: true, data: { items: { items: [{ refs: [ref] }], unavailableVaults: [] } } })
  expect(JSON.stringify(current)).not.toContain(foreignRunId)
  expect(opened.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('rejects actual foreign graph changes between the sample and verification instead of disclosing a stale window', async () => {
  userId()
  const input = { ...foreign, kind: 'graph_layers' as const }
  const result = await reader.afterSample(
    'clone',
    () => governanceView(input),
    () => mutateClone((connection) => connection.exec("UPDATE sources SET ai_excluded=1 WHERE id='same-id'"))
  )
  expect(result).toMatchObject({
    ok: true,
    data: {
      state: 'unknown',
      synchronization: 'unknown',
      items: { items: [], nextCursor: null, unavailableVaults: [{ vaultId: 'clone', reasonCode: 'STALE_INPUT' }] }
    }
  })
  expect(JSON.stringify(result)).not.toContain('same-id')
})

it('advances denied raw graph rows without starving another vault or skipping the next readable current root', async () => {
  userId()
  const opened = getSqlite(),
    input = { scope: { type: 'all-accessible' as const }, filters: {}, kind: 'graph_layers' as const, pageSize: 1 }
  opened.exec(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('000-denied-graph','DENIED_GRAPH_TITLE','document','library',1,1,1,1)"
  )
  const before = opened.prepare('SELECT total_changes() n').get(),
    foreignBefore = hashFile(join(clone, 'jiwei.db'))
  try {
    const first = await governanceView(input)
    expect(first).toMatchObject({
      ok: true,
      data: {
        state: 'partial',
        items: { items: [{ refs: [{ vaultId: 'clone', entityId: 'same-id' }] }], unavailableVaults: [] }
      }
    })
    if (!first.ok || !first.data.items.nextCursor) throw new Error('Expected raw source-row continuation')
    const next = await governanceView({ ...input, cursor: first.data.items.nextCursor })
    expect(next).toMatchObject({
      ok: true,
      data: { items: { items: [{ refs: [{ vaultId: 'active', entityId: 'same-id' }] }], nextCursor: null } }
    })
    expect(JSON.stringify([first, next])).not.toMatch(/000-denied-graph|DENIED_GRAPH_TITLE/)
    expect(opened.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(hashFile(join(clone, 'jiwei.db'))).toBe(foreignBefore)
  } finally {
    opened.prepare("DELETE FROM sources WHERE id='000-denied-graph'").run()
  }
})

it('invalidates foreign graph continuation after a real WAL-only domain commit without source or policy epoch changes', async () => {
  const { citationId } = await seedForeignGovernance(0),
    input = { ...foreign, kind: 'graph_layers' as const, pageSize: 1 },
    writer = openKnowledgeConnection(join(clone, 'jiwei.db'))
  registerPayloadFunctions(writer)
  writer.pragma('journal_mode=WAL')
  try {
    const first = await governanceView(input)
    if (!first.ok || !first.data.items.nextCursor) throw new Error('Expected graph continuation before WAL commit')
    const epochs = () => [
        writer.prepare('SELECT epoch FROM access_policy_revision').all(),
        writer.prepare('SELECT * FROM source_input_epochs ORDER BY root_id').all()
      ],
      before = epochs()
    writer.prepare('UPDATE citation_entries SET retired=1 WHERE id=?').run(citationId)
    expect(epochs()).toEqual(before)
    expect(await governanceView({ ...input, cursor: first.data.items.nextCursor })).toMatchObject({
      ok: false,
      error: { code: 'STALE_INPUT' }
    })
  } finally {
    writer.close()
  }
})

it('binds actual graph continuation to the registered vault set even when the selected roots remain readable', async () => {
  userId()
  const input = { scope: { type: 'all-accessible' as const }, filters: {}, kind: 'graph_layers' as const, pageSize: 1 },
    first = await governanceView(input)
  if (!first.ok || !first.data.items.nextCursor) throw new Error('Expected graph continuation before registry drift')
  setRegistry([{ id: 'offline-graph', name: 'Offline', path: join(fixture.dir, 'offline-graph') }])
  try {
    expect(await governanceView({ ...input, cursor: first.data.items.nextCursor })).toMatchObject({
      ok: false,
      error: { code: 'STALE_INPUT' }
    })
  } finally {
    setRegistry()
  }
})

it('binds graph cursors to the actual current actor without initializing or caching a read-side user identity', async () => {
  const input = { scope: { type: 'all-accessible' as const }, filters: {}, kind: 'graph_layers' as const, pageSize: 1 }
  closeDatabase()
  let graph: typeof import('../../../db') | undefined
  let connection: Database.Database | undefined
  let previous: string | undefined
  try {
    vi.resetModules()
    graph = await import('../../../db')
    await graph.openDatabase()
    connection = graph.getSqlite()
    const { governanceView: read } = await import('../governanceView')
    previous = (connection.prepare("SELECT value FROM meta WHERE key='user_id'").get() as { value: string } | undefined)?.value
    connection
      .prepare("INSERT INTO meta(key,value) VALUES('user_id','graph-reader-a') ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run()
    const first = await read(input)
    if (!first.ok || !first.data.items.nextCursor) throw new Error('Expected graph actor-bound continuation')
    connection.prepare("UPDATE meta SET value='graph-reader-b' WHERE key='user_id'").run()
    const before = connection.prepare('SELECT total_changes() n').get()
    expect(await read({ ...input, cursor: first.data.items.nextCursor })).toMatchObject({
      ok: false,
      error: { code: 'STALE_INPUT' }
    })
    expect(await read(input)).toMatchObject({ ok: true, data: { items: { unavailableVaults: [] } } })
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  } finally {
    if (connection?.open) {
      if (previous === undefined) connection.prepare("DELETE FROM meta WHERE key='user_id'").run()
      else connection.prepare("UPDATE meta SET value=? WHERE key='user_id'").run(previous)
      graph?.closeDatabase()
    }
    await openDatabase()
  }
})
