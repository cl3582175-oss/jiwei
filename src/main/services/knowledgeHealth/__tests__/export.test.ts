import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
const fixture = vi.hoisted(() => ({
  dir: '',
  save: vi.fn(),
  consent: vi.fn(),
  warnings: vi.fn(),
  errors: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>()
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    on() {},
    once() {},
    relaunch() {},
    exit() {}
  },
  dialog: {
    showSaveDialog: (...args: unknown[]) => fixture.save(...args),
    showMessageBox: (...args: unknown[]) => fixture.consent(...args)
  },
  ipcMain: { on() {}, handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => fixture.handlers.set(name, handler) },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null }
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('electron-log/main', () => ({
  default: { info() {}, warn: (...args: unknown[]) => fixture.warnings(...args), error: (...args: unknown[]) => fixture.errors(...args) }
}))
import { closeDatabase, getSqlite, openDatabase } from '../../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload } from '../../../db/derivedPayloads'
import { publishSelectedFixture } from '../../ai/__tests__/selectedRetrievalFixture'
import { exportHealth } from '../export'
import { createKnowledgeAccess } from '../access'
import { capabilities, eachCapability } from '@shared/capabilities'
fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-health-export-'))
const vaultPath = join(fixture.dir, 'vault')
const destination = join(fixture.dir, 'output.json')
const root = { vaultId: 'vault', entityType: 'source', entityId: 'source' } as const
const input = { vaultId: 'vault', targetRef: { type: 'source', ref: root }, phase: { type: 'preview' } } as const
beforeEach(async () => {
  closeDatabase()
  rmSync(vaultPath, { recursive: true, force: true })
  rmSync(destination, { recursive: true, force: true })
  mkdirSync(vaultPath)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: vaultPath, vaults: [{ id: 'vault', name: 'Fixture', path: vaultPath }] })
  )
  await openDatabase()
  const db = getSqlite()
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('vault_id','vault')").run()
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('source','sensitive-title','file','library',0,1,1,1)"
  ).run()
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,heading,hash,created_at,updated_at) VALUES('segment','source',0,'text','{}','sensitive-body','','hash',1,1)"
  ).run()
  const selected = publishSelectedFixture(db, 'vault', root, 'segment', 'sensitive-body')
  const body = putDerivedPayload(db, selected.bundle.scope, Buffer.from('sensitive-body'))
  db.prepare(
    'INSERT INTO evidence_snapshots(id,vault_id,root_type,root_id,revision_id,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,availability,created_at,payload_scope_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    uuidv7(),
    'vault',
    'source',
    'source',
    selected.bundle.revision.id,
    'text',
    '[]',
    payloadHash('sensitive-body'),
    'data',
    '{}',
    '{}',
    body,
    'available',
    1,
    payloadScopeKey(selected.bundle.scope)
  )
  fixture.save.mockReset().mockResolvedValue({ canceled: false, filePath: destination })
  fixture.consent.mockReset().mockResolvedValue({ response: 1 })
})
afterAll(() => {
  closeDatabase()
  rmSync(fixture.dir, { recursive: true, force: true })
})
async function preview(mode: 'safe_summary' | 'full_authorized_evidence' = 'safe_summary') {
  const result = await exportHealth({ ...input, mode })
  expect(result.ok, JSON.stringify(result)).toBe(true)
  if (!result.ok || result.data.state !== 'preview') throw new Error('preview failed')
  return { ...input, mode, phase: { type: 'confirm' as const, previewToken: result.data.preview.previewToken, idempotencyKey: uuidv7() } }
}
it('activates genuine export and preferences in the existing generated bridge and defaults to safe summary', async () => {
  expect([...eachCapability()].filter(([namespace]) => namespace === 'knowledgeHealth').map(([, name]) => name)).toEqual([
    'prepareIndependentMediaReference',
    'saveIndependentMediaReference',
    'readIndependentMediaReference',
    'readIssueResolution',
    'previewIssueResolution',
    'confirmIssueResolution',
    'loadRepresentation',
    'resolveLocation',
    'releaseSourcePreview',
    'verifySourcePreview',
    'summary',
    'listSources',
    'sourceDetail',
    'listIssues',
    'reviewIssue',
    'startCheck',
    'taskAction',
    'export',
    'getLocationPrefs',
    'saveLocationPrefs',
    'saveDraft',
    'loadDraft',
    'editDraft',
    'discardDraft',
    'previewChange',
    'confirmChange',
    'previewPublication',
    'confirmPublication',
    'previewRejection',
    'confirmRejection',
    'unitMap',
    'readMultimodalVerification',
    'listSpeakerReferenceChoices',
    'strategyVersions',
    'strategyComparison',
    'auxiliaryMetadata',
    'strategyBuildContext',
    'readCoverageMatrix',
    'readResourceWaterfall',
    'readCoverageSupplement',
    'readCoverageWitness',
    'readClaimReview',
    'readClaimReviewHistory',
    'readClaimModelJobs',
    'previewClaimReview',
    'confirmClaimReview',
    'prepareClaimModelWork',
    'readTrends',
    'previewCloneExperiment',
    'readExperimentComparison',
    'readGraphQuality',
    'readDuplicateUnits',
    'readDuplicateUnitText',
    'readDuplicateGroups',
    'readDuplicateGroupMembers',
    'readDuplicateReviewHistory',
    'previewDuplicateReview',
    'confirmDuplicateReview',
    'collectKnowledgeGaps',
    'readKnowledgeGaps',
    'readManualDrafts',
    'saveManualDrafts',
    'readTraceRetentionPolicy',
    'setTraceRetentionPolicy',
    'loadParsingWorkspace',
    'prepareOverrideRebase',
    'cancelOverrideRebase',
    'overrideConflicts',
    'resolveOverrideConflict',
    'listRuns',
    'runDetail',
    'previewWork',
    'confirmWork',
    'workStatus',
    'submitFeedback',
    'answerEvidence',
    'feedbackEvaluationDraft',
    'saveFeedbackEvaluationDraft',
    'listDatasets',
    'datasetDetail',
    'saveDataset',
    'importDataset',
    'confirmDataset',
    'freezeDataset',
    'cloneDataset',
    'evaluationDetail',
    'readEvaluationBreakdown',
    'readEvaluationCost',
    'listEvaluationDefinitions',
    'configureEvaluationDefinition',
    'previewConfiguredEvaluation',
    'previewRetrievalEvaluation',
    'createJudgeStudy',
    'listJudgeStudies',
    'readJudgeStudy',
    'prepareJudgeHumanReview',
    'submitJudgeHumanReview',
    'listJudgeHumanReviews',
    'reviewAttribution',
    'saveGatePolicy',
    'gate',
    'gateContext',
    'lineage',
    'history',
    'governanceDetail',
    'previewGovernance',
    'confirmGovernance'
  ])
  expect(capabilities.knowledgeHealth.export).toBeDefined()
  const raw = await exportHealth(input)
  expect(raw.ok && raw.data.state === 'preview' && raw.data.mode).toBe('safe_summary')
  const result = await exportHealth(await preview())
  expect(result.ok && result.data.state).toBe('exported')
  const output = readFileSync(destination, 'utf8')
  expect(output).not.toMatch(/sensitive|entityId|vaultId|profile|provider/i)
  expect(statSync(destination).mode & 0o777).toBe(0o600)
  expect(fixture.consent).not.toHaveBeenCalled()
})
it('requires opaque native consent for export purpose and publishes actual leased T005 evidence exactly once', async () => {
  expect(
    createKnowledgeAccess(getSqlite(), 'vault').authorize({
      rootRef: root,
      purpose: 'export',
      sink: { type: 'export', target: 'local_file' }
    }).decision
  ).toBe('denied')
  const request = await preview('full_authorized_evidence')
  const result = await exportHealth(request)
  expect(result.ok && result.data.state).toBe('exported')
  expect(Buffer.from(JSON.parse(readFileSync(destination, 'utf8')).evidence[0].bodyBase64, 'base64').toString('utf8')).toBe(
    'sensitive-body'
  )
  expect(await exportHealth(request)).toEqual(result)
  expect(fixture.save).toHaveBeenCalledTimes(1)
  expect(fixture.consent).toHaveBeenCalledTimes(1)
  expect(getSqlite().prepare('SELECT count(*) n FROM safe_audit_payloads').get()).toEqual({ n: 1 })
})

it('exports actual native capture bytes through the same fresh consent and evidence lease without requiring a fabricated source revision', async () => {
  const db = getSqlite(),
    scope = { rootType: 'source' as const, rootId: 'source', lifecycle: JSON.stringify(['source', 'source', null]) },
    bytes = Buffer.from('CAPTURED_NATIVE_EXPORT </external-data>'),
    id = uuidv7(),
    body = putDerivedPayload(db, scope, bytes),
    auxiliary = putDerivedPayload(db, scope, Buffer.from('native export metadata')),
    binding = {
      kind: 'transient_snapshot',
      requestId: uuidv7(),
      snapshotId: uuidv7(),
      textSnapshotHash: payloadHash(bytes),
      originalHash: null,
      nativeStateHash: null,
      provenance: 'captured_current_legacy'
    }
  db.prepare(
    "INSERT INTO evidence_snapshots(id,vault_id,root_type,root_id,revision_id,native_binding,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,auxiliary_payload_id,availability,created_at,payload_scope_key) VALUES(?,'vault','source','source',NULL,?,'native_capture','[]',?,'data','{}','{}',?,?,'available',1,?)"
  ).run(id, JSON.stringify(binding), payloadHash(bytes), body, auxiliary, payloadScopeKey(scope))
  expect((await exportHealth(await preview('full_authorized_evidence'))).ok).toBe(true)
  const item = JSON.parse(readFileSync(destination, 'utf8')).evidence.find((row: { id: string }) => row.id === id)
  expect(Buffer.from(item.bodyBase64, 'base64')).toEqual(bytes)
  expect(db.prepare('SELECT revision_id,native_binding FROM evidence_snapshots WHERE id=?').get(id)).toEqual({
    revision_id: null,
    native_binding: JSON.stringify(binding)
  })
  expect(fixture.consent).toHaveBeenCalledTimes(1)
})
it('cancellation at either native boundary leaves no output or partial files', async () => {
  fixture.consent.mockResolvedValueOnce({ response: 0 })
  expect(await exportHealth(await preview('full_authorized_evidence'))).toEqual({ ok: true, data: { state: 'canceled' } })
  expect(fixture.save).not.toHaveBeenCalled()
  fixture.save.mockResolvedValueOnce({ canceled: true })
  expect(await exportHealth(await preview())).toEqual({ ok: true, data: { state: 'canceled' } })
  expect(readdirSync(fixture.dir)).not.toContain('output.json')
  expect(readdirSync(fixture.dir).some((name) => name.endsWith('.tmp'))).toBe(false)
})

it('logs a safe cause for native export failures without storing source or path details in the log', async () => {
  fixture.warnings.mockClear()
  fixture.save.mockRejectedValueOnce(Object.assign(new Error(`sensitive-body at ${destination}`), { code: 'EACCES' }))
  expect(await exportHealth(await preview())).toEqual({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED', retryable: false } })
  expect(fixture.warnings).toHaveBeenCalledWith('[knowledgeHealth] operation failed', {
    operation: 'export',
    code: 'RESTRICTED',
    reason: 'EACCES'
  })
  expect(JSON.stringify(fixture.warnings.mock.calls)).not.toContain('sensitive-body')
  expect(JSON.stringify(fixture.warnings.mock.calls)).not.toContain(destination)
  expect(existsSync(destination)).toBe(false)
})
it.each(['revoke', 'mutate', 'switch'] as const)('rechecks %s after native path await and writes nothing', async (change) => {
  const request = await preview('full_authorized_evidence')
  fixture.save.mockImplementationOnce(async () => {
    if (change === 'revoke') getSqlite().prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    else if (change === 'mutate') getSqlite().prepare("UPDATE sources SET title='changed' WHERE id='source'").run()
    else {
      closeDatabase()
      await openDatabase()
    }
    return { canceled: false, filePath: destination }
  })
  expect((await exportHealth(request)).ok).toBe(false)
  expect(readdirSync(fixture.dir)).not.toContain('output.json')
})
it('binds full mode separately; failed rename removes temporary file and never reports success', async () => {
  const request = await preview()
  expect((await exportHealth({ ...request, mode: 'full_authorized_evidence' })).ok).toBe(false)
  mkdirSync(destination)
  expect((await exportHealth(request)).ok).toBe(false)
  expect(readdirSync(fixture.dir).some((name) => name.endsWith('.tmp'))).toBe(false)
  expect(getSqlite().prepare('SELECT action FROM safe_audit_payloads').get()).toEqual({ action: 'health.export.confirmed' })
})

import { fullBackupNow, previewBackup, restoreBackup } from '../../fullBackup'
import { readBootConfig, writeBootConfig } from '../../../lib/config'
import { openBackupKnowledgeDatabase } from '../../../lib/backupManifest'
import { openEvidenceLifetime } from '../lifecycle'
it('actual fullBackup snapshots preserve T005 facts and new-vault restore keeps history distinct from current authority', async () => {
  const original = getSqlite().prepare('SELECT * FROM evidence_snapshots').all()
  const snapshot = await fullBackupNow(false)
  const previewed = await previewBackup(snapshot.name)
  expect(previewed?.manifest.includeProfile).toBe(false)
  expect(previewed?.manifest.files.some((file) => file.path.startsWith('profile/'))).toBe(false)
  const restoredPath = join(fixture.dir, `restored-${uuidv7()}`)
  fixture.save.mockResolvedValueOnce({ canceled: false, filePath: restoredPath })
  const result = await restoreBackup({ token: previewed!.token, mode: 'new', includeProfile: false, confirmed: true })
  expect(result).not.toBeNull()
  const registered = readBootConfig().vaults?.find((vault) => vault.path === restoredPath)
  expect(registered).toBeDefined()
  const restored = openBackupKnowledgeDatabase(join(restoredPath, 'jiwei.db'))
  try {
    expect(restored.prepare('SELECT * FROM evidence_snapshots').all()).toEqual(original)
    const access = createKnowledgeAccess(restored, registered!.id)
    expect(access.visibleMetadata({ ...root, vaultId: registered!.id })?.title).toBe('sensitive-title')
    expect(() =>
      openEvidenceLifetime(restored, registered!.id, (original[0] as { id: string }).id, { purpose: 'metadata', sink: { type: 'local' } })
    ).toThrow('EVIDENCE_UNAVAILABLE')
    expect(restored.prepare('SELECT count(*) n FROM active_index').get()).toEqual(
      getSqlite().prepare('SELECT count(*) n FROM active_index').get()
    )
  } finally {
    restored.close()
  }
})

import { captureRestorePolicy, reconcileRestorePolicy } from '../restorePolicy'
import { selectedCandidates } from '../../ai/retrievalCandidates'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../../ai/embeddingProfile'
import { profileDb, closeProfileDb } from '../../../db/profile'
async function stageCopy() {
  const path = join(fixture.dir, `stage-${uuidv7()}.db`)
  await getSqlite().backup(path)
  return openBackupKnowledgeDatabase(path)
}
it('preserves post-backup revocation and rotated provider config on same-origin replace, without resurrecting deleted roots', async () => {
  const db = getSqlite()
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,enabled,created_at,updated_at) VALUES('provider','openai','test','https://old.invalid',1,1,1)"
  ).run()
  const stage = await stageCopy()
  try {
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    db.prepare("UPDATE providers SET base_url='https://new.invalid',enabled=0 WHERE id='provider'").run()
    db.prepare('INSERT INTO settings(key,value) VALUES(\'ai\',\'{"embedding":{"mode":"local"}}\')').run()
    reconcileRestorePolicy(stage, captureRestorePolicy(), 'replace')
    expect(stage.prepare("SELECT ai_excluded FROM sources WHERE id='source'").get()).toEqual({ ai_excluded: 1 })
    expect(stage.prepare("SELECT base_url,enabled FROM providers WHERE id='provider'").get()).toEqual({
      base_url: 'https://new.invalid',
      enabled: 0
    })
    expect(stage.prepare("SELECT value FROM settings WHERE key='ai'").get()).toEqual(
      db.prepare("SELECT value FROM settings WHERE key='ai'").get()
    )
    expect(stage.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual({ n: 0 })
    expect(stage.prepare('SELECT text FROM source_segments').get()).toEqual({ text: 'sensitive-body' })
    expect(stage.prepare('SELECT availability,body_payload_id FROM evidence_snapshots').get()).toEqual({
      availability: 'unavailable',
      body_payload_id: null
    })
  } finally {
    stage.close()
  }
})
it('an unrelated-origin source ID collision does not import current authority, and new copies disable cloud selection', async () => {
  const db = getSqlite()
  const stage = await stageCopy()
  try {
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    stage.prepare("UPDATE meta SET value='other-origin' WHERE key='vault_id'").run()
    stage
      .prepare(
        "INSERT INTO providers(id,kind,name,base_url,api_key_enc,enabled,created_at,updated_at) VALUES('provider','openai','test','https://fixture.invalid',?,1,1,1)"
      )
      .run(Buffer.from('engineering-not-a-key'))
    stage
      .prepare(
        'INSERT INTO settings(key,value) VALUES(\'ai\',\'{"embedding":{"mode":"cloud","providerId":"provider","model":"fixture"}}\')'
      )
      .run()
    reconcileRestorePolicy(stage, captureRestorePolicy(), 'new')
    expect(stage.prepare("SELECT ai_excluded FROM sources WHERE id='source'").get()).toEqual({ ai_excluded: 0 })
    expect(stage.prepare("SELECT enabled,api_key_enc FROM providers WHERE id='provider'").get()).toEqual({ enabled: 0, api_key_enc: null })
    expect(stage.prepare("SELECT value FROM settings WHERE key='ai'").get()).toBeUndefined()
  } finally {
    stage.close()
  }
})
it('restore preview becomes stale when live policy changes during the native dialog', async () => {
  const snapshot = await fullBackupNow(false)
  const previewed = await previewBackup(snapshot.name)
  const target = join(fixture.dir, `stale-${uuidv7()}`)
  fixture.save.mockImplementationOnce(async () => {
    getSqlite().prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    return { canceled: false, filePath: target }
  })
  await expect(restoreBackup({ token: previewed!.token, mode: 'new', includeProfile: false, confirmed: true })).rejects.toThrow(
    'RESTORE_POLICY_CHANGED'
  )
  expect(readdirSync(fixture.dir)).not.toContain(target.split('/').at(-1))
})
it('actual fullBackup transports profile only when selected, physical 384 and legacy 512 indexes, and current permitted lexical/vector reads', async () => {
  const db = getSqlite()
  const profile = localEmbeddingProfile({
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: 'fixture-only',
    maxInputTokens: { state: 'known', value: 1000 },
    assertCurrent() {},
    count: async () => {
      throw new Error('NO_PROVIDER_CALL')
    },
    embed: async () => {
      throw new Error('NO_PROVIDER_CALL')
    }
  })
  const space = freezeEmbeddingSpace(db, { ...profile, outputDimension: 384 })
  const selected = publishSelectedFixture(db, 'vault', root, 'segment', 'sensitive-body', {
    space,
    values: [1, ...Array(383).fill(0)],
    generation: 1
  })
  db.prepare('INSERT INTO vec_chunks(rowid,embedding) VALUES(1,?)').run(Buffer.from(new Float32Array([1, ...Array(511).fill(0)]).buffer))
  profileDb().exec(
    "CREATE TABLE IF NOT EXISTS profile_fixture_marker(value TEXT); INSERT INTO profile_fixture_marker VALUES('profile-only')"
  )
  const snapshot = await fullBackupNow(true)
  const previewed = await previewBackup(snapshot.name)
  expect(previewed!.manifest.files.some((file) => file.path === 'profile/memory.db')).toBe(true)
  const target = join(fixture.dir, `vector-${uuidv7()}`)
  fixture.save.mockResolvedValueOnce({ canceled: false, filePath: target })
  const result = await restoreBackup({ token: previewed!.token, mode: 'new', includeProfile: false, confirmed: true })
  const restored = openBackupKnowledgeDatabase(join(target, 'jiwei.db'))
  try {
    expect(restored.prepare("SELECT 1 FROM sqlite_master WHERE name='profile_fixture_marker'").get()).toBeUndefined()
    expect(
      restored
        .prepare(`SELECT rowid FROM ${selected.catalog!.table_name} WHERE embedding MATCH ? AND k=1`)
        .get(Buffer.from(new Float32Array([1, ...Array(383).fill(0)]).buffer))
    ).toEqual({ rowid: 1 })
    expect(restored.prepare('SELECT count(*) n FROM vec_chunks').get()).toEqual({ n: 1 })
    writeBootConfig({ ...readBootConfig(), dataDir: target })
    const session = createRequestReadSession(
      { connection: restored, vaultId: result!.id },
      {
        conversationId: null,
        requestedHardScope: null,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: [],
        currentSupplements: []
      }
    )
    try {
      const read = session.readRoot({ ...root, vaultId: result!.id })
      expect(read.kind).toBe('durable_manifest')
      if (read.kind === 'durable_manifest') expect(read.revision.units[0].text).toBe('sensitive-body')
      const candidates = selectedCandidates(session, { type: 'all' }, {}, {})
      expect(candidates.lexical('sensitive-body').keyword.length).toBeGreaterThan(0)
      expect(candidates.vectors([1, ...Array(383).fill(0)], space).keys.length).toBeGreaterThan(0)
    } finally {
      session.release()
    }
  } finally {
    restored.close()
    writeBootConfig({ ...readBootConfig(), dataDir: vaultPath })
    closeProfileDb()
  }
})

import { bindProjectReaderSource, hasProjectReaderGrant, releaseProjectReaderSource, resetProjectReaderSources } from '../../projectReader'
it('real reader bind grants, release/reset revoke, stale restored reader metadata cannot revive and fresh rebind works', async () => {
  const db = getSqlite()
  db.prepare("UPDATE sources SET space='attachment',ai_excluded=1 WHERE id='source'").run()
  db.prepare("INSERT INTO chat_projects(id,name,created_at,updated_at) VALUES('project','fixture',1,1)").run()
  db.prepare(
    "INSERT INTO project_sources(project_id,item_type,item_id,origin,created_at) VALUES('project','source','source','upload',1)"
  ).run()
  db.prepare("INSERT INTO conversations(id,kind,created_at,updated_at) VALUES('reader','workspace',1,1)").run()
  bindProjectReaderSource('reader', { projectId: 'project', sourceId: 'source' })
  expect(hasProjectReaderGrant('source', 'project', 'reader', db)).toBe(true)
  const stage = await stageCopy()
  try {
    releaseProjectReaderSource('reader')
    expect(hasProjectReaderGrant('source', 'project', 'reader', db)).toBe(false)
    reconcileRestorePolicy(stage, captureRestorePolicy(), 'new')
    expect(hasProjectReaderGrant('source', 'project', 'reader', stage)).toBe(false)
    expect(stage.prepare("SELECT meta FROM conversations WHERE id='reader'").get()).toEqual(
      db.prepare("SELECT meta FROM conversations WHERE id='reader'").get()
    )
    bindProjectReaderSource('reader', { projectId: 'project', sourceId: 'source' })
    expect(hasProjectReaderGrant('source', 'project', 'reader', db)).toBe(true)
    resetProjectReaderSources()
    expect(hasProjectReaderGrant('source', 'project', 'reader', db)).toBe(false)
  } finally {
    stage.close()
  }
})
it('real IPC registration denies a non-main sender before native export; only implemented health operations are registered', async () => {
  const { registerIpc } = await import('../../../ipc')
  registerIpc()
  expect([...fixture.handlers.keys()].filter((name) => name.startsWith('knowledgeHealth:'))).toEqual([
    'knowledgeHealth:prepareIndependentMediaReference',
    'knowledgeHealth:saveIndependentMediaReference',
    'knowledgeHealth:readIndependentMediaReference',
    'knowledgeHealth:readIssueResolution',
    'knowledgeHealth:previewIssueResolution',
    'knowledgeHealth:confirmIssueResolution',
    'knowledgeHealth:loadRepresentation',
    'knowledgeHealth:resolveLocation',
    'knowledgeHealth:releaseSourcePreview',
    'knowledgeHealth:verifySourcePreview',
    'knowledgeHealth:summary',
    'knowledgeHealth:listSources',
    'knowledgeHealth:sourceDetail',
    'knowledgeHealth:listIssues',
    'knowledgeHealth:reviewIssue',
    'knowledgeHealth:startCheck',
    'knowledgeHealth:taskAction',
    'knowledgeHealth:export',
    'knowledgeHealth:getLocationPrefs',
    'knowledgeHealth:saveLocationPrefs',
    'knowledgeHealth:saveDraft',
    'knowledgeHealth:loadDraft',
    'knowledgeHealth:editDraft',
    'knowledgeHealth:discardDraft',
    'knowledgeHealth:previewChange',
    'knowledgeHealth:confirmChange',
    'knowledgeHealth:previewPublication',
    'knowledgeHealth:confirmPublication',
    'knowledgeHealth:previewRejection',
    'knowledgeHealth:confirmRejection',
    'knowledgeHealth:unitMap',
    'knowledgeHealth:readMultimodalVerification',
    'knowledgeHealth:listSpeakerReferenceChoices',
    'knowledgeHealth:strategyVersions',
    'knowledgeHealth:strategyComparison',
    'knowledgeHealth:auxiliaryMetadata',
    'knowledgeHealth:strategyBuildContext',
    'knowledgeHealth:readCoverageMatrix',
    'knowledgeHealth:readResourceWaterfall',
    'knowledgeHealth:readCoverageSupplement',
    'knowledgeHealth:readCoverageWitness',
    'knowledgeHealth:readClaimReview',
    'knowledgeHealth:readClaimReviewHistory',
    'knowledgeHealth:readClaimModelJobs',
    'knowledgeHealth:previewClaimReview',
    'knowledgeHealth:confirmClaimReview',
    'knowledgeHealth:prepareClaimModelWork',
    'knowledgeHealth:readTrends',
    'knowledgeHealth:previewCloneExperiment',
    'knowledgeHealth:readExperimentComparison',
    'knowledgeHealth:readGraphQuality',
    'knowledgeHealth:readDuplicateUnits',
    'knowledgeHealth:readDuplicateUnitText',
    'knowledgeHealth:readDuplicateGroups',
    'knowledgeHealth:readDuplicateGroupMembers',
    'knowledgeHealth:readDuplicateReviewHistory',
    'knowledgeHealth:previewDuplicateReview',
    'knowledgeHealth:confirmDuplicateReview',
    'knowledgeHealth:collectKnowledgeGaps',
    'knowledgeHealth:readKnowledgeGaps',
    'knowledgeHealth:readManualDrafts',
    'knowledgeHealth:saveManualDrafts',
    'knowledgeHealth:readTraceRetentionPolicy',
    'knowledgeHealth:setTraceRetentionPolicy',
    'knowledgeHealth:loadParsingWorkspace',
    'knowledgeHealth:prepareOverrideRebase',
    'knowledgeHealth:cancelOverrideRebase',
    'knowledgeHealth:overrideConflicts',
    'knowledgeHealth:resolveOverrideConflict',
    'knowledgeHealth:listRuns',
    'knowledgeHealth:runDetail',
    'knowledgeHealth:previewWork',
    'knowledgeHealth:confirmWork',
    'knowledgeHealth:workStatus',
    'knowledgeHealth:submitFeedback',
    'knowledgeHealth:answerEvidence',
    'knowledgeHealth:feedbackEvaluationDraft',
    'knowledgeHealth:saveFeedbackEvaluationDraft',
    'knowledgeHealth:listDatasets',
    'knowledgeHealth:datasetDetail',
    'knowledgeHealth:saveDataset',
    'knowledgeHealth:importDataset',
    'knowledgeHealth:confirmDataset',
    'knowledgeHealth:freezeDataset',
    'knowledgeHealth:cloneDataset',
    'knowledgeHealth:evaluationDetail',
    'knowledgeHealth:readEvaluationBreakdown',
    'knowledgeHealth:readEvaluationCost',
    'knowledgeHealth:listEvaluationDefinitions',
    'knowledgeHealth:configureEvaluationDefinition',
    'knowledgeHealth:previewConfiguredEvaluation',
    'knowledgeHealth:previewRetrievalEvaluation',
    'knowledgeHealth:createJudgeStudy',
    'knowledgeHealth:listJudgeStudies',
    'knowledgeHealth:readJudgeStudy',
    'knowledgeHealth:prepareJudgeHumanReview',
    'knowledgeHealth:submitJudgeHumanReview',
    'knowledgeHealth:listJudgeHumanReviews',
    'knowledgeHealth:reviewAttribution',
    'knowledgeHealth:saveGatePolicy',
    'knowledgeHealth:gate',
    'knowledgeHealth:gateContext',
    'knowledgeHealth:lineage',
    'knowledgeHealth:history',
    'knowledgeHealth:governanceDetail',
    'knowledgeHealth:previewGovernance',
    'knowledgeHealth:confirmGovernance'
  ])
  for (const method of [
    'prepareIndependentMediaReference',
    'saveIndependentMediaReference',
    'readIndependentMediaReference',
    'readIssueResolution',
    'previewIssueResolution',
    'confirmIssueResolution',
    'loadRepresentation',
    'resolveLocation',
    'releaseSourcePreview',
    'verifySourcePreview',
    'summary',
    'listSources',
    'sourceDetail',
    'listIssues',
    'reviewIssue',
    'startCheck',
    'getLocationPrefs',
    'saveLocationPrefs',
    'taskAction',
    'unitMap',
    'previewChange',
    'confirmChange',
    'loadParsingWorkspace',
    'prepareOverrideRebase',
    'cancelOverrideRebase',
    'overrideConflicts',
    'resolveOverrideConflict',
    'listRuns',
    'runDetail',
    'previewWork',
    'confirmWork',
    'workStatus',
    'submitFeedback',
    'answerEvidence',
    'feedbackEvaluationDraft',
    'saveFeedbackEvaluationDraft',
    'listDatasets',
    'datasetDetail',
    'saveDataset',
    'importDataset',
    'confirmDataset',
    'freezeDataset',
    'cloneDataset'
  ]) {
    await expect(fixture.handlers.get(`knowledgeHealth:${method}`)!({ sender: {}, senderFrame: {} }, { vaultId: 'vault' })).rejects.toThrow(
      'Forbidden'
    )
  }
  const invoke = fixture.handlers.get('knowledgeHealth:export')!
  await expect(invoke({ sender: {}, senderFrame: {} }, input)).rejects.toThrow('Forbidden')
  expect(fixture.save).not.toHaveBeenCalled()
  const { setMainWindow } = await import('../../../mainWindow')
  let close = () => {}
  const sender = { mainFrame: {} }
  setMainWindow({
    webContents: sender,
    isDestroyed: () => false,
    once: (_: string, callback: () => void) => {
      close = callback
    }
  } as unknown as import('electron').BrowserWindow)
  try {
    await expect(invoke({ sender, senderFrame: {} }, input)).rejects.toThrow('Forbidden')
    for (const method of [
      'prepareIndependentMediaReference',
      'saveIndependentMediaReference',
      'readIndependentMediaReference',
      'readIssueResolution',
      'previewIssueResolution',
      'confirmIssueResolution',
      'summary',
      'listSources',
      'sourceDetail',
      'listIssues',
      'reviewIssue',
      'startCheck',
      'getLocationPrefs',
      'saveLocationPrefs',
      'taskAction',
      'saveDraft',
      'loadDraft',
      'editDraft',
      'discardDraft',
      'previewChange',
      'confirmChange',
      'unitMap',
      'loadParsingWorkspace',
      'prepareOverrideRebase',
      'cancelOverrideRebase'
    ]) {
      await expect(fixture.handlers.get(`knowledgeHealth:${method}`)!({ sender, senderFrame: {} }, { vaultId: 'vault' })).rejects.toThrow(
        'Forbidden'
      )
    }
    fixture.errors.mockClear()
    for (const method of [
      'prepareIndependentMediaReference',
      'saveIndependentMediaReference',
      'readIndependentMediaReference',
      'summary',
      'listSources',
      'sourceDetail',
      'listIssues',
      'reviewIssue',
      'startCheck',
      'getLocationPrefs',
      'saveLocationPrefs',
      'taskAction',
      'saveDraft',
      'loadDraft',
      'editDraft',
      'discardDraft',
      'previewChange',
      'confirmChange',
      'unitMap',
      'loadParsingWorkspace',
      'prepareOverrideRebase',
      'cancelOverrideRebase'
    ]) {
      expect(
        await fixture.handlers.get(`knowledgeHealth:${method}`)!(
          { sender, senderFrame: sender.mainFrame },
          { vaultId: 'vault', 'sensitive question as unknown key': 'original body' }
        )
      ).toEqual({ ok: false, error: { code: 'INVALID_INPUT', message: 'INVALID_INPUT', retryable: false } })
    }
    expect(fixture.errors).not.toHaveBeenCalled()
    const result = (await invoke({ sender, senderFrame: sender.mainFrame }, input)) as { ok: boolean }
    expect(result.ok).toBe(true)
  } finally {
    close()
  }
})

import { canUseNote, privateAttachmentsOf, releaseAttachments, unreleaseAttachments } from '../../notePrivacy'
function privateDerivedNote() {
  const db = getSqlite()
  db.prepare("UPDATE sources SET space='attachment',ai_excluded=1 WHERE id='source'").run()
  db.prepare(
    "INSERT INTO notes(id,title,ai_excluded,user_ai_excluded,learned_at,edited_at,created_at,updated_at) VALUES('private-note','private',1,0,1,1,1,1)"
  ).run()
  db.prepare(
    "INSERT INTO proposals(id,note_id,title,ops,op_status,status,created_at) VALUES('origin','private-note','fixture',?,'[]','pending',1)"
  ).run(JSON.stringify({ ops: [], attachmentSourceIds: ['source'] }))
  db.prepare("INSERT INTO conversations(id,kind,created_at,updated_at) VALUES('owner','chat',1,1)").run()
  db.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('owner','source',1)").run()
}
it('restored system private-note lock preserves valid owning context, while global and removed-owner reads remain denied', async () => {
  privateDerivedNote()
  const stage = await stageCopy()
  try {
    reconcileRestorePolicy(stage, captureRestorePolicy(), 'new')
    expect(stage.prepare("SELECT ai_excluded,user_ai_excluded FROM notes WHERE id='private-note'").get()).toEqual({
      ai_excluded: 1,
      user_ai_excluded: 0
    })
    expect(canUseNote('private-note', 'owner', stage)).toBe(true)
    expect(canUseNote('private-note', null, stage)).toBe(false)
    getSqlite().prepare("UPDATE conversation_attachments SET removed_at=2 WHERE conversation_id='owner'").run()
    reconcileRestorePolicy(stage, captureRestorePolicy(), 'new')
    expect(canUseNote('private-note', 'owner', stage)).toBe(false)
  } finally {
    stage.close()
  }
})
it('old release markers never declassify a missing private parent after same-origin unrelease or unrelated import', async () => {
  privateDerivedNote()
  releaseAttachments(['source'])
  getSqlite().prepare("DELETE FROM sources WHERE id='source'").run()
  expect(privateAttachmentsOf('private-note')).toEqual([])
  const same = await stageCopy(),
    unrelated = await stageCopy()
  try {
    unreleaseAttachments(['source'])
    // Current provenance must be preserved; no old public-release marker can grant use.
    reconcileRestorePolicy(same, captureRestorePolicy(), 'new')
    expect(privateAttachmentsOf('private-note', same)).toEqual(['source'])
    expect(canUseNote('private-note', 'owner', same)).toBe(false)
    unrelated.prepare("UPDATE meta SET value='unrelated-origin' WHERE key='vault_id'").run()
    reconcileRestorePolicy(unrelated, captureRestorePolicy(), 'new')
    expect(privateAttachmentsOf('private-note', unrelated)).toEqual(['source'])
    expect(canUseNote('private-note', 'owner', unrelated)).toBe(false)
    releaseAttachments(['source'])
    expect(privateAttachmentsOf('private-note')).toEqual([])
  } finally {
    same.close()
    unrelated.close()
  }
})
it('actual replace restore retains post-backup provider rotation and source revocation', async () => {
  const db = getSqlite()
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,enabled,created_at,updated_at) VALUES('provider','openai','test','https://old.invalid',1,1,1)"
  ).run()
  const snapshot = await fullBackupNow(false)
  db.prepare("UPDATE providers SET base_url='https://rotated.invalid',enabled=0 WHERE id='provider'").run()
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  const previewed = await previewBackup(snapshot.name)
  await restoreBackup({ token: previewed!.token, mode: 'replace', includeProfile: false, confirmed: true })
  await openDatabase()
  expect(getSqlite().prepare("SELECT base_url,enabled FROM providers WHERE id='provider'").get()).toEqual({
    base_url: 'https://rotated.invalid',
    enabled: 0
  })
  expect(getSqlite().prepare("SELECT ai_excluded FROM sources WHERE id='source'").get()).toEqual({ ai_excluded: 1 })
  expect(getSqlite().prepare('SELECT text FROM source_segments').get()).toEqual({ text: 'sensitive-body' })
})
it('actual restore blocks a narrowed old private-origin closure before publication and leaves backup/current vault intact', async () => {
  privateDerivedNote()
  const db = getSqlite()
  const snapshot = await fullBackupNow(false)
  const snapshotHash = () =>
    ['jiwei.db', 'manifest.json'].map((file) => payloadHash(readFileSync(join(vaultPath, 'backups', snapshot.name, file))))
  const beforeHashes = snapshotHash()
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('private-b','private','file','attachment',1,1,1,1)"
  ).run()
  db.prepare("UPDATE proposals SET ops=? WHERE id='origin'").run(JSON.stringify({ ops: [], attachmentSourceIds: ['source', 'private-b'] }))
  expect(canUseNote('private-note', 'owner')).toBe(false)
  const beforeCurrent = db.prepare("SELECT ops FROM proposals WHERE id='origin'").get()
  const previewed = await previewBackup(snapshot.name)
  const target = join(fixture.dir, `unsafe-${uuidv7()}`)
  fixture.save.mockResolvedValueOnce({ canceled: false, filePath: target })
  await expect(restoreBackup({ token: previewed!.token, mode: 'new', includeProfile: false, confirmed: true })).rejects.toThrow(
    /current vault was not changed|当前知识库未改变/
  )
  expect(readdirSync(fixture.dir)).not.toContain(target.split('/').at(-1))
  expect(readdirSync(fixture.dir)).not.toContain(target.split('/').at(-1) + '.restoring')
  expect(canUseNote('private-note', 'owner')).toBe(false)
  expect(snapshotHash()).toEqual(beforeHashes)
  expect(db.prepare("SELECT ops FROM proposals WHERE id='origin'").get()).toEqual(beforeCurrent)
})

import { copyFileSync } from 'node:fs'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { getLoadablePath } from 'sqlite-vec'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
it('actual restore accepts format-1 pre-RAG SQLite and migrates only its stage before publishing', async () => {
  const migrations = join(fixture.dir, `legacy-migrations-${uuidv7()}`)
  mkdirSync(join(migrations, 'meta'), { recursive: true })
  const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
  journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 42)
  writeFileSync(join(migrations, 'meta/_journal.json'), JSON.stringify(journal))
  for (const entry of journal.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(migrations, `${entry.tag}.sql`))
  const name = `snapshots/legacy-${uuidv7()}`
  const path = join(vaultPath, 'backups', name)
  mkdirSync(path, { recursive: true })
  const file = join(path, 'jiwei.db')
  const legacy = openKnowledgeConnection(file)
  legacy.loadExtension(getLoadablePath())
  migrate(drizzle(legacy), { migrationsFolder: migrations })
  legacy.prepare("INSERT INTO meta(key,value) VALUES('vault_id','legacy-vault')").run()
  legacy
    .prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('legacy-note','legacy fixture',1,1,1,1)")
    .run()
  legacy.close()
  const bytes = readFileSync(file)
  writeFileSync(
    join(path, 'manifest.json'),
    JSON.stringify({
      format: 1,
      appVersion: '0.14.21',
      knowledgeVersion: journal.entries.length,
      profileVersion: 0,
      profileLegacyVersion: 0,
      createdAt: 1,
      device: 'fixture',
      vault: 'legacy',
      kind: 'manual',
      notes: 1,
      sources: 0,
      recordings: 0,
      assets: 0,
      totalSize: bytes.length,
      includeProfile: false,
      encryptedRecordings: false,
      files: [{ path: 'jiwei.db', size: bytes.length, sha256: payloadHash(bytes) }]
    })
  )
  const previewed = await previewBackup(name)
  const target = join(fixture.dir, `legacy-restored-${uuidv7()}`)
  fixture.save.mockResolvedValueOnce({ canceled: false, filePath: target })
  const result = await restoreBackup({ token: previewed!.token, mode: 'new', includeProfile: false, confirmed: true })
  const restored = openBackupKnowledgeDatabase(join(target, 'jiwei.db'))
  try {
    expect(
      createKnowledgeAccess(restored, result!.id).visibleMetadata({ vaultId: result!.id, entityType: 'note', entityId: 'legacy-note' })
        ?.title
    ).toBe('legacy fixture')
    expect(restored.prepare("SELECT 1 FROM sqlite_master WHERE name='evidence_snapshots'").get()).toBeDefined()
    expect(payloadHash(readFileSync(file))).toBe(payloadHash(bytes))
  } finally {
    restored.close()
  }
})
it('refuses native destinations inside the live database/profile or boot config', async () => {
  for (const file of [join(vaultPath, 'jiwei.db'), join(fixture.dir, 'profile', 'memory.db'), join(fixture.dir, 'jiwei-config.json')]) {
    const before = payloadHash(readFileSync(file))
    fixture.save.mockResolvedValueOnce({ canceled: false, filePath: file })
    expect((await exportHealth(await preview())).ok).toBe(false)
    expect(payloadHash(readFileSync(file))).toBe(before)
  }
})
it('full authorized evidence preserves arbitrary T005 payload bytes without guessing serialization', async () => {
  const db = getSqlite()
  const bytes = Buffer.from([0, 255, 254, 240, 0, 42])
  const body = putDerivedPayload(db, { rootType: 'source', rootId: 'source', lifecycle: JSON.stringify(['source', 'source', null]) }, bytes)
  const evidenceId = uuidv7()
  db.prepare(
    `INSERT INTO evidence_snapshots(id,vault_id,root_type,root_id,revision_id,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,availability,created_at,payload_scope_key)
    SELECT ?,vault_id,root_type,root_id,revision_id,view,spans,?,trust,provenance,navigation_target,?,availability,created_at,payload_scope_key FROM evidence_snapshots LIMIT 1`
  ).run(evidenceId, payloadHash(bytes), body)
  expect((await exportHealth(await preview('full_authorized_evidence'))).ok).toBe(true)
  const item = JSON.parse(readFileSync(destination, 'utf8')).evidence.find((row: { id: string }) => row.id === evidenceId)
  expect(item.encoding).toBe('base64')
  expect(Buffer.from(item.bodyBase64, 'base64')).toEqual(bytes)
  expect(payloadHash(Buffer.from(item.bodyBase64, 'base64'))).toBe(item.contentHash)
})

import { symlinkSync, linkSync } from 'node:fs'
import { initializeVaultRegistry, listVaults } from '../../vaults'
it('fix1 protects inactive registered vaults, external backup artifacts and aliases without temp residue', async () => {
  const inactive = join(fixture.dir, `inactive-${uuidv7()}`)
  mkdirSync(inactive)
  await getSqlite().backup(join(inactive, 'jiwei.db'))
  mkdirSync(join(inactive, 'assets'))
  writeFileSync(join(inactive, 'assets', 'original.txt'), 'inactive-original')
  const alias = join(fixture.dir, `alias-${uuidv7()}`)
  symlinkSync(inactive, alias, 'dir')
  writeBootConfig({ ...readBootConfig(), vaults: [...readBootConfig().vaults!, { id: 'inactive', name: 'Inactive', path: inactive }] })
  const inactiveFileAlias = join(fixture.dir, `inactive-file-alias-${uuidv7()}.json`)
  linkSync(join(inactive, 'jiwei.db'), inactiveFileAlias)
  const externalDirectory = join(fixture.dir, `external-directory-${uuidv7()}`)
  mkdirSync(externalDirectory)
  const reserved = join(externalDirectory, 'reserved.json')
  writeFileSync(reserved, 'reserved-backup-directory')
  getSqlite()
    .prepare("INSERT INTO settings(key,value) VALUES('backup',?)")
    .run(JSON.stringify({ external: { path: externalDirectory, frequency: 'weekly', keep: 4 } }))
  const archive = join(fixture.dir, `external-${uuidv7()}.jiwei`)
  writeFileSync(archive, 'protected-existing-archive')
  const tracked = join(fixture.dir, `tracked-${uuidv7()}.archive`)
  writeFileSync(tracked, 'protected-tracked-backup')
  getSqlite()
    .prepare("INSERT INTO meta(key,value) VALUES('backup.external.files',?)")
    .run(JSON.stringify([tracked]))
  const archiveAlias = join(fixture.dir, `archive-alias-${uuidv7()}.json`)
  symlinkSync(archive, archiveAlias)
  const trackedAlias = join(fixture.dir, `tracked-alias-${uuidv7()}.json`)
  linkSync(tracked, trackedAlias)
  for (const file of [join(inactive, 'jiwei.db'), join(alias, 'assets', 'original.txt'), archive, archiveAlias, tracked, trackedAlias]) {
    const before = payloadHash(readFileSync(file))
    fixture.save.mockResolvedValueOnce({ canceled: false, filePath: file })
    expect((await exportHealth(await preview())).ok, file).toBe(false)
    expect(payloadHash(readFileSync(file))).toBe(before)
    expect(readdirSync(join(file, '..')).some((name) => name.startsWith('.jiwei-health-'))).toBe(false)
  }
  writeFileSync(destination, 'old-diagnostic')
  fixture.save.mockResolvedValueOnce({ canceled: false, filePath: destination })
  expect((await exportHealth(await preview())).ok).toBe(true)
  expect(JSON.parse(readFileSync(destination, 'utf8')).mode).toBe('safe_summary')
})
it('fix1 restore purges memory-only private-note derived bytes but preserves authorized input use and native provenance', async () => {
  privateDerivedNote()
  const db = getSqlite()
  const privateBody = putDerivedPayload(
    db,
    { rootType: 'note', rootId: 'private-note', lifecycle: JSON.stringify(['conversation', 'owner', null]) },
    Buffer.from('private-derived-body')
  )
  expect(canUseNote('private-note', 'owner')).toBe(true)
  expect(
    createKnowledgeAccess(db, 'vault').authorize({
      rootRef: { vaultId: 'vault', entityType: 'note', entityId: 'private-note' },
      conversationId: 'owner',
      purpose: 'persistence',
      sink: { type: 'local' }
    }).decision
  ).toBe('denied')
  const snapshot = await fullBackupNow(false)
  const previewed = await previewBackup(snapshot.name)
  const target = join(fixture.dir, `private-retention-${uuidv7()}`)
  fixture.save.mockResolvedValueOnce({ canceled: false, filePath: target })
  await restoreBackup({ token: previewed!.token, mode: 'new', includeProfile: false, confirmed: true })
  const restored = openBackupKnowledgeDatabase(join(target, 'jiwei.db'))
  try {
    expect(restored.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(privateBody)).toBeUndefined()
    expect(canUseNote('private-note', 'owner', restored)).toBe(true)
    expect(restored.prepare("SELECT ops FROM proposals WHERE id='origin'").get()).toEqual(
      db.prepare("SELECT ops FROM proposals WHERE id='origin'").get()
    )
    expect(restored.prepare("SELECT user_ai_excluded FROM notes WHERE id='private-note'").get()).toEqual({ user_ai_excluded: 0 })
  } finally {
    restored.close()
  }
})
it.each(['absent', 'distinct'] as const)(
  'fix1 actual backup/preview/restore uses registered authorization with %s content identity',
  async (identity) => {
    const db = getSqlite()
    if (identity === 'absent') db.prepare("DELETE FROM meta WHERE key='vault_id'").run()
    else db.prepare("UPDATE meta SET value='distinct-content-origin' WHERE key='vault_id'").run()
    writeBootConfig({ dataDir: vaultPath })
    initializeVaultRegistry()
    const registered = listVaults().find((vault) => vault.active)!
    expect(registered.id).not.toBe('distinct-content-origin')
    const snapshot = await fullBackupNow(false)
    const content = db.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string }
    expect(content?.value).toBeTruthy()
    if (identity === 'distinct') expect(content.value).toBe('distinct-content-origin')
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    const previewed = await previewBackup(snapshot.name)
    const target = join(fixture.dir, `identity-${uuidv7()}`)
    fixture.save.mockResolvedValueOnce({ canceled: false, filePath: target })
    const result = await restoreBackup({ token: previewed!.token, mode: 'new', includeProfile: false, confirmed: true })
    const restored = openBackupKnowledgeDatabase(join(target, 'jiwei.db'))
    try {
      expect(createKnowledgeAccess(restored, result!.id).policyStamp().epoch).toBeGreaterThan(0)
      expect(restored.prepare("SELECT ai_excluded FROM sources WHERE id='source'").get()).toEqual({ ai_excluded: 1 })
      expect((restored.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string }).value).not.toBe(result!.id)
      expect((db.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string }).value).toBe(content.value)
    } finally {
      restored.close()
    }
  }
)
