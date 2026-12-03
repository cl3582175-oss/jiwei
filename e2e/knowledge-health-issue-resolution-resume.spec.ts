import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import type { HealthResult } from '../src/shared/knowledgeHealth'
import type { IssueResolutionReceipt } from '../src/shared/knowledgeIssueResolution'
import type { inspectIssueResolutionResumeStorage, inspectPublicationStorage } from './fixtures/knowledgeHealthPublicationEvidence'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { runNativeIssueResolutionUi, ISSUE_RESOLUTION_ENGINEERING_BASIS } from './fixtures/knowledgeHealthIssueResolutionNative'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { q8ResumeHash, readQ8UiResumeEvidence, type Q8ResumeNetworkFence } from './fixtures/q8UiResumeEvidence'
import { inspectQ8ForeignTailBoundary, readQ8ForeignTailEvidence } from './fixtures/knowledgeHealthForeignTailEvidence'
import { runNativeForeignAnswer } from './fixtures/knowledgeHealthForeignAnswerNative'
import { inspectClosedFinalBuildTerminal } from './fixtures/knowledgeHealthFinalBuildTerminalEvidence'
import {
  beginClosedReadonlySourcePhase,
  captureReadonlySourceProcessTree,
  cleanupReadonlySourceSidecars,
  observeReadonlySourcePhase,
  type ReadonlySourcePhase
} from './fixtures/knowledgeHealthReadonlySidecars'
import { inspectHealthReaderCohort } from './fixtures/knowledgeHealthReaderCohort'

test.skip(
  !process.env.JIWEI_Q8_RESUME_USER_DATA,
  'Requires the explicit closed, valid retained Q8 workspace; no new evaluation or SDK sends'
)
const actual = <T>(value: HealthResult<T>): T => {
  if (!value.ok) throw new Error(value.error.code)
  return value.data
}
type Storage = ReturnType<typeof inspectIssueResolutionResumeStorage>
type PublicationState = ReturnType<typeof inspectPublicationStorage>

// Playwright requires fixture destructuring for an Electron-only scenario.
// eslint-disable-next-line no-empty-pattern
test('native Q8 resumes only retained UI comparison, resolution receipt, restart and foreign read-only acceptance with zero new sends', async ({}, info) => {
  test.setTimeout(300_000)
  expect(process.env.JIWEI_HEALTH_INCREMENTAL_A11Y).toBe('1')
  expect(process.env.JIWEI_Q8_FOREIGN_UI).toBe('1')
  const requested = process.env.JIWEI_Q8_RESUME_USER_DATA!
  if (!isAbsolute(requested)) throw new Error('Q8_RESUME_EXPLICIT_ABSOLUTE_WORKSPACE_REQUIRED')
  const directory = realpathSync(requested),
    offset = relative(realpathSync(resolve('.')), directory)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('Q8_RESUME_WORKSPACE_MUST_BE_EXTERNAL')
  const foreignTail = process.env.JIWEI_Q8_RESUME_FOREIGN_TAIL === '1' ? readQ8ForeignTailEvidence(directory) : undefined,
    baseline = foreignTail ?? readQ8UiResumeEvidence(directory),
    originalResultFile = join(directory, 'publication-native-result.json'),
    originalFile = join(directory, 'publication-original.txt'),
    original = readFileSync(originalFile, 'utf8'),
    applicationRoot = process.env.JIWEI_RAG_APP_ROOT ? realpathSync(process.env.JIWEI_RAG_APP_ROOT) : realpathSync(resolve('.')),
    applicationOutput = process.env.JIWEI_RAG_APP_OUT ? realpathSync(process.env.JIWEI_RAG_APP_OUT) : join(applicationRoot, 'out'),
    mainFile = join(applicationOutput, 'main/index.js'),
    mainSha256Before = q8ResumeHash(readFileSync(mainFile)),
    attemptsRoot = join(directory, 'q8-ui-resume-attempts')
  expect(mainSha256Before).toBe(baseline.mainSha256)
  expect(q8ResumeHash(original)).toBe(baseline.eight.evaluation.originalHash)
  mkdirSync(attemptsRoot, { recursive: true })
  const attemptDirectory = mkdtempSync(join(attemptsRoot, 'attempt-')),
    helper = join(attemptDirectory, 'publication-evidence.cjs'),
    journal = join(attemptDirectory, 'request-boundary-audit.jsonl'),
    resultFile = join(attemptDirectory, 'q8-native-ui-resume-result.json'),
    canonicalResultFile = join(directory, 'q8-native-ui-resume-result.json'),
    rendererErrors: string[] = [],
    failures: string[] = []
  writeFileSync(journal, '', { flag: 'wx', mode: 0o600 })
  console.info('JIWEI_Q8_UI_RESUME ' + JSON.stringify({ directory, attemptDirectory, resultFile, canonicalResultFile }))
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthPublicationEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  // A prior partial foreign-UI attempt may have selected the fixture's empty
  // current vault. Restore only that closed fixture's current-view BootConfig;
  // no SQLite row, issue state, receipt, evaluation, hash or model is rewritten.
  const configFile = join(directory, 'jiwei-config.json'),
    config = z
      .object({ dataDir: z.string(), vaults: z.array(z.object({ id: z.string(), name: z.string(), path: z.string() })) })
      .passthrough()
      .parse(JSON.parse(readFileSync(configFile, 'utf8'))),
    ownerVault = config.vaults.filter((vault) => vault.id === baseline.eight.evaluation.vaultId),
    originalData = realpathSync(join(directory, 'data'))
  expect(ownerVault).toHaveLength(1)
  expect(realpathSync(ownerVault[0].path)).toBe(originalData)
  const restoredOwnerView = !foreignTail && realpathSync(config.dataDir) !== originalData
  if (restoredOwnerView) {
    const current = config.vaults.filter((vault) => realpathSync(vault.path) === realpathSync(config.dataDir))
    expect(current).toHaveLength(1)
    expect(current[0].name).toBe('Native Q8 empty current vault')
    expect(basename(config.dataDir)).toMatch(/^native-q8-empty-current-/)
    expect(realpathSync(config.dataDir).startsWith(directory + '/')).toBe(true)
    writeFileSync(configFile + '.q8-resume.tmp', JSON.stringify({ ...config, dataDir: originalData }, null, 2), { flag: 'wx', mode: 0o600 })
    renameSync(configFile + '.q8-resume.tmp', configFile)
  }
  let closedBefore: Awaited<ReturnType<typeof inspectClosedFinalBuildTerminal>> | undefined,
    closedAfter: Awaited<ReturnType<typeof inspectClosedFinalBuildTerminal>> | undefined,
    readonlyPhase: ReadonlySourcePhase | undefined,
    readonlyCleanup: ReturnType<typeof cleanupReadonlySourceSidecars> | undefined
  const cohort = {
      journal: join(attemptDirectory, 'health-reader-cohort.jsonl'),
      sessionId: basename(attemptDirectory),
      mainEntry: realpathSync(mainFile),
      modulePath: foreignTail ? realpathSync(join(applicationOutput, 'main/healthReader.js')) : ''
    },
    ownedPids = new Set<number>(),
    recoveryPath = foreignTail ? process.env.JIWEI_Q8_FOREIGN_TAIL_RECOVERY : undefined,
    recoveryBytes = foreignTail && recoveryPath && isAbsolute(recoveryPath) ? readFileSync(realpathSync(recoveryPath)) : undefined,
    recovery =
      foreignTail && recoveryBytes
        ? z
            .object({
              schemaVersion: z.literal('independent-empty-sidecar-recovery-receipt-v1'),
              complete: z.literal(true),
              sqliteConnections: z.literal(0),
              databaseWrites: z.literal(0),
              checkpointOrTruncate: z.literal(false),
              originalTaintRemains: z.literal(true),
              historicalPid70187Owned: z.literal('unproven'),
              oldPhaseOrOriginalFailurePromoted: z.literal(false),
              sourceHandlesBefore: z.literal(0),
              sourceHandlesAfter: z.literal(0),
              protectedFileHashesUnchanged: z.literal(true),
              protectedFileHashesAfter: z.record(z.string(), z.string()),
              databaseMainBootConfigHashesAfter: z.object({ database: z.string(), main: z.string(), bootConfig: z.string() })
            })
            .parse(JSON.parse(recoveryBytes.toString()))
        : undefined
  if (foreignTail) {
    if (!recovery || !recoveryBytes || !recoveryPath) throw new Error('Q8_FOREIGN_TAIL_INDEPENDENT_RECOVERY_REQUIRED')
    const expectedRecoveryHash = process.env.JIWEI_Q8_FOREIGN_TAIL_RECOVERY_SHA256
    if (!expectedRecoveryHash || !/^[a-f0-9]{64}$/.test(expectedRecoveryHash)) throw new Error('Q8_FOREIGN_TAIL_RECOVERY_HASH_REQUIRED')
    expect(q8ResumeHash(recoveryBytes)).toBe(expectedRecoveryHash)
    expect(recovery.protectedFileHashesAfter['publication-native-result.json']).toBe(baseline.originalResultSha256)
    expect(recovery.databaseMainBootConfigHashesAfter.main).toBe(baseline.mainSha256)
    expect(recovery.databaseMainBootConfigHashesAfter.bootConfig).toBe(q8ResumeHash(readFileSync(configFile)))
    expect(realpathSync(config.dataDir)).not.toBe(originalData)
    expect(realpathSync(config.dataDir).startsWith(directory + '/native-q8-empty-current-')).toBe(true)
    expect(config.vaults.find((vault) => realpathSync(vault.path) === realpathSync(config.dataDir))?.id).toBe(
      foreignTail.priorForeign.currentVaultId
    )
    closedBefore = await inspectClosedFinalBuildTerminal(directory, foreignTail.root, foreignTail.resolved.original.messageId)
    expect(closedBefore.state).toEqual(foreignTail.terminal)
    expect(closedBefore.databaseBefore.sha256).toBe(recovery.databaseMainBootConfigHashesAfter.database)
    readonlyPhase = beginClosedReadonlySourcePhase({
      directory,
      mainEntry: mainFile,
      mainSha256: baseline.mainSha256,
      attemptDirectory,
      closed: closedBefore,
      readerCohort: cohort
    })
  }
  const boundaryRows = (): unknown[] =>
      readFileSync(journal, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    blocked = () =>
      boundaryRows().map((row) =>
        z
          .object({
            kind: z.enum(['generations', 'judges', 'other', 'optional-capability']),
            capability: z.string().optional(),
            reasonCode: z.string().optional(),
            senderId: z.number().nullable().optional()
          })
          .parse(row)
      ),
    newSends = () => {
      if (foreignTail) {
        const { generations, judges } = inspectQ8ForeignTailBoundary(boundaryRows()).attempts
        return { generations, judges }
      }
      return {
        generations: blocked().filter((entry) => entry.kind === 'generations').length,
        judges: blocked().filter((entry) => entry.kind === 'judges').length
      }
    }
  let app: ElectronApplication | undefined,
    page: Page,
    passed = false,
    appClosed = false,
    closeFailure: unknown,
    q8Binding: { vaultId: string; sourceId: string; messageId: string; resultsHash: string } | undefined,
    resolutionReceipt: IssueResolutionReceipt | null = null,
    outboundSends: number | null = null
  const evaluationObservation: { counts: { executions: number; scoring: number } | null } = { counts: null }
  const audit = async () => {
      const fence = await app!.evaluate(() => {
        const value = (globalThis as unknown as { __q8ResumeNetworkFence?: Q8ResumeNetworkFence }).__q8ResumeNetworkFence
        if (!value) throw new Error('Q8_RESUME_EARLY_NETWORK_FENCE_MISSING')
        return value
      })
      outboundSends = fence.outboundSends
      if (foreignTail) expect(inspectQ8ForeignTailBoundary(boundaryRows()).passed, 'Q8_FOREIGN_TAIL_UNEXPECTED_BOUNDARY_ATTEMPT').toBe(true)
      else
        expect(
          blocked()
            .filter((entry) => entry.kind === 'optional-capability')
            .every((entry) => entry.capability === 'today:briefing' && entry.reasonCode === 'Q8_UI_ONLY_OPTIONAL_BRIEFING_DISABLED')
        ).toBe(true)
      expect(fence.generations).toBe(0)
      expect(fence.judges).toBe(0)
      expect(fence.outboundSends).toBe(0)
      expect(newSends()).toEqual({ generations: 0, judges: 0 })
    },
    launch = async () => {
      expect(q8ResumeHash(readFileSync(mainFile))).toBe(baseline.mainSha256)
      appClosed = false
      app = await launchRagApp(directory, '', {
        denyExternalNetworkUntilRouted: true,
        deniedModelAuditFile: journal,
        reuseRetainedModelCache: true,
        ...(foreignTail ? { readerCohort: { journal: cohort.journal, sessionId: cohort.sessionId } } : {})
      })
      if (foreignTail) {
        const startedNs = process.hrtime.bigint().toString(),
          proof = inspectHealthReaderCohort(cohort, app.process().pid!, { startedNs, endedNs: process.hrtime.bigint().toString() })
        appendFileSync(
          join(attemptDirectory, 'observations.jsonl'),
          JSON.stringify({ phase: 'tail-pre-source-api-cohort-installed', value: proof }) + '\n',
          { mode: 0o600 }
        )
      }
      if (foreignTail) for (const pid of captureReadonlySourceProcessTree(app.process().pid!)) ownedPids.add(pid)
      if (foreignTail && readonlyPhase)
        observeReadonlySourcePhase(readonlyPhase, 'tail-after-foreign-launch-before-driver-api', app.process().pid!)
      await audit()
      page = await app.firstWindow()
      page.on('pageerror', (error) => rendererErrors.push(error.message))
      await page.waitForSelector('nav')
      await navTo(page, /积微助手/)
      return { app, page }
    },
    observe = async (phase: string, messageId?: string): Promise<PublicationState> => {
      await audit()
      const state = (await app!.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .inspectPublicationStorage(input.directory, input.sourceId, input.messageId),
        { helper, directory, sourceId: q8Binding!.sourceId, messageId }
      )) as PublicationState
      expect(state.connectionReadOnly).toBe(true)
      expect(state.changesBefore).toEqual(state.changesAfter)
      expect(state.evaluation.connectionReadOnly).toBe(true)
      expect(state.evaluation.changesBefore).toEqual(state.evaluation.changesAfter)
      expect(state.evaluation.originalHash).toBe(baseline.eight.evaluation.originalHash)
      expect(state.evaluation.plans).toEqual(baseline.eight.evaluation.plans)
      expect(state.evaluation.cells).toEqual(baseline.eight.evaluation.cells)
      expect(state.evaluation.matrixRowsHash).toBe(baseline.eight.evaluation.matrixRowsHash)
      expect(state.evaluation.runs).toEqual(baseline.eight.evaluation.runs)
      evaluationObservation.counts = { executions: state.evaluation.executions.length, scoring: state.evaluation.scoring.length }
      expect(state.evaluation.executions).toEqual(baseline.eight.evaluation.executions)
      expect(state.evaluation.scoring).toEqual(baseline.eight.evaluation.scoring)
      expect(state.evaluation.results).toEqual(baseline.eight.evaluation.results)
      expect(state.evaluation.activeHash).toBe(baseline.verified.evaluation.activeHash)
      expect(state.active).toEqual(baseline.verified.active)
      expect(state.publications).toEqual(baseline.verified.publications)
      appendFileSync(join(attemptDirectory, 'observations.jsonl'), JSON.stringify({ phase, value: state }) + '\n', { mode: 0o600 })
      return state
    }
  try {
    await launch()
    if (foreignTail) {
      const { root, resolved } = foreignTail,
        originalEvidence = actual(
          await page!.evaluate((value) => window.jiwei.knowledgeHealth.answerEvidence(value), {
            vaultId: root.vaultId,
            messageId: resolved.original.messageId
          })
        ),
        retained = (await app!.evaluate(
          (_electron, value) =>
            process
              .getBuiltinModule('node:module')
              .createRequire(value.helper)(value.helper)
              .inspectForeignAnswerStorage(value.directory, value.sourceVaultId, value.currentVaultId),
          {
            helper,
            directory,
            sourceVaultId: root.vaultId,
            currentVaultId: config.vaults.find((vault) => realpathSync(vault.path) === realpathSync(config.dataDir))!.id
          }
        )) as ReturnType<typeof import('./fixtures/knowledgeHealthPublicationEvidence').inspectForeignAnswerStorage>,
        feedback = originalEvidence.feedback.filter((value) => value.issueId === resolved.proof.issueId)
      expect(originalEvidence.messageId).toBe(resolved.original.messageId)
      expect(originalEvidence.conversationId).toBe(resolved.original.conversationId)
      expect(originalEvidence.runId).toBe(resolved.original.runId)
      expect(originalEvidence.answer).not.toBeNull()
      expect(q8ResumeHash(originalEvidence.answer!)).toBe(resolved.proof.originalAnswerHash)
      expect(feedback).toHaveLength(1)
      expect(retained.source.results).toEqual(baseline.eight.evaluation.results)
      evaluationObservation.counts = {
        executions: retained.source.rows.eval_execution_attempts.count,
        scoring: retained.source.rows.eval_scoring_attempts.count
      }
      expect(evaluationObservation.counts).toEqual({ executions: 8, scoring: 8 })
      q8Binding = {
        vaultId: root.vaultId,
        sourceId: root.entityId,
        messageId: resolved.original.messageId,
        resultsHash: baseline.resultsHash
      }
      await runNativeForeignAnswer({
        directory,
        app: app!,
        info,
        root,
        originalChat: {
          conversationId: originalEvidence.conversationId,
          message: { id: originalEvidence.messageId, content: originalEvidence.answer! }
        },
        feedback: feedback[0],
        expectedResults: baseline.eight.evaluation.results,
        engineeringBasis: ISSUE_RESOLUTION_ENGINEERING_BASIS,
        peerCounts: newSends,
        historicalPeerCounts: baseline.historicalSends,
        observationHelper: helper,
        restart: async () => {
          throw new Error('Q8_FOREIGN_TAIL_MUST_NOT_RESTART_SOURCE_WRITER')
        },
        existingForeign: {
          page: page!,
          currentVaultId: config.vaults.find((vault) => realpathSync(vault.path) === realpathSync(config.dataDir))!.id,
          currentData: config.dataDir,
          phase: readonlyPhase!,
          startupJobs: foreignTail.priorForeign.jobs
        }
      })
      for (const pid of captureReadonlySourceProcessTree(app!.process().pid!)) ownedPids.add(pid)
      resolutionReceipt = resolved.receipt
      await audit()
      passed = true
    } else {
      const stored = (await app!.evaluate(
        (_electron, value) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(value.helper)(value.helper)
            .inspectIssueResolutionResumeStorage(value.directory),
        { helper, directory }
      )) as Storage
      expect(stored.connectionReadOnly).toBe(true)
      expect(stored.changesBefore).toEqual(stored.changesAfter)
      expect(stored.feedback.status).toBe('done')
      expect(stored.verification.status).toBe('done')
      expect(stored.rawJudgments).toHaveLength(8)
      expect(new Set(stored.rawJudgments.map((row) => row.id)).size).toBe(8)
      for (const raw of stored.rawJudgments) {
        const score = baseline.eight.evaluation.scoring.find((row) => row.id === raw.id),
          execution = baseline.eight.evaluation.executions.find((row) => row.id === raw.retention.executionAttemptId)
        expect(score).toBeDefined()
        expect(execution).toBeDefined()
        expect(raw.payloadHash).toBe(score!.raw_judgment_hash)
        expect(raw.acceptedJudgeSends).toBe(1)
        expect(raw.retention).toMatchObject({
          vaultId: baseline.eight.evaluation.vaultId,
          planId: baseline.eight.evaluation.plans[0].id,
          planHash: baseline.eight.evaluation.plans[0].plan_hash,
          datasetHash: baseline.eight.evaluation.plans[0].dataset_hash,
          matrixCellId: execution!.matrix_cell_id,
          answerHash: execution!.answer_hash
        })
      }
      q8Binding = {
        vaultId: baseline.eight.evaluation.vaultId,
        sourceId: stored.sourceId,
        messageId: stored.feedback.messageId,
        resultsHash: baseline.resultsHash
      }
      const { vaultId, sourceId, messageId } = q8Binding,
        root = { vaultId, entityType: 'source' as const, entityId: sourceId },
        state = await observe('q8-ui-resume-retained-preflight', stored.verification.messageId)
      expect(state.traces).toHaveLength(1)
      expect(state.traces[0].id).toBe(baseline.verified.traces[0].id)
      expect(state.traces[0].trace_hash).toBe(baseline.verified.traces[0].trace_hash)
      expect(stored.verification.runId).toBe(state.traces[0].id)
      const originalEvidence = actual(
          await page!.evaluate((value) => window.jiwei.knowledgeHealth.answerEvidence(value), { vaultId, messageId })
        ),
        feedback = originalEvidence.feedback.filter((value) => value.feedbackId === stored.feedback.feedbackId),
        owner = actual(
          await page!.evaluate((value) => window.jiwei.knowledgeHealth.readIssueResolution(value), {
            vaultId,
            messageId,
            feedbackId: stored.feedback.feedbackId
          })
        ),
        evalRunId = baseline.eight.evaluation.runs[0].id,
        report = actual(
          await page!.evaluate((value) => window.jiwei.knowledgeHealth.evaluationDetail(value), { vaultId, evalRunId, pageSize: 100 })
        )
      expect(originalEvidence.conversationId).toBe(stored.feedback.conversationId)
      expect(originalEvidence.answer).toBe(stored.feedback.content)
      expect(originalEvidence.runId).toBe(stored.feedback.runRef)
      expect(feedback).toHaveLength(1)
      expect(feedback[0]).toMatchObject({
        issueId: stored.feedback.issueId,
        note: ISSUE_RESOLUTION_ENGINEERING_BASIS,
        state: 'available',
        persistence: 'local'
      })
      expect(owner.original?.messageId).toBe(messageId)
      expect(owner.evaluations.filter((value) => value.evalRunId === evalRunId)).toHaveLength(1)
      expect(report.runStatus).toBe('complete')
      expect(report.plan?.planHash).toBe(baseline.eight.evaluation.plans[0].plan_hash)
      expect(report.matrix?.frozenN).toBe(8)
      expect(report.metrics?.overall).toMatchObject({ frozenN: 8, validN: 8, failedN: 0, unscoredN: 0, invalidatedN: 0, officialValue: 1 })
      if (!report.plan || !report.datasetId || !owner.original) throw new Error('Q8_RESUME_ACTUAL_FROZEN_QUESTION_REQUIRED')
      const dataset = actual(
          await page!.evaluate((value) => window.jiwei.knowledgeHealth.datasetDetail(value), {
            vaultId,
            datasetId: report.datasetId,
            versionId: report.plan.datasetVersionId,
            purpose: 'edit' as const,
            pageSize: 100
          })
        ),
        originalCases = dataset.cases.items.filter((value) => value.value?.question === owner.original!.question)
      expect(originalCases).toHaveLength(1)
      const caseId = originalCases[0].caseId,
        selection = {
          vaultId,
          messageId,
          feedbackId: feedback[0].feedbackId,
          evalRunId,
          caseId,
          verificationRunId: stored.verification.runId
        },
        ready = actual(await page!.evaluate((value) => window.jiwei.knowledgeHealth.readIssueResolution(value), selection)),
        proof = ready.state === 'resolved' ? ready.receipt?.proof : ready.proof,
        candidateConfigurations = new Set(
          report.plan.configurations.filter((value) => value.role === 'candidate').map((value) => value.id)
        ),
        caseResultIds = report.cells.items
          .filter((value) => value.cell.caseId === caseId && candidateConfigurations.has(value.cell.configurationId))
          .map((value) => value.outcome?.resultId)
          .sort(),
        publication = state.publications.filter(
          (value) => value.eval_run_id === evalRunId && value.to_manifest_id === state.active.manifestId
        )
      expect(['ready', 'resolved'], JSON.stringify(ready.reasonCodes)).toContain(ready.state)
      if (!proof) throw new Error('Q8_RESUME_FULL_CURRENT_PROOF_REQUIRED')
      expect(candidateConfigurations.size).toBe(1)
      expect(report.plan.repetitions).toBe(2)
      expect(caseResultIds).toHaveLength(2)
      expect(proof.resultIds).toEqual(caseResultIds)
      expect(publication).toHaveLength(1)
      expect(proof).toMatchObject({
        evalPlanId: report.evalPlanId,
        datasetVersionId: report.plan.datasetVersionId,
        verificationMessageId: stored.verification.messageId,
        publicationId: publication[0].id,
        originalRunId: stored.feedback.runRef
      })
      const resolved = await runNativeIssueResolutionUi({
        directory,
        app: app!,
        page: page!,
        info,
        root,
        original,
        originalHash: baseline.eight.evaluation.originalHash,
        originalChat: { conversationId: originalEvidence.conversationId, message: { id: messageId, content: originalEvidence.answer! } },
        feedback: feedback[0],
        selection,
        expectedProof: proof,
        verificationAnswer: stored.verification.content,
        expectedResults: baseline.eight.evaluation.results,
        historicalPeerCounts: baseline.historicalSends,
        peerCounts: newSends,
        observationHelper: helper,
        observe,
        restart: async (beforeLaunch) => {
          await audit()
          await closeHealthApplication(app!)
          appClosed = true
          app = undefined
          await beforeLaunch?.()
          return launch()
        }
      })
      resolutionReceipt = resolved.receipt
      await audit()
      expect(rendererErrors).toEqual([])
      passed = true
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : 'Q8_UI_RESUME_FAILED')
    throw error
  } finally {
    try {
      if (app) {
        try {
          await audit()
        } catch (error) {
          failures.push(error instanceof Error ? error.message : 'Q8_UI_RESUME_NETWORK_AUDIT_FAILED')
        }
        if (foreignTail && readonlyPhase) {
          try {
            for (const pid of captureReadonlySourceProcessTree(app.process().pid!)) ownedPids.add(pid)
            observeReadonlySourcePhase(readonlyPhase, 'tail-finally-before-app-close', app.process().pid!)
          } catch (error) {
            failures.push(error instanceof Error ? error.message : 'Q8_FOREIGN_TAIL_CLOSE_OBSERVATION_FAILED')
            passed = false
          }
        }
        await closeHealthApplication(app, !passed)
        appClosed = true
      }
    } catch (error) {
      closeFailure = error
      failures.push('Q8_UI_RESUME_APP_CLOSE_FAILED')
    }
    if (foreignTail) {
      try {
        expect(Boolean(readonlyPhase && closedBefore), 'Q8_FOREIGN_TAIL_CLOSED_BASELINE_REQUIRED').toBe(true)
        readonlyCleanup = cleanupReadonlySourceSidecars(readonlyPhase!, { allAppsClosed: appClosed, additionalOwnedPids: [...ownedPids] })
        closedAfter = await inspectClosedFinalBuildTerminal(directory, foreignTail.root, foreignTail.resolved.original.messageId)
        expect(closedAfter.state).toEqual(closedBefore!.state)
        expect(closedAfter.databaseAfter).toEqual(closedBefore!.databaseBefore)
        for (const artifact of foreignTail.sourceArtifacts) expect(q8ResumeHash(readFileSync(artifact.path))).toBe(artifact.sha256)
        expect(q8ResumeHash(readFileSync(recoveryPath!))).toBe(q8ResumeHash(recoveryBytes!))
      } catch (error) {
        failures.push(error instanceof Error ? error.message : 'Q8_FOREIGN_TAIL_STRICT_CLOSED_FAILED')
        passed = false
      }
    }
    const finalSends = newSends(),
      foreignTailBoundary = foreignTail ? inspectQ8ForeignTailBoundary(boundaryRows()) : null,
      optionalCapabilityRejections =
        foreignTailBoundary?.optionalCapabilityRejections ?? blocked().filter((entry) => entry.kind === 'optional-capability'),
      newEvaluationAttempts = evaluationObservation.counts
        ? {
            executions: evaluationObservation.counts.executions - baseline.eight.evaluation.executions.length,
            scoring: evaluationObservation.counts.scoring - baseline.eight.evaluation.scoring.length
          }
        : null,
      mainSha256After = q8ResumeHash(readFileSync(mainFile)),
      originalResultUnchanged = q8ResumeHash(readFileSync(originalResultFile)) === baseline.originalResultSha256,
      originalUnchanged = q8ResumeHash(readFileSync(originalFile)) === baseline.eight.evaluation.originalHash
    if (foreignTailBoundary && !foreignTailBoundary.passed) failures.push('Q8_FOREIGN_TAIL_UNEXPECTED_BOUNDARY_ATTEMPT')
    const result = {
        directory,
        attemptDirectory,
        originalResultSha256: baseline.originalResultSha256,
        q8Binding,
        passed:
          passed &&
          appClosed &&
          !closeFailure &&
          !failures.length &&
          !rendererErrors.length &&
          !finalSends.generations &&
          !finalSends.judges &&
          outboundSends === 0 &&
          newEvaluationAttempts?.executions === 0 &&
          newEvaluationAttempts.scoring === 0 &&
          mainSha256After === baseline.mainSha256 &&
          originalResultUnchanged &&
          originalUnchanged &&
          (!foreignTail || Boolean(closedAfter && readonlyCleanup && foreignTailBoundary?.passed)),
        appClosed,
        historicalSends: baseline.historicalSends,
        newSends: finalSends,
        newSendsSemantics: foreignTail
          ? 'classified-model-attempts; unclassified boundary attempts are recorded separately and disallowed'
          : 'model-attempts-including-denied-attempts',
        newModelAttempts: foreignTailBoundary?.attempts ?? finalSends,
        foreignTailBoundary,
        outboundSends,
        newEvaluationAttempts,
        optionalCapabilityInvocationsRejected: optionalCapabilityRejections.length,
        optionalCapabilityRejections,
        mainSha256Before,
        mainSha256After,
        originalResultUnchanged,
        originalUnchanged,
        restoredOwnerView,
        resolutionReceipt,
        resumeKind: foreignTail ? 'same-fixture-completed-q8-foreign-tail-only' : 'retained-ui-comparison-and-closure',
        reusedCompletedEvidence: foreignTail
          ? {
              sourceArtifacts: foreignTail.sourceArtifacts,
              attachments: foreignTail.reusedAttachments,
              resolutionReceiptId: foreignTail.resolved.receipt.receiptId,
              repeatedReadyResolvedGeometry: false,
              newMessages: 0
            }
          : null,
        closedBefore,
        closedTerminal: closedAfter,
        readonlyCleanup,
        independentRecovery: foreignTail
          ? { path: recoveryPath, sha256: q8ResumeHash(recoveryBytes!), oldPhasePromoted: false, historicalPid70187Owned: 'unproven' }
          : null,
        failures,
        rendererErrors,
        originalFullScenarioPassed: false,
        realProviderCalled: false,
        humanQualityAccepted: false,
        humanQ3Reviewed: '0/28'
      },
      bytes = JSON.stringify(result, null, 2)
    writeFileSync(resultFile, bytes, { flag: 'wx', mode: 0o600 })
    if (result.passed && !existsSync(canonicalResultFile)) writeFileSync(canonicalResultFile, bytes, { flag: 'wx', mode: 0o600 })
    await info.attach('native-q8-ui-resume-result', { body: bytes, contentType: 'application/json' })
    expect(result.passed, JSON.stringify({ failures, rendererErrors, newSends: finalSends })).toBe(true)
  }
  expect(closeFailure).toBeUndefined()
})
