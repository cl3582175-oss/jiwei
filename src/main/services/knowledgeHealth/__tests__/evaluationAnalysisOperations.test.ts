import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const env = vi.hoisted(() => ({ directory: '', connection: null as Database.Database | null, sends: 0 }))
vi.mock('electron', () => ({
  app: { getPath: () => env.directory, getAppPath: () => process.cwd(), isPackaged: false, getLocale: () => 'en', on() {}, once() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  net: {
    fetch() {
      env.sends++
      throw new Error('NO_MODEL_EXPECTED')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../events', () => ({ emit() {}, onMainEvent: () => () => {} }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => drizzle(env.connection!),
  dataDir: () => env.directory,
  assetsDir: () => join(env.directory, 'assets'),
  onDatabaseClosing: () => () => {}
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../../db/derivedPayloads'
import { readEvaluationBreakdown, readEvaluationCost } from '../evaluationService'
import { previewCloneExperiment, readExperimentComparison } from '../experiments'
import { readGraphQuality } from '../graphQuality'
import { collectKnowledgeGaps, readKnowledgeGaps } from '../gaps'
import { readManualDrafts, saveManualDrafts } from '../governanceService'
import {
  readTraceRetentionPolicy,
  setTraceRetentionPolicy,
  readCoverageMatrix,
  readResourceWaterfall,
  readCoverageSupplement,
  readCoverageWitness
} from '../retrievalService'
import { userId } from '../../device'
import { previewGovernance, confirmGovernance } from '../governanceService'
import {
  readDuplicateUnits,
  readDuplicateUnitText,
  readDuplicateGroups,
  readDuplicateGroupMembers,
  readDuplicateReviewHistory,
  previewDuplicateReview,
  confirmDuplicateReview
} from '../governanceService'
import { reviewAttribution } from '../evaluationService'
import { readMultimodalVerification, listSpeakerReferenceChoices } from '../parsingService'
import { strategyVersions, strategyComparison, auxiliaryMetadata, strategyBuildContext } from '../parsingService'
import {
  readClaimReview,
  readClaimReviewHistory,
  readClaimModelJobs,
  previewClaimReview,
  confirmClaimReview,
  prepareClaimModelWork
} from '../evidenceService'
const vaultId = 'analysis-boundary',
  id = '00000000-0000-7000-8000-000000000001'
beforeEach(() => {
  env.sends = 0
  env.directory = mkdtempSync(join(tmpdir(), 'jiwei-analysis-ipc-'))
  const db = (env.connection = openKnowledgeConnection(join(env.directory, 'jiwei.db')))
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(env.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: env.directory,
      vaults: [{ id: vaultId, name: 'Analysis boundary', path: env.directory }]
    })
  )
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id','analysis-actor')").run()
})
afterEach(() => {
  env.connection?.close()
  env.connection = null
  rmSync(env.directory, { recursive: true, force: true })
})
it('rejects cross-vault selectors before domain work and keeps public attribution envelopes outside retained note bodies', async () => {
  const review = { vaultId, resultId: id, category: 'unknown' as const, note: 'Private uncommitted note', expectedVersion: 0 }
  for (const result of [
    await readEvaluationBreakdown({ vaultId: 'another-vault', evalRunId: id, groupBy: 'scenario', pageSize: 20 }),
    await readEvaluationCost({ vaultId: 'another-vault', evalRunId: id })
  ])
    expect(result).toMatchObject({ ok: false, error: { code: 'VAULT_UNAVAILABLE', message: 'VAULT_UNAVAILABLE' } })
  expect(await reviewAttribution({ ...review, vaultId: 'another-vault' })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT', message: 'WRONG_VAULT' }
  })
  expect(await reviewAttribution(review)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', message: 'NOT_FOUND' } })
  expect(await readEvaluationCost({ vaultId, evalRunId: id })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  expect(
    await readEvaluationBreakdown({ vaultId, evalRunId: id, groupBy: 'scenario', pageSize: 20, cursor: 'x'.repeat(2049) })
  ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  expect(env.connection!.prepare('SELECT count(*) n FROM eval_attribution_reviews').get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
  expect(env.connection!.pragma('foreign_key_check')).toEqual([])
})
it('routes retained multimodal and person-choice reads through live source restrictions without exposing a source or creating a draft', async () => {
  const ref = { vaultId, entityType: 'source' as const, entityId: 'unavailable-original' },
    mediaRef = {
      rootRef: ref,
      revisionId: id,
      unitId: id,
      sourceSnapshotHash: 'a'.repeat(64),
      view: 'machine' as const,
      location: {
        kind: 'media' as const,
        revisionId: id,
        startMs: 0,
        endMs: 100,
        precision: 'exact' as const,
        validationStatus: 'unverified' as const
      }
    }
  expect(await readMultimodalVerification({ ref, revisionId: id, pageSize: 20 })).toMatchObject({
    ok: true,
    data: { state: 'restricted', parser: null, snapshotHash: null, records: [], nextCursor: null }
  })
  expect(await listSpeakerReferenceChoices({ ref, revisionId: id, mediaRef })).toMatchObject({
    ok: true,
    data: { state: 'restricted', choices: [], nodeId: id }
  })
  expect(await readMultimodalVerification({ ref: { ...ref, vaultId: 'another-vault' }, revisionId: id })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  expect(env.connection!.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
})
it('keeps strategy read adapters within the active source namespace and preserves read denial without jobs or model sends', async () => {
  const ref = { vaultId, entityType: 'source' as const, entityId: 'unavailable-original' },
    selected = { revisionId: id, manifestId: null }
  for (const result of [
    await strategyVersions({ ref, pageSize: 20 }),
    await strategyComparison({ ref, left: selected, right: selected, pageSize: 20 }),
    await auxiliaryMetadata({ ref, revisionId: id, unitId: id }),
    await strategyBuildContext({ ref })
  ])
    expect(result).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(await strategyVersions({ ref: { ...ref, vaultId: 'another-vault' }, pageSize: 20 })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  expect(await strategyBuildContext({ ref: { ...ref, vaultId: 'another-vault' } })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  expect(env.connection!.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
})
it('returns no retained body for unknown coverage owners and never executes a supplementary lookup', async () => {
  const input = { vaultId, runId: id, pageSize: 20 },
    ref = { vaultId, entityType: 'source' as const, entityId: 'unavailable-original' },
    witness = {
      evidenceRef: { type: 'evidence' as const, evidenceId: id, contentHash: 'a'.repeat(64) },
      rootRef: ref,
      versionId: 'legacy-version',
      unitId: 'legacy-unit',
      textView: 'plain_text' as const,
      textRange: { start: 0, end: 3 },
      originalTextHash: 'a'.repeat(64),
      nativeRefs: []
    }
  expect(await readCoverageMatrix(input)).toMatchObject({ ok: true, data: { state: 'not_collected', cells: [], sources: [] } })
  expect(await readResourceWaterfall(input)).toMatchObject({ ok: true, data: { state: 'not_collected', rows: [] } })
  expect(await readCoverageSupplement({ vaultId, runId: id, cellKey: 'a'.repeat(64), sourceRefs: [ref] })).toMatchObject({
    ok: true,
    data: { state: 'blocked', request: null }
  })
  expect(await readCoverageWitness({ vaultId, runId: id, cellKey: 'a'.repeat(64), witness })).toMatchObject({
    ok: true,
    data: { state: 'not_collected', witness: null, text: null }
  })
  expect(await readCoverageMatrix({ ...input, vaultId: 'another-vault' })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(env.connection!.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
})
it('requires registered claim read selectors and current write owners without adding unowned jobs or previews', async () => {
  const missing = { state: 'unknown' as const, reasonCode: 'NOT_RECORDED' },
    action = {
      action: 'create_claim' as const,
      messageId: id,
      answerHash: 'a'.repeat(64),
      range: { start: 0, end: 1 },
      context: { entity: missing, field: missing, value: missing, condition: missing, version: missing, effectiveTime: missing },
      evidence: []
    }
  expect(await readClaimReview({ vaultId, messageId: id })).toMatchObject({
    ok: true,
    data: { state: 'unavailable', answer: null, answerHash: null, evidenceOptions: [], claims: [], conflicts: [] }
  })
  expect(await previewClaimReview({ vaultId, action })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(await readClaimReviewHistory({ vaultId, messageId: id, subject: { kind: 'claim', id } })).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  expect(await readClaimModelJobs({ vaultId, messageId: id, claimId: id })).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  expect(await readClaimModelJobs({ vaultId: 'another-vault', messageId: id, claimId: id })).toMatchObject({
    ok: false,
    error: { code: 'VAULT_UNAVAILABLE' }
  })
  expect(await prepareClaimModelWork({ vaultId, claimId: id })).toMatchObject({ ok: true, data: { state: 'blocked', request: null } })
  expect(await confirmClaimReview({ vaultId, previewToken: id, idempotencyKey: 'stable-review-confirmation' })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  expect(await readClaimReview({ vaultId: 'another-vault', messageId: id })).toMatchObject({
    ok: false,
    error: { code: 'VAULT_UNAVAILABLE' }
  })
  expect(env.connection!.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
  expect(env.connection!.prepare('SELECT count(*) n FROM semantic_review_bindings').get()).toEqual({ n: 0 })
  expect(env.connection!.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
})
it('does not clone or compare unowned experiments and rejects a different vault without previews, jobs or model sends', async () => {
  const clone = { vaultId, sourceRunId: id, change: { type: 'none' } },
    selection = { evalRunId: id, configurationId: id },
    comparison = { vaultId, left: selection, right: selection }
  for (const result of [await previewCloneExperiment(clone), await readExperimentComparison(comparison)])
    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  for (const result of [
    await previewCloneExperiment({ ...clone, vaultId: 'another-vault' }),
    await readExperimentComparison({ ...comparison, vaultId: 'another-vault' })
  ])
    expect(result).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(env.connection!.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
  expect(env.connection!.prepare('SELECT count(*) n FROM eval_runs').get()).toEqual({ n: 0 })
  expect(env.connection!.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
})
it('keeps graph-quality reads within the actual vault and returns no body for an unknown focus without changing business data', async () => {
  expect(await readGraphQuality({ vaultId })).toMatchObject({ ok: true, data: { state: 'not_collected', graph: { nodes: [], edges: [] } } })
  expect(await readGraphQuality({ vaultId: 'another-vault' })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(await readGraphQuality({ vaultId, focus: { vaultId, entityType: 'source', entityId: 'unavailable-original' } })).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  expect(env.connection!.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
  expect(env.connection!.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
})
it('routes duplicate governance through actual owned records and rejects unknown or mixed-vault selectors without writing or sending', async () => {
  const ref = { vaultId, entityType: 'source' as const, entityId: 'unavailable-original' },
    selection = { ref, revisionId: id, chunkId: id },
    group = { vaultId, groupId: id }
  expect(await readDuplicateGroups({ vaultId })).toMatchObject({ ok: true, data: { vaultId, items: [] } })
  for (const result of [
    await readDuplicateUnits({ vaultId, ref, revisionId: id }),
    await readDuplicateUnitText({ vaultId, selection }),
    await readDuplicateGroupMembers(group),
    await readDuplicateReviewHistory(group),
    await previewDuplicateReview({
      vaultId,
      action: { action: 'create_groups', members: [selection, { ...selection, chunkId: '00000000-0000-7000-8000-000000000002' }] }
    })
  ])
    expect(result).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(await confirmDuplicateReview({ vaultId, previewToken: id, idempotencyKey: 'stable-duplicate-confirmation' })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  expect(await readDuplicateGroups({ vaultId: 'another-vault' })).toMatchObject({ ok: false, error: { code: 'VAULT_UNAVAILABLE' } })
  expect(await readDuplicateUnits({ vaultId, ref: { ...ref, vaultId: 'another-vault' }, revisionId: id })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  expect(env.connection!.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
  expect(env.connection!.prepare('SELECT count(*) n FROM similarity_group_bindings').get()).toEqual({ n: 0 })
  expect(env.connection!.prepare('SELECT count(*) n FROM similarity_review_events').get()).toEqual({ n: 0 })
  expect(env.connection!.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
})
it('keeps gap collection explicit and routes only actual gap status previews without creating a trace or starting model work', async () => {
  expect(await readKnowledgeGaps({ vaultId })).toMatchObject({ ok: true, data: { items: { items: [] }, modelCalls: 0, retrievalCalls: 0 } })
  expect(await collectKnowledgeGaps({ vaultId, runIds: [id] })).toMatchObject({
    ok: true,
    data: { createdIds: [], existingIds: [], traces: [{ runId: id, state: 'unavailable' }], modelCalls: 0, retrievalCalls: 0 }
  })
  expect(await readKnowledgeGaps({ vaultId: 'another-vault' })).toMatchObject({ ok: false, error: { code: 'VAULT_UNAVAILABLE' } })
  expect(
    await previewGovernance({
      type: 'gap_status',
      vaultId,
      gapId: id,
      status: 'resolved',
      expectedVersion: 0,
      reason: 'HUMAN_MATERIAL_SUPPLIED'
    })
  ).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  expect(await confirmGovernance({ previewToken: id, idempotencyKey: 'stable-gap-confirmation' })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  expect(env.connection!.prepare('SELECT count(*) n FROM knowledge_gap_candidates').get()).toEqual({ n: 0 })
  expect(env.connection!.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
  expect(env.connection!.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
})
it('keeps public manual drafts within the device actor and active vault without adopting unknown parent bodies or writing on read', async () => {
  expect(userId()).toBeTruthy()
  const db = env.connection!,
    before = db.prepare('SELECT total_changes() n').get(),
    claim = {
      kind: 'claim' as const,
      value: {
        ownerKey: 'not-authority',
        messageId: id,
        answerHash: 'a'.repeat(64),
        fields: { entity: 'PRIVATE_DRAFT', field: '', value: '', condition: '', version: '', from: '', to: '', allTime: false },
        selection: null,
        evidence: [],
        compare: [],
        human: {},
        dirty: true
      }
    },
    duplicate = {
      kind: 'duplicate' as const,
      value: {
        schemaVersion: 'duplicate-draft-v1' as const,
        vaultId,
        ownerKey: 'not-authority',
        selections: [],
        reviews: [
          {
            groupId: id,
            expectedVersion: 0,
            review: {
              decision: 'unreviewed' as const,
              labels: [],
              preferredMemberId: null,
              note: 'PRIVATE_DRAFT',
              keepAllReferences: true as const
            }
          }
        ],
        dirty: true
      }
    }
  expect(await readManualDrafts({ vaultId })).toEqual({ ok: true, data: { vaultId, entries: [], unavailableCount: 0 } })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(await saveManualDrafts({ vaultId, entries: [] })).toEqual({
    ok: true,
    data: { vaultId, snapshotHash: payloadHash('[]'), saved: [] }
  })
  for (const result of [
    await readManualDrafts({ vaultId: 'another-vault' }),
    await saveManualDrafts({ vaultId: 'another-vault', entries: [] })
  ])
    expect(result).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  for (const entry of [claim, duplicate])
    expect(await saveManualDrafts({ vaultId, entries: [entry] })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  for (const result of [
    await readManualDrafts({ vaultId, actor: 'caller' } as never),
    await saveManualDrafts({ vaultId, entries: [], actor: 'caller' } as never),
    await saveManualDrafts({ vaultId, entries: [{ kind: 'duplicate', value: { vaultId, note: 'PRIVATE_DRAFT' } }] } as never)
  ])
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  for (const table of ['manual_form_drafts', 'manual_form_draft_parents', 'change_previews', 'jobs'])
    expect(db.prepare(`SELECT count(*) n FROM ${table}`).get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
  expect(db.pragma('foreign_key_check')).toEqual([])
})
it('reads the actual retention policy without writes and requires the active vault, current revision and explicit cleanup confirmation', async () => {
  const db = env.connection!,
    changes = db.prepare('SELECT total_changes() n').get(),
    before = await readTraceRetentionPolicy({ vaultId })
  expect(before).toMatchObject({
    ok: true,
    data: { vaultId, policy: { enabled: true, maxAgeDays: 30, maxRecords: 5000, maxBytes: 268435456 } }
  })
  if (!before.ok) throw new Error('POLICY_UNAVAILABLE')
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
  const input = {
    vaultId,
    policy: { ...before.data.policy, enabled: false },
    expectedPolicyHash: before.data.policyHash,
    confirmation: 'apply_retention_and_cleanup' as const
  }
  expect(await readTraceRetentionPolicy({ vaultId: 'another-vault' })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(await setTraceRetentionPolicy({ ...input, vaultId: 'another-vault' })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  for (const patch of [{ confirmation: undefined }, { actor: 'caller' }, { expectedPolicyHash: undefined }])
    expect(await setTraceRetentionPolicy({ ...input, ...patch } as never)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  expect(await setTraceRetentionPolicy({ ...input, expectedPolicyHash: '0'.repeat(64) })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
  expect(await setTraceRetentionPolicy(input)).toMatchObject({
    ok: true,
    data: { vaultId, policy: input.policy, retained: 0, bytes: 0, overCapacity: false }
  })
  const saved = await readTraceRetentionPolicy({ vaultId })
  expect(saved).toMatchObject({ ok: true, data: { policy: input.policy } })
  if (!saved.ok) throw new Error('POLICY_UNAVAILABLE')
  expect(saved.data.policyHash).not.toBe(before.data.policyHash)
  expect(await setTraceRetentionPolicy(input)).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(env.sends).toBe(0)
})
