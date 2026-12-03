import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { SourceRefSchema } from '../../src/shared/ragCore'
import { storedAssetPath } from '../../src/main/services/assetPaths'
import { q8ResumeHash, readQ8UiResumeEvidence } from './q8UiResumeEvidence'

const id = z.string().min(1),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  result = z.object({
    id,
    matrix_cell_id: id,
    execution_attempt_id: id,
    status: id,
    case_verdict: z.string().nullable(),
    effective_score: z.number().nullable(),
    result_kind: z.string().nullable()
  })
export const finalBuildCheckpointSchema = z.object({
  active: z.object({ manifest_id: id, sequence: z.number().int().positive() }),
  frozen: z.record(z.string(), hash),
  revisionsHash: hash,
  citationsHash: hash,
  message: z.object({ id, conversationId: id, status: id, hash }),
  results: z.array(result).min(16)
})
export type FinalBuildCheckpoint = z.infer<typeof finalBuildCheckpointSchema>
export type FinalBuildPublication = { publicationId: string; gateRunId: string; evalRunId: string }

export const finalBuildPreparationSchema = z.object({
  schemaVersion: z.literal('knowledge-health-finalbuild-governance-preparation-v1'),
  directory: id,
  passed: z.literal(true),
  appClosed: z.literal(true),
  jobsSettledBeforeClose: z.literal(true),
  closedCheckpointVerified: z.literal(true),
  v2EvidenceUnchanged: z.literal(true),
  closedTerminal: z.object({
    readonly: z.literal(true),
    queryOnly: z.literal(1),
    liveDatabaseHandles: z.literal(0),
    walPresent: z.literal(false),
    changesBefore: z.literal(0),
    changesAfter: z.literal(0),
    databaseBefore: z.object({ bytes: z.number().positive(), mtimeMs: z.number(), sha256: hash }),
    databaseAfter: z.object({ bytes: z.number().positive(), mtimeMs: z.number(), sha256: hash }),
    state: z.object({
      active: z.object({ manifest_id: id, sequence: z.number().int().positive() }),
      sourceManifests: z
        .array(z.object({ id, revision_id: id }))
        .min(3)
        .max(4),
      hashes: z.record(z.string(), hash),
      counts: z.object({
        eval_plans: z.literal(2),
        eval_runs: z.literal(2),
        eval_execution_attempts: z.literal(16),
        eval_scoring_attempts: z.literal(16)
      })
    })
  }),
  originalResultSha256: hash,
  originalResultUnchanged: z.literal(true),
  originalUnchanged: z.literal(true),
  historicalImmutableUnchanged: z.literal(true),
  historicalRun: z.object({ before: id, after: id, eligibilityRepaired: z.literal(false) }),
  mainSha256Before: hash,
  mainSha256After: hash,
  pipelineHash: hash,
  historicalPipelineHash: hash,
  root: SourceRefSchema,
  originalMessageId: id,
  baselineManifestId: id,
  baselineRevisionId: id,
  originalCorrectionManifestId: id,
  candidateManifestId: id,
  datasetVersionId: id,
  evalPlanId: id,
  evalPlanHash: hash,
  evalRunId: id,
  gateRunId: id,
  publicationId: id,
  verificationRunId: id,
  newResults: z
    .array(
      result.extend({
        status: z.literal('complete'),
        case_verdict: z.literal('pass'),
        effective_score: z.literal(1),
        result_kind: z.literal('normal_chain_answer')
      })
    )
    .length(8),
  newEvaluationAttempts: z.object({ executions: z.literal(8), scoring: z.literal(8) }),
  newSends: z.object({ generations: z.literal(27), judges: z.literal(8) }),
  paidProviderSends: z.literal(0),
  importCalls: z.literal(0),
  previousManifestRebuilds: z.literal(0),
  previousSuccessfulQ8ReceiptUnchanged: z.literal(true),
  evidenceKind: z.literal('new-build-new-plan-loopback-compiled-main-governance-engineering'),
  realProviderCalled: z.literal(false),
  humanAcceptance: z.literal(false),
  qualityAccepted: z.literal(false),
  checkpoint: finalBuildCheckpointSchema,
  failures: z.array(z.unknown()).length(0),
  rendererErrors: z.array(z.unknown()).length(0)
})

export function externalFinalBuildPath(path: string) {
  if (!isAbsolute(path)) throw new Error('FINALBUILD_EXPLICIT_ABSOLUTE_PATH_REQUIRED')
  const canonical = realpathSync(path),
    offset = relative(realpathSync(resolve('.')), canonical)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('FINALBUILD_EVIDENCE_MUST_BE_EXTERNAL')
  return canonical
}

/** An equivalent new-plan/new-build input, never a synthetic Q8 closure
 * receipt. The old complete artifact remains the source of historical IDs. */
export function readFinalBuildGovernancePreparation(directoryInput: string, receiptInput: string) {
  const directory = externalFinalBuildPath(directoryInput),
    receiptPath = externalFinalBuildPath(receiptInput),
    bytes = readFileSync(receiptPath),
    prepared = finalBuildPreparationSchema.parse(JSON.parse(bytes.toString())),
    originalResultPath = join(directory, 'publication-native-result.json'),
    originalBytes = readFileSync(originalResultPath),
    historical = readQ8UiResumeEvidence(directory),
    config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as {
      vaults: { id: string; path: string }[]
    },
    sourceData = realpathSync(join(directory, 'data')),
    source = config.vaults.filter((vault) => vault.id === prepared.root.vaultId),
    assetPath = realpathSync(storedAssetPath(join(sourceData, 'assets'), historical.eight.evaluation.originalHash, 'txt'))
  if (
    realpathSync(prepared.directory) !== directory ||
    prepared.originalResultSha256 !== q8ResumeHash(originalBytes) ||
    prepared.mainSha256Before !== prepared.mainSha256After ||
    prepared.mainSha256After === historical.mainSha256 ||
    prepared.pipelineHash === prepared.historicalPipelineHash ||
    prepared.evalPlanId === historical.eight.evaluation.plans[0].id ||
    prepared.evalRunId === historical.eight.evaluation.runs[0].id ||
    prepared.baselineManifestId !== historical.eight.active.manifestId ||
    prepared.baselineRevisionId !== historical.eight.active.revisionId ||
    prepared.root.vaultId !== historical.eight.evaluation.vaultId ||
    prepared.root.entityType !== 'source' ||
    prepared.originalCorrectionManifestId !== historical.published.active.manifestId ||
    [prepared.baselineManifestId, prepared.originalCorrectionManifestId].includes(prepared.candidateManifestId) ||
    prepared.checkpoint.active.manifest_id !== prepared.candidateManifestId ||
    JSON.stringify(prepared.closedTerminal.state.active) !== JSON.stringify(prepared.checkpoint.active) ||
    JSON.stringify(prepared.closedTerminal.databaseBefore) !== JSON.stringify(prepared.closedTerminal.databaseAfter) ||
    !prepared.closedTerminal.state.sourceManifests.some((manifest) => manifest.id === prepared.candidateManifestId) ||
    prepared.checkpoint.message.id !== prepared.originalMessageId ||
    source.length !== 1 ||
    realpathSync(source[0].path) !== sourceData ||
    q8ResumeHash(readFileSync(assetPath)) !== historical.eight.evaluation.originalHash ||
    prepared.newResults.some((row) => row.status !== 'complete' || row.case_verdict !== 'pass' || row.effective_score !== 1) ||
    new Set(prepared.newResults.map((row) => row.matrix_cell_id)).size !== 8 ||
    new Set(prepared.newResults.map((row) => row.execution_attempt_id)).size !== 8 ||
    new Set(prepared.newResults.map((row) => row.id)).size !== 8 ||
    [...historical.eight.evaluation.results, ...prepared.newResults].some(
      (row) => !prepared.checkpoint.results.some((item) => JSON.stringify(item) === JSON.stringify(row))
    )
  )
    throw new Error('FINALBUILD_PREPARATION_BINDING_MISMATCH')
  return {
    directory,
    receiptPath,
    successfulReceiptSha256: q8ResumeHash(bytes),
    receiptMainHash: prepared.mainSha256After,
    originalResultPath,
    originalResultSha256: prepared.originalResultSha256,
    root: prepared.root,
    historicalBackgroundRejected: [] as { hash: string; reasonCode: 'OUTSIDE_SELECTED_CHAT' }[],
    planId: prepared.evalPlanId,
    planHash: prepared.evalPlanHash,
    sourceData,
    messageId: prepared.originalMessageId,
    baselineManifestId: prepared.baselineManifestId,
    baselineRevisionId: prepared.baselineRevisionId,
    publishedManifestId: prepared.candidateManifestId,
    expectedResults: prepared.checkpoint.results,
    originalHash: historical.eight.evaluation.originalHash,
    assetPath,
    preparationCheckpoint: prepared.checkpoint as FinalBuildCheckpoint | undefined,
    preparationPublication: {
      publicationId: prepared.publicationId,
      gateRunId: prepared.gateRunId,
      evalRunId: prepared.evalRunId
    } as FinalBuildPublication | undefined
  }
}
