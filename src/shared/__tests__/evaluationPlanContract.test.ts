import { expect, it } from 'vitest'
import { EvaluationPlanSchema, EvaluationAuthorizationObservationSchema } from '../ragCore'

const id = '019abcde-0000-7000-8000-000000000001',
  hash = 'a'.repeat(64)
const plan = {
  id,
  datasetVersionId: id,
  evaluationMode: 'retrieval',
  resultKind: 'retrieval_only',
  datasetHash: hash,
  rubricHash: hash,
  configurations: [
    {
      id,
      manifestId: id,
      role: 'baseline',
      modelProfileId: null,
      strategyHash: hash,
      parserProfileId: id,
      parserBindings: [{ rootRef: { vaultId: 'fixture', entityType: 'source', entityId: 'a' }, revisionId: id, parserProfileId: id }],
      controlHash: hash,
      changedVariables: []
    }
  ],
  caseIds: [id],
  repetitions: 1,
  modelProfileId: null,
  modelBinding: null,
  metricVersion: 'retrieval-v1',
  gatePolicyVersion: id,
  controlHash: hash,
  judgePromptHash: hash,
  judgeParserHash: hash,
  budget: { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 1000, maxCost: 0, currency: 'USD' },
  planHash: hash,
  matrixHash: hash,
  frozenAt: 1,
  resultSelection: 'first_valid_completion'
}

it('represents a frozen retrieval plan honestly with no generation model or invented profile', () => {
  expect(EvaluationPlanSchema.safeParse(plan).success).toBe(true)
})

it('binds each root revision to its actual parser in a mixed-profile manifest without a synthetic collection UUID', () => {
  const other = '019abcde-0000-7000-8000-000000000002'
  const configuration = {
    ...plan.configurations[0],
    parserProfileId: null,
    parserBindings: [
      plan.configurations[0].parserBindings[0],
      { rootRef: { vaultId: 'fixture', entityType: 'source', entityId: 'b' }, revisionId: other, parserProfileId: other }
    ]
  }
  expect(EvaluationPlanSchema.safeParse({ ...plan, configurations: [configuration] }).success).toBe(true)
  for (const patch of [
    { parserProfileId: id },
    { parserBindings: [] },
    { parserBindings: [...configuration.parserBindings].reverse() },
    { parserBindings: [configuration.parserBindings[0], configuration.parserBindings[0]] }
  ])
    expect(EvaluationPlanSchema.safeParse({ ...plan, configurations: [{ ...configuration, ...patch }] }).success).toBe(false)
})

it('refuses an answer kind in retrieval mode or a dangling client-supplied model profile', () => {
  for (const patch of [
    { resultKind: 'normal_chain_answer' },
    { modelProfileId: id },
    { evaluationMode: 'answer' },
    { datasetHash: null },
    { rubricHash: null }
  ])
    expect(EvaluationPlanSchema.safeParse({ ...plan, ...patch }).success).toBe(false)
  expect(EvaluationPlanSchema.safeParse({ ...plan, configurations: [{ ...plan.configurations[0], modelProfileId: id }] }).success).toBe(
    false
  )
})

it('freezes explicit persistent evaluation controls without upgrading old plans or accepting ambient history and tools', async () => {
  const core = await import('../ragCore')
  expect(core.EvaluationExecutionPolicySchema?.safeParse).toBeTypeOf('function')
  const executionPolicy = {
    version: 'knowledge-chat-evaluation-v1',
    conversation: 'fresh_persistent_per_cell',
    history: 'frozen_case_questions_only',
    userCard: 'excluded',
    learner: 'excluded',
    memory: 'excluded',
    learningWrites: 'disabled',
    knowledgeWrites: 'disabled',
    externalActions: 'disabled',
    mcp: 'disabled',
    web: 'off',
    nativeSupplements: 'none',
    knowledgeRead: 'frozen_manifest',
    citations: 'production_message_ledger',
    pipelineHash: hash,
    inputEnvironmentHash: hash,
    referenceTime: 1
  }
  expect(EvaluationPlanSchema.parse(plan).executionPolicy).toBeNull()
  expect(EvaluationPlanSchema.safeParse({ ...plan, executionPolicy }).success).toBe(true)
  for (const patch of [{ history: 'ambient' }, { learningWrites: 'enabled' }, { web: 'auto' }, { pipelineHash: null }])
    expect(EvaluationPlanSchema.safeParse({ ...plan, executionPolicy: { ...executionPolicy, ...patch } }).success).toBe(false)
})

it('keeps incomplete authorization observation unknown instead of interpreting absent measurements as zero', () => {
  const value = {
    schemaVersion: 'evaluation-authorization-observation-v1',
    state: 'unknown',
    planId: id,
    runId: id,
    matrixCellId: id,
    executionAttemptId: id,
    controlHash: hash,
    sourceBindingsHash: hash,
    violationCount: null,
    physicalAttemptCount: null,
    reasonCodes: ['EXECUTION_INTERRUPTED']
  }
  expect(EvaluationAuthorizationObservationSchema.safeParse(value).success).toBe(true)
  expect(EvaluationAuthorizationObservationSchema.safeParse({ ...value, violationCount: 0, physicalAttemptCount: 0 }).success).toBe(false)
  expect(EvaluationAuthorizationObservationSchema.safeParse({ ...value, state: 'complete' }).success).toBe(false)
  expect(
    EvaluationAuthorizationObservationSchema.safeParse({
      ...value,
      state: 'complete',
      violationCount: 0,
      physicalAttemptCount: 1,
      reasonCodes: []
    }).success
  ).toBe(true)
})
