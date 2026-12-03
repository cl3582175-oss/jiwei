import { expect, it } from 'vitest'
import { validateQ8ForeignTailPacket } from './knowledgeHealthForeignTailEvidence'
import { q8ResumeHash } from './q8UiResumeEvidence'

function packet() {
  const hash = 'a'.repeat(64),
    cells = Array.from({ length: 8 }, (_, index) => ({ id: 'cell-' + index })),
    results = cells.map((cell, index) => ({
      id: 'result-' + index,
      matrix_cell_id: cell.id,
      execution_attempt_id: 'execution-' + index,
      status: 'complete',
      case_verdict: 'pass',
      effective_score: 1,
      result_kind: 'normal_chain_answer'
    })),
    evaluation = {
      vaultId: 'vault',
      originalHash: hash,
      activeHash: hash,
      matrixRowsHash: q8ResumeHash(JSON.stringify(cells)),
      plans: [
        {
          id: 'plan',
          dataset_hash: hash,
          plan_hash: hash,
          matrix_hash: hash,
          metric_version: 'metric',
          result_kind: 'normal_chain_answer',
          frozen_at: 1
        }
      ],
      cells,
      runs: [
        { id: 'run', eval_plan_id: 'plan', status: 'complete', job_id: 'job', generation_reserved_calls: 24, judge_reserved_calls: 8 }
      ],
      executions: cells.map((cell, index) => ({
        id: 'execution-' + index,
        run_id: 'run',
        matrix_cell_id: cell.id,
        status: 'complete',
        message_id: 'message-' + index,
        answer_hash: hash
      })),
      scoring: cells.map((_, index) => ({
        id: 'score-' + index,
        execution_attempt_id: 'execution-' + index,
        status: 'complete',
        judge_reserved_calls: 1,
        raw_judgment_payload_id: 'raw-' + index,
        raw_judgment_hash: hash
      })),
      results
    },
    active = { manifestId: 'M1', revisionId: 'R1', sequence: 2, state: 'active', lexicalBinding: {}, vectorBinding: {} },
    trace = {
      id: 'verification',
      manifest_id: 'M1',
      trace_hash: hash,
      payload: { retention: { messageId: 'verified-message', conversationId: 'verified-conversation', manifestId: 'M1' } }
    },
    state = { evaluation, active, publications: [{ id: 'publication', to_manifest_id: 'M1', eval_run_id: 'run' }], traces: [trace] },
    proof = {
      issueId: 'issue',
      originalRunId: 'original-run',
      originalMessageId: 'original-message',
      originalAnswerHash: hash,
      evalRunId: 'run',
      evalPlanId: 'plan',
      caseId: 'case',
      datasetVersionId: 'dataset-version',
      resultIds: ['result-4', 'result-5'],
      frozenN: 8,
      candidateManifestId: 'M1',
      publicationId: 'publication',
      activeSequence: 2,
      verificationRunId: 'verification',
      verificationMessageId: 'verified-message',
      verificationAnswerHash: q8ResumeHash('verified answer'),
      originals: [{ root: { vaultId: 'vault', entityType: 'source', entityId: 'source' }, originalHash: hash }]
    },
    resolved = {
      state: 'resolved',
      reasonCodes: [],
      original: {
        runId: 'original-run',
        messageId: 'original-message',
        conversationId: 'original-conversation',
        question: 'frozen question',
        previousQuestion: null
      },
      newAnswer: { messageId: 'verified-message', conversationId: 'verified-conversation', text: 'verified answer' },
      proof,
      receipt: {
        receiptId: 'receipt',
        issueId: 'issue',
        issueVersion: 1,
        actor: 'actor',
        confirmedAt: 1,
        comparison: { originalsCompared: true, newAnswerCompared: true, note: 'basis' },
        proof,
        proofAvailability: 'available'
      }
    }
  return {
    result: {
      passed: false,
      appClosed: true,
      peerClosed: true,
      mainHash: hash,
      evidenceKind: 'controlled-loopback-compiled-main-issue-resolution-engineering',
      failures: ['READONLY_SOURCE_UNEXPECTED_HANDLE', 'READONLY_SOURCE_PHASE_TAINTED', 'READONLY_SOURCE_PHASE_TAINTED'],
      rendererErrors: [],
      backgroundDenied: [],
      realProviderCalled: false,
      issueResolutionJudges: 8,
      physicalModelSends: { generations: 30, judges: 8, requestsReceived: 38 },
      wires: Array.from({ length: 30 }, (_, index) => ({ hash, toolResults: index % 3, members: [{ hash, actualHash: hash }] })),
      observations: {
        'native-q8-eight-sdk-cells': state,
        'native-q8-published': state,
        'native-q8-ordinary-verification': state,
        'native-q8-restarted-resolved': {
          ...state,
          traces: [
            {
              ...trace,
              id: 'original-run',
              payload: { retention: { messageId: 'original-message', conversationId: 'original-conversation' } }
            }
          ]
        }
      },
      latestLiveTerminal: {
        counts: { eval_plans: 1, eval_runs: 1, eval_execution_attempts: 8, eval_scoring_attempts: 8 },
        active: { manifest_id: 'M1', sequence: 2 },
        hashes: { messages: hash, eval_case_results: hash }
      }
    },
    run: {
      returnCode: 1,
      sourceHead: 'same-source',
      sourceHeadAfter: 'same-source',
      mainSha256Before: hash,
      mainSha256After: hash,
      newIndependentControlledFixture: true,
      oldInvalidatedFixturesReused: false
    },
    attachments: [
      { name: 'issue-resolution-native-receipt', bytes: Buffer.from(JSON.stringify(resolved)) },
      {
        name: 'incremental-a11y-issue-resolution-native-ready',
        bytes: Buffer.from(JSON.stringify({ kind: 'native-new-panel-keyboard-and-bounds-engineering', passed: true }))
      },
      {
        name: 'incremental-a11y-issue-resolution-native-resolved',
        bytes: Buffer.from(JSON.stringify({ kind: 'native-new-panel-keyboard-and-bounds-engineering', passed: true }))
      },
      {
        name: 'native-q8-foreign-startup-index-settled',
        bytes: Buffer.from(
          JSON.stringify({
            currentVaultId: 'foreign',
            jobs: [0, 1].map((n) => ({
              id: 'startup-' + n,
              kind: 'index.sync',
              status: 'done',
              progress: 1,
              attempts: 1,
              error: null,
              key: 'index.sync',
              payloadHash: q8ResumeHash('{}'),
              resultHash: q8ResumeHash('{"added":0,"removed":0}')
            }))
          })
        )
      }
    ]
  }
}
it('reuses genuine completed owners without promoting the failed full scenario', () => {
  const value = packet(),
    result = validateQ8ForeignTailPacket(value)
  expect(result).toMatchObject({
    historicalSends: { generations: 30, judges: 8 },
    resolved: { state: 'resolved', receipt: { receiptId: 'receipt' } }
  })
  expect(value.result.passed).toBe(false)
})
it.each(['failure', 'live-app', 'sends', 'main', 'matrix', 'proof', 'receipt', 'geometry', 'restart'] as const)(
  'rejects missing or changed %s evidence before any App launch',
  (fault) => {
    const value = packet()
    if (fault === 'failure') value.result.failures[0] = 'UNRELATED_ERROR'
    if (fault === 'live-app') value.result.appClosed = false
    if (fault === 'sends') value.result.physicalModelSends.generations = 29
    if (fault === 'main') value.run.mainSha256After = 'b'.repeat(64)
    if (fault === 'matrix') value.result.observations['native-q8-eight-sdk-cells'].evaluation.results[0].status = 'invalidated'
    if (fault === 'proof' || fault === 'receipt') {
      const resolved = JSON.parse(value.attachments[0].bytes.toString())
      if (fault === 'proof') resolved.proof.evalRunId = 'another-run'
      else resolved.receipt.proof.publicationId = 'another-publication'
      value.attachments[0].bytes = Buffer.from(JSON.stringify(resolved))
    }
    if (fault === 'geometry') value.attachments.splice(1, 1)
    if (fault === 'restart') delete (value.result.observations as Record<string, unknown>)['native-q8-restarted-resolved']
    expect(() => validateQ8ForeignTailPacket(value)).toThrow(/Q8_FOREIGN_TAIL_.*_INVALID/)
  }
)
