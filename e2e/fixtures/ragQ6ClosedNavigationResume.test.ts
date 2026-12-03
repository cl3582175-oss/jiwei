import { expect, it } from 'vitest'
import { validateGovernanceClosedNavigationPacket } from './knowledgeHealthGovernanceClosedNavigationResume'

function packet() {
  const hash = 'a'.repeat(64),
    root = {
      vaultId: '01900000-0000-7000-8000-000100000001',
      entityType: 'source' as const,
      entityId: '01900000-0000-7000-8000-000100000002'
    },
    results = Array.from({ length: 8 }, (_, index) => ({ id: 'result-' + index })),
    terminal = {
      changes: 0,
      active: { manifest_id: 'M1', sequence: 2 },
      counts: { eval_plans: 1, eval_runs: 1, eval_execution_attempts: 8, eval_scoring_attempts: 8 },
      hashes: { messages: hash }
    },
    state = (sourceIsCurrent: boolean) => ({
      readonly: true,
      changesBefore: 0,
      changesAfter: 0,
      actorId: 'actor',
      sourceData: '/fixture/data',
      sourceIsCurrent,
      root,
      original: { hash, assetHash: hash },
      active: { manifest_id: 'M1', sequence: 2 },
      frozen: { plans: hash, matrix: hash, baseResults: hash, results: hash, runs: hash, execution: hash, scoring: hash, gates: hash },
      revisionsHash: hash,
      citationsHash: hash,
      message: { id: 'message', conversationId: 'conversation', status: 'complete', hash },
      results,
      publications: [{ id: 'original-publication' }],
      previews: [],
      evaluationCounts: { executions: 8, scoring: 8 },
      terminal
    }),
    pipeline = {
      readonly: true,
      changesBefore: 0,
      changesAfter: 0,
      checkedBeforeMain: true,
      mainHash: hash,
      planId: 'plan',
      planHash: hash
    },
    fence = { generations: 0, judges: 0, outboundSends: 0, blockedRequests: [] },
    call = { event: 'app.relaunch', count: 1, pid: 123, mainHash: hash, committedDataDir: '/fixture/data' },
    closed = {
      readonly: true,
      queryOnly: 1,
      liveDatabaseHandles: 0,
      walPresent: false,
      changesBefore: 0,
      changesAfter: 0,
      databaseBefore: { bytes: 100, mtimeMs: 1, sha256: hash },
      databaseAfter: { bytes: 100, mtimeMs: 1, sha256: hash },
      state: terminal
    },
    stages: { phase: string; value: unknown }[] = [
      { phase: 'pre-main-readonly-frozen-pipeline-binding', value: pipeline },
      { phase: 'actual-model-network-fence', value: fence },
      { phase: 'retained-q8-before-source-switch', value: state(false) },
      { phase: 'before-real-ui-vault-switch-terminal-public-jobs', value: [] },
      { phase: 'before-real-ui-vault-switch-exit', value: {} },
      { phase: 'real-vault-switch-process-exit', value: { oldPid: 123, code: 0, signal: null } },
      {
        phase: 'managed-relaunch-observed-after-real-ui-config-commit',
        value: { oldPid: 123, exit: { code: 0, signal: null }, calls: [call] }
      },
      { phase: 'pre-main-readonly-frozen-pipeline-binding', value: pipeline },
      { phase: 'actual-model-network-fence', value: fence },
      { phase: 'actual-ui-switched-to-q8-source-owner', value: state(true) },
      { phase: 'actual-lineage-target', value: { target: { type: 'source', ref: root } } },
      {
        phase: 'finally-genuine-worker-restored',
        value: { armed: false, heldCallbacks: 0, releasedCallbacks: 0, childPid: null, childExited: false, restored: true, error: null }
      },
      { phase: 'finally-terminal-public-jobs', value: [] },
      { phase: 'actual-model-network-fence', value: fence },
      { phase: 'finally-current-state-readonly', value: state(true) },
      { phase: 'after-app-exit-closed-source-terminal', value: structuredClone(closed) }
    ],
    failure = {
      directory: '/fixture',
      output: '/evidence/attempt',
      passed: false,
      finalStatus: 'FAILED',
      appClosed: true,
      peerClosed: true,
      originalResultSha256: hash,
      successfulQ8Receipt: '/fixture/q8.json',
      successfulQ8ReceiptSha256: hash,
      mainHash: hash,
      failures: [
        "locator.click: Timeout getByTestId('governance-target') " + root.entityId + ' element is not visible',
        'Q6_ORDINARY_PHYSICAL_SEND_CONSERVATION_FAILED'
      ],
      rendererErrors: [],
      ordinaryMessages: {},
      ordinaryCheckpoint: '/fixture/q6-ordinary-message-checkpoint.json',
      physicalPeer: { attempts: 0, generations: 0, judges: 0, failed: false, receipts: [] },
      paidProviderSends: 0,
      newModelAttempts: { generations: 0, judges: 0 },
      classifiedModelAttempts: { generations: 0, judges: 0 },
      unknownDeniedRequests: 0,
      newEvaluationGenerations: 0,
      newEvaluationJudges: 0,
      importCalls: 0,
      roundtripRequested: true,
      roundtripCompleted: false,
      priorSwitchResume: null,
      finalBuildPreparation: null,
      modelAuditFile: '/evidence/attempt/audit.jsonl',
      modelAuditSha256: hash,
      network: Array.from({ length: 2 }, () => ({
        externalDenied: 0,
        localEmbeddingAttempts: 0,
        localEmbeddingRequests: 0,
        localEmbeddingInputs: 0,
        unknownInputRequests: 0,
        completed: 0
      })),
      stages,
      closedTerminal: closed
    },
    controller = {
      returnCode: 1,
      sourceHead: 'source',
      sourceHeadAfter: 'source',
      mainSha256Before: hash,
      mainSha256After: hash,
      originalResultSha256Before: hash,
      originalResultSha256After: hash,
      successfulResumeSha256Before: hash,
      successfulResumeSha256After: hash,
      sameExistingFixture: '/fixture',
      expectedOrdinaryGenerationSends: 6,
      expectedJudgeSends: 0,
      expectedPaidProviderSends: 0,
      newEvaluationRequested: false,
      compiledMainBuildRepeated: false
    },
    expected = {
      directory: '/fixture',
      sourceData: '/fixture/data',
      root,
      messageId: 'message',
      mainHash: hash,
      originalResultSha256: hash,
      successfulReceiptSha256: hash,
      receiptPath: '/fixture/q8.json',
      planId: 'plan',
      planHash: hash,
      originalHash: hash,
      publishedManifestId: 'M1',
      expectedResults: results,
      roundtripRequested: true
    }
  return {
    value: { failure, controller, switchCalls: [call], auditRows: [] as unknown[], observations: structuredClone(stages) },
    expected
  }
}

it('reuses only the completed switch of a cleanly closed first-source navigation failure', () => {
  const { value, expected } = packet(),
    result = validateGovernanceClosedNavigationPacket(value, expected)
  expect(result.state.sourceIsCurrent).toBe(true)
  expect(result.closed.databaseAfter.sha256).toBe('a'.repeat(64))
  expect(value.failure.passed).toBe(false)
})

it.each(['peer', 'ordinary', 'evaluation', 'active', 'barrier', 'boundary', 'later-stage', 'closed', 'relaunch', 'canonical'] as const)(
  'rejects %s evidence before any resumed App or message',
  (fault) => {
    const { value, expected } = packet()
    if (fault === 'peer') value.failure.physicalPeer.attempts = 1
    if (fault === 'ordinary') Object.assign(value.failure.ordinaryMessages, { rollback: { messageId: 'already-issued' } })
    if (fault === 'evaluation') value.failure.newEvaluationGenerations = 1
    if (fault === 'active')
      value.failure.stages[14].value = {
        ...(value.failure.stages[14].value as object),
        active: { manifest_id: 'rolled-back', sequence: 3 }
      }
    if (fault === 'barrier') value.failure.stages[11].value = { ...(value.failure.stages[11].value as object), releasedCallbacks: 1 }
    if (fault === 'boundary') value.auditRows.push({ kind: 'other' })
    if (fault === 'later-stage') value.failure.stages.push({ phase: 'ordinary-chat-after-rollback', value: {} })
    if (fault === 'closed') value.failure.closedTerminal.databaseAfter.sha256 = 'b'.repeat(64)
    if (fault === 'relaunch') value.switchCalls[0].count = 2
    if (fault === 'canonical') value.controller.successfulResumeSha256After = 'b'.repeat(64)
    value.observations = structuredClone(value.failure.stages)
    expect(() => validateGovernanceClosedNavigationPacket(value, expected)).toThrow()
  }
)
