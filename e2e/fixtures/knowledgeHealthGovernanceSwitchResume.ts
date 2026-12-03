import { readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { z } from 'zod'
import { SourceRefSchema, type SourceRef } from '../../src/shared/ragCore'
import { q8ResumeHash } from './q8UiResumeEvidence'

const hash = z.string().regex(/^[a-f0-9]{64}$/),
  id = z.string().min(1)
const priorStateSchema = z.object({
  readonly: z.literal(true),
  changesBefore: z.literal(0),
  changesAfter: z.literal(0),
  actorId: id,
  sourceData: id,
  sourceIsCurrent: z.literal(false),
  root: SourceRefSchema,
  original: z.object({ hash, assetHash: hash }),
  active: z.object({ manifest_id: id, sequence: z.number().int().positive() }),
  frozen: z.record(z.string(), hash),
  revisionsHash: hash,
  citationsHash: hash,
  message: z.object({ id, conversationId: id, status: id, hash }),
  results: z.array(z.unknown()),
  publications: z.array(z.unknown())
})

/** Accept only the observed early vault-switch harness failure, together with
 * its separately verified orphan cleanup. This cannot resume a later rollback
 * failure, repair a plan, or reinterpret the original failed test as passed. */
export function readGovernancePriorSwitchFailure(expected: {
  directory: string
  sourceData: string
  root: SourceRef
  messageId: string
  mainHash: string
  originalResultSha256: string
  successfulReceiptSha256: string
  planId: string
  planHash: string
}) {
  const failureInput = process.env.JIWEI_GOVERNANCE_PRIOR_SWITCH_FAILURE,
    cleanupInput = process.env.JIWEI_GOVERNANCE_PRIOR_SWITCH_CLEANUP
  if (!failureInput && !cleanupInput) return null
  const external = (path: string | undefined) => {
      if (!path || !isAbsolute(path)) throw new Error('GOVERNANCE_PRIOR_SWITCH_ABSOLUTE_RECEIPTS_REQUIRED')
      const canonical = realpathSync(path),
        offset = relative(realpathSync(process.cwd()), canonical)
      if (!offset || (!offset.startsWith('..') && !isAbsolute(offset)))
        throw new Error('GOVERNANCE_PRIOR_SWITCH_EXTERNAL_RECEIPTS_REQUIRED')
      return canonical
    },
    failurePath = external(failureInput),
    cleanupPath = external(cleanupInput),
    controllerPath = join(dirname(cleanupPath), 'run-receipt.json'),
    failureBytes = readFileSync(failurePath),
    cleanupBytes = readFileSync(cleanupPath),
    controllerBytes = readFileSync(controllerPath),
    failure = z
      .object({
        directory: id,
        output: id,
        passed: z.literal(false),
        finalStatus: z.literal('FAILED'),
        appClosed: z.literal(false),
        originalResultSha256: hash,
        successfulQ8ReceiptSha256: hash,
        mainHash: hash,
        failures: z.array(z.string()).min(1),
        rendererErrors: z.array(z.unknown()).length(0),
        importCalls: z.literal(0),
        roundtripRequested: z.literal(false),
        roundtripCompleted: z.literal(false),
        stages: z.array(z.object({ phase: id, value: z.unknown() })).length(2)
      })
      .parse(JSON.parse(failureBytes.toString())),
    cleanup = z
      .object({
        pid: z.number().int().positive(),
        verifiedOwnedArguments: z.literal(true),
        liveDatabaseHandlesBefore: z.literal(0),
        signal: z.literal('SIGTERM'),
        exited: z.literal(true),
        businessDataOriginalsResultsRetained: z.literal(true)
      })
      .parse(JSON.parse(cleanupBytes.toString())),
    controller = z
      .object({ returnCode: z.literal(1), mainSha256Before: hash, mainSha256After: hash })
      .parse(JSON.parse(controllerBytes.toString())),
    pipeline = z
      .object({ checkedBeforeMain: z.literal(true), mainHash: hash, planId: id, planHash: hash })
      .parse(failure.stages.find((stage) => stage.phase === 'pre-main-readonly-frozen-pipeline-binding')?.value),
    state = priorStateSchema.parse(failure.stages.find((stage) => stage.phase === 'retained-q8-before-source-switch')?.value),
    config = JSON.parse(readFileSync(join(expected.directory, 'jiwei-config.json'), 'utf8')) as {
      dataDir: string
      vaults: { id: string; path: string }[]
    },
    source = config.vaults.filter((vault) => vault.id === expected.root.vaultId)
  if (
    realpathSync(failure.directory) !== expected.directory ||
    realpathSync(failure.output) !== dirname(failurePath) ||
    dirname(dirname(failurePath)) !== dirname(cleanupPath) ||
    failure.originalResultSha256 !== expected.originalResultSha256 ||
    failure.successfulQ8ReceiptSha256 !== expected.successfulReceiptSha256 ||
    failure.mainHash !== expected.mainHash ||
    controller.mainSha256Before !== expected.mainHash ||
    controller.mainSha256After !== expected.mainHash ||
    pipeline.mainHash !== expected.mainHash ||
    pipeline.planId !== expected.planId ||
    pipeline.planHash !== expected.planHash ||
    !failure.failures[0].includes('Target page, context or browser has been closed') ||
    JSON.stringify(state.root) !== JSON.stringify(expected.root) ||
    state.message.id !== expected.messageId ||
    realpathSync(state.sourceData) !== expected.sourceData ||
    realpathSync(config.dataDir) !== expected.sourceData ||
    source.length !== 1 ||
    realpathSync(source[0].path) !== expected.sourceData
  )
    throw new Error('GOVERNANCE_PRIOR_SWITCH_RECEIPT_OR_CURRENT_OWNER_MISMATCH')
  try {
    process.kill(cleanup.pid, 0)
    throw new Error('GOVERNANCE_PRIOR_SWITCH_RELAUNCH_PID_STILL_EXISTS')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
  return {
    failurePath,
    failureSha256: q8ResumeHash(failureBytes),
    cleanupPath,
    cleanupSha256: q8ResumeHash(cleanupBytes),
    controllerPath,
    controllerSha256: q8ResumeHash(controllerBytes),
    orphanPid: cleanup.pid,
    state,
    completedPriorAction: 'real-ui-vault-switch-config-committed-old-process-exited' as const,
    originalFailureReclassified: false as const
  }
}
