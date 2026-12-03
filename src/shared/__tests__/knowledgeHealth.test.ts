import { describe, expect, it } from 'vitest'
import { healthInputs, PatchSchema, SelectionSchema, RequestedRetrievalScopeSchema } from '../knowledgeHealthSchemas'
import {
  EffectiveScopeSchema,
  SourceLocationSchema,
  SourceSpanRefSchema,
  measuredSchema,
  CitationLedgerSchema,
  ExpectedCaseMatrixSchema
} from '../ragCore'
import { z } from 'zod'
import { capabilities, knowledgeHealthCapabilities } from '../capabilities'
const id = '019a0000-0000-7000-8000-000000000001'
const ref = { vaultId: 'legacy-vault', entityType: 'source', entityId: 'legacy-source' }
const hash = 'a'.repeat(64)

describe('health IPC contract', () => {
  it('offers independent human media reference operations only through the public UI API', () => {
    const operations = ['prepareIndependentMediaReference', 'saveIndependentMediaReference', 'readIndependentMediaReference']
    for (const operation of operations) {
      const registered = knowledgeHealthCapabilities as Record<string, { ai?: unknown }>
      expect(registered[operation], operation).toBeDefined()
      expect(registered[operation]?.ai, operation).toBeUndefined()
      expect((capabilities.knowledgeHealth as Record<string, unknown>)[operation], operation).toBe(registered[operation])
    }
  })

  it('requires independent listening and rejects renderer-supplied confirmation identity', () => {
    const schema = (healthInputs as Record<string, z.ZodType>).saveIndependentMediaReference
    expect(schema).toBeDefined()
    if (!schema) return
    const input = {
      ref,
      referenceId: id,
      originalHash: hash,
      range: { startMs: 0, endMs: 5861.6875 },
      coverage: 'full_source',
      transcript: 'Literal independent listening input',
      basis: 'I listened to the complete original audio.',
      confirmedIndependentListening: true
    }
    expect(schema.safeParse(input).success).toBe(true)
    expect(schema.safeParse({ ...input, confirmedIndependentListening: false }).success).toBe(false)
    for (const field of ['actor', 'authorRef', 'confirmedAt', 'transcriptHash', 'referenceHash'])
      expect(schema.safeParse({ ...input, [field]: 'caller-value' }).success, field).toBe(false)
  })

  it('registers the active health operations, including durable drafts, without AI exposure', () => {
    expect(capabilities.knowledgeHealth).toBe(knowledgeHealthCapabilities)
    expect(Object.keys(knowledgeHealthCapabilities)).toHaveLength(107)
    expect(Object.keys(capabilities.knowledgeHealth)).toEqual([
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
    expect(capabilities.knowledgeHealth.export).toBe(knowledgeHealthCapabilities.export)
    expect(capabilities.knowledgeHealth.submitFeedback).toBe(knowledgeHealthCapabilities.submitFeedback)
    expect(capabilities.knowledgeHealth.answerEvidence).toBe(knowledgeHealthCapabilities.answerEvidence)
    for (const operation of ['readIssueResolution', 'previewIssueResolution', 'confirmIssueResolution'] as const)
      expect(capabilities.knowledgeHealth[operation]).toBe(knowledgeHealthCapabilities[operation])
    expect(capabilities.knowledgeHealth.confirmDataset).toBe(knowledgeHealthCapabilities.confirmDataset)
    expect(capabilities.knowledgeHealth.cloneDataset).toBe(knowledgeHealthCapabilities.cloneDataset)
    expect(capabilities.knowledgeHealth.evaluationDetail).toBe(knowledgeHealthCapabilities.evaluationDetail)
    for (const operation of [
      'previewPublication',
      'confirmPublication',
      'previewRejection',
      'confirmRejection',
      'saveGatePolicy',
      'gate'
    ] as const)
      expect(capabilities.knowledgeHealth[operation]).toBe(knowledgeHealthCapabilities[operation])
    expect(capabilities.knowledgeHealth.lineage).toBe(knowledgeHealthCapabilities.lineage)
    expect(capabilities.knowledgeHealth.history).toBe(knowledgeHealthCapabilities.history)
    expect(capabilities.knowledgeHealth.gateContext).toBe(knowledgeHealthCapabilities.gateContext)
    for (const capability of Object.values(knowledgeHealthCapabilities)) expect(capability.ai).toBeUndefined()
  })
  it('requires explicit vaults and bounded matrix selectors while preserving independent attribution bodies', () => {
    expect(healthInputs.readEvaluationBreakdown.parse({ vaultId: 'vault', evalRunId: id })).toMatchObject({
      groupBy: 'scenario',
      pageSize: 50
    })
    for (const patch of [{ pageSize: 101 }, { cursor: 'x'.repeat(2049) }, { groupBy: 'page' }, { actor: 'other' }])
      expect(healthInputs.readEvaluationBreakdown.safeParse({ vaultId: 'vault', evalRunId: id, ...patch }).success).toBe(false)
    const body = { resultId: id, category: 'unknown', note: 'Independent human conclusion', expectedVersion: 0 }
    expect(healthInputs.reviewAttribution.safeParse(body).success).toBe(false)
    expect(healthInputs.reviewAttribution.safeParse({ ...body, vaultId: 'vault' }).success).toBe(true)
    expect(healthInputs.reviewAttribution.safeParse({ ...body, vaultId: 'vault', effectiveScore: 1 }).success).toBe(false)
    expect(healthInputs.readEvaluationCost.safeParse({ vaultId: 'vault', evalRunId: id, actualModelUsd: 0 }).success).toBe(false)
  })
  it('bounds retained multimodal reads and requires an exact whole-cue identity for transient person choices', () => {
    const schemas = healthInputs as unknown as Record<string, z.ZodType>,
      input = { ref, revisionId: id, pageSize: 20 },
      mediaRef = {
        rootRef: ref,
        revisionId: id,
        unitId: id,
        sourceSnapshotHash: hash,
        view: 'machine',
        location: { kind: 'media', revisionId: id, startMs: 0, endMs: 100, precision: 'exact', validationStatus: 'unverified' }
      }
    expect(schemas.readMultimodalVerification.safeParse(input).success).toBe(true)
    for (const patch of [{ pageSize: 51 }, { cursor: 'x'.repeat(201) }, { actor: 'other' }, { runRecognition: true }])
      expect(schemas.readMultimodalVerification.safeParse({ ...input, ...patch }).success).toBe(false)
    expect(schemas.listSpeakerReferenceChoices.safeParse({ ref, revisionId: id, mediaRef }).success).toBe(true)
    for (const patch of [
      { mediaRef: { ...mediaRef, rootRef: { ...ref, vaultId: 'another' } } },
      { mediaRef: { ...mediaRef, textRange: { start: 0, end: 1, rangeHash: hash } } },
      { actor: 'other' },
      { name: 'MUST_STAY_TRANSIENT' }
    ])
      expect(schemas.listSpeakerReferenceChoices.safeParse({ ref, revisionId: id, mediaRef, ...patch }).success).toBe(false)
  })
  it('keeps strategy selectors actor-free and limits optional diagnostic queries to explicit local budgets', () => {
    const selected = { revisionId: id, manifestId: null },
      pair = { ref, left: selected, right: selected },
      budget = { maxTokens: 8192, maxModelCalls: 1, maxDurationMs: 10000, maxCost: 0, currency: 'USD' }
    expect(healthInputs.strategyVersions.parse({ ref })).toMatchObject({ pageSize: 20 })
    expect(healthInputs.strategyComparison.safeParse(pair).success).toBe(true)
    expect(healthInputs.strategyComparison.safeParse({ ...pair, query: 'actual local query', budget }).success).toBe(true)
    for (const patch of [
      { actor: 'other' },
      { pageSize: 51 },
      { query: 'query without its budget' },
      { query: 'query', budget: { ...budget, maxCost: 1 } },
      { query: 'query', budget: { ...budget, maxModelCalls: 65 } }
    ])
      expect(healthInputs.strategyComparison.safeParse({ ...pair, ...patch }).success).toBe(false)
    expect(healthInputs.auxiliaryMetadata.safeParse({ ref, revisionId: id, unitId: id }).success).toBe(true)
    expect(healthInputs.auxiliaryMetadata.safeParse({ ref, revisionId: id, unitId: id, recordedAt: 1 }).success).toBe(false)
    expect(healthInputs.strategyBuildContext.safeParse({ ref }).success).toBe(true)
    for (const patch of [{ actor: 'another' }, { recipeId: id }, { request: { type: 'reprocess' } }])
      expect(healthInputs.strategyBuildContext.safeParse({ ref, ...patch }).success).toBe(false)
    const work = {
      type: 'reprocess',
      selection: { type: 'ids', refs: [ref] },
      stages: ['semantic_units'],
      parserProfileId: id,
      recipeId: id,
      embeddingProfileId: id,
      sourceEpoch: 0,
      constraintPolicy: 'require_unique_mapping'
    }
    expect(healthInputs.previewWork.safeParse({ ...work, strategy: 'structural_from_registered' }).success).toBe(true)
    expect(healthInputs.previewWork.safeParse({ ...work, strategy: 'caller_fabricated_policy' }).success).toBe(false)
  })
  it('bounds coverage pages and binds supplementary lookup and witness reads to the actual cell and vault', () => {
    const input = { vaultId: ref.vaultId, runId: id },
      witness = {
        evidenceRef: { type: 'evidence', evidenceId: id, contentHash: hash },
        rootRef: ref,
        versionId: 'legacy-version',
        unitId: 'legacy-unit',
        textView: 'plain_text',
        textRange: { start: 0, end: 3 },
        originalTextHash: hash,
        nativeRefs: []
      }
    expect(healthInputs.readCoverageMatrix.parse(input)).toMatchObject({ pageSize: 50 })
    for (const patch of [{ pageSize: 51 }, { cursor: 'x'.repeat(201) }, { actor: 'another' }, { includeOriginal: true }])
      expect(healthInputs.readCoverageMatrix.safeParse({ ...input, ...patch }).success).toBe(false)
    expect(healthInputs.readCoverageSupplement.safeParse({ ...input, cellKey: hash, sourceRefs: [ref] }).success).toBe(true)
    expect(
      healthInputs.readCoverageSupplement.safeParse({ ...input, cellKey: hash, sourceRefs: [{ ...ref, vaultId: 'another' }] }).success
    ).toBe(false)
    expect(healthInputs.readCoverageWitness.safeParse({ ...input, cellKey: hash, witness }).success).toBe(true)
    expect(healthInputs.readCoverageWitness.safeParse({ ...input, cellKey: hash, witness, text: 'CALLER_BODY' }).success).toBe(false)
    expect(
      healthInputs.readCoverageWitness.safeParse({
        ...input,
        cellKey: hash,
        witness: { ...witness, rootRef: { ...ref, vaultId: 'another' } }
      }).success
    ).toBe(false)
  })
  it('requires an active vault for claim review and keeps actors, caller bodies and execution outside the public selector', () => {
    const selector = { vaultId: ref.vaultId, messageId: id },
      confirm = { vaultId: ref.vaultId, previewToken: id, idempotencyKey: 'stable-review-confirmation' },
      work = { vaultId: ref.vaultId, claimId: id },
      action = { action: 'compare_claims', claimIds: [id, '00000000-0000-7000-8000-000000000002'] }
    expect(healthInputs.readClaimReview.safeParse(selector).success).toBe(true)
    expect(healthInputs.readClaimReview.parse(selector)).toMatchObject({ pageSize: 50 })
    expect(
      healthInputs.readClaimReview.safeParse({
        ...selector,
        claimsCursor: 'actual-claims-cursor',
        answerCursor: 'actual-answer-cursor',
        pageSize: 100
      }).success
    ).toBe(true)
    expect(healthInputs.readClaimReview.safeParse({ ...selector, pageSize: 101 }).success).toBe(false)
    expect(healthInputs.readClaimReview.safeParse({ ...selector, evidenceCursor: 'x'.repeat(2049) }).success).toBe(false)
    const history = { ...selector, subject: { kind: 'claim', id } }
    expect(healthInputs.readClaimReviewHistory.parse(history)).toMatchObject({ pageSize: 50 })
    expect(healthInputs.readClaimReviewHistory.safeParse({ ...history, cursor: 'actual-history-cursor' }).success).toBe(true)
    expect(healthInputs.readClaimReviewHistory.safeParse({ ...history, actor: 'another' }).success).toBe(false)
    const modelJobs = { ...selector, claimId: id }
    expect(healthInputs.readClaimModelJobs.parse(modelJobs)).toMatchObject({ pageSize: 50 })
    expect(healthInputs.readClaimModelJobs.safeParse({ ...modelJobs, cursor: 'actual-model-jobs-cursor', pageSize: 100 }).success).toBe(
      true
    )
    for (const patch of [
      { actor: 'another' },
      { answer: 'CALLER_BODY' },
      { execute: true },
      { pageSize: 101 },
      { cursor: 'x'.repeat(2049) }
    ])
      expect(healthInputs.readClaimModelJobs.safeParse({ ...modelJobs, ...patch }).success).toBe(false)
    expect(healthInputs.readClaimModelJobs.safeParse({ messageId: id, claimId: id }).success).toBe(false)
    expect(healthInputs.readClaimReview.safeParse({ messageId: id }).success).toBe(false)
    for (const patch of [{ actor: 'another' }, { answer: 'CALLER_BODY' }, { includeOriginal: true }])
      expect(healthInputs.readClaimReview.safeParse({ ...selector, ...patch }).success).toBe(false)
    expect(healthInputs.previewClaimReview.safeParse({ vaultId: ref.vaultId, action }).success).toBe(true)
    expect(healthInputs.previewClaimReview.safeParse({ vaultId: ref.vaultId, action: { ...action, actor: 'another' } }).success).toBe(false)
    expect(healthInputs.confirmClaimReview.safeParse(confirm).success).toBe(true)
    expect(healthInputs.confirmClaimReview.safeParse({ ...confirm, approveWithoutPreview: true }).success).toBe(false)
    expect(healthInputs.prepareClaimModelWork.safeParse(work).success).toBe(true)
    expect(healthInputs.prepareClaimModelWork.safeParse({ ...work, includeAnswer: true }).success).toBe(false)
  })
  it('exposes owned experiment selectors through the real clone preview and bounded comparison contracts', () => {
    const clone = { vaultId: ref.vaultId, sourceRunId: id, change: { type: 'none' } },
      pair = { vaultId: ref.vaultId, left: { evalRunId: id, configurationId: id }, right: { evalRunId: id, configurationId: id } }
    expect(healthInputs.previewCloneExperiment.safeParse(clone).success).toBe(true)
    expect(healthInputs.readExperimentComparison.parse(pair)).toMatchObject({ pageSize: 20 })
    expect(healthInputs.previewCloneExperiment.safeParse({ ...clone, actor: 'caller' }).success).toBe(false)
    expect(healthInputs.previewCloneExperiment.safeParse({ ...clone, controlHash: hash }).success).toBe(false)
    expect(healthInputs.readExperimentComparison.safeParse({ ...pair, cursor: 'x'.repeat(2049) }).success).toBe(false)
    expect(healthInputs.readExperimentComparison.safeParse({ ...pair, changedVariables: ['strategy'] }).success).toBe(false)
  })
  it('limits graph quality to one vault and bounded local metadata layers', () => {
    const input = { vaultId: ref.vaultId }
    expect(healthInputs.readGraphQuality.parse(input)).toMatchObject({ nodeLimit: 100, depth: 2 })
    expect(healthInputs.readGraphQuality.safeParse({ ...input, focus: ref, nodeLimit: 300, layers: ['source', 'learning'] }).success).toBe(
      true
    )
    for (const patch of [
      { nodeLimit: 301 },
      { depth: 4 },
      { layers: ['citation', 'citation'] },
      { focus: { ...ref, vaultId: 'another' } },
      { actor: 'caller' },
      { includeExcerpt: true }
    ])
      expect(healthInputs.readGraphQuality.safeParse({ ...input, ...patch }).success).toBe(false)
  })
  it('keeps duplicate governance selectors in the actual vault and requires previews without caller bodies or actors', () => {
    const selection = { ref, revisionId: id, chunkId: id },
      units = { vaultId: ref.vaultId, ref, revisionId: id },
      groups = { vaultId: ref.vaultId },
      member = { vaultId: ref.vaultId, groupId: id },
      create = {
        vaultId: ref.vaultId,
        action: { action: 'create_groups', members: [selection, { ...selection, chunkId: '00000000-0000-7000-8000-000000000002' }] }
      }
    expect(healthInputs.readDuplicateUnits.parse(units)).toMatchObject({ pageSize: 50 })
    expect(healthInputs.readDuplicateUnitText.safeParse({ vaultId: ref.vaultId, selection }).success).toBe(true)
    expect(healthInputs.readDuplicateGroups.parse(groups)).toMatchObject({ pageSize: 50 })
    expect(healthInputs.readDuplicateGroupMembers.safeParse(member).success).toBe(true)
    expect(healthInputs.readDuplicateReviewHistory.safeParse({ ...member, cursor: 'actual-history-cursor' }).success).toBe(true)
    expect(healthInputs.previewDuplicateReview.safeParse(create).success).toBe(true)
    expect(
      healthInputs.confirmDuplicateReview.safeParse({ ...groups, previewToken: id, idempotencyKey: 'stable-duplicate-confirmation' })
        .success
    ).toBe(true)
    for (const patch of [{ actor: 'caller' }, { text: 'CALLER_BODY' }, { pageSize: 101 }, { cursor: 'x'.repeat(2049) }])
      expect(healthInputs.readDuplicateUnits.safeParse({ ...units, ...patch }).success).toBe(false)
    expect(healthInputs.readDuplicateUnits.safeParse({ ...units, vaultId: 'another' }).success).toBe(false)
    expect(healthInputs.readDuplicateUnitText.safeParse({ vaultId: 'another', selection }).success).toBe(false)
    expect(healthInputs.readDuplicateGroups.safeParse({ ...groups, refs: [{ ...ref, vaultId: 'another' }] }).success).toBe(false)
    expect(healthInputs.previewDuplicateReview.safeParse({ ...create, vaultId: 'another' }).success).toBe(false)
  })
  it('separates explicit bounded gap collection from read-only paging and accepts no copied query or caller actor', () => {
    const collect = { vaultId: ref.vaultId, runIds: [id] },
      read = { vaultId: ref.vaultId }
    expect(healthInputs.collectKnowledgeGaps.safeParse(collect).success).toBe(true)
    expect(healthInputs.readKnowledgeGaps.parse(read)).toMatchObject({ pageSize: 20 })
    expect(healthInputs.readKnowledgeGaps.safeParse({ ...read, status: 'resolved', cursor: 'actual-gap-cursor' }).success).toBe(true)
    for (const patch of [
      { actor: 'caller' },
      { question: 'CALLER_QUESTION' },
      { runIds: [] },
      { runIds: [id, id] },
      { runIds: Array.from({ length: 51 }, (_, n) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`) }
    ])
      expect(healthInputs.collectKnowledgeGaps.safeParse({ ...collect, ...patch }).success).toBe(false)
    expect(healthInputs.readKnowledgeGaps.safeParse({ ...read, collect: true }).success).toBe(false)
    expect(healthInputs.readKnowledgeGaps.safeParse({ ...read, cursor: 'x'.repeat(2049) }).success).toBe(false)
  })
  it('keeps complete manual snapshots actor-free and strictly bounded to the explicit vault contract', () => {
    const entry = {
      kind: 'duplicate',
      value: { schemaVersion: 'duplicate-draft-v1', vaultId: ref.vaultId, ownerKey: 'ui-only', selections: [], reviews: [], dirty: true }
    }
    expect(healthInputs.readManualDrafts.safeParse({ vaultId: ref.vaultId }).success).toBe(true)
    expect(healthInputs.saveManualDrafts.safeParse({ vaultId: ref.vaultId, entries: [entry] }).success).toBe(true)
    for (const input of [
      { vaultId: ref.vaultId, actor: 'caller' },
      { vaultId: ref.vaultId, entries: [], restoreAll: true },
      { vaultId: ref.vaultId, entries: [entry, { ...entry, value: { ...entry.value, ownerKey: 'another-ui-key' } }] },
      { vaultId: ref.vaultId, entries: [{ ...entry, value: { ...entry.value, previewToken: 'not-a-retention-grant' } }] }
    ])
      expect(healthInputs.saveManualDrafts.safeParse(input).success).toBe(false)
    expect(healthInputs.readManualDrafts.safeParse({ vaultId: ref.vaultId, actor: 'caller' }).success).toBe(false)
  })
  it('requires an exact policy revision and explicit cleanup confirmation for diagnostic retention changes', () => {
    const policy = { enabled: false, maxAgeDays: 30, maxRecords: 5000, maxBytes: 256 * 1024 * 1024 },
      input = { vaultId: ref.vaultId, policy, expectedPolicyHash: hash, confirmation: 'apply_retention_and_cleanup' }
    expect(healthInputs.readTraceRetentionPolicy.safeParse({ vaultId: ref.vaultId }).success).toBe(true)
    expect(healthInputs.setTraceRetentionPolicy.safeParse(input).success).toBe(true)
    for (const patch of [
      { actor: 'caller' },
      { confirmation: undefined },
      { confirmation: true },
      { expectedPolicyHash: undefined },
      { policy: { ...policy, maxBytes: 0 } },
      { policy: { ...policy, maxRecords: 100001 } },
      { policy: { ...policy, maxAgeDays: 3651 } },
      { policy: { ...policy, clearSources: true } }
    ])
      expect(healthInputs.setTraceRetentionPolicy.safeParse({ ...input, ...patch }).success).toBe(false)
    expect(healthInputs.readTraceRetentionPolicy.safeParse({ vaultId: ref.vaultId, enabled: false }).success).toBe(false)
  })
  it('bounds actual trend reads to one vault and one optional source or plan without sampling controls', () => {
    const input = { vaultId: ref.vaultId, range: { from: 0, to: 86400000 } }
    expect(healthInputs.readTrends.parse(input)).toMatchObject({ limit: 100 })
    expect(healthInputs.readTrends.safeParse({ ...input, source: ref, limit: 200, afterSequence: 3 }).success).toBe(true)
    expect(healthInputs.readTrends.safeParse({ ...input, planId: id }).success).toBe(true)
    for (const patch of [
      { source: ref, planId: id },
      { source: { ...ref, vaultId: 'another' } },
      { actor: 'another' },
      { captureNow: true },
      { limit: 201 },
      { range: { from: 1, to: 1 } },
      { range: { from: 0, to: 367 * 86400000 } }
    ])
      expect(healthInputs.readTrends.safeParse({ ...input, ...patch }).success).toBe(false)
  })
  it('accepts only explicit independent judge targets and positive USD generation and judge budgets', () => {
    const schema = (healthInputs as unknown as Record<string, z.ZodType>).configureEvaluationDefinition
    expect(schema, 'a genuine configured-definition owner needs a public strict boundary').toBeDefined()
    const budget = { maxTokens: 4000, maxModelCalls: 2, maxDurationMs: 60000, maxCost: 0, currency: 'USD' },
      input = {
        vaultId: 'vault',
        judgeTarget: { providerId: 'provider', model: 'model', effort: 'off' },
        generationBudget: budget,
        judgeBudget: budget
      }
    expect(schema.safeParse(input).success).toBe(true)
    for (const patch of [
      { callback: 'unsafe' },
      { apiKey: 'unsafe' },
      { allowIds: [id] },
      { judgeTarget: null },
      { generationBudget: { ...budget, maxTokens: 0 } },
      { judgeBudget: { ...budget, maxModelCalls: 0 } },
      { judgeBudget: { ...budget, currency: 'CNY' } }
    ])
      expect(schema.safeParse({ ...input, ...patch }).success).toBe(false)
    const list = (healthInputs as unknown as Record<string, z.ZodType>).listEvaluationDefinitions
    expect(list.parse({ vaultId: 'vault' })).toEqual({ vaultId: 'vault', pageSize: 50 })
    for (const patch of [{ pageSize: 0 }, { pageSize: 101 }, { cursor: 'x'.repeat(2049) }, { scope: { type: 'all-accessible' } }])
      expect(list.safeParse({ vaultId: 'vault', ...patch }).success).toBe(false)
  })
  it('previews a saved definition using selectors without accepting fabricated manifest controls or model profiles', () => {
    const schema = (healthInputs as unknown as Record<string, z.ZodType>).previewConfiguredEvaluation
    expect(schema).toBeDefined()
    const input = {
      vaultId: 'vault',
      datasetVersionId: id,
      candidateManifestId: id,
      configurationId: id,
      generationTarget: { providerId: 'provider', model: 'generation-model', effort: 'off' },
      repetitions: 1,
      budget: { maxTokens: 8000, maxModelCalls: 4, maxDurationMs: 60000, maxCost: 0, currency: 'USD' },
      gatePolicyVersion: id
    }
    expect(schema.safeParse(input).success).toBe(true)
    for (const patch of [
      { controlHash: hash },
      { strategyHash: hash },
      { parserProfileId: id },
      { modelProfileId: id },
      { allowIds: [id] },
      { repetitions: 1001 },
      { generationTarget: null }
    ])
      expect(schema.safeParse({ ...input, ...patch }).success).toBe(false)
  })
  it('bounds gate context to an exact candidate and optional actual run without accepting receipt facts or actor grants', () => {
    const input = { vaultId: 'vault', candidateManifestId: id, evalRunId: id, pageSize: 50 }
    expect(healthInputs.gateContext.safeParse(input).success).toBe(true)
    for (const patch of [
      { pageSize: 101 },
      { expectedActiveSequence: 0 },
      { actor: 'other-user' },
      { gate: { decision: 'pass' } },
      { allowIds: [id] }
    ])
      expect(healthInputs.gateContext.safeParse({ ...input, ...patch }).success).toBe(false)
  })
  it('previews actual retrieval with selectors and an explicit budget while refusing model targets and manufactured controls', () => {
    const input = {
      vaultId: 'vault',
      datasetVersionId: id,
      candidateManifestId: id,
      repetitions: 1,
      budget: { maxTokens: 262144, maxModelCalls: 32, maxDurationMs: 600000, maxCost: 0, currency: 'USD' },
      gatePolicyVersion: id
    }
    expect(healthInputs.previewRetrievalEvaluation.safeParse(input).success).toBe(true)
    for (const patch of [
      { configurationId: id },
      { generationTarget: { providerId: 'provider', model: 'model', effort: 'off' } },
      { controlHash: hash },
      { strategyHash: hash },
      { parserProfileId: id },
      { actor: 'another' },
      { metricVersion: 'pretended-quality' },
      { budget: { ...input.budget, maxModelCalls: 0 } }
    ])
      expect(healthInputs.previewRetrievalEvaluation.safeParse({ ...input, ...patch }).success).toBe(false)
  })
  it('bounds exact governance target details without accepting fabricated permissions, current substitutions or extra fields', () => {
    const schema = (healthInputs as unknown as Record<string, z.ZodType>).governanceDetail
    expect(schema).toBeDefined()
    const input = { ref, target: { type: 'manifest', vaultId: ref.vaultId, manifestId: id } }
    expect(schema.safeParse(input).success).toBe(true)
    for (const patch of [
      { pageSize: 51 },
      { cursor: 'x'.repeat(201) },
      { allowIds: [id] },
      { current: true },
      { target: { type: 'source', ref } }
    ])
      expect(schema.safeParse({ ...input, ...patch }).success).toBe(false)
  })
  it('preserves explicit independent calibration and blind human review boundaries with bounded nested selectors', () => {
    const schemas = healthInputs as unknown as Record<string, z.ZodType>,
      create = schemas.createJudgeStudy
    expect(create).toBeDefined()
    const second = '00000000-0000-7000-8000-000000000002',
      input = {
        datasetVersionId: id,
        metricVersion: 'configured-v1',
        calibrationCaseIds: [id],
        holdoutCaseIds: [second],
        minimumCalibrationCases: 1,
        minimumHoldoutCases: 1,
        scoreTolerance: 0,
        confirmedUntunedHoldout: true,
        basis: 'Independently selected partitions'
      }
    expect(create.safeParse({ vaultId: 'vault', input }).success).toBe(true)
    for (const patch of [{ confirmedUntunedHoldout: false }, { holdoutCaseIds: [id] }, { humanScore: 1 }])
      expect(create.safeParse({ vaultId: 'vault', input: { ...input, ...patch } }).success).toBe(false)
    const list = schemas.listJudgeStudies
    expect(list.parse({ vaultId: 'vault', input: { datasetVersionId: id, metricVersion: 'configured-v1' } })).toMatchObject({
      input: { pageSize: 50 }
    })
    expect(
      list.safeParse({ vaultId: 'vault', input: { datasetVersionId: id, metricVersion: 'configured-v1', cursor: 'x'.repeat(2049) } })
        .success
    ).toBe(false)
    expect(
      schemas.prepareJudgeHumanReview.safeParse({ vaultId: 'vault', input: { studyId: id, executionAttemptId: second, modelScore: 1 } })
        .success
    ).toBe(false)
    const review = {
      reviewToken: id,
      idempotencyKey: second,
      expectedVersion: 0,
      humanScore: null,
      humanVerdict: 'unscored',
      basis: 'Independent review did not establish support',
      confirmedIndependentReview: true
    }
    expect(schemas.submitJudgeHumanReview.safeParse({ vaultId: 'vault', input: review }).success).toBe(true)
    expect(schemas.submitJudgeHumanReview.safeParse({ vaultId: 'vault', input: { ...review, humanScore: 0 } }).success).toBe(false)
    expect(
      schemas.submitJudgeHumanReview.safeParse({ vaultId: 'vault', input: { ...review, confirmedIndependentReview: false } }).success
    ).toBe(false)
    const history = schemas.listJudgeHumanReviews,
      historyInput = { studyId: id, executionAttemptId: second }
    expect(history.parse({ vaultId: 'vault', input: historyInput })).toMatchObject({ input: { pageSize: 20 } })
    for (const patch of [{ pageSize: 51 }, { cursor: 'x'.repeat(2049) }, { actor: 'someone-else' }, { modelScore: 1 }])
      expect(history.safeParse({ vaultId: 'vault', input: { ...historyInput, ...patch } }).success).toBe(false)
    expect(history.safeParse({ input: historyInput }).success).toBe(false)
  })
  it('rejects oversized gate-policy writes without changing the stored policy decoder', () => {
    expect(
      healthInputs.saveGatePolicy.safeParse({
        vaultId: 'vault',
        rules: {
          mandatoryChecks: ['integrity'],
          mustPassCaseRules: [{ caseId: id, metric: 'x'.repeat(16 * 1024 * 1024), direction: 'at_least', threshold: 1, minimumSamples: 1 }],
          scenarioThresholds: []
        }
      }).success
    ).toBe(false)
  })
  it('strictly bounds draft recovery and undo/redo without accepting grants or an activation action', () => {
    expect(healthInputs.loadDraft.safeParse({ ref, baseRevisionId: id }).success).toBe(true)
    expect(healthInputs.editDraft.safeParse({ draftId: id, expectedEditSequence: 0, action: 'undo' }).success).toBe(true)
    expect(healthInputs.editDraft.safeParse({ draftId: id, expectedEditSequence: -1, action: 'redo' }).success).toBe(false)
    expect(healthInputs.editDraft.safeParse({ draftId: id, expectedEditSequence: 1, action: 'publish' }).success).toBe(false)
    expect(healthInputs.loadDraft.safeParse({ ref, baseRevisionId: id, allowIds: [id] }).success).toBe(false)
  })
  it('defaults pagination and rejects invalid bounds instead of truncating', () => {
    const input = { scope: { type: 'current' }, filters: {} }
    expect(healthInputs.listSources.parse(input).pageSize).toBe(50)
    for (const pageSize of [0, 101, 1.5]) expect(healthInputs.listSources.safeParse({ ...input, pageSize }).success).toBe(false)
    expect(healthInputs.listSources.safeParse({ ...input, cursor: 'x'.repeat(2049) }).success).toBe(false)
    expect(healthInputs.listSources.safeParse({ ...input, filters: { from: 2, to: 1 } }).success).toBe(false)
  })
  it('applies the governance owner input bounds without accepting hidden bodies or caller grants', () => {
    for (const operation of ['lineage', 'history'] as const) {
      const input = { ref, revisionId: id, cursor: 'opaque-governance-cursor' }
      expect(healthInputs[operation].safeParse(input).success).toBe(true)
      for (const patch of [
        { cursor: 'x'.repeat(201) },
        { title: 'SOURCE_BODY_SENTINEL' },
        { includeHidden: true },
        { allowIds: ['source'] },
        { auditId: id }
      ])
        expect(healthInputs[operation].safeParse({ ...input, ...patch }).success).toBe(false)
    }
  })
  it('requires bounded user-authored evaluation drafts and forbids a feedback action from freezing or running them', () => {
    const input = { vaultId: 'vault', messageId: 'answer', feedbackId: id, question: 'Question', expectedAnswer: '', evidenceRefs: [id] }
    expect(healthInputs.saveFeedbackEvaluationDraft.safeParse(input).success).toBe(true)
    for (const patch of [
      { question: '' },
      { question: '   ' },
      { question: 'x'.repeat(8001) },
      { expectedAnswer: 'x'.repeat(8001) },
      { evidenceRefs: [] },
      { evidenceRefs: Array(51).fill(id) },
      { evidenceRefs: ['invalid'] },
      { frozen: true },
      { run: true },
      { annotationStatus: 'human_confirmed' },
      { allowIds: [id] }
    ])
      expect(healthInputs.saveFeedbackEvaluationDraft.safeParse({ ...input, ...patch }).success).toBe(false)
    expect(healthInputs.feedbackEvaluationDraft.safeParse({ vaultId: 'vault', messageId: 'answer', feedbackId: id }).success).toBe(true)
    expect(healthInputs.feedbackEvaluationDraft.safeParse({ ...input, question: undefined }).success).toBe(false)
  })
  it('requires an actual message for private trace lookup and rejects caller grants or execution flags', () => {
    const input = { scope: { type: 'current' }, filters: {}, messageId: 'message', conversationId: 'conversation' }
    expect(healthInputs.listRuns.safeParse(input).success).toBe(true)
    expect(healthInputs.listRuns.safeParse({ ...input, messageId: undefined }).success).toBe(false)
    expect(healthInputs.listRuns.safeParse({ ...input, allowIds: ['source'] }).success).toBe(false)
    expect(healthInputs.runDetail.safeParse({ vaultId: 'vault', runId: id, reexecute: true }).success).toBe(false)
  })
  it('binds every override decision and query to an exact source, candidate and rebase, including discard', () => {
    const input = {
      ref,
      candidateRevisionId: id,
      rebaseId: id,
      constraintId: id,
      expectedVersion: 0,
      decision: 'discard',
      reason: '人工放弃'
    }
    expect(healthInputs.resolveOverrideConflict.safeParse(input).success).toBe(true)
    for (const field of ['ref', 'candidateRevisionId', 'rebaseId']) {
      expect(healthInputs.resolveOverrideConflict.safeParse({ ...input, [field]: undefined }).success).toBe(false)
      expect(healthInputs.overrideConflicts.safeParse({ ref, candidateRevisionId: id, rebaseId: id, [field]: undefined }).success).toBe(
        false
      )
    }
    expect(healthInputs.resolveOverrideConflict.safeParse({ ...input, inherited: true }).success).toBe(false)
    expect(healthInputs.resolveOverrideConflict.safeParse({ ...input, verifiedTargetAnchors: [] }).success).toBe(false)
    const anchor = {
      rootRef: ref,
      sourceSnapshotHash: hash,
      revisionId: id,
      unitId: id,
      view: 'machine',
      location: { kind: 'text', start: 0, end: 2, precision: 'exact', revisionId: id, validationStatus: 'verified' }
    }
    expect(healthInputs.resolveOverrideConflict.safeParse({ ...input, decision: 'remap', verifiedTargetAnchors: [anchor] }).success).toBe(
      true
    )
    expect(
      healthInputs.resolveOverrideConflict.safeParse({ ...input, decision: 'remap', verifiedTargetAnchors: Array(601).fill(anchor) })
        .success
    ).toBe(true)
    expect(
      healthInputs.resolveOverrideConflict.safeParse({ ...input, decision: 'remap', verifiedTargetAnchors: Array(602).fill(anchor) })
        .success
    ).toBe(false)
    expect(
      healthInputs.resolveOverrideConflict.safeParse({
        ...input,
        decision: 'retain',
        verifiedTargetAnchors: [{ ...anchor, rootRef: { ...ref, entityId: 'other' } }]
      }).success
    ).toBe(false)
  })
  it('deduplicates bounded source selections and permits legacy root IDs', () => {
    expect(SelectionSchema.parse({ type: 'ids', refs: [ref, ref] })).toEqual({ type: 'ids', refs: [ref] })
    expect(SelectionSchema.safeParse({ type: 'ids', refs: Array(201).fill(ref) }).success).toBe(false)
    expect(SelectionSchema.safeParse({ type: 'filter', filterSnapshotId: id, refs: [] }).success).toBe(false)
  })
  it('rejects cross-work fields, oversized original query and invalid idempotency keys', () => {
    expect(
      healthInputs.previewWork.safeParse({
        type: 'check_ai',
        selection: { type: 'ids', refs: [ref] },
        detectorSet: ['quality'],
        evalPlanId: id
      }).success
    ).toBe(false)
    for (const n of [0, 15, 129])
      expect(healthInputs.confirmWork.safeParse({ previewToken: id, idempotencyKey: 'x'.repeat(n) }).success).toBe(false)
    expect(healthInputs.confirmWork.safeParse({ previewToken: id, idempotencyKey: 'x'.repeat(16), confirmed: true }).success).toBe(false)
  })
  it('rejects mismatched patch fields, source identities and excessive UTF-8 text', () => {
    const anchor = {
      rootRef: ref,
      sourceSnapshotHash: hash,
      revisionId: id,
      unitId: id,
      view: 'machine',
      location: { kind: 'text', start: 0, end: 5, precision: 'exact', revisionId: id, validationStatus: 'verified' }
    }
    const patch = {
      type: 'text_correct',
      operationId: id,
      baseRevisionId: id,
      anchor,
      beforeHash: hash,
      targetSpan: anchor,
      replacementText: '修正',
      reason: '人工核对'
    }
    expect(PatchSchema.safeParse(patch).success).toBe(true)
    expect(PatchSchema.safeParse({ ...patch, enabled: true }).success).toBe(false)
    expect(
      healthInputs.saveDraft.safeParse({
        ref,
        baseRevisionId: id,
        expectedEditSequence: 0,
        patches: [{ ...patch, replacementText: '中'.repeat(350000) }]
      }).success
    ).toBe(false)
    expect(
      healthInputs.saveDraft.safeParse({
        ref: { ...ref, entityId: 'other' },
        baseRevisionId: id,
        expectedEditSequence: 0,
        patches: [patch]
      }).success
    ).toBe(false)
  })
  it('keeps independent media-time drafts within the same source, snapshot and revision', () => {
    const anchor = {
        rootRef: ref,
        sourceSnapshotHash: hash,
        revisionId: id,
        unitId: id,
        view: 'machine',
        location: {
          kind: 'media',
          segmentId: 'cue',
          startMs: 100,
          endMs: 250,
          precision: 'exact',
          revisionId: id,
          validationStatus: 'verified'
        }
      },
      patch = {
        operationId: id,
        baseRevisionId: id,
        anchor,
        beforeHash: hash,
        type: 'media_time',
        unitRef: anchor,
        mediaRef: anchor,
        beforeRange: null,
        range: { startMs: 110, endMs: 240 },
        reason: 'Human timing review'
      }
    expect(PatchSchema.safeParse(patch).success).toBe(true)
    for (const mediaRef of [
      { ...anchor, rootRef: { ...ref, entityId: 'foreign-source' } },
      { ...anchor, sourceSnapshotHash: 'b'.repeat(64) },
      { ...anchor, location: { ...anchor.location, validationStatus: 'unverified', precision: 'unknown' } }
    ])
      expect(PatchSchema.safeParse({ ...patch, mediaRef }).success).toBe(false)
    expect(PatchSchema.safeParse({ ...patch, range: { startMs: 300, endMs: 200 } }).success).toBe(false)
    expect(PatchSchema.safeParse({ ...patch, voiceprint: [1, 2] }).success).toBe(false)
  })
  it('structurally admits only typed human media requests for independent cue revalidation, never generic text or unknown precision', () => {
    const anchor = {
        rootRef: ref,
        sourceSnapshotHash: hash,
        revisionId: id,
        unitId: id,
        view: 'machine',
        location: {
          kind: 'media',
          segmentId: 'cue',
          startMs: 100,
          endMs: 250,
          precision: 'unit',
          revisionId: id,
          validationStatus: 'unverified'
        }
      },
      base = { operationId: id, baseRevisionId: id, anchor, beforeHash: hash },
      speaker = {
        ...base,
        type: 'speaker_reference',
        unitRef: anchor,
        mediaRef: anchor,
        beforeReference: null,
        reference: { kind: 'label', label: 'Human supplied local label' },
        reason: 'Independent cue review'
      },
      time = {
        ...base,
        type: 'media_time',
        unitRef: anchor,
        mediaRef: anchor,
        beforeRange: null,
        range: { startMs: 110, endMs: 240 },
        reason: 'Independent cue review'
      }
    // A valid request does not certify the cue. Main must prove its private
    // artifact/clock/text capability again before either typed write.
    expect(PatchSchema.safeParse(speaker).success).toBe(true)
    expect(PatchSchema.safeParse(time).success).toBe(true)
    expect(
      PatchSchema.safeParse({ ...base, type: 'text_correct', targetSpan: anchor, replacementText: 'New text', reason: 'Generic text edit' })
        .success
    ).toBe(false)
    expect(
      PatchSchema.safeParse({ ...speaker, mediaRef: { ...anchor, location: { ...anchor.location, precision: 'unknown' } } }).success
    ).toBe(false)
    expect(
      PatchSchema.safeParse({
        ...speaker,
        reference: {
          kind: 'person',
          personRef: { profileRef: id, personId: 'opaque-person', creationRef: hash, name: 'Do not copy private names' }
        }
      }).success
    ).toBe(false)
  })
})

describe('RAG truth-preserving contracts', () => {
  it('does not let unknown values impersonate measured zero', () => {
    const schema = measuredSchema(z.number())
    expect(schema.safeParse({ state: 'unknown', value: 0 }).success).toBe(false)
    expect(schema.safeParse({ state: 'unknown', value: null }).success).toBe(false)
    expect(schema.parse({ state: 'known', value: 0 })).toEqual({ state: 'known', value: 0 })
  })
  it('validates native time/range precision and rejects cross-format fields', () => {
    const base = { revisionId: id, precision: 'exact', validationStatus: 'verified' }
    expect(SourceLocationSchema.safeParse({ ...base, kind: 'media', startMs: 2, endMs: 1 }).success).toBe(false)
    expect(SourceLocationSchema.safeParse({ ...base, kind: 'text', start: 0, end: 2, page: 1 }).success).toBe(false)
    expect(SourceLocationSchema.safeParse({ ...base, kind: 'page', page: 1, pageEnd: 0 }).success).toBe(false)
  })
  it('preserves explicit empty versus unrestricted hard scope and refuses renderer grants', () => {
    const scope = {
      id,
      vaultId: ref.vaultId,
      requestedHardScope: null,
      authorizedRefs: [],
      manifestId: id,
      scopeHash: hash,
      policyEpoch: 1,
      origin: 'main'
    }
    expect(EffectiveScopeSchema.parse(scope).requestedHardScope).toBeNull()
    expect(EffectiveScopeSchema.parse({ ...scope, requestedHardScope: [] }).requestedHardScope).toEqual([])
    expect(EffectiveScopeSchema.safeParse({ ...scope, allowIds: ['anything'] }).success).toBe(false)
  })
  it('rejects duplicate/recycled message citation numbers', () => {
    const entry = { citationNo: 1, target: { type: 'evidence', evidenceId: id, contentHash: hash }, retired: false }
    expect(
      CitationLedgerSchema.safeParse({
        scope: { type: 'message', messageId: 'legacy-message' },
        nextCitationNo: 2,
        entries: [entry, entry]
      }).success
    ).toBe(false)
    expect(
      CitationLedgerSchema.safeParse({ scope: { type: 'message', messageId: 'legacy-message' }, nextCitationNo: 1, entries: [entry] })
        .success
    ).toBe(false)
  })
  it('retains full case × configuration × repetition matrix with unique cells', () => {
    const cell = { planId: id, caseId: id, configurationId: id, repetition: 1 }
    const matrix = { planId: id, caseIds: [id], configurationIds: [id], repetitions: 2, matrixHash: hash, cells: [cell] }
    expect(ExpectedCaseMatrixSchema.safeParse(matrix).success).toBe(false)
    expect(ExpectedCaseMatrixSchema.safeParse({ ...matrix, cells: [cell, { ...cell, repetition: 2 }] }).success).toBe(true)
    expect(ExpectedCaseMatrixSchema.safeParse({ ...matrix, cells: [cell, cell] }).success).toBe(false)
  })
})

describe('T003 review scope regression', () => {
  it('carries vault-qualified hard narrowing, including distinct null and empty scopes', () => {
    const request = {
      type: 'reexecute',
      origin: { type: 'query', query: 'question' },
      configuration: { manifestId: id, embeddingProfileId: id, modelProfileId: id, strategyHash: hash },
      includeAnswer: true
    }
    for (const hardScope of [null, [], [ref]]) {
      const scope = { vaultId: ref.vaultId, hardScope, conversationId: 'chat', projectId: null }
      expect(healthInputs.previewWork.parse({ ...request, scope })).toEqual({ ...request, scope })
    }
    expect(
      healthInputs.previewWork.safeParse({
        ...request,
        scope: { vaultId: 'other', hardScope: [ref], conversationId: null, projectId: null }
      }).success
    ).toBe(false)
  })
})

describe('requested hard scope deduplication', () => {
  it('deduplicates qualified IDs after checking the submitted 200-item limit', () => {
    const scope = { vaultId: ref.vaultId, hardScope: [ref, ref], conversationId: null, projectId: null }
    expect(RequestedRetrievalScopeSchema.parse(scope).hardScope).toEqual([ref])
    expect(RequestedRetrievalScopeSchema.parse({ ...scope, hardScope: null }).hardScope).toBeNull()
    expect(RequestedRetrievalScopeSchema.parse({ ...scope, hardScope: [] }).hardScope).toEqual([])
    expect(RequestedRetrievalScopeSchema.safeParse({ ...scope, hardScope: Array(201).fill(ref) }).success).toBe(false)
  })
})

describe('health write origin binding', () => {
  it('requires source identity and origin scope instead of accepting a bare cloned issue ID', () => {
    const review = { issueId: id, decision: 'confirmed', expectedVersion: 0 }
    expect(healthInputs.reviewIssue.safeParse(review).success).toBe(false)
    expect(healthInputs.reviewIssue.safeParse({ ...review, ref }).success).toBe(false)
    expect(healthInputs.reviewIssue.safeParse({ ...review, ref, scope: { type: 'current' } }).success).toBe(true)
    expect(healthInputs.reviewIssue.safeParse({ ...review, ref, scope: { type: 'current' }, path: '/arbitrary.db' }).success).toBe(false)
    const check = { selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] }
    expect(healthInputs.startCheck.safeParse(check).success).toBe(false)
    expect(healthInputs.startCheck.safeParse({ ...check, scope: { type: 'current' } }).success).toBe(true)
  })
})

describe('T023 native coordinate contracts', () => {
  const base = { revisionId: id, precision: 'exact', validationStatus: 'verified' }
  const sheet = {
    ...base,
    kind: 'sheet',
    sheetId: 'legacy-sheet',
    sheetName: 'Sheet',
    region: '$Z$2:AA4',
    rowStart: 2,
    rowEnd: 4,
    columnStart: 26,
    columnEnd: 27
  }
  it('requires coherent A1 and numeric sheet bounds, including absolute references', () => {
    expect(SourceLocationSchema.safeParse(sheet).success).toBe(true)
    expect(SourceLocationSchema.safeParse({ ...sheet, region: 'AA4', rowStart: 4, columnStart: 27 }).success).toBe(true)
    for (const extra of [
      { region: 'AA4:Z2' },
      { region: 'A1:B2' },
      { region: 'Z2:AA3' },
      { columnStart: 25 },
      { rowEnd: 3 },
      { region: 'A0' },
      { region: 'A9007199254740992' },
      { region: 'ZZZZZZZZZZZZZZZZ2:AA4' },
      { rowStart: 0 }
    ]) {
      expect(SourceLocationSchema.safeParse({ ...sheet, ...extra }).success).toBe(false)
    }
  })
  it('accepts native coordinates without manufacturing a new identity', () => {
    for (const location of [
      { kind: 'page', page: 1, pageEnd: 1 },
      { kind: 'media', startMs: 0, endMs: 0 },
      { kind: 'slide', slide: 1, shapeId: 'legacy-shape' },
      { kind: 'code', fileIdentity: 'legacy-file', lineStart: 1, lineEnd: 3, byteStart: 0, byteEnd: 7 },
      { kind: 'field', fieldPath: ['records', 0, 'name'], start: 0, end: 0 },
      { kind: 'native', recordId: 'legacy-record', blockId: 'legacy-block' },
      { kind: 'block', blockId: 'legacy-block', start: 0, end: 2 }
    ])
      expect(SourceLocationSchema.parse({ ...base, ...location })).toEqual({ ...base, ...location })
  })
  it('retains legacy root identity while enforcing real domain revision agreement', () => {
    const span = {
      rootRef: ref,
      sourceSnapshotHash: hash,
      revisionId: id,
      unitId: id,
      view: 'machine',
      location: { ...base, kind: 'page', page: 1 }
    }
    expect(SourceSpanRefSchema.parse(span).rootRef).toEqual(ref)
    expect(
      SourceSpanRefSchema.safeParse({ ...span, location: { ...span.location, revisionId: '019a0000-0000-7000-8000-000000000002' } }).success
    ).toBe(false)
    expect(SourceSpanRefSchema.safeParse({ ...span, revisionId: 'legacy-revision' }).success).toBe(false)
  })
  it('rejects malformed or cross-format native coordinates', () => {
    for (const location of [
      { kind: 'page', page: 0 },
      { kind: 'page', page: 2, pageEnd: 1 },
      { kind: 'media', startMs: 1, endMs: 0 },
      { kind: 'media', startMs: NaN, endMs: 1 },
      { kind: 'media', startMs: 0, endMs: Infinity },
      { kind: 'slide', slide: 0 },
      { kind: 'slide', slide: 1, shapeId: '' },
      { kind: 'code', fileIdentity: 'f', lineStart: 3, lineEnd: 1, byteStart: 0, byteEnd: 1 },
      { kind: 'code', fileIdentity: 'f', lineStart: 1, lineEnd: 1, byteStart: 2, byteEnd: 1 },
      { kind: 'field', fieldPath: [], start: 0, end: 1 },
      { kind: 'field', fieldPath: ['a', -1], start: 0, end: 1 },
      { kind: 'native', recordId: '' },
      { kind: 'block', blockId: 'b', start: 2, end: 1 },
      { kind: 'slide', slide: 1, page: 1 },
      { kind: 'native', recordId: 'r', fieldPath: ['a'] }
    ])
      expect(SourceLocationSchema.safeParse({ ...base, ...location }).success).toBe(false)
  })
})
