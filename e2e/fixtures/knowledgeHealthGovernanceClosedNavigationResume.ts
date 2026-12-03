import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { z } from 'zod'
import { SourceRefSchema, type SourceRef } from '../../src/shared/ragCore'
import { inspectQ8ForeignTailBoundary } from './knowledgeHealthForeignTailEvidence'
import { q8ResumeHash } from './q8UiResumeEvidence'

const hash = z.string().regex(/^[a-f0-9]{64}$/),
  id = z.string().min(1),
  zero = z.literal(0),
  active = z.object({ manifest_id: id, sequence: z.number().int().positive() }),
  terminal = z
    .object({
      changes: zero,
      active,
      counts: z.object({
        eval_plans: z.literal(1),
        eval_runs: z.literal(1),
        eval_execution_attempts: z.literal(8),
        eval_scoring_attempts: z.literal(8)
      }),
      hashes: z.record(z.string(), hash)
    })
    .passthrough(),
  fingerprint = z.object({ bytes: z.number().int().positive(), mtimeMs: z.number(), sha256: hash }),
  stateSchema = z.object({
    readonly: z.literal(true),
    changesBefore: zero,
    changesAfter: zero,
    actorId: id,
    sourceData: id,
    sourceIsCurrent: z.boolean(),
    root: SourceRefSchema,
    original: z.object({ hash, assetHash: hash }),
    active,
    frozen: z.object({
      plans: hash,
      matrix: hash,
      baseResults: hash,
      results: hash,
      runs: hash,
      execution: hash,
      scoring: hash,
      gates: hash
    }),
    revisionsHash: hash,
    citationsHash: hash,
    message: z.object({ id, conversationId: id, status: id, hash }),
    results: z.array(z.unknown()).length(8),
    publications: z.array(z.unknown()),
    previews: z.array(z.unknown()).length(0),
    evaluationCounts: z.object({ executions: z.literal(8), scoring: z.literal(8) }),
    terminal
  }),
  phases = [
    'pre-main-readonly-frozen-pipeline-binding',
    'actual-model-network-fence',
    'retained-q8-before-source-switch',
    'before-real-ui-vault-switch-terminal-public-jobs',
    'before-real-ui-vault-switch-exit',
    'real-vault-switch-process-exit',
    'managed-relaunch-observed-after-real-ui-config-commit',
    'pre-main-readonly-frozen-pipeline-binding',
    'actual-model-network-fence',
    'actual-ui-switched-to-q8-source-owner',
    'actual-lineage-target',
    'finally-genuine-worker-restored',
    'finally-terminal-public-jobs',
    'actual-model-network-fence',
    'finally-current-state-readonly',
    'after-app-exit-closed-source-terminal'
  ]
type Expected = {
  directory: string
  sourceData: string
  root: SourceRef
  messageId: string
  mainHash: string
  originalResultSha256: string
  successfulReceiptSha256: string
  receiptPath: string
  planId: string
  planHash: string
  originalHash: string
  publishedManifestId: string
  expectedResults: unknown[]
  roundtripRequested: boolean
}

/** Only the cleanly closed, first-source navigation failure. The earlier
 * orphan-switch reader and every later governance/ordinary phase stay separate. */
export function validateGovernanceClosedNavigationPacket(
  packet: {
    failure: unknown
    controller: unknown
    switchCalls: unknown[]
    auditRows: unknown[]
    observations: unknown[]
  },
  expected: Expected
) {
  const failure = z
      .object({
        directory: id,
        output: id,
        passed: z.literal(false),
        finalStatus: z.literal('FAILED'),
        appClosed: z.literal(true),
        peerClosed: z.literal(true),
        originalResultSha256: hash,
        successfulQ8Receipt: id,
        successfulQ8ReceiptSha256: hash,
        mainHash: hash,
        failures: z.tuple([z.string(), z.literal('Q6_ORDINARY_PHYSICAL_SEND_CONSERVATION_FAILED')]),
        rendererErrors: z.array(z.unknown()).length(0),
        ordinaryMessages: z.record(z.string(), z.unknown()),
        ordinaryCheckpoint: id,
        physicalPeer: z.strictObject({
          attempts: zero,
          generations: zero,
          judges: zero,
          failed: z.literal(false),
          receipts: z.array(z.unknown()).length(0)
        }),
        paidProviderSends: zero,
        newModelAttempts: z.object({ generations: zero, judges: zero }),
        classifiedModelAttempts: z.object({ generations: zero, judges: zero }),
        unknownDeniedRequests: zero,
        newEvaluationGenerations: zero,
        newEvaluationJudges: zero,
        importCalls: zero,
        roundtripRequested: z.literal(true),
        roundtripCompleted: z.literal(false),
        priorSwitchResume: z.null(),
        finalBuildPreparation: z.null(),
        modelAuditFile: id,
        modelAuditSha256: hash,
        network: z
          .array(
            z.object({
              externalDenied: zero,
              localEmbeddingAttempts: zero,
              localEmbeddingRequests: zero,
              localEmbeddingInputs: zero,
              unknownInputRequests: zero,
              completed: zero
            })
          )
          .length(2),
        stages: z.array(z.object({ phase: id, value: z.unknown() })),
        closedTerminal: z.object({
          readonly: z.literal(true),
          queryOnly: z.literal(1),
          liveDatabaseHandles: zero,
          walPresent: z.literal(false),
          changesBefore: zero,
          changesAfter: zero,
          databaseBefore: fingerprint,
          databaseAfter: fingerprint,
          state: terminal
        })
      })
      .parse(packet.failure),
    controller = z
      .object({
        returnCode: z.literal(1),
        sourceHead: id,
        sourceHeadAfter: id,
        mainSha256Before: hash,
        mainSha256After: hash,
        originalResultSha256Before: hash,
        originalResultSha256After: hash,
        successfulResumeSha256Before: hash,
        successfulResumeSha256After: hash,
        sameExistingFixture: id,
        expectedOrdinaryGenerationSends: z.literal(6),
        expectedJudgeSends: zero,
        expectedPaidProviderSends: zero,
        newEvaluationRequested: z.literal(false),
        compiledMainBuildRepeated: z.literal(false)
      })
      .parse(packet.controller),
    before = stateSchema.parse(failure.stages[2]?.value),
    switched = stateSchema.parse(failure.stages[9]?.value),
    state = stateSchema.parse(failure.stages[14]?.value),
    exit = z.object({ oldPid: z.number().int().positive(), code: zero, signal: z.null() }).parse(failure.stages[5]?.value),
    managed = z
      .object({
        oldPid: z.number().int().positive(),
        exit: z.object({ code: zero, signal: z.null() }),
        calls: z
          .array(
            z.object({
              event: z.literal('app.relaunch'),
              count: z.literal(1),
              pid: z.number().int().positive(),
              mainHash: hash,
              committedDataDir: id
            })
          )
          .length(1)
      })
      .parse(failure.stages[6]?.value)
  z.object({
    armed: z.literal(false),
    heldCallbacks: zero,
    releasedCallbacks: zero,
    childPid: z.null(),
    childExited: z.literal(false),
    restored: z.literal(true),
    error: z.null()
  }).parse(failure.stages[11]?.value)
  for (const index of [0, 7]) {
    const pipeline = z
      .object({
        readonly: z.literal(true),
        changesBefore: zero,
        changesAfter: zero,
        checkedBeforeMain: z.literal(true),
        mainHash: hash,
        planId: id,
        planHash: hash
      })
      .parse(failure.stages[index]?.value)
    if (pipeline.mainHash !== expected.mainHash || pipeline.planId !== expected.planId || pipeline.planHash !== expected.planHash)
      throw new Error('GOVERNANCE_CLOSED_NAVIGATION_PIPELINE_MISMATCH')
  }
  for (const index of [1, 8, 13])
    z.object({ generations: zero, judges: zero, outboundSends: zero, blockedRequests: z.array(z.unknown()).length(0) }).parse(
      failure.stages[index]?.value
    )
  const selected = z.object({ target: z.object({ type: z.literal('source'), ref: SourceRefSchema }) }).parse(failure.stages[10]?.value)
  if (
    !expected.roundtripRequested ||
    !equal(
      failure.stages.map((stage) => stage.phase),
      phases
    ) ||
    !equal(packet.observations, failure.stages) ||
    !failure.failures[0].includes('locator.click: Timeout') ||
    !failure.failures[0].includes("getByTestId('governance-target')") ||
    !failure.failures[0].includes(expected.root.entityId) ||
    !failure.failures[0].includes('element is not visible') ||
    Object.keys(failure.ordinaryMessages).length ||
    !inspectQ8ForeignTailBoundary(packet.auditRows).passed ||
    failure.directory !== expected.directory ||
    controller.sameExistingFixture !== expected.directory ||
    failure.successfulQ8Receipt !== expected.receiptPath ||
    failure.originalResultSha256 !== expected.originalResultSha256 ||
    failure.successfulQ8ReceiptSha256 !== expected.successfulReceiptSha256 ||
    failure.mainHash !== expected.mainHash ||
    controller.sourceHead !== controller.sourceHeadAfter ||
    controller.mainSha256Before !== expected.mainHash ||
    controller.mainSha256After !== expected.mainHash ||
    controller.originalResultSha256Before !== expected.originalResultSha256 ||
    controller.originalResultSha256After !== expected.originalResultSha256 ||
    controller.successfulResumeSha256Before !== expected.successfulReceiptSha256 ||
    controller.successfulResumeSha256After !== expected.successfulReceiptSha256 ||
    before.sourceIsCurrent ||
    !switched.sourceIsCurrent ||
    !state.sourceIsCurrent ||
    !equal(selected.target.ref, expected.root) ||
    exit.oldPid !== managed.oldPid ||
    managed.calls[0].pid !== exit.oldPid ||
    managed.calls[0].mainHash !== expected.mainHash ||
    managed.calls[0].committedDataDir !== expected.sourceData ||
    !equal(packet.switchCalls, (failure.stages[6].value as { calls: unknown[] }).calls) ||
    !equal(failure.closedTerminal.databaseBefore, failure.closedTerminal.databaseAfter) ||
    !equal(failure.closedTerminal.state, state.terminal) ||
    !equal(failure.stages[15]?.value, (packet.failure as { closedTerminal: unknown }).closedTerminal)
  )
    throw new Error('GOVERNANCE_CLOSED_NAVIGATION_RECEIPT_MISMATCH')
  for (const observed of [before, switched, state]) {
    if (
      !equal(observed.root, expected.root) ||
      observed.sourceData !== expected.sourceData ||
      observed.message.id !== expected.messageId ||
      observed.original.hash !== expected.originalHash ||
      observed.original.assetHash !== expected.originalHash ||
      observed.active.manifest_id !== expected.publishedManifestId ||
      !equal(observed.results, expected.expectedResults) ||
      !equal(observed.active, before.active) ||
      observed.actorId !== before.actorId ||
      !equal(observed.frozen, before.frozen) ||
      observed.revisionsHash !== before.revisionsHash ||
      observed.citationsHash !== before.citationsHash ||
      !equal(observed.message, before.message) ||
      !equal(observed.publications, before.publications)
    )
      throw new Error('GOVERNANCE_CLOSED_NAVIGATION_RETAINED_STATE_MISMATCH')
  }
  return { state, closed: failure.closedTerminal, failure }
}

export function readGovernanceClosedNavigationFailure(expected: Expected) {
  const input = process.env.JIWEI_GOVERNANCE_CLOSED_NAVIGATION_FAILURE,
    failureHash = process.env.JIWEI_GOVERNANCE_CLOSED_NAVIGATION_FAILURE_SHA256,
    controllerHash = process.env.JIWEI_GOVERNANCE_CLOSED_NAVIGATION_RUN_SHA256
  if (!input && !failureHash && !controllerHash) return null
  if (!input || !isAbsolute(input) || !hash.safeParse(failureHash).success || !hash.safeParse(controllerHash).success)
    throw new Error('GOVERNANCE_CLOSED_NAVIGATION_EXPLICIT_RECEIPTS_REQUIRED')
  const failurePath = realpathSync(input),
    offset = relative(realpathSync(process.cwd()), failurePath)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset)))
    throw new Error('GOVERNANCE_CLOSED_NAVIGATION_EXTERNAL_RECEIPTS_REQUIRED')
  const output = dirname(failurePath),
    controllerPath = join(dirname(output), 'run-receipt.json'),
    switchPath = join(output, 'vault-switch-relaunch.jsonl'),
    auditPath = join(output, 'request-boundary-audit.jsonl'),
    observationsPath = join(output, 'observations.jsonl'),
    paths = [failurePath, controllerPath, switchPath, auditPath, observationsPath],
    files = paths.map((path) => ({ path, bytes: readFileSync(path) })),
    sourceArtifacts = files.map(({ path, bytes }) => ({ path, sha256: q8ResumeHash(bytes) }))
  if (sourceArtifacts[0].sha256 !== failureHash || sourceArtifacts[1].sha256 !== controllerHash)
    throw new Error('GOVERNANCE_CLOSED_NAVIGATION_PINNED_BYTES_MISMATCH')
  const lines = (bytes: Buffer): unknown[] =>
      bytes
        .toString()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    result = validateGovernanceClosedNavigationPacket(
      {
        failure: JSON.parse(files[0].bytes.toString()),
        controller: JSON.parse(files[1].bytes.toString()),
        switchCalls: lines(files[2].bytes),
        auditRows: lines(files[3].bytes),
        observations: lines(files[4].bytes)
      },
      expected
    ),
    config = JSON.parse(readFileSync(join(expected.directory, 'jiwei-config.json'), 'utf8')) as {
      dataDir: string
      vaults: { id: string; path: string }[]
    },
    source = config.vaults.filter((vault) => vault.id === expected.root.vaultId)
  if (
    realpathSync(result.failure.output) !== output ||
    realpathSync(result.failure.directory) !== expected.directory ||
    result.failure.modelAuditFile !== auditPath ||
    result.failure.modelAuditSha256 !== sourceArtifacts[3].sha256 ||
    result.failure.ordinaryCheckpoint !== join(expected.directory, 'q6-ordinary-message-checkpoint.json') ||
    existsSync(result.failure.ordinaryCheckpoint) ||
    realpathSync(config.dataDir) !== expected.sourceData ||
    source.length !== 1 ||
    realpathSync(source[0].path) !== expected.sourceData ||
    q8ResumeHash(readFileSync(expected.receiptPath)) !== expected.successfulReceiptSha256
  )
    throw new Error('GOVERNANCE_CLOSED_NAVIGATION_CURRENT_OWNER_MISMATCH')
  return {
    state: result.state,
    closed: result.closed,
    sourceArtifacts,
    failurePath,
    failureSha256: failureHash!,
    controllerPath,
    controllerSha256: controllerHash!,
    originalFailureReclassified: false as const
  }
}
