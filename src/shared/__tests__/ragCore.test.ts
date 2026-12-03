import {
  GoldAtomSchema,
  SemanticUnitSchema,
  RetrievalProjectionSchema,
  ProjectionBuildResultSchema,
  CoverageDecisionSchema,
  IndexCandidateReceiptSchema
} from '../ragCore'
import { describe, expect, it } from 'vitest'
import {
  AuthorizationContextSchema,
  ContextPlanSchema,
  EmbeddingBatchResultSchema,
  EvaluationResultSchema,
  MetricResultSchema,
  RetrievalReadContextSchema,
  SourceIRResultSchema,
  DomainIdSchema,
  EvaluationPlanSchema
} from '../ragCore'
import { healthInputs, RelationEditSchema } from '../knowledgeHealthSchemas'
const id = '019a0000-0000-7000-8000-000000000001'
const secondId = '019a0000-0000-7000-8000-000000000002'
const hash = 'a'.repeat(64)
const rootRef = { vaultId: 'vault', entityType: 'source', entityId: 'legacy-source' }
const anchor = {
  rootRef,
  sourceSnapshotHash: hash,
  revisionId: id,
  unitId: id,
  view: 'machine',
  location: { kind: 'text', start: 0, end: 5, precision: 'exact', revisionId: id, validationStatus: 'verified' }
}

describe('RAG core production invariants', () => {
  it('keeps candidate build metadata separate from publication, with exact vault and source epoch bindings', () => {
    const receipt = {
      state: 'candidate_ready',
      purpose: 'health_correction',
      manifest: { vaultId: 'vault', id },
      expectedActive: { manifest: { vaultId: 'vault', id: secondId }, sequence: 1 },
      builtRoot: rootRef,
      recipeId: id,
      recipeRevision: 1,
      memberHash: hash,
      strategyHash: hash,
      configurationHash: hash,
      permissionHash: hash,
      policyEpoch: 1,
      sourceEpochs: [{ revisionId: id, epoch: 1 }]
    }
    expect(IndexCandidateReceiptSchema.safeParse(receipt).success).toBe(true)
    for (const invalid of [
      { ...receipt, state: 'active' },
      { ...receipt, purpose: 'ingest' },
      { ...receipt, gatePassed: true },
      { ...receipt, builtRoot: { ...rootRef, entityType: 'native' } },
      { ...receipt, expectedActive: { ...receipt.expectedActive, sequence: 0 } },
      { ...receipt, builtRoot: { ...rootRef, vaultId: 'foreign' } },
      { ...receipt, sourceEpochs: [...receipt.sourceEpochs, ...receipt.sourceEpochs] }
    ])
      expect(IndexCandidateReceiptSchema.safeParse(invalid).success).toBe(false)
  })
  it('requires UUIDv7 for new domains', () => {
    expect(DomainIdSchema.safeParse('550e8400-e29b-41d4-a716-446655440000').success).toBe(false)
    expect(DomainIdSchema.safeParse(id).success).toBe(true)
  })
  it('does not infer cloud embedding authorization from private-attachment generation', () => {
    const auth = {
      rootRef,
      purpose: 'generation',
      sink: { type: 'cloud', providerId: 'p', endpointIdentity: hash },
      conversationId: 'chat',
      projectId: null,
      retention: { class: 'conversation', expiresAt: null, bodyStorage: 'persistent', grantRef: 'grant', policyEpoch: 1 },
      policyEpoch: 1,
      decision: 'allowed',
      reasonCode: 'EXISTING_GRANT',
      sourceClass: 'private_attachment'
    }
    expect(AuthorizationContextSchema.safeParse(auth).success).toBe(true)
    for (const purpose of ['cloud_embedding', 'query_embedding'])
      expect(AuthorizationContextSchema.safeParse({ ...auth, purpose }).success).toBe(false)
    expect(AuthorizationContextSchema.safeParse({ ...auth, sourceClass: 'excluded' }).success).toBe(false)
    expect(AuthorizationContextSchema.safeParse({ ...auth, sourceClass: 'ephemeral' }).success).toBe(false)
  })
  it('keeps lexical availability independent and pins the vector profile and epoch', () => {
    const read = {
      vaultId: 'vault',
      manifestId: id,
      effectiveScopeRef: id,
      scopeHash: hash,
      effectiveEmbeddingProfileId: id,
      compatibilityEpoch: id,
      lexicalBinding: { lexicalIndexId: id, generation: 1, schemaHash: hash, serializationVersion: '1', memberHash: hash },
      vectorBinding: { state: 'vector_unavailable', reasonCode: 'MISSING_MODEL' },
      conversationId: null,
      projectId: null,
      purpose: 'generation',
      sink: { type: 'local' },
      retentionClass: 'source',
      policyEpoch: 1,
      requestId: id
    }
    expect(RetrievalReadContextSchema.safeParse(read).success).toBe(true)
    expect(RetrievalReadContextSchema.safeParse({ ...read, effectiveEmbeddingProfileId: null, compatibilityEpoch: null }).success).toBe(
      true
    )
    expect(RetrievalReadContextSchema.safeParse({ ...read, compatibilityEpoch: null }).success).toBe(true)
    expect(RetrievalReadContextSchema.safeParse({ ...read, effectiveEmbeddingProfileId: null }).success).toBe(false)
    expect(RetrievalReadContextSchema.safeParse({ ...read, compatibilityEpoch: undefined }).success).toBe(false)
    expect(
      RetrievalReadContextSchema.safeParse({
        ...read,
        effectiveEmbeddingProfileId: null,
        compatibilityEpoch: null,
        vectorBinding: {
          state: 'available',
          profileId: id,
          compatibilityEpoch: id,
          physicalIndexId: id,
          generation: 1,
          schemaHash: hash,
          memberHash: hash
        }
      }).success
    ).toBe(false)
    expect(
      RetrievalReadContextSchema.safeParse({
        ...read,
        vectorBinding: {
          state: 'available',
          profileId: secondId,
          compatibilityEpoch: id,
          physicalIndexId: id,
          generation: 1,
          schemaHash: hash,
          memberHash: hash
        }
      }).success
    ).toBe(false)
  })
  it('verifies complete vector batches before admitting any item', () => {
    const batch = {
      inputCount: 2,
      dimension: 2,
      items: [
        { index: 1, vector: [1, 0] },
        { index: 0, vector: [0, 1] }
      ]
    }
    expect(EmbeddingBatchResultSchema.safeParse(batch).success).toBe(true)
    for (const items of [
      [batch.items[0]],
      [batch.items[0], batch.items[0]],
      [{ index: 0, vector: [0, 0] }, batch.items[0]],
      [{ index: 0, vector: [NaN, 1] }, batch.items[0]],
      [{ index: 0, vector: [1] }, batch.items[0]]
    ])
      expect(EmbeddingBatchResultSchema.safeParse({ ...batch, items }).success).toBe(false)
  })
  it('does not certify partial/unknown source results as complete', () => {
    expect(SourceIRResultSchema.safeParse({ status: 'unknown', reasonCode: 'NO_ENGINE', data: null }).success).toBe(false)
    expect(SourceIRResultSchema.safeParse({ status: 'complete', data: null }).success).toBe(false)
  })
  it('includes every context ledger category in budget preflight', () => {
    const measurement = { state: 'exact', tokens: 1, tokenizerId: 'test', version: '1' }
    const tokenLedger = Object.fromEntries(
      ['system', 'history', 'memory', 'tools', 'user', 'evidence', 'images', 'protocol', 'output', 'reasoning'].map((key) => [
        key,
        measurement
      ])
    )
    const plan = {
      id,
      runId: id,
      attempt: 0,
      step: 0,
      modelProfileId: id,
      contextCapacity: { state: 'known', value: 10 },
      capabilitySource: 'tokenizer',
      tokenLedger,
      evidenceSelection: [],
      facetCoverage: [],
      stopReason: null,
      budgetState: 'verified'
    }
    expect(ContextPlanSchema.safeParse(plan).success).toBe(true)
    expect(ContextPlanSchema.safeParse({ ...plan, contextCapacity: { state: 'known', value: 9 } }).success).toBe(false)
    expect(
      ContextPlanSchema.safeParse({
        ...plan,
        tokenLedger: { ...tokenLedger, images: { state: 'unknown', reasonCode: 'UNKNOWN_IMAGE_COST' } }
      }).success
    ).toBe(false)
  })
  it('requires a complete provider input total without inventing category counts', () => {
    const exact = (tokens: number) => ({ state: 'exact', tokens, tokenizerId: 'provider-test', version: '1' }),
      unknown = { state: 'unknown', reasonCode: 'PROVIDER_COMPONENT_COUNT_UNAVAILABLE' },
      plan = {
        id,
        runId: id,
        attempt: 0,
        step: 0,
        modelProfileId: id,
        contextCapacity: { state: 'known', value: 12 },
        capabilitySource: 'provider_count',
        inputTotal: exact(8),
        tokenLedger: {
          system: unknown,
          history: unknown,
          memory: unknown,
          tools: unknown,
          user: unknown,
          evidence: unknown,
          images: unknown,
          protocol: unknown,
          output: exact(4),
          reasoning: exact(0)
        },
        evidenceSelection: [],
        facetCoverage: [],
        stopReason: null,
        budgetState: 'verified'
      }
    expect(ContextPlanSchema.safeParse(plan).success).toBe(true)
    for (const invalid of [
      { ...plan, inputTotal: undefined },
      { ...plan, inputTotal: unknown },
      { ...plan, inputTotal: exact(9) },
      { ...plan, capabilitySource: 'calibrated_bound' },
      { ...plan, tokenLedger: { ...plan.tokenLedger, output: unknown } },
      { ...plan, tokenLedger: { ...plan.tokenLedger, reasoning: unknown } }
    ])
      expect(ContextPlanSchema.safeParse(invalid).success).toBe(false)
  })
  it('requires same-source endpoints and a version for existing relation edits', () => {
    const edit = {
      action: 'add',
      from: anchor,
      to: { ...anchor, unitId: secondId },
      relationType: 'requires_context',
      reason: 'checked',
      basis: 'original'
    }
    expect(RelationEditSchema.safeParse(edit).success).toBe(true)
    expect(RelationEditSchema.safeParse({ ...edit, to: anchor }).success).toBe(false)
    expect(RelationEditSchema.safeParse({ ...edit, action: 'confirm' }).success).toBe(false)
    expect(RelationEditSchema.safeParse({ ...edit, relationType: 'contains' }).success).toBe(false)
  })
  it('preserves original queries through 8000 characters without truncation', () => {
    const request = {
      type: 'reexecute',
      origin: { type: 'query', query: '问'.repeat(8000) },
      scope: { vaultId: 'vault', hardScope: null, conversationId: null, projectId: null },
      configuration: { manifestId: id, embeddingProfileId: id, modelProfileId: id, strategyHash: hash },
      includeAnswer: true
    }
    expect(healthInputs.previewWork.safeParse(request).success).toBe(true)
    expect(healthInputs.previewWork.safeParse({ ...request, origin: { type: 'query', query: '问'.repeat(8001) } }).success).toBe(false)
  })
  it('requires complete denominator before reporting an official metric', () => {
    const metric = {
      definitionVersion: '1',
      eligibleN: 2,
      frozenN: 2,
      attemptedN: 1,
      completedN: 1,
      validN: 1,
      failedN: 0,
      unscoredN: 1,
      invalidatedN: 0,
      excludedByPolicyN: 0,
      officialValue: 1,
      diagnosticPartial: 1,
      unit: 'ratio',
      reason: null
    }
    expect(MetricResultSchema.safeParse(metric).success).toBe(false)
    expect(MetricResultSchema.safeParse({ ...metric, officialValue: null, reason: 'INCOMPLETE' }).success).toBe(true)
    expect(MetricResultSchema.safeParse({ ...metric, officialValue: null, validN: 3 }).success).toBe(false)
  })
  it('cannot turn incomplete evaluation attempts into passed scores', () => {
    const result = {
      resultId: secondId,
      attributionVersion: 0,
      cell: { planId: id, caseId: id, configurationId: id, repetition: 1 },
      runId: id,
      executionAttemptId: id,
      scoringAttemptId: null,
      resultKind: 'normal_chain_answer',
      status: 'not_run',
      rawScore: null,
      effectiveScore: 1,
      caseVerdict: 'pass',
      reasonCode: null,
      traceRefs: [],
      judgeType: 'none'
    }
    expect(EvaluationResultSchema.safeParse(result).success).toBe(false)
  })
  it('rejects duplicate configurations in frozen evaluation plans', () => {
    const configuration = {
      id,
      manifestId: id,
      role: 'candidate',
      modelProfileId: null,
      strategyHash: hash,
      parserProfileId: id,
      parserBindings: [{ rootRef: { vaultId: 'fixture', entityType: 'source', entityId: 'root' }, revisionId: id, parserProfileId: id }],
      controlHash: hash,
      changedVariables: ['correction']
    }
    const plan = {
      id,
      datasetVersionId: id,
      evaluationMode: 'retrieval',
      resultKind: 'retrieval_only',
      datasetHash: hash,
      rubricHash: hash,
      configurations: [configuration, configuration],
      caseIds: [id],
      repetitions: 1,
      modelProfileId: null,
      modelBinding: null,
      metricVersion: '1',
      gatePolicyVersion: id,
      controlHash: hash,
      judgePromptHash: hash,
      judgeParserHash: hash,
      budget: { maxTokens: 1, maxModelCalls: 1, maxDurationMs: 1, maxCost: 0, currency: 'CNY' },
      planHash: hash,
      matrixHash: hash,
      frozenAt: 0,
      resultSelection: 'first_valid_completion'
    }
    expect(EvaluationPlanSchema.safeParse({ ...plan, configurations: [configuration] }).success).toBe(true)
    expect(EvaluationPlanSchema.safeParse(plan).success).toBe(false)
  })
})

describe('T003 round1 regression', () => {
  const inventory = {
    unit: 'char',
    expected: { state: 'known', value: [anchor] },
    basis: 'original',
    represented: { spans: [anchor] },
    lexicalIndexed: { spans: [] },
    vectorIndexed: { spans: [] },
    explicitlyExcluded: { spans: [] },
    unavailable: { spans: [] },
    unknown: { spans: [] }
  }
  const base = {
    rootRef,
    revisionId: id,
    snapshotHash: hash,
    sourceEpoch: 1,
    policyEpoch: 1,
    parserProfileId: id,
    recipeId: id,
    embeddingProfileId: id,
    processedSpans: [anchor],
    unprocessedSpans: []
  }
  const unit = {
    unitId: id,
    revisionId: id,
    kind: 'paragraph',
    nativeRefs: [anchor],
    orderedSpans: [anchor],
    parent: null,
    children: [],
    relations: [],
    basis: 'structure',
    manualConstraintRefs: [],
    enabled: true
  }
  const projection = {
    projectionId: id,
    semanticUnitId: id,
    revisionId: id,
    orderedSourceSpans: [anchor],
    contextRefs: [],
    profileId: id,
    serializationVersion: '1',
    actualInputHash: hash,
    tokenMeasurement: { state: 'exact', tokens: 1, tokenizerId: 't', version: '1' },
    coverageState: 'complete',
    indexState: 'pending'
  }
  it('requires human auxiliary metadata to retain this revision and an applied manual constraint', () => {
    const auxiliary = {
        field: 'label',
        value: '人工标签',
        origin: 'human',
        authorRef: 'engineer',
        revisionId: id,
        constraintRef: secondId
      },
      input = { ...unit, manualConstraintRefs: [secondId], auxiliary: [auxiliary] }
    expect(SemanticUnitSchema.safeParse(input).success).toBe(true)
    expect(SemanticUnitSchema.safeParse({ ...input, manualConstraintRefs: [] }).success).toBe(false)
    expect(SemanticUnitSchema.safeParse({ ...input, auxiliary: [{ ...auxiliary, constraintRef: undefined }] }).success).toBe(false)
    expect(SemanticUnitSchema.safeParse({ ...input, auxiliary: [{ ...auxiliary, revisionId: secondId }] }).success).toBe(false)
  })
  it('rejects empty ordered semantic spans without throwing from refinements', () => {
    const input = { ...unit, orderedSpans: [], nativeRefs: [anchor] }
    expect(() => SemanticUnitSchema.safeParse(input)).not.toThrow()
    expect(SemanticUnitSchema.safeParse(input).success).toBe(false)
  })
  it('rejects empty ordered projection spans without throwing from refinements', () => {
    const input = { ...projection, orderedSourceSpans: [], contextRefs: [anchor] }
    expect(() => RetrievalProjectionSchema.safeParse(input)).not.toThrow()
    expect(RetrievalProjectionSchema.safeParse(input).success).toBe(false)
  })
  it('uses candidate-independent gold anchors for facts and required context', () => {
    const originalAnchor = { rootRef, originalHash: hash, location: { kind: 'text', start: 0, end: 5, precision: 'exact' } }
    const gold = {
      id,
      datasetSourceKey: 'source-key',
      rootRef,
      originalHash: hash,
      nativeSpans: [originalAnchor],
      fact: 'fact',
      fieldAssertions: [],
      requiredContext: [{ spans: [originalAnchor], condition: 'condition', headers: [], units: [] }],
      equivalencePolicy: { version: '1', acceptedExpressions: [] },
      humanOrigin: { authorRef: 'user', confirmedAt: 1, basis: 'read original' }
    }
    expect(GoldAtomSchema.safeParse(gold).success).toBe(true)
    expect(GoldAtomSchema.safeParse({ ...gold, nativeSpans: [anchor] }).success).toBe(false)
    expect(GoldAtomSchema.safeParse({ ...gold, requiredContext: [{ ...gold.requiredContext[0], spans: [anchor] }] }).success).toBe(false)
    expect(
      GoldAtomSchema.safeParse({ ...gold, nativeSpans: [{ ...originalAnchor, unitId: id, revisionId: id, view: 'original' }] }).success
    ).toBe(false)
  })
  it('rejects inconsistent purpose/sink combinations even when marked allowed', () => {
    const auth = {
      rootRef,
      purpose: 'local_embedding',
      sink: { type: 'cloud', providerId: 'p', endpointIdentity: hash },
      conversationId: 'chat',
      projectId: null,
      retention: { class: 'conversation', expiresAt: null, bodyStorage: 'persistent', grantRef: 'grant', policyEpoch: 1 },
      policyEpoch: 1,
      decision: 'allowed',
      reasonCode: 'GRANT',
      sourceClass: 'private_attachment'
    }
    expect(AuthorizationContextSchema.safeParse(auth).success).toBe(false)
    expect(AuthorizationContextSchema.safeParse({ ...auth, sink: { type: 'local' } }).success).toBe(true)
    expect(
      AuthorizationContextSchema.safeParse({ ...auth, purpose: 'cloud_embedding', sink: { type: 'local' }, sourceClass: 'knowledge' })
        .success
    ).toBe(false)
  })
  it('binds all nested IR, semantic and projection spans to their build identity', () => {
    const capabilities = {
      parse: { status: 'supported' },
      preview: { status: 'supported' },
      locate: { status: 'supported' },
      edit: { status: 'supported' }
    }
    const ir = {
      rootRef,
      snapshotHash: hash,
      parserProfileId: id,
      artifactHash: hash,
      formatFamily: 'text',
      capabilities,
      nodes: [],
      sourceMaps: [],
      contentInventory: inventory,
      issues: []
    }
    expect(SourceIRResultSchema.safeParse({ ...base, status: 'complete', data: ir }).success).toBe(true)
    expect(
      SourceIRResultSchema.safeParse({
        ...base,
        status: 'complete',
        data: { ...ir, contentInventory: { ...inventory, unknown: { spans: [anchor], reasonCode: 'UNKNOWN' } } }
      }).success
    ).toBe(false)
    expect(SourceIRResultSchema.safeParse({ ...base, revisionId: secondId, status: 'complete', data: ir }).success).toBe(false)
    for (const patch of [{ rootRef: { ...rootRef, entityId: 'wrong' } }, { snapshotHash: 'b'.repeat(64) }, { parserProfileId: secondId }])
      expect(SourceIRResultSchema.safeParse({ ...base, status: 'complete', data: { ...ir, ...patch } }).success).toBe(false)
    const foreign = { ...anchor, rootRef: { ...rootRef, entityId: 'foreign' } }
    expect(SemanticUnitSchema.safeParse({ ...unit, nativeRefs: [foreign] }).success).toBe(false)
    expect(RetrievalProjectionSchema.safeParse({ ...projection, contextRefs: [foreign] }).success).toBe(false)
    expect(
      ProjectionBuildResultSchema.safeParse({ ...base, status: 'complete', data: [{ ...projection, profileId: secondId }] }).success
    ).toBe(false)
  })
  it('does not let completion wrappers erase partial coverage or index failure', () => {
    expect(ProjectionBuildResultSchema.safeParse({ ...base, status: 'complete', data: [projection] }).success).toBe(true)
    for (const patch of [
      { coverageState: 'partial', reasonCode: 'MISSING' },
      { coverageState: 'unknown', reasonCode: 'UNKNOWN' },
      { indexState: 'failed', reasonCode: 'FAILED' }
    ])
      expect(ProjectionBuildResultSchema.safeParse({ ...base, status: 'complete', data: [{ ...projection, ...patch }] }).success).toBe(
        false
      )
    expect(
      CoverageDecisionSchema.safeParse({
        status: 'complete',
        inventory: { ...inventory, expected: { state: 'unknown', value: null, reasonCode: 'UNKNOWN' } }
      }).success
    ).toBe(false)
    expect(
      CoverageDecisionSchema.safeParse({
        status: 'complete',
        inventory: { ...inventory, unavailable: { spans: [anchor], reasonCode: 'UNAVAILABLE' } }
      }).success
    ).toBe(false)
  })
  it('returns a stable result identity and attribution version usable for first review', () => {
    const result = {
      resultId: secondId,
      attributionVersion: 0,
      cell: { planId: id, caseId: id, configurationId: id, repetition: 1 },
      runId: id,
      executionAttemptId: id,
      scoringAttemptId: null,
      resultKind: 'normal_chain_answer',
      status: 'not_run',
      rawScore: null,
      effectiveScore: null,
      caseVerdict: 'unscored',
      reasonCode: 'NOT_RUN',
      traceRefs: [],
      judgeType: 'none'
    }
    const parsed = EvaluationResultSchema.parse(result),
      review = { resultId: parsed.resultId, category: 'unknown', note: '', expectedVersion: parsed.attributionVersion }
    expect(parsed.resultId).toBe(secondId)
    expect(parsed.attributionVersion).toBe(0)
    expect(healthInputs.reviewAttribution.safeParse(review).success).toBe(false)
    expect(healthInputs.reviewAttribution.safeParse({ ...review, vaultId: rootRef.vaultId }).success).toBe(true)
  })
})
