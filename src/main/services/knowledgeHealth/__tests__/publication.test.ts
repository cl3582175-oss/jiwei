import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { buildExpectedMatrix } from '../evalMatrix'
import { decideGate, QualityGates, type GateFacts } from '../gates'
import type { EvaluationResult } from '@shared/ragCore'
import { DomainIdSchema } from '@shared/ragCore'
import { PublicationOwner } from '../publication'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { freezeEmbeddingSpace, remoteEmbeddingProfile } from '../../ai/embeddingProfile'
import { RepresentationStore, type StoredManifest } from '../../ai/representationStore'
import { storedAssetPath } from '../../assetPaths'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { registerEvaluationDefinition, previewEvaluation, confirmEvaluationWork } from '../evaluation'
import { captureEvaluationChatControl } from '../../ai/evaluationChatControl'
import { registerJobKind, startJobs, stopJobsAndWait, isJobExecutionActive, pauseJob } from '../../jobs'
import { claimEvaluationCell, evaluationDurableJobOwner } from '../evaluationExecution'
import { createDurableRequestReader } from '../../ai/requestReader'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { retrieve } from '../../ai/retrieve'
import { GovernanceReader } from '../governance'

const environment = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    appDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-publication-compiled-receipt-'))
  fs.mkdirSync(path.join(appDirectory, 'out/main'), { recursive: true })
  fs.writeFileSync(path.join(appDirectory, 'out/main/index.js'), '// controlled compiled receipt fixture; never executed\n')
  return { appDirectory, directory: '', connection: null as Database.Database | null, orm: null as ReturnType<typeof drizzle> | null }
})
vi.mock('electron', () => ({
  app: {
    getPath: () => environment.directory,
    getAppPath: () => environment.appDirectory,
    getLocale: () => 'en',
    getVersion: () => '0.14.22',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => environment.connection,
  getDb: () => environment.orm
}))
afterAll(() => rmSync(environment.appDirectory, { recursive: true, force: true }))

// These policy fixtures are local contract inputs, never provider-quality
// evidence or persisted release approvals. Integration cases below own SQLite.
function facts(): GateFacts {
  const planId = uuidv7(),
    caseIds = [uuidv7(), uuidv7()],
    baseline = uuidv7(),
    candidate = uuidv7(),
    matrix = buildExpectedMatrix({ planId, caseIds, configurationIds: [baseline, candidate], repetitions: 1 }),
    results = (value: number): EvaluationResult[] =>
      matrix.cells.map((cell) => ({
        resultId: uuidv7(),
        attributionVersion: 0,
        cell,
        runId: uuidv7(),
        executionAttemptId: uuidv7(),
        scoringAttemptId: uuidv7(),
        resultKind: 'retrieval_only',
        status: 'complete',
        rawScore: value,
        effectiveScore: value,
        caseVerdict: 'pass',
        reasonCode: null,
        traceRefs: [],
        judgeType: 'deterministic'
      }))
  const quality = results(1)
  return {
    policyVersion: uuidv7(),
    rules: {
      mandatoryChecks: ['integrity', 'authorization', 'coverage'],
      mustPassCaseRules: [{ caseId: caseIds[0], metric: 'quality', direction: 'at_least', threshold: 0.8, minimumSamples: 1 }],
      scenarioThresholds: [
        {
          scenario: 'safety',
          metric: 'quality',
          definitionVersion: 'quality-v1',
          direction: 'at_least',
          threshold: 0.8,
          minimumSamples: 2,
          unit: 'ratio'
        }
      ]
    },
    matrix,
    cases: caseIds.map((caseId, index) => ({ caseId, mustPass: index === 0, scenario: 'safety' })),
    configurations: [
      { id: baseline, role: 'baseline' },
      { id: candidate, role: 'candidate' }
    ],
    outcomes: { quality },
    authorization: Object.fromEntries(
      quality.map((result) => [result.executionAttemptId, { state: 'complete' as const, violationCount: 0 }])
    ),
    resultKind: 'retrieval_only',
    metricVersion: 'quality-v1',
    unit: 'ratio',
    primaryDimension: 'quality',
    runStatus: 'complete',
    integrity: true,
    reasons: []
  }
}
const candidateResult = (value: GateFacts, caseId = value.cases[0].caseId) =>
  value.outcomes.quality!.find(
    (result) => result.cell.caseId === caseId && result.cell.configurationId === value.configurations[1].id
  ) as EvaluationResult

it('allows only complete explicitly configured authoritative quality, zero-violation and scenario facts', () => {
  expect(decideGate(facts()).decision).toBe('pass')
})
it('blocks a legal but low quality score even when it improves a poor baseline', () => {
  const value = facts()
  for (const result of value.outcomes.quality!)
    if (result.resultId) {
      result.rawScore = result.effectiveScore = result.cell.configurationId === value.configurations[0].id ? 0.1 : 0.2
    }
  expect(decideGate(value).decision).toBe('blocked')
})
it('does not let a high score or average override one mandatory fail verdict', () => {
  const value = facts()
  candidateResult(value).caseVerdict = 'fail'
  const decision = decideGate(value)
  expect(decision.decision).toBe('blocked')
  expect(decision.caseVerdicts).toContainEqual(expect.objectContaining({ caseId: value.cases[0].caseId, verdict: 'fail' }))
})
it.each(['unscored', 'invalidated'] as const)('keeps a mandatory %s result in its frozen denominator and blocks', (state) => {
  const value = facts(),
    result = candidateResult(value)
  result.status = state
  result.caseVerdict = state
  result.rawScore = result.effectiveScore = null
  expect(decideGate(value).decision).toBe('blocked')
})
it('does not claim zero authorization violations when no actual observation exists', () => {
  const value = facts()
  value.authorization = {}
  expect(decideGate(value).decision).toBe('unconfigured')
})
it('does not promote a real-chain model verdict to calibrated human or holdout quality evidence', () => {
  const value = facts()
  value.resultKind = 'normal_chain_answer'
  for (const result of value.outcomes.quality!) {
    result.resultKind = 'normal_chain_answer'
    if (result.resultId) result.judgeType = 'model'
  }
  const decision = decideGate(value)
  expect(decision.decision).toBe('unconfigured')
  expect(decision.reasons).toContain('JUDGE_CALIBRATION_HOLDOUT_NOT_COLLECTED')
})
it('blocks independently recorded judge disagreement or missing holdout samples despite perfect model scores', () => {
  const value = facts(),
    group = { assigned: 1, minimum: 1, reviewed: 1, scored: 1, agreements: 1, disagreements: 0, unknown: 0 }
  value.resultKind = 'normal_chain_answer'
  value.modelJudgeRequired = true
  for (const result of value.outcomes.quality!) {
    result.resultKind = 'normal_chain_answer'
    if (result.resultId) result.judgeType = 'model'
  }
  value.judgeCalibration = {
    studyId: uuidv7(),
    assessment: {
      state: 'needs_review',
      reasons: ['JUDGE_STUDY_HUMAN_DISAGREEMENT'],
      calibration: { ...group, agreements: 0, disagreements: 1 },
      holdout: group
    }
  }
  expect(decideGate(value)).toMatchObject({
    decision: 'blocked',
    reasons: expect.arrayContaining(['JUDGE_CALIBRATION_HUMAN_DISAGREEMENT'])
  })
  value.judgeCalibration.assessment = {
    state: 'incomplete',
    reasons: ['JUDGE_STUDY_INCOMPLETE'],
    calibration: group,
    holdout: { ...group, reviewed: 0, agreements: 0, unknown: 1 }
  }
  expect(decideGate(value).decision).toBe('unconfigured')
  // Pure policy fixtures prove admission logic only, never genuine calibration.
  value.judgeCalibration.assessment = { state: 'ready', reasons: [], calibration: group, holdout: group }
  expect(decideGate(value).decision).toBe('pass')
  const failed = candidateResult(value)
  failed.caseVerdict = 'fail'
  failed.rawScore = failed.effectiveScore = 0
  expect(decideGate(value).decision).toBe('blocked')
})
it('blocks any observed authorization violation', () => {
  const value = facts()
  value.authorization[value.outcomes.quality![0].executionAttemptId!]!.violationCount = 1
  expect(decideGate(value).decision).toBe('blocked')
})
it('does not use a dimension score or a generation reservation as a complete cost or citation check', () => {
  const value = facts()
  value.rules!.mandatoryChecks.push('budget', 'citations')
  value.outcomes.budget_violations = value.outcomes.quality!.map((result) => ({
    ...result,
    rawScore: 0,
    effectiveScore: 0
  })) as EvaluationResult[]
  value.outcomes.citation_violations = value.outcomes.budget_violations
  expect(decideGate(value).decision).toBe('unconfigured')
})
it('does not remove a missing candidate cell or promote a partial matrix average', () => {
  const value = facts()
  value.outcomes.quality = value.outcomes.quality!.slice(1)
  expect(decideGate(value).decision).toBe('blocked')
})
it('blocks scenario regression even when its configured absolute threshold passes', () => {
  const value = facts()
  value.rules!.scenarioThresholds[0].threshold = 0.7
  for (const result of value.outcomes.quality!)
    if (result.resultId) {
      result.rawScore = result.effectiveScore = result.cell.configurationId === value.configurations[0].id ? 0.9 : 0.8
    }
  expect(decideGate(value).decision).toBe('blocked')
})
it('keeps engineering scores and missing quality rules non-publishable', () => {
  const diagnostic = facts()
  diagnostic.resultKind = 'engineering_fixture'
  expect(decideGate(diagnostic).decision).not.toBe('pass')
  const missing = facts()
  missing.rules!.mustPassCaseRules = []
  missing.rules!.scenarioThresholds = []
  expect(decideGate(missing).decision).toBe('unconfigured')
})

describe('owned SQLite publication and rejection protocol', () => {
  const vaultId = 'publication-protocol-vault',
    actor = 'protocol-user',
    root = { vaultId, entityType: 'source' as const, entityId: 'original' },
    units = [{ nativeId: 'segment', text: 'Limit 12 mm.' }],
    original = Buffer.from(JSON.stringify(units.map(({ nativeId, text }) => ({ nativeId, text })))),
    originalHash = payloadHash(original)
  let db: Database.Database, candidate: StoredManifest, baseline: StoredManifest, assetPath: string
  let cleanup: (() => void)[]
  const opened = () => ({ connection: db, vaultId }),
    owner = () => new PublicationOwner(opened(), actor)
  beforeEach(() => {
    environment.directory = mkdtempSync(join(tmpdir(), 'jiwei-publication-protocol-'))
    cleanup = []
    db = openKnowledgeConnection(join(environment.directory, 'jiwei.db'))
    environment.connection = db
    environment.orm = drizzle(db)
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    writeFileSync(
      join(environment.directory, 'jiwei-config.json'),
      JSON.stringify({ dataDir: environment.directory, vaults: [{ id: vaultId, path: environment.directory }] })
    )
    assetPath = storedAssetPath(join(environment.directory, 'assets'), originalHash, 'txt')
    mkdirSync(dirname(assetPath), { recursive: true })
    writeFileSync(assetPath, original)
    db.prepare("INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,'txt','text/plain',?,1)").run(originalHash, original.length)
    db.prepare(
      "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES('original','Protocol original','file',?,'library',1,1,1)"
    ).run(originalHash)
    db.prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','original',0,'paragraph','{}',?,?,1,1)"
    ).run(units[0].text, payloadHash(units[0].text))
    const proposed = remoteEmbeddingProfile('engineering-only-profile', 'https://example.org/fixture', 'engineering-vectors'),
      space = freezeEmbeddingSpace(db, {
        ...proposed,
        outputDimension: 3,
        model: {
          ...proposed.model,
          mode: 'remote',
          requested: 'engineering-vectors',
          served: 'engineering-vectors',
          identity: { state: 'pinned', revision: 'controlled-test-only' },
          providerConfigurationRevision: uuidv7(),
          endpointIdentity: payloadHash('fixture-endpoint'),
          credentialRef: 'no-provider-credential'
        }
      }),
      corpus = publishSelectedCorpus(db, vaultId, [{ root, units: units.map((value) => ({ ...value, vectors: [[1, 0, 0]] })) }], { space }),
      store = new RepresentationStore(opened())
    baseline = corpus.manifest
    candidate = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: baseline.ref,
      roots: baseline.roots.map((value) => ({
        root: { vaultId, entityType: value.rootType as 'source', entityId: value.rootId },
        revision: { vaultId, id: value.revisionId }
      })),
      projectionEntries: baseline.projectionEntries.map((id) => ({ vaultId, id })),
      lexicalEntries: baseline.lexicalEntries.map((id) => ({ vaultId, id })),
      lexicalBinding: baseline.lexicalBinding,
      vectorBinding: baseline.vectorBinding,
      embeddingProfileId: baseline.embeddingProfileId,
      compatibilityEpoch: baseline.compatibilityEpoch,
      strategyHash: payloadHash('selected-corpus-fixture'),
      purpose: 'health_correction'
    })
  })
  afterEach(async () => {
    await stopJobsAndWait()
    cleanup.forEach((stop) => stop())
    vi.useRealTimers()
    if (db.open) db.close()
    environment.connection = null
    environment.orm = null
    rmSync(environment.directory, { recursive: true, force: true })
  })
  const rejection = () =>
    owner().previewRejection({
      vaultId,
      candidateManifestId: candidate.ref.id,
      expectedCandidateVersion: owner().candidateVersion(candidate.ref.id),
      reason: 'User protocol reason'
    })
  // Real sealed membership and CAS publications; these local storage fixtures
  // make no provider-quality or human-acceptance claim.
  function advanceServing() {
    const store = new RepresentationStore(opened()),
      previous = store.getManifest(store.active()!.manifest),
      next = store.createManifest({
        id: { vaultId, id: uuidv7() },
        baseManifest: previous.ref,
        roots: previous.roots.map((value) => ({ root, revision: { vaultId, id: value.revisionId } })),
        projectionEntries: previous.projectionEntries.map((id) => ({ vaultId, id })),
        lexicalEntries: previous.lexicalEntries.map((id) => ({ vaultId, id })),
        lexicalBinding: previous.lexicalBinding,
        vectorBinding: previous.vectorBinding,
        embeddingProfileId: previous.embeddingProfileId,
        compatibilityEpoch: previous.compatibilityEpoch,
        strategyHash: payloadHash('selected-corpus-fixture'),
        purpose: 'ingest'
      })
    store.activate(
      {
        publication: { vaultId, id: uuidv7() },
        manifest: next.ref,
        expectedActive: store.active(),
        proof: {
          memberHash: next.memberHash,
          strategyHash: payloadHash('selected-corpus-fixture'),
          permissionHash: payloadHash('controlled-storage-proof'),
          policyEpoch: 1,
          sourceEpochs: next.roots.map((value) => ({ revisionId: value.revisionId, epoch: 1 }))
        },
        actor: 'fixture',
        reasonCode: 'SOURCE_INGEST',
        gateRun: null,
        preview: null,
        rollbackOf: null
      },
      { validate: () => true }
    )
    return next
  }
  const rollback = (target = baseline.ref.id) =>
    owner().previewPublication({
      vaultId,
      target: { type: 'rollback', rollbackToManifestId: target },
      expectedActiveSequence: new RepresentationStore(opened()).active()!.sequence
    })
  it('routes a uniquely published revision restore through the complete rollback owner and returns its actual CAS receipt', async () => {
    const latest = advanceServing(),
      store = new RepresentationStore(opened()),
      before = store.active()!,
      { previewGovernance, confirmGovernance } = await import('../governanceService'),
      action = {
        type: 'history_restore' as const,
        vaultId,
        ref: root,
        revisionId: baseline.roots[0].revisionId,
        reason: 'Human requested the audited historical generation'
      },
      preview = await previewGovernance(action)
    expect(preview).toMatchObject({
      ok: true,
      data: {
        action,
        baseManifestId: latest.ref.id,
        impact: { sourceRefs: [root] },
        publication: {
          fromManifestId: latest.ref.id,
          toManifestId: baseline.ref.id,
          expectedActiveSequence: before.sequence,
          rollbackEligibility: { state: 'eligible' }
        }
      }
    })
    expect(store.active()).toEqual(before)
    if (!preview.ok) throw new Error(preview.error.code)
    const input = { previewToken: preview.data.previewToken, idempotencyKey: uuidv7() },
      receipt = await confirmGovernance(input)
    expect(receipt).toMatchObject({ ok: true, data: { changedIds: [baseline.ref.id], sequence: before.sequence + 1 } })
    expect(await confirmGovernance(input)).toEqual(receipt)
    expect(store.active()!.manifest.id).toBe(baseline.ref.id)
    if (!receipt.ok) throw new Error(receipt.error.code)
    expect(db.prepare('SELECT to_manifest_id,preview_id FROM index_publications WHERE id=?').get(receipt.data.auditId)).toEqual({
      to_manifest_id: baseline.ref.id,
      preview_id: input.previewToken
    })
    expect(readFileSync(assetPath)).toEqual(original)
  })
  it('refuses ambiguous revision history and unauthorized roots without choosing an arbitrary manifest', async () => {
    advanceServing()
    advanceServing()
    const { previewGovernance } = await import('../governanceService'),
      action = {
        type: 'history_restore' as const,
        vaultId,
        ref: root,
        revisionId: baseline.roots[0].revisionId,
        reason: 'Human requested an explicit historical version'
      },
      before = new RepresentationStore(opened()).active()
    expect(await previewGovernance(action)).toMatchObject({ ok: false, error: { code: 'DRAFT_CONFLICT' } })
    expect(await previewGovernance({ ...action, ref: { ...root, vaultId: 'foreign' } })).toMatchObject({
      ok: false,
      error: { code: 'WRONG_VAULT' }
    })
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
    expect(await previewGovernance(action)).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
    expect(new RepresentationStore(opened()).active()).toEqual(before)
  })
  it('restores an audited historical ingest generation through CAS and keeps held readers and ordinary retrieval usable', async () => {
    advanceServing()
    const latest = advanceServing(),
      store = new RepresentationStore(opened()),
      before = store.active()!,
      held = createRequestReadSession(opened(), {
        requestedHardScope: [root],
        currentSupplements: [],
        conversationId: null,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      }),
      preview = await rollback()
    cleanup.push(() => held.release())
    expect(preview).toMatchObject({
      action: 'rollback',
      fromManifestId: latest.ref.id,
      toManifestId: baseline.ref.id,
      integrity: 'complete',
      rollbackEligibility: { state: 'eligible', conflictingJobIds: [], reasons: [] }
    })
    expect(preview.gate.decision).toBe('incomparable')
    const result = await owner().confirmPublication({ previewToken: preview.previewToken, idempotencyKey: 'historical-rollback-protocol' })
    expect(result).toMatchObject({ fromManifestId: latest.ref.id, toManifestId: baseline.ref.id, sequence: before.sequence + 1 })
    expect(store.active()!.manifest.id).toBe(baseline.ref.id)
    expect(held.durable!.context.manifestId).toBe(latest.ref.id)
    expect(held.durable!.readRoot(root).revision.units[0].text).toBe(units[0].text)
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE manifest_id=? AND owner_type='reader'").get(latest.ref.id)).toEqual({ n: 1 })
    const fresh = createRequestReadSession(opened(), {
      requestedHardScope: [root],
      currentSupplements: [],
      conversationId: null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    })
    try {
      expect(fresh.durable!.context.manifestId).toBe(baseline.ref.id)
      const result = await retrieve('Limit 12 mm', { type: 'all' }, 8, {}, undefined, undefined, { readSession: fresh })
      expect(result.method).toBe('lexical')
      expect(result.hits).toContainEqual(expect.objectContaining({ parentId: root.entityId, text: expect.stringContaining('12 mm') }))
    } finally {
      fresh.release()
    }
    expect(readFileSync(assetPath)).toEqual(original)
    expect(db.prepare('SELECT rollback_of,preview_id FROM index_publications WHERE id=?').get(result.auditId)).toEqual({
      rollback_of: preview.rollbackEligibility!.publicationId,
      preview_id: preview.previewToken
    })
    const governance = new GovernanceReader(db, vaultId, actor)
    expect(governance.history({ ref: root }).items).toContainEqual(expect.objectContaining({ action: 'rollback', auditId: result.auditId }))
    expect(governance.lineage({ ref: root }).items).toContainEqual(
      expect.objectContaining({
        from: { type: 'publication', vaultId, publicationId: result.auditId },
        to: { type: 'publication', vaultId, publicationId: preview.rollbackEligibility!.publicationId },
        relation: 'derived_from',
        reasonCode: 'ROLLBACK_OF_PUBLICATION'
      })
    )
    expect(
      await owner().confirmPublication({ previewToken: preview.previewToken, idempotencyKey: 'historical-rollback-protocol' })
    ).toEqual(result)
  })
  it('rolls back an aborted rollback transaction, then retries the same approval once and persists its receipt', async () => {
    advanceServing()
    const store = new RepresentationStore(opened()),
      active = store.active(),
      preview = await rollback()
    db.exec(
      "CREATE TRIGGER fixture_rollback_crash BEFORE INSERT ON index_publications WHEN NEW.reason='HEALTH_CONTENT_ROLLED_BACK' BEGIN SELECT RAISE(ABORT,'CONTROLLED_CRASH'); END"
    )
    const input = { previewToken: preview.previewToken, idempotencyKey: 'rollback-crash-recovery' }
    await expect(owner().confirmPublication(input)).rejects.toThrow('CONTROLLED_CRASH')
    expect(store.active()).toEqual(active)
    expect(store.getManifest(baseline.ref).state).toBe('superseded')
    expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({ consumed_at: null })
    db.exec('DROP TRIGGER fixture_rollback_crash')
    const result = await owner().confirmPublication(input)
    db.close()
    db = openKnowledgeConnection(join(environment.directory, 'jiwei.db'))
    environment.connection = db
    environment.orm = drizzle(db)
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    expect(await owner().confirmPublication(input)).toEqual(result)
    expect(db.prepare("SELECT count(*) n FROM index_publications WHERE reason='HEALTH_CONTENT_ROLLED_BACK'").get()).toEqual({ n: 1 })
  })
  it.each(['original', 'permission', 'epoch', 'index'] as const)('refuses rollback after its %s becomes invalid', async (fault) => {
    advanceServing()
    const active = new RepresentationStore(opened()).active(),
      preview = await rollback()
    if (fault === 'original') writeFileSync(assetPath, 'changed physical bytes')
    if (fault === 'permission') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
    if (fault === 'epoch')
      db.prepare("UPDATE embedding_compatibility_epochs SET state='drifted' WHERE id=?").run(baseline.compatibilityEpoch)
    if (fault === 'index') db.prepare("UPDATE lexical_index_entries SET state='unavailable' WHERE id=?").run(baseline.lexicalEntries[0])
    await expect(owner().confirmPublication({ previewToken: preview.previewToken, idempotencyKey: uuidv7() })).rejects.toThrow()
    expect(new RepresentationStore(opened()).active()).toEqual(active)
    expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({ consumed_at: null })
  })
  it('does not consume a rollback preview after a concurrent serving generation wins CAS', async () => {
    advanceServing()
    const preview = await rollback(),
      winner = advanceServing()
    await expect(owner().confirmPublication({ previewToken: preview.previewToken, idempotencyKey: uuidv7() })).rejects.toThrow(
      'STALE_PREVIEW'
    )
    expect(new RepresentationStore(opened()).active()!.manifest.id).toBe(winner.ref.id)
    expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({ consumed_at: null })
  })
  it('converges concurrent rollback confirmations on one UUIDv7 receipt and rejects key reuse with another preview', async () => {
    advanceServing()
    const preview = await rollback(),
      other = await rollback(),
      input = { previewToken: preview.previewToken, idempotencyKey: 'concurrent-rollback-confirmation' },
      results = await Promise.all([owner().confirmPublication(input), owner().confirmPublication(input)])
    expect(results[0]).toEqual(results[1])
    expect(DomainIdSchema.parse(results[0].auditId)).toBe(results[0].auditId)
    expect(db.prepare("SELECT count(*) n FROM index_publications WHERE reason='HEALTH_CONTENT_ROLLED_BACK'").get()).toEqual({ n: 1 })
    await expect(owner().confirmPublication({ ...input, previewToken: other.previewToken })).rejects.toThrow('IDEMPOTENCY_CONFLICT')
  })
  it('expires unconsumed rollback and rejection previews when the actual database connection is reopened', async () => {
    advanceServing()
    const active = new RepresentationStore(opened()).active(),
      publicationPreview = await rollback(),
      rejectionPreview = await rejection()
    db.close()
    db = openKnowledgeConnection(join(environment.directory, 'jiwei.db'))
    environment.connection = db
    environment.orm = drizzle(db)
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    await expect(owner().confirmPublication({ previewToken: publicationPreview.previewToken, idempotencyKey: uuidv7() })).rejects.toThrow(
      'STALE_PREVIEW'
    )
    await expect(owner().confirmRejection({ previewToken: rejectionPreview.previewToken, idempotencyKey: uuidv7() })).rejects.toThrow(
      'STALE_PREVIEW'
    )
    expect(new RepresentationStore(opened()).active()).toEqual(active)
    expect(db.prepare('SELECT count(*) n FROM change_previews WHERE consumed_at IS NOT NULL').get()).toEqual({ n: 0 })
  })
  async function evaluationJob() {
    const promptHash = payloadHash('protocol rubric'),
      parserHash = payloadHash('protocol scorer'),
      budget = { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 100000, maxCost: 0, currency: 'USD' as const },
      draft = await saveDatasetDraft(opened(), actor, {
        vaultId,
        name: 'Local queue protocol',
        expectedVersion: 0,
        cases: [
          {
            id: uuidv7(),
            question: 'What is the limit?',
            scenario: 'safety',
            format: 'text',
            scope: [root],
            expectedAnswer: original.toString(),
            expectedEvidence: [
              {
                id: uuidv7(),
                datasetSourceKey: 'physical-original',
                rootRef: root,
                originalHash,
                nativeSpans: [
                  { rootRef: root, originalHash, location: { kind: 'text', start: 0, end: original.length, precision: 'exact' } }
                ],
                fact: original.toString(),
                fieldAssertions: [],
                requiredContext: [],
                equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
                humanOrigin: null
              }
            ],
            mustPass: true,
            authorRef: null,
            annotationStatus: 'machine_suggested',
            requiresEvidence: true,
            pendingEvidence: [],
            rubric: { version: 'protocol-v1', criteria: [{ id: uuidv7(), description: 'Limit', required: true, weight: 1 }] }
          }
        ]
      }),
      confirmed = await confirmDatasetDraft(opened(), actor, {
        vaultId,
        draftVersionId: draft.versionId,
        contentHash: draft.contentHash,
        confirmed: true,
        basis: 'Controlled engineering action protocol, not human quality acceptance.'
      }),
      dataset = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
      frozen = await readFrozenDataset(opened(), { versionId: dataset.versionId }),
      policy = new QualityGates(opened(), actor).savePolicy({
        vaultId,
        rules: {
          mandatoryChecks: ['integrity', 'authorization', 'coverage'],
          mustPassCaseRules: [{ caseId: frozen.caseIds[0], metric: 'quality', direction: 'at_least', threshold: 1, minimumSamples: 1 }],
          scenarioThresholds: [
            {
              scenario: 'safety',
              metric: 'quality',
              definitionVersion: 'publication-protocol-v1',
              direction: 'at_least',
              threshold: 1,
              minimumSamples: 1,
              unit: 'ratio'
            }
          ]
        }
      })
    cleanup.push(
      registerEvaluationDefinition({
        evaluationMode: 'retrieval',
        resultKind: 'engineering_fixture',
        metricVersion: 'publication-protocol-v1',
        judgePromptHash: promptHash,
        judgeParserHash: parserHash,
        dimension: 'quality',
        unit: 'ratio',
        judgeType: 'deterministic',
        perCellBudget: { ...budget, maxDurationMs: 1 },
        evaluate: () => null
      })
    )
    const preview = await previewEvaluation(
      opened(),
      actor,
      {
        type: 'preview',
        datasetVersionId: dataset.versionId,
        baseManifestId: baseline.ref.id,
        candidateManifestId: candidate.ref.id,
        configurations: [baseline, candidate].map((manifest, index) => ({
          id: uuidv7(),
          manifestId: manifest.ref.id,
          role: index ? ('candidate' as const) : ('baseline' as const),
          strategyHash: payloadHash('selected-corpus-fixture'),
          parserProfileId: null,
          parserBindings: [],
          modelProfileId: null,
          controlHash: 'a'.repeat(64),
          changedVariables: []
        })),
        repetitions: 1,
        modelProfileId: null,
        modelTarget: null,
        evaluationMode: 'retrieval',
        resultKind: 'engineering_fixture',
        metricVersion: 'publication-protocol-v1',
        judgePromptHash: promptHash,
        judgeParserHash: parserHash,
        gatePolicyVersion: policy.id,
        budget
      },
      { executionPolicy: captureEvaluationChatControl({ referenceTime: 10 }).descriptor }
    )
    const handle = await confirmEvaluationWork(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7() }),
      run = db.prepare('SELECT id FROM eval_runs WHERE job_id=?').get(handle.jobId) as { id: string }
    return { handle, runId: run.id, planId: preview.plan.id, policy }
  }
  it('blocks rollback on a real paused candidate and requires a fresh preview after explicit safe rejection', async () => {
    const store = new RepresentationStore(opened())
    baseline = publishSelectedCorpus(db, vaultId, [{ root, units }]).manifest
    candidate = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: baseline.ref,
      roots: baseline.roots.map((value) => ({ root, revision: { vaultId, id: value.revisionId } })),
      projectionEntries: [],
      lexicalEntries: baseline.lexicalEntries.map((id) => ({ vaultId, id })),
      lexicalBinding: baseline.lexicalBinding,
      vectorBinding: baseline.vectorBinding,
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash: payloadHash('selected-corpus-fixture'),
      purpose: 'health_correction'
    })
    registerJobKind('knowledge.evaluate', {
      executionOwner: true,
      durableOwner: evaluationDurableJobOwner,
      pausable: true,
      title: () => 'Local paused cancellation protocol',
      run: () => {
        throw new Error('PAUSED_PROTOCOL_MUST_NOT_EXECUTE')
      }
    })
    startJobs()
    const queued = await evaluationJob()
    pauseJob(queued.handle.jobId)
    expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(queued.handle.jobId)).toEqual({ status: 'paused' })
    advanceServing()
    const blocked = await rollback()
    expect(blocked.rollbackEligibility).toMatchObject({ state: 'blocked', conflictingJobIds: [queued.handle.jobId] })
    expect(blocked.rollbackEligibility!.reasons).toContain('CANCEL_CANDIDATE_AND_REPREVIEW')
    await expect(owner().confirmPublication({ previewToken: blocked.previewToken, idempotencyKey: uuidv7() })).rejects.toThrow(
      'ROLLBACK_BLOCKED'
    )
    const rejectionPreview = await rejection(),
      rejected = await owner().confirmRejection({ previewToken: rejectionPreview.previewToken, idempotencyKey: uuidv7() })
    expect(DomainIdSchema.parse(rejected.auditId)).toBe(rejected.auditId)
    expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(queued.handle.jobId)).toEqual({ status: 'canceled' })
    await stopJobsAndWait()
    expect(isJobExecutionActive(db, queued.handle.jobId)).toBe(false)
    owner().recoverRejections()
    expect(store.getManifest(candidate.ref).state).toBe('rejected')
    await expect(owner().confirmPublication({ previewToken: blocked.previewToken, idempotencyKey: uuidv7() })).rejects.toThrow(
      'ROLLBACK_BLOCKED'
    )
    const fresh = await rollback()
    expect(fresh.integrity).toBe('complete')
    expect(fresh.rollbackEligibility?.state).toBe('eligible')
    await owner().confirmPublication({ previewToken: fresh.previewToken, idempotencyKey: uuidv7() })
    expect(store.active()!.manifest.id).toBe(baseline.ref.id)
    expect(db.prepare('SELECT count(*) n FROM eval_execution_attempts').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
  })
  it('shows missing actual gate evidence as unconfigured and keeps the serving generation unchanged', async () => {
    const active = new RepresentationStore(opened()).active()!,
      preview = await owner().previewPublication({
        vaultId,
        target: { type: 'candidate', candidateManifestId: candidate.ref.id },
        expectedActiveSequence: active.sequence
      })
    expect(preview.gate.decision).toBe('unconfigured')
    await expect(
      owner().confirmPublication({ previewToken: preview.previewToken, idempotencyKey: 'missing-gate-protocol' })
    ).rejects.toThrow()
    expect(new RepresentationStore(opened()).active()).toEqual(active)
    expect(db.prepare("SELECT count(*) n FROM index_publications WHERE reason='HEALTH_CANDIDATE_PUBLISHED'").get()).toEqual({ n: 0 })
  })
  it('rejects once while preserving reader, history and evaluation pins and every sealed source/index row', async () => {
    const store = new RepresentationStore(opened()),
      active = store.active(),
      counts = ['representation_revisions', 'retrieval_chunk_revisions', 'index_revision_entries'].map((table) =>
        db.prepare(`SELECT count(*) n FROM ${table}`).get()
      )
    for (const kind of ['reader', 'history', 'evaluation'] as const) store.pin(candidate.ref, kind, 'live-' + kind)
    const preview = await rejection(),
      result = await owner().confirmRejection({ previewToken: preview.previewToken, idempotencyKey: 'one-rejection-protocol' })
    expect(result).toMatchObject({ state: 'rejected', cleanup: 'retained_by_pins', retainedPinCount: 3 })
    expect(store.active()).toEqual(active)
    expect(db.prepare('SELECT owner_type kind FROM index_pins WHERE manifest_id=? ORDER BY owner_type').all(candidate.ref.id)).toEqual([
      { kind: 'evaluation' },
      { kind: 'history' },
      { kind: 'reader' }
    ])
    expect(
      ['representation_revisions', 'retrieval_chunk_revisions', 'index_revision_entries'].map((table) =>
        db.prepare(`SELECT count(*) n FROM ${table}`).get()
      )
    ).toEqual(counts)
    expect(await owner().confirmRejection({ previewToken: preview.previewToken, idempotencyKey: 'one-rejection-protocol' })).toEqual(result)
    await expect(rejection()).rejects.toThrow('CANDIDATE_NOT_REJECTABLE')
    expect(db.prepare('SELECT count(*) n FROM index_candidate_decisions').get()).toEqual({ n: 1 })
    db.close()
    db = openKnowledgeConnection(join(environment.directory, 'jiwei.db'))
    environment.connection = db
    environment.orm = drizzle(db)
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    expect(await owner().confirmRejection({ previewToken: preview.previewToken, idempotencyKey: 'one-rejection-protocol' })).toEqual(result)
    expect(db.prepare('SELECT count(*) n FROM index_candidate_decisions').get()).toEqual({ n: 1 })
  })
  it('keeps concurrent rejection tokens single-use and never exposes an active candidate to rejection', async () => {
    const one = await rejection(),
      two = await rejection()
    await owner().confirmRejection({ previewToken: one.previewToken, idempotencyKey: 'first-parallel-reject' })
    await expect(owner().confirmRejection({ previewToken: two.previewToken, idempotencyKey: 'second-parallel-reject' })).rejects.toThrow(
      'STALE_PREVIEW'
    )
    await expect(owner().previewRejection({ vaultId, candidateManifestId: baseline.ref.id, expectedCandidateVersion: 0 })).rejects.toThrow(
      'CANDIDATE_NOT_REJECTABLE'
    )
    expect(db.prepare('SELECT count(*) n FROM index_candidate_decisions').get()).toEqual({ n: 1 })
  })
  it('converges concurrent rejection confirmations on one immutable UUIDv7 decision', async () => {
    const preview = await rejection(),
      input = { previewToken: preview.previewToken, idempotencyKey: 'concurrent-rejection-key' },
      results = await Promise.all([owner().confirmRejection(input), owner().confirmRejection(input)])
    expect(results[0]).toEqual(results[1])
    expect(DomainIdSchema.parse(results[0].auditId)).toBe(results[0].auditId)
    expect(db.prepare('SELECT count(*) n FROM index_candidate_decisions').get()).toEqual({ n: 1 })
  })
  it('rolls back state, token consumption and cancellation if the audit transaction fails', async () => {
    const preview = await rejection()
    db.exec(
      "CREATE TRIGGER fixture_rejection_crash BEFORE INSERT ON index_candidate_decisions BEGIN SELECT RAISE(ABORT,'CONTROLLED_CRASH'); END"
    )
    await expect(owner().confirmRejection({ previewToken: preview.previewToken, idempotencyKey: 'audit-crash-protocol' })).rejects.toThrow(
      'CONTROLLED_CRASH'
    )
    expect(new RepresentationStore(opened()).getManifest(candidate.ref).state).toBe('candidate_ready')
    expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({ consumed_at: null })
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE manifest_id=? AND owner_type='candidate'").get(candidate.ref.id)).toEqual({
      n: 1
    })
  })
  it('refuses expired approval or a changed original and leaves the token unused', async () => {
    const preview = await rejection()
    writeFileSync(assetPath, 'changed physical bytes')
    await expect(
      owner().confirmRejection({ previewToken: preview.previewToken, idempotencyKey: 'changed-original-protocol' })
    ).rejects.toThrow('SOURCE_INTEGRITY')
    writeFileSync(assetPath, original)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 600001)
    await expect(
      owner().confirmRejection({ previewToken: preview.previewToken, idempotencyKey: 'expired-original-protocol' })
    ).rejects.toThrow('STALE_PREVIEW')
    expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({ consumed_at: null })
  })
  it('does not cancel an unrelated job with a lookalike JSON manifest result', async () => {
    db.prepare(
      "INSERT INTO jobs(id,kind,payload,result,status,run_after,created_at,updated_at) VALUES('unrelated','fixture.unrelated','{}',?,'queued',1,1,1)"
    ).run(JSON.stringify({ manifest: { id: candidate.ref.id } }))
    const preview = await rejection()
    expect(preview.jobsToCancel).not.toContain('unrelated')
    await owner().confirmRejection({ previewToken: preview.previewToken, idempotencyKey: uuidv7() })
    expect(db.prepare("SELECT status FROM jobs WHERE id='unrelated'").get()).toEqual({ status: 'queued' })
  })
  it('keeps denied body permission from exposing candidate version counts or consuming an approval', async () => {
    const preview = await rejection()
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
    expect(() => owner().candidateVersion(candidate.ref.id)).toThrow('RESTRICTED')
    await expect(owner().confirmRejection({ previewToken: preview.previewToken, idempotencyKey: uuidv7() })).rejects.toThrow('RESTRICTED')
    expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({ consumed_at: null })
  })
  it('does not expose unpublished human candidate counters owned by another actor', () => {
    const revisionId = uuidv7(),
      store = new RepresentationStore(opened())
    db.prepare(
      `INSERT INTO representation_revisions(id,root_type,root_id,original_content_hash,origin,source_epoch,content_hash,author,reason,availability,created_at,updated_at)
      VALUES(?,'source','original',?,'human',1,?,'another-actor','CONTROLLED_PRIVATE_VERSION','available',1,1)`
    ).run(revisionId, originalHash, payloadHash('private-control'))
    const privateCandidate = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: baseline.ref,
      roots: [{ root, revision: { vaultId, id: revisionId } }],
      projectionEntries: [],
      lexicalEntries: [],
      lexicalBinding: { ...baseline.lexicalBinding, memberHash: payloadHash('[]') },
      vectorBinding: { state: 'vector_unavailable', reasonCode: 'CONTROLLED_PRIVATE_VERSION' },
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash: payloadHash('private-control'),
      purpose: 'health_correction'
    })
    expect(() => owner().candidateVersion(privateCandidate.ref.id)).toThrow('RESTRICTED')
  })
  it('uses actual queue liveness after SQL cancellation, preserves pins while settling and resumes the confirmed rejection', async () => {
    const store = new RepresentationStore(opened())
    // Zero-cost local protocol: remote-vector retrieval has no proven request
    // budget and must not be silently run by this test.
    baseline = publishSelectedCorpus(db, vaultId, [{ root, units }]).manifest
    candidate = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: baseline.ref,
      roots: baseline.roots.map((value) => ({ root, revision: { vaultId, id: value.revisionId } })),
      projectionEntries: [],
      lexicalEntries: baseline.lexicalEntries.map((id) => ({ vaultId, id })),
      lexicalBinding: baseline.lexicalBinding,
      vectorBinding: baseline.vectorBinding,
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash: payloadHash('selected-corpus-fixture'),
      purpose: 'health_correction'
    })
    let release!: () => void, began!: () => void, failure: unknown
    const stop = new Promise<void>((resolve) => {
        release = resolve
      }),
      started = new Promise<void>((resolve) => {
        began = resolve
      })
    registerJobKind('knowledge.evaluate', {
      executionOwner: true,
      maxAttempts: 1,
      title: () => 'Local cancellation protocol',
      run: async (payload, ctx) => {
        let reader: ReturnType<typeof createDurableRequestReader> | undefined
        try {
          const cell = db
              .prepare(
                `SELECT m.id FROM eval_expected_matrix m JOIN eval_plans p ON p.id=m.plan_id
          JOIN json_each(p.configurations) c ON json_extract(c.value,'$.id')=m.configuration_id WHERE p.id=? AND json_extract(c.value,'$.role')='candidate' LIMIT 1`
              )
              .get(prepared.planId) as { id: string },
            lease = await claimEvaluationCell(opened(), ctx.executionLease!, {
              evalRunId: prepared.runId,
              matrixCellId: cell.id,
              signal: ctx.signal!
            })
          reader = createDurableRequestReader(
            opened(),
            {
              conversationId: null,
              requestedHardScope: [root],
              purpose: 'local_preview',
              sink: { type: 'local' },
              queryEmbeddingSink: null,
              constraints: []
            },
            { fixedManifest: lease }
          )
          expect(reader.context.manifestId).toBe(candidate.ref.id)
          began()
          await stop
        } catch (error) {
          failure = error
          began()
          throw error
        } finally {
          reader?.release()
        }
      }
    })
    const prepared = await evaluationJob(),
      // This test exercises queue settlement, not elapsed-time enforcement.
      // Keep the original 1 ms budget and native abort timer; a fixed wall
      // clock makes synchronous lease checks independent of machine speed.
      // evaluationExecution.test.ts separately advances the clock past the
      // actual lease deadline and requires EVALUATION_DURATION_EXCEEDED.
      clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    startJobs()
    try {
      await started
      if (failure) throw failure
      expect(isJobExecutionActive(db, prepared.handle.jobId)).toBe(true)
      const decision = await new QualityGates(opened(), actor).gate({
        vaultId,
        candidateManifestId: candidate.ref.id,
        evalRunId: prepared.runId,
        policyVersion: prepared.policy.id
      })
      expect(decision.decision).not.toBe('pass')
      expect(decision.rules.find((value) => value.metric === 'effective_coverage')?.value.state).toBe('unknown')
      const blockedPreview = await owner().previewPublication({
        vaultId,
        target: { type: 'candidate', candidateManifestId: candidate.ref.id },
        expectedActiveSequence: store.active()!.sequence
      })
      expect(blockedPreview.gate.decision).not.toBe('pass')
      // A lexical-only manifest is a complete index; the failed gate alone blocks it.
      expect(blockedPreview.integrity).toBe('complete')
      await expect(owner().confirmPublication({ previewToken: blockedPreview.previewToken, idempotencyKey: uuidv7() })).rejects.toThrow()
      const preview = await rejection()
      expect(preview.jobsToCancel).toContain(prepared.handle.jobId)
      const result = await owner().confirmRejection({ previewToken: preview.previewToken, idempotencyKey: uuidv7() })
      expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(prepared.handle.jobId)).toEqual({ status: 'canceled' })
      expect(isJobExecutionActive(db, prepared.handle.jobId)).toBe(true)
      expect(result).toMatchObject({ state: 'rejecting', cleanup: 'waiting_for_safe_cancel' })
      expect(db.prepare("SELECT count(*) n FROM index_pins WHERE manifest_id=? AND owner_type='candidate'").get(candidate.ref.id)).toEqual({
        n: 1
      })
      expect(store.active()!.manifest.id).toBe(baseline.ref.id)
      expect(db.prepare('SELECT count(*) n FROM eval_execution_attempts').get()).toEqual({ n: 0 })
      expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
      // Let the first recovery observation see the genuinely live execution;
      // it must arrange another check after asynchronous abort cleanup.
      await new Promise<void>((resolve) => setImmediate(resolve))
    } finally {
      release()
      try {
        await stopJobsAndWait()
      } finally {
        clock.mockRestore()
      }
    }
    expect(isJobExecutionActive(db, prepared.handle.jobId)).toBe(false)
    await vi.waitFor(() => expect(store.getManifest(candidate.ref).state).toBe('rejected'), { timeout: 5000, interval: 20 })
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE manifest_id=? AND owner_type='candidate'").get(candidate.ref.id)).toEqual({
      n: 0
    })
    expect(store.active()!.manifest.id).toBe(baseline.ref.id)
  }, 15000)
})
