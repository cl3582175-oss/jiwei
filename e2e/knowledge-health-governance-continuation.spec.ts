import {
  installKnowledgeHealthLoopbackRoute,
  readKnowledgeHealthNetworkMeter as networkMeter,
  type NetworkMeter
} from './fixtures/knowledgeHealthNativeNetworkMeter'
import { inspectClosedFinalBuildTerminal } from './fixtures/knowledgeHealthFinalBuildTerminalEvidence'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { HealthResult, PublicationPreview } from '../src/shared/knowledgeHealth'
import type { GovernanceTarget, HistoryEntry, LineagePage } from '../src/shared/knowledgeGovernance'
import type { inspectPublicationStorage } from './fixtures/knowledgeHealthPublicationEvidence'
import type { inspectGovernanceContinuation } from './fixtures/knowledgeHealthGovernanceContinuationEvidence'
import type { inspectGovernanceOrdinaryChat } from './fixtures/knowledgeHealthGovernanceContinuationEvidence'
import {
  assertGovernanceOrdinaryEdition,
  observeOrAskGovernanceOrdinary,
  startGovernanceOrdinaryPeer,
  type OrdinaryPhase,
  type OrdinaryTarget
} from './fixtures/knowledgeHealthGovernanceOrdinaryChat'
import { NATIVE_Q8_ORIGINAL, NATIVE_Q8_QUESTION } from './fixtures/knowledgeHealthIssueResolutionFrozenInput'
import { EVIDENCE_PROVIDERS } from './fixtures/ragTransport'
import { terminalAnswer, type PendingAnswer } from './fixtures/ragChat'
import { navTo } from './fixtures/nav'
import {
  governanceBarrier,
  launchGovernanceContinuationApp,
  writeGovernanceBarrierBootstrap
} from './fixtures/knowledgeHealthGovernanceContinuationSchedule'
import { storedAssetPath } from '../src/main/services/assetPaths'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { openHealthTab } from './fixtures/knowledgeHealthZeroProvider'
import { readGovernancePriorSwitchFailure } from './fixtures/knowledgeHealthGovernanceSwitchResume'
import { readGovernanceClosedNavigationFailure } from './fixtures/knowledgeHealthGovernanceClosedNavigationResume'
import type { Q8ResumeNetworkFence } from './fixtures/q8UiResumeEvidence'
import {
  readFinalBuildGovernancePreparation,
  type FinalBuildCheckpoint,
  type FinalBuildPublication
} from './fixtures/knowledgeHealthFinalBuildPreparation'

test.skip(
  process.env.JIWEI_GOVERNANCE_NATIVE_CONTINUATION !== '1',
  'Explicit successful owned Q8 continuation only; no import or evaluation'
)

type PublicationState = ReturnType<typeof inspectPublicationStorage>
type Observation = ReturnType<typeof inspectGovernanceContinuation>
type Q8Receipt = {
  directory: string
  passed: boolean
  appClosed: boolean
  mainHash?: string
  issueResolutionJudges: number
  evidenceKind: string
  observations: Record<string, PublicationState>
  wires: { hash: string; toolResults: number; members: { hash: string; actualHash: string }[] }[]
  failures: string[]
  rendererErrors: string[]
  backgroundDenied: unknown[]
  realProviderCalled: boolean
}
type ResumeReceipt = {
  directory: string
  passed: boolean
  appClosed: boolean
  originalResultSha256: string
  q8Binding: { vaultId: string; sourceId: string; messageId: string; resultsHash: string }
  newSends: { generations: number; judges: number }
  historicalSends: { generations: number; judges: number }
  mainSha256Before: string
  mainSha256After: string
  originalResultUnchanged: boolean
  originalUnchanged: boolean
  failures: string[]
  rendererErrors: string[]
}
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const actual = <T>(result: HealthResult<T>): T => {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}
function external(path: string) {
  const canonical = realpathSync(path),
    offset = relative(realpathSync(resolve('.')), canonical)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('GOVERNANCE_EVIDENCE_MUST_BE_EXTERNAL')
  return canonical
}
function inputReceipt() {
  if (!process.env.JIWEI_GOVERNANCE_Q8_USER_DATA) throw new Error('GOVERNANCE_EXISTING_Q8_USER_DATA_REQUIRED')
  if (process.env.JIWEI_GOVERNANCE_FINALBUILD_PREPARATION)
    return readFinalBuildGovernancePreparation(
      process.env.JIWEI_GOVERNANCE_Q8_USER_DATA,
      process.env.JIWEI_GOVERNANCE_FINALBUILD_PREPARATION
    )
  if (
    !isAbsolute(process.env.JIWEI_GOVERNANCE_Q8_USER_DATA) ||
    (process.env.JIWEI_GOVERNANCE_Q8_RECEIPT && !isAbsolute(process.env.JIWEI_GOVERNANCE_Q8_RECEIPT))
  )
    throw new Error('GOVERNANCE_ABSOLUTE_Q8_PATHS_REQUIRED')
  const directory = external(resolve(process.env.JIWEI_GOVERNANCE_Q8_USER_DATA)),
    originalResultPath = join(directory, 'publication-native-result.json'),
    originalBytes = readFileSync(originalResultPath),
    original = JSON.parse(originalBytes.toString()) as Q8Receipt,
    historicalBackgroundRejected = z
      .array(z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/), reasonCode: z.literal('OUTSIDE_SELECTED_CHAT') }))
      .parse(original.backgroundDenied),
    receiptPath = process.env.JIWEI_GOVERNANCE_Q8_RECEIPT ? external(resolve(process.env.JIWEI_GOVERNANCE_Q8_RECEIPT)) : originalResultPath,
    successBytes = readFileSync(receiptPath),
    success = JSON.parse(successBytes.toString()) as Q8Receipt | ResumeReceipt,
    measured = original.observations?.['native-q8-eight-sdk-cells'],
    initial = original.observations?.['original-ready'],
    published = original.observations?.['native-q8-published'],
    built = original.observations?.['real-correction-candidate'],
    root = built?.evaluation.candidates.find((value) => value.candidate?.builtRoot?.entityType === 'source')?.candidate.builtRoot
  if (
    realpathSync(original.directory) !== directory ||
    realpathSync(success.directory) !== directory ||
    original.appClosed !== true ||
    success.passed !== true ||
    success.appClosed !== true ||
    success.failures?.length !== 0 ||
    success.rendererErrors?.length !== 0 ||
    original.issueResolutionJudges !== 8 ||
    original.realProviderCalled !== false ||
    original.rendererErrors?.length !== 0 ||
    original.wires?.length !== 30 ||
    original.wires.some(
      (wire, index) =>
        !/^[a-f0-9]{64}$/.test(wire.hash) ||
        wire.toolResults !== index % 3 ||
        wire.members.some((member) => !/^[a-f0-9]{64}$/.test(member.hash) || member.hash !== member.actualHash)
    ) ||
    original.evidenceKind !== 'controlled-loopback-compiled-main-issue-resolution-engineering' ||
    !root ||
    root.entityType !== 'source' ||
    !measured ||
    !initial ||
    !published ||
    measured.evaluation.plans.length !== 1 ||
    measured.evaluation.runs.length !== 1 ||
    measured.evaluation.runs[0].status !== 'complete' ||
    measured.evaluation.runs[0].eval_plan_id !== measured.evaluation.plans[0].id ||
    measured.evaluation.runs[0].judge_reserved_calls !== 8 ||
    measured.evaluation.executions.length !== 8 ||
    measured.evaluation.scoring.length !== 8 ||
    measured.evaluation.cells.length !== 8 ||
    hash(JSON.stringify(measured.evaluation.cells)) !== measured.evaluation.matrixRowsHash ||
    measured.evaluation.executions.some(
      (execution) => execution.status !== 'complete' || execution.run_id !== measured.evaluation.runs[0].id
    ) ||
    measured.evaluation.scoring.some(
      (score) =>
        score.status !== 'complete' ||
        score.judge_reserved_calls !== 1 ||
        !measured.evaluation.executions.some((execution) => execution.id === score.execution_attempt_id)
    ) ||
    measured.evaluation.results.length !== 8 ||
    new Set(measured.evaluation.results.map((result) => result.matrix_cell_id)).size !== 8 ||
    measured.evaluation.results.some(
      (result) =>
        result.status !== 'complete' ||
        result.case_verdict !== 'pass' ||
        result.effective_score !== 1 ||
        result.result_kind !== 'normal_chain_answer' ||
        !measured.evaluation.executions.some(
          (execution) => execution.id === result.execution_attempt_id && execution.matrix_cell_id === result.matrix_cell_id
        )
    ) ||
    JSON.stringify(measured.evaluation.results) !== JSON.stringify(published.evaluation.results)
  )
    throw new Error('GOVERNANCE_SUCCESSFUL_COMPLETE_Q8_REQUIRED')
  let messageId: string
  if (receiptPath !== realpathSync(originalResultPath)) {
    const resumed = success as ResumeReceipt
    if (
      resumed.originalResultSha256 !== hash(originalBytes) ||
      resumed.q8Binding?.vaultId !== root.vaultId ||
      resumed.q8Binding.sourceId !== root.entityId ||
      resumed.q8Binding.resultsHash !== hash(JSON.stringify(measured.evaluation.results)) ||
      !resumed.q8Binding.messageId ||
      resumed.newSends?.generations !== 0 ||
      resumed.newSends.judges !== 0 ||
      resumed.historicalSends?.generations !== 30 ||
      resumed.historicalSends.judges !== 8 ||
      !/^[a-f0-9]{64}$/.test(resumed.mainSha256Before) ||
      resumed.mainSha256Before !== resumed.mainSha256After ||
      resumed.originalResultUnchanged !== true ||
      resumed.originalUnchanged !== true
    )
      throw new Error('GOVERNANCE_SUCCESSFUL_RESUME_BINDING_REQUIRED')
    messageId = resumed.q8Binding.messageId
  } else {
    const trace = original.observations['native-q8-restarted-resolved']?.traces[0]?.payload
    if (!trace || trace.retention.schemaVersion !== 'knowledge-trace-retention-v1') throw new Error('GOVERNANCE_CLOSED_Q8_MESSAGE_REQUIRED')
    messageId = trace.retention.messageId
  }
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as {
      dataDir: string
      vaults: { id: string; name: string; path: string }[]
    },
    source = config.vaults.filter((vault) => vault.id === root.vaultId),
    sourceData = realpathSync(join(directory, 'data'))
  if (source.length !== 1 || realpathSync(source[0].path) !== sourceData || !realpathSync(config.dataDir).startsWith(directory + sep))
    throw new Error('GOVERNANCE_REGISTERED_OWNED_Q8_REQUIRED')
  const assetPath = realpathSync(storedAssetPath(join(sourceData, 'assets'), initial.evaluation.originalHash, 'txt'))
  if (hash(readFileSync(assetPath)) !== initial.evaluation.originalHash) throw new Error('GOVERNANCE_Q8_ORIGINAL_ASSET_CHANGED')
  return {
    directory,
    receiptPath,
    successfulReceiptSha256: hash(successBytes),
    receiptMainHash: receiptPath !== realpathSync(originalResultPath) ? (success as ResumeReceipt).mainSha256After : original.mainHash,
    originalResultPath,
    originalResultSha256: hash(originalBytes),
    root,
    historicalBackgroundRejected,
    planId: measured.evaluation.plans[0].id,
    planHash: measured.evaluation.plans[0].plan_hash,
    sourceData,
    messageId,
    baselineManifestId: initial.active.manifestId,
    baselineRevisionId: initial.active.revisionId,
    publishedManifestId: published.active.manifestId,
    expectedResults: measured.evaluation.results,
    originalHash: initial.evaluation.originalHash,
    assetPath,
    preparationCheckpoint: undefined as FinalBuildCheckpoint | undefined,
    preparationPublication: undefined as FinalBuildPublication | undefined
  }
}

// Playwright requires destructured fixtures even for this existing Electron userData.
// eslint-disable-next-line no-empty-pattern
test('native Q6 continues a completed Q8 through real governance, conflict-safe rollback, idempotency and restart', async ({}, info) => {
  test.setTimeout(240_000)
  const input = inputReceipt(),
    { directory, root, messageId } = input,
    roundtripRequested = process.env.JIWEI_GOVERNANCE_CORRECTION_ROUNDTRIP === '1',
    output = mkdtempSync(
      join(
        process.env.JIWEI_GOVERNANCE_NATIVE_OUTPUT ? external(resolve(process.env.JIWEI_GOVERNANCE_NATIVE_OUTPUT)) : directory,
        'governance-continuation-'
      )
    ),
    helper = join(output, 'governance-readonly-evidence.cjs'),
    bootstrap = join(output, 'governance-terminal-barrier.cjs'),
    modelAuditFile = join(output, 'request-boundary-audit.jsonl'),
    appRoot = process.env.JIWEI_RAG_APP_ROOT ? realpathSync(resolve(process.env.JIWEI_RAG_APP_ROOT)) : realpathSync(resolve('.')),
    appOutput = process.env.JIWEI_RAG_APP_OUT ? realpathSync(resolve(process.env.JIWEI_RAG_APP_OUT)) : join(appRoot, 'out'),
    mainEntry = join(appOutput, 'main/index.js'),
    mainHash = hash(readFileSync(mainEntry)),
    priorSwitch = readGovernancePriorSwitchFailure({ ...input, mainHash }),
    priorNavigation = readGovernanceClosedNavigationFailure({ ...input, mainHash, roundtripRequested }),
    stages: unknown[] = [],
    rendererErrors: string[] = [],
    failures: string[] = [],
    meters: NetworkMeter[] = [],
    preset = EVIDENCE_PROVIDERS.find((provider) => provider.protocol === 'openai')!,
    ordinaryMessages: Partial<Record<OrdinaryPhase, PendingAnswer & OrdinaryTarget & { answerHash?: string; traceId?: string }>> = {},
    ordinaryCheckpoint = join(directory, 'q6-ordinary-message-checkpoint.json'),
    peerRequestDirectory = join(output, 'ordinary-loopback-requests'),
    frozenTemplateBytes = readFileSync(join(directory, 'q8-independent-template.json')),
    frozenTemplate = JSON.parse(frozenTemplateBytes.toString()) as {
      original: string
      originalHash: string
      questions: string[]
      model: string
    },
    frozenQ8Receipt = JSON.parse(readFileSync(input.originalResultPath, 'utf8')) as {
      independentTemplate?: { path: string; sha256: string; mainSha256: string }
      actualPublicRequests?: { phase: string; path: string; sha256: string; templateSha256: string }[]
    },
    frozenTemplateReceipt = frozenQ8Receipt.independentTemplate,
    frozenRequests = frozenQ8Receipt.actualPublicRequests
  if (
    !frozenTemplateReceipt ||
    realpathSync(frozenTemplateReceipt.path) !== realpathSync(join(directory, 'q8-independent-template.json')) ||
    frozenTemplateReceipt.sha256 !== hash(frozenTemplateBytes) ||
    frozenTemplateReceipt.mainSha256 !== mainHash ||
    frozenTemplate.original !== NATIVE_Q8_ORIGINAL ||
    frozenTemplate.originalHash !== input.originalHash ||
    frozenTemplate.questions[0] !== NATIVE_Q8_QUESTION ||
    frozenTemplate.model !== preset.model
  )
    throw new Error('Q6_ORDINARY_SAME_BUILD_FROZEN_INPUT_REQUIRED')
  if (
    !frozenRequests ||
    !['save-dataset', 'confirm-dataset', 'freeze-dataset', 'configure-definition', 'create-study', 'save-policy'].every((phase) =>
      frozenRequests.some((request) => request.phase === phase)
    )
  )
    throw new Error('Q6_ORDINARY_FROZEN_PUBLIC_REQUESTS_REQUIRED')
  const assertFrozenRequests = () => {
    expect(hash(readFileSync(frozenTemplateReceipt.path))).toBe(frozenTemplateReceipt.sha256)
    for (const request of frozenRequests) {
      if (
        !realpathSync(request.path).startsWith(realpathSync(directory) + sep) ||
        request.templateSha256 !== frozenTemplateReceipt.sha256 ||
        hash(readFileSync(request.path)) !== request.sha256
      )
        throw new Error('Q6_ORDINARY_FROZEN_PUBLIC_REQUEST_CHANGED')
    }
  }
  assertFrozenRequests()
  // A second scenario run cannot recreate any already issued ordinary turn.
  // The retained checkpoint is the identity for terminalAnswer observation.
  if (existsSync(ordinaryCheckpoint)) throw new Error('Q6_ORDINARY_EXISTING_MESSAGE_OBSERVE_ONLY:' + ordinaryCheckpoint)
  mkdirSync(peerRequestDirectory)
  console.info('JIWEI_GOVERNANCE_CONTINUATION ' + JSON.stringify({ directory, output, originalResultSha256: input.originalResultSha256 }))
  writeFileSync(modelAuditFile, '', { flag: 'wx', mode: 0o600 })
  if (priorSwitch && priorNavigation) throw new Error('GOVERNANCE_DISTINCT_SWITCH_AND_NAVIGATION_RESUMES_CANNOT_BE_MIXED')
  if (input.preparationCheckpoint && (priorSwitch || priorNavigation))
    throw new Error('GOVERNANCE_FINALBUILD_AND_OLD_SWITCH_RESUME_CANNOT_BE_MIXED')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthGovernanceContinuationEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  if (input.receiptMainHash && mainHash !== input.receiptMainHash) throw new Error('GOVERNANCE_RESUME_MAIN_MISMATCH')
  writeGovernanceBarrierBootstrap(bootstrap, {
    directory,
    helper,
    assetPath: input.assetPath,
    originalHash: input.originalHash,
    mainEntry,
    mainHash,
    planId: input.planId,
    planHash: input.planHash
  })
  let app: ElectronApplication | undefined,
    page!: Page,
    conflictJobId: string | undefined,
    passed = false,
    appClosed = false,
    targetWorkerExited = false,
    roundtripCompleted = false,
    baseline: Observation | undefined,
    latestObservation: Observation | undefined,
    closedTerminal: Awaited<ReturnType<typeof inspectClosedFinalBuildTerminal>> | undefined,
    stalePreview: PublicationPreview | undefined,
    targetPid: number | undefined,
    ordinaryPeer: Awaited<ReturnType<typeof startGovernanceOrdinaryPeer>> | undefined,
    peerClosed = false
  const record = (phase: string, value: unknown) => {
      stages.push({ phase, value })
      appendFileSync(join(output, 'observations.jsonl'), JSON.stringify({ phase, value }) + '\n', { mode: 0o600 })
    },
    observe = async (phase: string) => {
      const fence = await app!.evaluate(
        () => (globalThis as unknown as { __q8ResumeNetworkFence: Q8ResumeNetworkFence }).__q8ResumeNetworkFence
      )
      record('actual-model-network-fence', fence)
      expect(fence.generations).toBe(0)
      expect(fence.judges).toBe(0)
      expect(fence.outboundSends).toBe(0)
      const state = (await app!.evaluate(
        (_electron, value) =>
          process
            .getBuiltinModule('module')
            .createRequire(value.helper)(value.helper)
            .inspectGovernanceContinuation(value.directory, value.root, value.messageId, value.jobId),
        { helper, directory, root, messageId, jobId: conflictJobId }
      )) as Observation
      latestObservation = state
      record(phase, state)
      expect(state).toMatchObject({ readonly: true, changesBefore: 0, changesAfter: 0 })
      expect(state.original.hash).toBe(input.originalHash)
      expect(state.original.assetHash).toBe(input.originalHash)
      if (baseline) {
        expect(state.frozen).toEqual(baseline.frozen)
        expect(state.revisionsHash).toBe(baseline.revisionsHash)
        expect(state.message).toEqual(baseline.message)
        expect(state.citationsHash).toBe(baseline.citationsHash)
      }
      return state
    },
    launch = async () => {
      if (!ordinaryPeer) throw new Error('Q6_ORDINARY_PEER_REQUIRED_BEFORE_MAIN')
      const route = { original: preset.endpoint, endpoint: ordinaryPeer.endpoint }
      app = await launchGovernanceContinuationApp(directory, bootstrap, modelAuditFile, route)
      await installKnowledgeHealthLoopbackRoute(app, { ...route, auditFile: modelAuditFile })
      page = await app.firstWindow()
      page.on('pageerror', (error) => rendererErrors.push(error.message))
      await page.waitForSelector('nav')
      const barrier = await governanceBarrier(app, 'read')
      expect(barrier).toMatchObject({
        installedBeforeMain: true,
        heldCallbacks: 0,
        restored: false,
        error: null,
        pipeline: {
          readonly: true,
          changesBefore: 0,
          changesAfter: 0,
          checkedBeforeMain: true,
          mainHash,
          planId: input.planId,
          planHash: input.planHash
        }
      })
      record('pre-main-readonly-frozen-pipeline-binding', barrier.pipeline)
    },
    ordinaryChat = async (phase: OrdinaryPhase, target: OrdinaryTarget) => {
      assertFrozenRequests()
      expect(hash(readFileSync(mainEntry))).toBe(mainHash)
      const selected = await page.evaluate(async () => {
        const settings = await window.jiwei.settings.get(),
          providers = await window.jiwei.providers.list()
        return { target: settings.ai.chat, provider: providers.find((provider) => provider.id === settings.ai.chat.providerId) }
      })
      if (!selected.target.providerId || selected.target.model !== preset.model || selected.provider?.baseUrl !== preset.endpoint)
        throw new Error('Q6_ORDINARY_FROZEN_PROVIDER_REQUIRED')
      const pending = ordinaryMessages[phase]
      if (!pending) ordinaryPeer!.protocol.arm(phase, target)
      await page.keyboard.press('Escape')
      await navTo(page, /积微助手/)
      const request = { providerId: selected.target.providerId, model: preset.model, text: NATIVE_Q8_QUESTION, sourceId: root.entityId },
        save = () => {
          writeFileSync(
            ordinaryCheckpoint + '.tmp',
            JSON.stringify(
              {
                mainHash,
                originalResultSha256: input.originalResultSha256,
                questionHash: hash(NATIVE_Q8_QUESTION),
                frozenTemplateSha256: frozenTemplateReceipt.sha256,
                root,
                messages: ordinaryMessages,
                physicalPeer: ordinaryPeer!.protocol.read()
              },
              null,
              2
            ),
            { mode: 0o600 }
          )
          renameSync(ordinaryCheckpoint + '.tmp', ordinaryCheckpoint)
        },
        onSent = (identity: PendingAnswer) => {
          if (ordinaryMessages[phase]) throw new Error('Q6_ORDINARY_MESSAGE_ALREADY_SENT')
          ordinaryMessages[phase] = { ...identity, ...target }
          save()
          record('ordinary-' + phase + '-message-created-before-observation', ordinaryMessages[phase])
        }
      let answer: Awaited<ReturnType<typeof observeOrAskGovernanceOrdinary>>
      try {
        answer = await observeOrAskGovernanceOrdinary(page, request, pending, onSent)
      } catch (error) {
        const created = ordinaryMessages[phase]
        if (!created) throw error
        record('ordinary-' + phase + '-continue-existing-message-only', {
          ...created,
          reason: error instanceof Error ? error.message : 'OBSERVATION_FAILED'
        })
        answer = await observeOrAskGovernanceOrdinary(page, request, created, onSent)
      }
      expect(answer.message.status).toBe('done')
      expect(answer.message.content).toContain('Pressure is 12 kPa.')
      expect(answer.message.content).toContain('Calibration does not waive approval.')
      expect(answer.message.steps?.some((step) => step.tool === 'knowledge_search' && step.status === 'done')).toBe(true)
      expect(answer.message.steps?.some((step) => step.tool === 'source_read' && step.status === 'done')).toBe(true)
      const observed = (await app!.evaluate(
        (_electron, value) =>
          process
            .getBuiltinModule('module')
            .createRequire(value.helper)(value.helper)
            .inspectGovernanceOrdinaryChat(value.directory, value.root, value.messageId),
        { helper, directory, root, messageId: answer.message.id }
      )) as ReturnType<typeof inspectGovernanceOrdinaryChat>
      expect(observed).toMatchObject({ readonly: true, changesBefore: 0, changesAfter: 0 })
      expect(observed.state.connectionReadOnly).toBe(true)
      expect(observed.state.changesBefore).toEqual(observed.state.changesAfter)
      assertGovernanceOrdinaryEdition(observed.edition, target, root, input.originalHash)
      expect(observed.state.traces).toHaveLength(1)
      const trace = observed.state.traces[0]
      expect(trace).toMatchObject({ manifest_id: target.manifestId, availability: 'available' })
      expect(trace.payload?.retention).toMatchObject({
        manifestId: target.manifestId,
        messageId: answer.message.id,
        conversationId: answer.conversationId
      })
      expect(trace.payload?.bindings).toContainEqual(
        expect.objectContaining({ rootRef: root, kind: 'durable_manifest', manifestId: target.manifestId, revisionId: target.revisionId })
      )
      expect(trace.payload?.lexicalBinding).toEqual(observed.state.active.lexicalBinding)
      expect(trace.payload?.vectorBinding).toEqual(observed.state.active.vectorBinding)
      expect(trace.payload?.attempts).toHaveLength(3)
      expect(
        trace.payload!.attempts.every(
          (attempt) => attempt.manifestId === target.manifestId && attempt.sendStatus === 'accepted' && attempt.matchState === 'verified'
        )
      ).toBe(true)
      expect(trace.payload!.attempts.at(-1)!.evidence.length).toBeGreaterThan(0)
      expect(trace.payload!.attempts.flatMap((attempt) => attempt.evidence).every((member) => member.versionId === target.revisionId)).toBe(
        true
      )
      const included = trace.payload!.contexts.flatMap((context) => context.evidence.filter((member) => member.included))
      expect(included.length).toBeGreaterThan(0)
      expect(
        included.every(
          (member) =>
            member.versionId === target.revisionId &&
            member.sourceSpans.length > 0 &&
            member.sourceSpans.every(
              (span) =>
                span.revisionId === target.revisionId &&
                span.sourceSnapshotHash === input.originalHash &&
                JSON.stringify(span.rootRef) === JSON.stringify(root)
            )
        )
      ).toBe(true)
      const view = actual(
        await page.evaluate((request) => window.jiwei.knowledgeHealth.runDetail(request), {
          vaultId: root.vaultId,
          runId: trace.id,
          conversationId: answer.conversationId
        })
      )
      expect(view.state).toBe('available')
      expect(view.run?.manifestId).toBe(target.manifestId)
      expect(view.lexicalBinding).toEqual(observed.state.active.lexicalBinding)
      expect(view.vectorBinding).toEqual(observed.state.active.vectorBinding)
      expect(view.stages.every((event) => event.detail === 'summary')).toBe(true)
      expect(
        view.stages.some(
          (event) =>
            event.stage === 'finish' && event.status === 'completed' && event.data.method === 'hybrid' && (event.data.returnedCount ?? 0) > 0
        )
      ).toBe(true)
      const peer = ordinaryPeer!.protocol.read(),
        receipts = peer.receipts.filter((receipt) => receipt.phase === phase)
      expect(peer.failed).toBe(false)
      expect(peer.judges).toBe(0)
      expect(receipts.map((receipt) => receipt.toolResults)).toEqual([0, 1, 2])
      ordinaryMessages[phase] = { ...ordinaryMessages[phase]!, answerHash: hash(answer.message.content), traceId: trace.id }
      save()
      record('ordinary-chat-after-' + phase, { identity: ordinaryMessages[phase], answer: answer.message, proof: observed, peer })
      await observe('ordinary-' + phase + '-kept-original-and-frozen-evaluation')
    },
    governance = async () => {
      const center = await openHealthTab(page, '知识治理'),
        panel = center.getByTestId('health-governance')
      await center.getByRole('radio', { name: '专业', exact: true }).click()
      await panel.locator('#health-governance-source').selectOption(JSON.stringify([root.vaultId, 'source', root.entityId]))
      await expect(panel.getByTestId('governance-lineage')).toBeVisible()
      await expect(panel.getByTestId('governance-history')).toBeVisible()
      return panel
    },
    lineageTarget = async (choose: (target: GovernanceTarget) => boolean) => {
      const panel = await governance()
      await panel.getByTestId('governance-refresh').click()
      let cursor: string | undefined
      for (let pageN = 0; pageN < 100; pageN++) {
        const value: LineagePage = actual(
          await page.evaluate((request) => window.jiwei.knowledgeHealth.lineage(request), { ref: root, ...(cursor ? { cursor } : {}) })
        )
        expect(value.subject.visibility).toBe('available')
        await expect(panel.getByTestId('governance-edge')).toHaveCount(value.items.length)
        const entryIndex = value.items.findIndex((entry) => entry.visibility === 'available' && [entry.from, entry.to].some(choose)),
          entry = value.items[entryIndex],
          targetIndex = entry ? [entry.from, entry.to].findIndex(choose) : -1,
          target = entry && [entry.from, entry.to][targetIndex]
        if (target) {
          const row = panel.getByTestId('governance-lineage').getByTestId('governance-edge').nth(entryIndex),
            details = row.locator(':scope > details'),
            button = row.getByTestId('governance-target').nth(targetIndex)
          await expect(row).toHaveAttribute('data-visibility', 'available')
          if ((await details.getAttribute('open')) === null) await details.locator(':scope > summary').click()
          await expect(details).toHaveAttribute('open', '')
          await expect(button).toHaveAttribute('data-governance-target-id', targetId(target))
          await expect(button).toBeVisible()
          await expect(button).toBeEnabled()
          record('actual-lineage-target', { edgeId: entry.id, target, coverage: value.coverage, provenance: entry.provenance })
          return { panel, target, row, button }
        }
        if (!value.nextCursor) break
        cursor = value.nextCursor
        await panel.getByTestId('governance-lineage-next').click()
      }
      throw new Error('GOVERNANCE_ACTUAL_LINEAGE_TARGET_NOT_FOUND')
    },
    targetId = (target: GovernanceTarget) => {
      if (target.type === 'source') return target.ref.entityId
      if (target.type === 'revision') return target.revisionId
      if (target.type === 'manifest') return target.manifestId
      if (target.type === 'publication') return target.publicationId
      if (target.type === 'run') return target.runId
      if (target.type === 'citation') return target.citationEntryId
      throw new Error('GOVERNANCE_UNEXPECTED_SELECTED_TARGET')
    },
    historyEntry = async (
      choose: (entry: HistoryEntry) => boolean
    ): Promise<{ panel: Locator; entry: HistoryEntry; row: Locator; pageN: number }> => {
      const panel = await governance()
      await panel.getByTestId('governance-refresh').click()
      let cursor: string | undefined
      for (let pageN = 0; pageN < 100; pageN++) {
        const value = actual(
          await page.evaluate((request) => window.jiwei.knowledgeHealth.history(request), { ref: root, ...(cursor ? { cursor } : {}) })
        )
        await expect(panel.getByTestId('governance-history-entry')).toHaveCount(value.items.length)
        const entry = value.items.find(choose)
        if (entry) {
          const row = panel
            .getByTestId('governance-history-entry')
            .filter({ has: page.locator(`[data-testid="governance-target"][data-governance-target-id="${targetId(entry.target)}"]`) })
            .first()
          await expect(row).toBeVisible()
          record('actual-history-entry', entry)
          return { panel, entry, row, pageN }
        }
        if (!value.nextCursor) break
        cursor = value.nextCursor
        await panel.getByTestId('governance-history-next').click()
      }
      throw new Error('GOVERNANCE_ACTUAL_HISTORY_ENTRY_NOT_FOUND')
    },
    gateForHistory = async (manifestId = input.baselineManifestId) => {
      const selected = await historyEntry((entry) => entry.target.type === 'manifest' && entry.target.manifestId === manifestId)
      await expect(selected.row.getByTestId('governance-restore')).toBeEnabled()
      await selected.row.getByTestId('governance-restore').click()
      const gate = page.getByTestId('gate-workspace')
      await expect(gate).toContainText(manifestId)
      await expect(gate.getByTestId('gate-preview-rollback')).toBeEnabled()
      return gate.getByTestId('gate-publication-actions')
    },
    uiPreview = async (actions: Locator, fromManifestId = input.publishedManifestId) => {
      const before = new Set((await observe('before-ui-preview')).previews.map((row) => row.id))
      await page.evaluate(() => {
        const host = window as unknown as { __governanceUiKeys?: { values: string[]; restore(): void } },
          own = Object.getOwnPropertyDescriptor(crypto, 'randomUUID'),
          forward = crypto.randomUUID.bind(crypto),
          values: string[] = []
        if (host.__governanceUiKeys) throw new Error('GOVERNANCE_UI_KEY_OBSERVER_ALREADY_ACTIVE')
        Object.defineProperty(crypto, 'randomUUID', {
          configurable: true,
          value: () => {
            const key = forward()
            values.push(key)
            return key
          }
        })
        host.__governanceUiKeys = {
          values,
          restore() {
            if (own) Object.defineProperty(crypto, 'randomUUID', own)
            else Reflect.deleteProperty(crypto, 'randomUUID')
          }
        }
      })
      let keys!: string[]
      try {
        await actions.getByTestId('gate-preview-rollback').click()
        await expect(actions.getByTestId('gate-action-preview')).toBeVisible()
      } finally {
        keys = await page.evaluate(() => {
          const host = window as unknown as { __governanceUiKeys?: { values: string[]; restore(): void } },
            owner = host.__governanceUiKeys
          if (!owner) throw new Error('GOVERNANCE_UI_KEY_OBSERVER_MISSING')
          owner.restore()
          delete host.__governanceUiKeys
          return owner.values
        })
      }
      const added = (await observe('after-ui-preview')).previews.filter((row) => !before.has(row.id))
      expect(added).toHaveLength(1)
      expect(added[0]).toMatchObject({ action: 'rollback', base_manifest_id: fromManifestId, consumed_at: null })
      return { token: added[0].id, keys, preview: actions.getByTestId('gate-action-preview') }
    },
    preview = (manifestId = input.baselineManifestId, sequence = baseline!.active.sequence) =>
      page.evaluate((request) => window.jiwei.knowledgeHealth.previewPublication(request), {
        vaultId: root.vaultId,
        target: { type: 'rollback' as const, rollbackToManifestId: manifestId },
        expectedActiveSequence: sequence
      })
  try {
    if (priorNavigation) {
      const closed = await inspectClosedFinalBuildTerminal(directory, root, messageId)
      expect(closed.state).toEqual(priorNavigation.closed.state)
      expect(closed.databaseBefore).toEqual(priorNavigation.closed.databaseAfter)
      record('same-owner-navigation-resume-current-strict-closed', closed)
    }
    ordinaryPeer = await startGovernanceOrdinaryPeer({
      sourceId: root.entityId,
      model: preset.model,
      question: NATIVE_Q8_QUESTION,
      requestDirectory: peerRequestDirectory,
      record
    })
    await launch()
    const foreign = await observe('retained-q8-before-source-switch'),
      registry = await page.evaluate(() => window.jiwei.vaults.list()),
      source = registry.find((vault) => vault.id === root.vaultId)
    expect(realpathSync(source!.path)).toBe(input.sourceData)
    if (priorSwitch || priorNavigation) {
      const prior = priorNavigation ?? priorSwitch!
      expect(foreign.sourceIsCurrent).toBe(true)
      expect(source).toMatchObject({ active: true })
      expect(foreign.actorId).toBe(prior.state.actorId)
      expect(foreign.frozen).toEqual(prior.state.frozen)
      expect(foreign.revisionsHash).toBe(prior.state.revisionsHash)
      expect(foreign.active).toEqual(prior.state.active)
      expect(foreign.publications).toEqual(prior.state.publications)
      expect(foreign.results).toEqual(prior.state.results)
      expect(foreign.message).toEqual(prior.state.message)
      expect(foreign.citationsHash).toBe(prior.state.citationsHash)
      record(
        priorNavigation
          ? 'explicit-same-owner-resume-after-closed-navigation-failure'
          : 'explicit-same-owner-resume-after-prior-real-ui-switch',
        prior
      )
    } else if (input.preparationCheckpoint) {
      // The distinct final-build preparation deliberately leaves its real M2
      // owner current. It is not a new foreign-read acceptance or Q8 receipt.
      expect(foreign.sourceIsCurrent).toBe(true)
      expect(source).toMatchObject({ active: true })
    } else {
      expect(foreign.sourceIsCurrent).toBe(false)
      expect(source).toMatchObject({ active: false })
      await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
      const settings = page.getByTestId('settings-dialog')
      await settings.locator('nav').getByRole('tab', { name: '数据', exact: true }).click()
      const switchJournal = join(output, 'vault-switch-relaunch.jsonl'),
        oldApplication = app!,
        oldPid = oldApplication.process().pid
      writeFileSync(switchJournal, '', { flag: 'wx', mode: 0o600 })
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.jiwei.jobs.list())).filter((job) => ['queued', 'running', 'paused'].includes(job.status))
              .length,
          { timeout: 120_000 }
        )
        .toBe(0)
      record('before-real-ui-vault-switch-terminal-public-jobs', await page.evaluate(() => window.jiwei.jobs.list()))
      meters.push(await networkMeter(oldApplication))
      record('before-real-ui-vault-switch-exit', { oldPid, barrier: await governanceBarrier(oldApplication, 'read') })
      // Match the existing backup replacement driver: Main still owns the real
      // UI/session-end/flush/config commit and app.exit(0). Only spawning an
      // unmanaged Playwright-loader process is delegated back to this driver.
      await oldApplication.evaluate(
        ({ app }, value) => {
          let calls = 0
          app.relaunch = (options) => {
            const fs = process.getBuiltinModule('node:fs'),
              config = JSON.parse(fs.readFileSync(value.configFile, 'utf8'))
            fs.appendFileSync(
              value.journal,
              JSON.stringify({
                event: 'app.relaunch',
                count: ++calls,
                pid: process.pid,
                options: options ?? null,
                mainHash: value.mainHash,
                committedDataDir: config.dataDir
              }) + '\n',
              { mode: 0o600 }
            )
          }
        },
        { journal: switchJournal, configFile: join(directory, 'jiwei-config.json'), mainHash }
      )
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
          const timeout = setTimeout(() => reject(new Error('GOVERNANCE_REAL_VAULT_SWITCH_EXIT_TIMEOUT')), 30_000)
          oldApplication.process().once('exit', (code, signal) => {
            clearTimeout(timeout)
            done({ code, signal })
          })
        }),
        clicked = settings
          .locator(`span[title=${JSON.stringify(source!.path)}]`)
          .locator('..')
          .getByRole('button', { name: '切换', exact: true })
          .click()
          .catch((error) => {
            if (!/closed|destroyed/i.test(String(error))) throw error
          }),
        [exit] = await Promise.all([exited, clicked])
      record('real-vault-switch-process-exit', { oldPid, ...exit })
      app = undefined
      const calls = readFileSync(switchJournal, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              event: string
              count: number
              pid: number
              mainHash: string
              committedDataDir: string
            }
        )
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ event: 'app.relaunch', count: 1, pid: oldPid, mainHash })
      expect(realpathSync(calls[0].committedDataDir)).toBe(input.sourceData)
      expect(exit).toEqual({ code: 0, signal: null })
      record('managed-relaunch-observed-after-real-ui-config-commit', { calls, exit, oldPid })
      await launch()
      expect((await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)?.id).toBe(root.vaultId)
    }
    baseline = await observe('actual-ui-switched-to-q8-source-owner')
    expect(baseline.actorId).toBe(foreign.actorId)
    expect(baseline.sourceIsCurrent).toBe(true)
    if (input.preparationCheckpoint) {
      expect(baseline.frozen).toEqual(input.preparationCheckpoint.frozen)
      expect(baseline.revisionsHash).toBe(input.preparationCheckpoint.revisionsHash)
      expect(baseline.message).toEqual(input.preparationCheckpoint.message)
      expect(baseline.citationsHash).toBe(input.preparationCheckpoint.citationsHash)
      expect(baseline.active).toEqual(input.preparationCheckpoint.active)
    }
    expect(baseline.results).toEqual(input.expectedResults)
    expect(baseline.active.manifest_id).toBe(input.publishedManifestId)
    const target = baseline.manifests.find((manifest) => manifest.id === input.baselineManifestId)
    expect(target).toMatchObject({ purpose: 'ingest', state: 'superseded', revision_id: input.baselineRevisionId })
    const corrected = baseline.manifests.find((manifest) => manifest.id === input.publishedManifestId)!
    const q8PublicationId = baseline.publications.find((publication) => publication.to_manifest_id === input.publishedManifestId)!.id
    if (input.preparationPublication)
      expect(baseline.publications.find((publication) => publication.id === q8PublicationId)).toMatchObject({
        id: input.preparationPublication.publicationId,
        gate_run_id: input.preparationPublication.gateRunId
      })
    expect(baseline.revisions.find((revision) => revision.id === corrected.revision_id)?.origin).toBe('human')

    const sourceTarget = await lineageTarget((target) => target.type === 'source' && target.ref.entityId === root.entityId)
    await sourceTarget.button.click()
    const comparison = page.getByTestId('source-comparison')
    const originalToggle = comparison.locator('button[data-slot="toggle-group-item"]').filter({ hasText: /^原件$/ })
    await originalToggle.click()
    await expect(originalToggle).toHaveAttribute('data-state', 'on')
    await expect(comparison.getByTestId('controlled-original-text')).toContainText('Pressure is 12 kPa.')
    await comparison.getByRole('button', { name: '返回谱系', exact: true }).click()
    const revisionTarget = await lineageTarget((target) => target.type === 'revision' && target.revisionId === input.baselineRevisionId)
    await revisionTarget.button.click()
    await expect(page.getByTestId('governance-revision-viewer')).toContainText(input.baselineRevisionId)
    await expect(page.getByTestId('governance-revision-viewer')).toContainText('Pressure is 12 kPa.')
    await page.getByTestId('governance-revision-viewer').getByRole('button', { name: '返回谱系', exact: true }).click()
    for (const kind of ['manifest', 'publication'] as const) {
      const selected = await lineageTarget((target) =>
          kind === 'manifest'
            ? target.type === kind && target.manifestId === input.publishedManifestId
            : target.type === kind && target.publicationId === q8PublicationId
        ),
        id = targetId(selected.target)
      await selected.button.click()
      await expect(page.getByTestId('governance-target-details')).toContainText(id)
      await expect(page.getByTestId('governance-target-details').getByTestId('governance-detail-gate')).toBeEnabled()
      await page.getByTestId('governance-target-details').getByRole('button', { name: '关闭查看', exact: true }).click()
    }
    const run = await lineageTarget((target) => target.type === 'run')
    await run.button.click()
    await expect(page.getByTestId('retrieval-run-detail')).toBeVisible()
    const citation = await lineageTarget(
      (target) => target.type === 'citation' && target.scopeType === 'message' && target.scopeId === messageId
    )
    await citation.row.getByTestId('governance-inspect-record').first().click()
    await expect(page.getByTestId('governance-target-details')).toContainText(messageId)
    await page.getByTestId('governance-detail-answer').click()
    await expect(page.getByTestId('health-evidence-answer')).toBeVisible()
    await expect(page.getByTestId('health-evidence-citation').first()).toContainText('Pressure is 12 kPa.')

    const views: { revisionId: string; irHash: string; text: string }[] = []
    for (const revisionId of [input.baselineRevisionId, corrected.revision_id]) {
      const view = actual(
        await page.evaluate((request) => window.jiwei.knowledgeHealth.loadRepresentation(request), {
          ref: root,
          revisionId,
          view: 'chunks' as const
        })
      )
      expect(view.identity).toMatchObject({ kind: 'immutable_revision', revisionId })
      if (!view.sourceIR || !view.previewId) throw new Error('GOVERNANCE_ACTUAL_IMMUTABLE_DIFF_REQUIRED')
      views.push({
        revisionId,
        irHash: hash(JSON.stringify(view.sourceIR)),
        text: view.sourceIR.nodes
          .filter((node) => node.text !== null)
          .map((node) => node.text)
          .join('\n')
      })
      actual(await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), view.previewId))
    }
    const before = await historyEntry((entry) => entry.target.type === 'revision' && entry.revisionId === views[0].revisionId)
    await before.row.getByTestId('governance-compare-before').click()
    // Keep this mounted comparison selection while paging the same history.
    for (let index = 0; index < before.pageN; index++) await before.panel.getByTestId('governance-history-previous').click()
    let diffCursor: string | undefined,
      chosenAfter = false
    for (let index = 0; index < 100; index++) {
      const history = actual(
        await page.evaluate((request) => window.jiwei.knowledgeHealth.history(request), {
          ref: root,
          ...(diffCursor ? { cursor: diffCursor } : {})
        })
      )
      await expect(before.panel.getByTestId('governance-history-entry')).toHaveCount(history.items.length)
      if (history.items.some((entry) => entry.target.type === 'revision' && entry.revisionId === views[1].revisionId)) {
        const afterRow = before.panel
          .getByTestId('governance-history-entry')
          .filter({ has: page.locator(`[data-testid="governance-target"][data-governance-target-id="${views[1].revisionId}"]`) })
          .first()
        await afterRow.getByTestId('governance-compare-after').click()
        chosenAfter = true
        break
      }
      if (!history.nextCursor) break
      diffCursor = history.nextCursor
      await before.panel.getByTestId('governance-history-next').click()
    }
    expect(chosenAfter).toBe(true)
    const difference = page.getByTestId('governance-revision-diff')
    await expect(difference).toContainText(views[0].revisionId)
    await expect(difference).toContainText(views[1].revisionId)
    await expect(difference.getByTestId('governance-diff-text')).toBeVisible()
    if (views[0].text === views[1].text) await expect(difference).toContainText('所读取的文本表示相同。')
    else await expect(difference.locator('[data-change="added"], [data-change="removed"]')).not.toHaveCount(0)
    record('immutable-text-comparison', {
      before: views[0].revisionId,
      after: views[1].revisionId,
      irHashes: views.map((view) => view.irHash),
      identicalText: views[0].text === views[1].text
    })

    let actions = await gateForHistory()
    const canceledPreview = await uiPreview(actions)
    await expect(canceledPreview.preview).toContainText('INGEST_HISTORY_HAS_NO_QUALITY_GATE')
    await expect(canceledPreview.preview.getByTestId('gate-confirm')).toBeEnabled()
    await canceledPreview.preview.getByRole('button', { name: '关闭预览', exact: true }).click()
    await expect(actions.getByTestId('gate-action-preview')).toHaveCount(0)
    const canceled = await observe('ui-rollback-preview-canceled')
    expect(canceled.active).toEqual(baseline.active)
    expect(canceled.publications).toEqual(baseline.publications)
    stalePreview = actual(await preview())
    expect(stalePreview.rollbackEligibility?.state).toBe('eligible')
    expect(stalePreview.previewToken).not.toBe(canceledPreview.token)

    const oldJobs = new Set((await page.evaluate(() => window.jiwei.jobs.list())).map((job) => job.id))
    record('genuine-worker-barrier-armed', await governanceBarrier(app!, 'arm'))
    await page.evaluate((sourceId) => window.jiwei.sources.retry(sourceId), root.entityId)
    await expect
      .poll(async () => {
        const job = (await page.evaluate(() => window.jiwei.jobs.list())).find(
          (job) => !oldJobs.has(job.id) && job.key === `segment:${root.entityId}`
        )
        conflictJobId = job?.id
        return job?.status
      })
      .toBe('running')
    await expect.poll(async () => (await governanceBarrier(app!, 'read')).heldCallbacks).toBe(1)
    const held = await governanceBarrier(app!, 'read')
    if (!held.childPid) throw new Error('GOVERNANCE_REAL_WORKER_PID_REQUIRED')
    targetPid = held.childPid
    expect(held).toMatchObject({
      task: 'segmentTextFile',
      assetHash: input.originalHash,
      terminalOk: true,
      releasedCallbacks: 0,
      error: null
    })
    expect(held.terminalHash).toMatch(/^[a-f0-9]{64}$/)
    const running = await observe('actual-guarded-reparse-genuine-terminal-held'),
      job = running.jobs.find((job) => job.id === conflictJobId)!
    expect(job).toMatchObject({
      status: 'running',
      payloadHashMatches: true,
      proof: { version: 1, root, snapshotHash: input.originalHash }
    })
    const pause = actual(
      await page.evaluate((request) => window.jiwei.knowledgeHealth.taskAction(request), {
        vaultId: root.vaultId,
        jobId: conflictJobId!,
        action: 'pause' as const
      })
    )
    expect(pause.status).toBe('paused')
    record('public-pause-with-real-input-proof', pause)
    const blocked = actual(await preview())
    expect(blocked.rollbackEligibility).toMatchObject({
      state: 'blocked',
      conflictingJobIds: expect.arrayContaining([conflictJobId]),
      reasons: expect.arrayContaining(['ROLLBACK_CONFLICTING_WORK', 'CANCEL_CANDIDATE_AND_REPREVIEW'])
    })
    actions = await gateForHistory()
    const blockedUi = await uiPreview(actions)
    await expect(blockedUi.preview).toContainText('ROLLBACK_CONFLICTING_WORK')
    await expect(blockedUi.preview).toContainText('CANCEL_CANDIDATE_AND_REPREVIEW')
    await expect(blockedUi.preview.getByTestId('gate-confirm')).toBeDisabled()
    expect(
      await page.evaluate((request) => window.jiwei.knowledgeHealth.confirmPublication(request), {
        previewToken: blockedUi.token,
        idempotencyKey: uuidv7()
      })
    ).toMatchObject({ ok: false, error: { code: 'GATE_BLOCKED' } })
    expect((await observe('conflicting-work-public-confirm-refused')).active).toEqual(baseline.active)
    const cancel = actual(
      await page.evaluate((request) => window.jiwei.knowledgeHealth.taskAction(request), {
        vaultId: root.vaultId,
        jobId: conflictJobId!,
        action: 'cancel' as const
      })
    )
    expect(cancel.status).toBe('canceled')
    expect(actual(await preview()).rollbackEligibility?.state).toBe('blocked')
    const released = await governanceBarrier(app!, 'release')
    expect(released).toMatchObject({ heldCallbacks: 1, releasedCallbacks: 1, armed: false, terminalHash: held.terminalHash, error: null })
    record('public-cancel-before-unchanged-genuine-terminal-release', { cancel, barrier: released })
    // Eligibility is computed inside compiled Main using its real in-process
    // isJobExecutionActive. A second helper module never reads a fake run map.
    await expect.poll(async () => actual(await preview()).rollbackEligibility?.state).toBe('eligible')
    record('genuine-worker-restored-after-retirement', await governanceBarrier(app!, 'restore'))
    const retired = await observe('canceled-worker-retired-before-fresh-preview')
    expect(retired.active).toEqual(baseline.active)
    expect(retired.publications).toEqual(baseline.publications)
    actions = await gateForHistory()
    const successPreview = await uiPreview(actions)
    expect(successPreview.token).not.toBe(stalePreview.previewToken)
    expect(successPreview.token).not.toBe(blockedUi.token)
    await expect(successPreview.preview.getByTestId('gate-confirm')).toBeEnabled()
    await successPreview.preview.getByTestId('gate-confirm').click()
    await expect(actions.getByTestId('gate-publication-receipt')).toContainText(input.baselineManifestId)
    const rolledBack = await observe('ui-confirmed-rollback-unique-cas-publication'),
      added = rolledBack.publications.filter((entry) => !baseline!.publications.some((old) => old.id === entry.id))
    expect(rolledBack.active).toEqual({ manifest_id: input.baselineManifestId, sequence: baseline.active.sequence + 1 })
    expect(added).toHaveLength(1)
    const publication = added[0],
      prior = baseline.publications.find((entry) => entry.to_manifest_id === input.publishedManifestId)!
    expect(publication.id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    expect(publication).toMatchObject({
      from_manifest_id: input.publishedManifestId,
      to_manifest_id: input.baselineManifestId,
      preview_id: successPreview.token,
      rollback_of: prior.id,
      actor: baseline.actorId,
      reason: 'HEALTH_CONTENT_ROLLED_BACK'
    })
    const keys = successPreview.keys.filter(
      (key) =>
        hash(JSON.stringify(['health-publication-v1', root.vaultId, baseline!.actorId, 'rollback', key])) ===
        publication.idempotency_key_hash
    )
    expect(keys).toHaveLength(1)
    // Real unmodified public bridge, actual UI token and actual forwarded UUID.
    const replay = actual(
      await page.evaluate((request) => window.jiwei.knowledgeHealth.confirmPublication(request), {
        previewToken: successPreview.token,
        idempotencyKey: keys[0]
      })
    )
    expect(replay).toEqual({
      fromManifestId: input.publishedManifestId,
      toManifestId: input.baselineManifestId,
      sequence: baseline.active.sequence + 1,
      auditId: publication.id
    })
    expect((await observe('real-public-idempotency-replay')).publications).toEqual(rolledBack.publications)
    const rollbackHistory = await historyEntry((entry) => entry.action === 'rollback' && entry.auditId === publication.id)
    await expect(rollbackHistory.row.getByTestId('governance-history-audit')).toHaveText(publication.id)
    const rollbackEdge = await lineageTarget((target) => target.type === 'publication' && target.publicationId === publication.id)
    await expect(
      rollbackEdge.panel.getByTestId('governance-edge').filter({ hasText: publication.id }).filter({ hasText: 'ROLLBACK_OF_PUBLICATION' })
    ).not.toHaveCount(0)
    const beforeSearch = await networkMeter(app!)
    const hits = await page.evaluate(
      (sourceId) => window.jiwei.knowledge.search('T073_PRESSURE Pressure approval', { type: 'items', notes: [], sources: [sourceId] }, 10),
      root.entityId
    )
    expect(
      hits.some(
        (hit) =>
          hit.parentId === root.entityId && hit.text.includes('Pressure is 12 kPa.') && hit.evidence?.versionId === input.baselineRevisionId
      )
    ).toBe(true)
    record('ordinary-search-after-rollback', {
      hits: hits.map((hit) => ({ parentId: hit.parentId, via: hit.via, evidence: hit.evidence })),
      before: beforeSearch,
      after: await networkMeter(app!)
    })
    await ordinaryChat('rollback', {
      manifestId: input.baselineManifestId,
      revisionId: input.baselineRevisionId,
      sequence: rolledBack.active.sequence
    })
    let finalState = rolledBack,
      finalPublicationId = publication.id
    if (roundtripRequested) {
      // Use this correction's actual published gate (historical G1 or the
      // explicitly prepared final-build G2). No gate/evaluation is seeded here.
      if (!prior.gate_run_id) throw new Error('GOVERNANCE_ORIGINAL_Q8_GATE_REQUIRED')
      const fresh = actual(await preview(input.publishedManifestId, rolledBack.active.sequence))
      expect(fresh).toMatchObject({
        action: 'rollback',
        fromManifestId: input.baselineManifestId,
        toManifestId: input.publishedManifestId,
        gate: { decision: 'pass' },
        integrity: 'complete',
        rollbackEligibility: { state: 'eligible', publicationId: publication.id }
      })
      stalePreview = fresh
      actions = await gateForHistory(input.publishedManifestId)
      const correctionPreview = await uiPreview(actions, input.baselineManifestId)
      expect(correctionPreview.token).not.toBe(fresh.previewToken)
      await expect(correctionPreview.preview.getByTestId('gate-decision')).toHaveAttribute('data-decision', 'pass')
      await expect(correctionPreview.preview.getByTestId('gate-confirm')).toBeEnabled()
      await correctionPreview.preview.getByTestId('gate-confirm').click()
      await expect(actions.getByTestId('gate-publication-receipt')).toContainText(input.publishedManifestId)
      const restored = await observe('ui-confirmed-correction-roundtrip-with-original-g1'),
        roundtripPublications = restored.publications.filter((entry) => !rolledBack.publications.some((old) => old.id === entry.id))
      expect(roundtripPublications).toHaveLength(1)
      const correctionPublication = roundtripPublications[0]
      expect(correctionPublication.id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
      expect(correctionPublication).toMatchObject({
        from_manifest_id: input.baselineManifestId,
        to_manifest_id: input.publishedManifestId,
        preview_id: correctionPreview.token,
        rollback_of: publication.id,
        gate_run_id: prior.gate_run_id,
        actor: baseline.actorId,
        reason: 'HEALTH_CONTENT_ROLLED_BACK'
      })
      expect(restored.active).toEqual({ manifest_id: input.publishedManifestId, sequence: baseline.active.sequence + 2 })
      expect(restored.publications).toEqual(expect.arrayContaining(baseline.publications))
      const correctionKeys = correctionPreview.keys.filter(
        (key) =>
          hash(JSON.stringify(['health-publication-v1', root.vaultId, baseline!.actorId, 'rollback', key])) ===
          correctionPublication.idempotency_key_hash
      )
      expect(correctionKeys).toHaveLength(1)
      const correctionReplay = actual(
        await page.evaluate((request) => window.jiwei.knowledgeHealth.confirmPublication(request), {
          previewToken: correctionPreview.token,
          idempotencyKey: correctionKeys[0]
        })
      )
      expect(correctionReplay).toEqual({
        fromManifestId: input.baselineManifestId,
        toManifestId: input.publishedManifestId,
        sequence: baseline.active.sequence + 2,
        auditId: correctionPublication.id
      })
      expect((await observe('real-public-correction-roundtrip-idempotency')).publications).toEqual(restored.publications)
      const correctionHistory = await historyEntry((entry) => entry.action === 'rollback' && entry.auditId === correctionPublication.id)
      await expect(correctionHistory.row.getByTestId('governance-history-audit')).toHaveText(correctionPublication.id)
      const searchBefore = await networkMeter(app!),
        correctedHits = await page.evaluate(
          (sourceId) =>
            window.jiwei.knowledge.search('T073_PRESSURE Pressure approval', { type: 'items', notes: [], sources: [sourceId] }, 10),
          root.entityId
        )
      expect(
        correctedHits.some(
          (hit) =>
            hit.parentId === root.entityId && hit.text.includes('Pressure is 12 kPa.') && hit.evidence?.versionId === corrected.revision_id
        )
      ).toBe(true)
      record('ordinary-search-after-correction-roundtrip', {
        hits: correctedHits.map((hit) => ({ parentId: hit.parentId, via: hit.via, evidence: hit.evidence })),
        before: searchBefore,
        after: await networkMeter(app!)
      })
      await ordinaryChat('correction', {
        manifestId: input.publishedManifestId,
        revisionId: corrected.revision_id,
        sequence: restored.active.sequence
      })
      finalState = restored
      finalPublicationId = correctionPublication.id
      roundtripCompleted = true
    }
    const beforeRestart = await observe('before-restart-original-answer-and-eight-frozen-results-retained')
    expect(beforeRestart.previews.find((row) => row.id === stalePreview!.previewToken)?.consumed_at).toBeNull()
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.jiwei.jobs.list())).filter((job) => ['queued', 'running', 'paused'].includes(job.status))
            .length,
        { timeout: 120_000 }
      )
      .toBe(0)
    record('before-restart-terminal-public-jobs', await page.evaluate(() => window.jiwei.jobs.list()))
    meters.push(await networkMeter(app!))
    await closeHealthApplication(app!)
    app = undefined
    await expect
      .poll(
        () => {
          try {
            process.kill(targetPid!, 0)
            return false
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
            throw error
          }
        },
        { timeout: 15_000 }
      )
      .toBe(true)
    targetWorkerExited = true
    await launch()
    const restarted = await observe('restarted-rollback-and-immutable-original-history')
    expect(restarted.active).toEqual(finalState.active)
    expect(restarted.publications).toEqual(finalState.publications)
    for (const [phase, identity] of Object.entries(ordinaryMessages)) {
      const persisted = await terminalAnswer(page, identity)
      expect(persisted.status).toBe('done')
      expect(hash(persisted.content)).toBe(identity.answerHash)
      if (!identity.traceId) throw new Error('Q6_ORDINARY_RETAINED_TRACE_REQUIRED')
      const retained = actual(
        await page.evaluate((request) => window.jiwei.knowledgeHealth.runDetail(request), {
          vaultId: root.vaultId,
          runId: identity.traceId,
          conversationId: identity.conversationId
        })
      )
      expect(retained.state).toBe('available')
      expect(retained.run?.manifestId).toBe(identity.manifestId)
      expect(retained.attempts).toHaveLength(3)
      expect(retained.attempts.every((attempt) => attempt.manifestId === identity.manifestId && attempt.sendStatus === 'accepted')).toBe(
        true
      )
      record('ordinary-' + phase + '-restarted-same-message-no-resend', { ...identity, status: persisted.status, retained })
    }
    expect(ordinaryPeer.protocol.read()).toMatchObject({
      attempts: roundtripRequested ? 6 : 3,
      generations: roundtripRequested ? 6 : 3,
      judges: 0,
      failed: false
    })
    const stale = await page.evaluate((request) => window.jiwei.knowledgeHealth.confirmPublication(request), {
      previewToken: stalePreview.previewToken,
      idempotencyKey: uuidv7()
    })
    expect(stale).toMatchObject({ ok: false, error: { code: 'STALE_PREVIEW' } })
    expect((await observe('unused-old-preview-rejected-after-restart')).active).toEqual(finalState.active)
    const restoredHistory = await historyEntry((entry) => entry.action === 'rollback' && entry.auditId === finalPublicationId)
    await expect(restoredHistory.row).toContainText(finalPublicationId)
    const restoredCitation = await lineageTarget(
      (target) => target.type === 'citation' && target.scopeType === 'message' && target.scopeId === messageId
    )
    await restoredCitation.button.click()
    await expect(page.getByTestId('health-evidence-answer')).toBeVisible()
    await expect(page.getByTestId('health-evidence-citation').first()).toContainText('Pressure is 12 kPa.')
    expect(hash(readFileSync(input.originalResultPath))).toBe(input.originalResultSha256)
    expect(hash(readFileSync(input.receiptPath))).toBe(input.successfulReceiptSha256)
    expect(hash(readFileSync(mainEntry))).toBe(mainHash)
    expect(rendererErrors).toEqual([])
    expect(roundtripCompleted).toBe(roundtripRequested)
    passed = true
  } catch (error) {
    failures.push(error instanceof Error ? error.message : 'GOVERNANCE_CONTINUATION_FAILED')
    throw error
  } finally {
    if (app) {
      try {
        if (conflictJobId) {
          const job = (await page!.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === conflictJobId)
          if (job && ['queued', 'running', 'paused'].includes(job.status))
            actual(
              await page!.evaluate((request) => window.jiwei.knowledgeHealth.taskAction(request), {
                vaultId: root.vaultId,
                jobId: conflictJobId,
                action: 'cancel' as const
              })
            )
        }
      } catch (error) {
        failures.push(error instanceof Error ? error.message : 'GOVERNANCE_PUBLIC_CANCEL_CLEANUP_FAILED')
        passed = false
      }
      // Always release the unchanged genuine callback, including when a public
      // cancel itself failed. A failed fixture must not strand a live worker.
      try {
        record('finally-genuine-worker-restored', await governanceBarrier(app, 'restore'))
        await expect
          .poll(
            async () =>
              (await page.evaluate(() => window.jiwei.jobs.list())).filter((job) => ['queued', 'running', 'paused'].includes(job.status))
                .length,
            { timeout: 120_000 }
          )
          .toBe(0)
        record('finally-terminal-public-jobs', await page.evaluate(() => window.jiwei.jobs.list()))
        await observe('finally-current-state-readonly')
        meters.push(await networkMeter(app))
      } catch (error) {
        failures.push(error instanceof Error ? error.message : 'GOVERNANCE_BARRIER_CLEANUP_FAILED')
        passed = false
      }
      try {
        await closeHealthApplication(app, !passed)
        appClosed = true
        if (targetPid && !targetWorkerExited) {
          await expect
            .poll(
              () => {
                try {
                  process.kill(targetPid!, 0)
                  return false
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
                  throw error
                }
              },
              { timeout: 15_000 }
            )
            .toBe(true)
          targetWorkerExited = true
        }
      } catch (error) {
        failures.push(error instanceof Error ? error.message : 'GOVERNANCE_APP_CLOSE_FAILED')
        passed = false
      }
    }
    try {
      if (ordinaryPeer) await ordinaryPeer.close()
      peerClosed = true
    } catch (error) {
      failures.push(error instanceof Error ? error.message : 'Q6_ORDINARY_PEER_CLOSE_FAILED')
      passed = false
    }
    try {
      expect(Boolean(appClosed && latestObservation), 'GOVERNANCE_CLOSED_TERMINAL_PREREQUISITES_REQUIRED').toBe(true)
      closedTerminal = await inspectClosedFinalBuildTerminal(directory, root, messageId)
      record('after-app-exit-closed-source-terminal', closedTerminal)
      expect(closedTerminal.state).toEqual(latestObservation!.terminal)
      expect(hash(readFileSync(mainEntry))).toBe(mainHash)
      expect(hash(readFileSync(input.originalResultPath))).toBe(input.originalResultSha256)
      expect(hash(readFileSync(input.receiptPath))).toBe(input.successfulReceiptSha256)
      for (const artifact of priorNavigation?.sourceArtifacts ?? []) expect(hash(readFileSync(artifact.path))).toBe(artifact.sha256)
      assertFrozenRequests()
    } catch (error) {
      failures.push(error instanceof Error ? error.message : 'GOVERNANCE_CLOSED_TERMINAL_FAILED')
      passed = false
    }
    const boundaryRows = readFileSync(modelAuditFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { kind: string }),
      classifiedModelAttempts = {
        generations: boundaryRows.filter((row) => row.kind === 'generations').length,
        judges: boundaryRows.filter((row) => row.kind === 'judges').length
      },
      unknownDeniedRequests = boundaryRows.filter((row) => !['generations', 'judges', 'optional-capability'].includes(row.kind)).length,
      physicalPeer = ordinaryPeer?.protocol.read(),
      newModelAttempts =
        unknownDeniedRequests || physicalPeer?.failed
          ? { generations: null, judges: null }
          : {
              generations: (physicalPeer?.generations ?? 0) + classifiedModelAttempts.generations,
              judges: (physicalPeer?.judges ?? 0) + classifiedModelAttempts.judges
            }
    if (classifiedModelAttempts.generations || classifiedModelAttempts.judges || unknownDeniedRequests) {
      failures.push('GOVERNANCE_UNEXPECTED_MODEL_ATTEMPTS')
      passed = false
    }
    if (
      !peerClosed ||
      !physicalPeer ||
      physicalPeer.failed ||
      physicalPeer.attempts !== (roundtripRequested ? 6 : 3) ||
      physicalPeer.generations !== (roundtripRequested ? 6 : 3) ||
      physicalPeer.judges !== 0
    ) {
      failures.push('Q6_ORDINARY_PHYSICAL_SEND_CONSERVATION_FAILED')
      passed = false
    }
    writeFileSync(
      join(output, 'governance-continuation-result.json'),
      JSON.stringify(
        {
          directory,
          output,
          passed: passed && appClosed && !failures.length && !rendererErrors.length,
          finalStatus:
            !passed || !appClosed || failures.length || rendererErrors.length ? 'FAILED' : roundtripRequested ? 'NEEDS_REVIEW' : 'PARTIAL',
          appClosed,
          peerClosed,
          ordinaryMessages,
          ordinaryCheckpoint,
          physicalPeer,
          frozenTemplate: frozenTemplateReceipt,
          paidProviderSends: 0,
          closedTerminal,
          originalResultSha256: input.originalResultSha256,
          successfulQ8Receipt: input.preparationCheckpoint ? null : input.receiptPath,
          successfulQ8ReceiptSha256: input.preparationCheckpoint ? null : input.successfulReceiptSha256,
          finalBuildPreparation: input.preparationCheckpoint ? input.receiptPath : null,
          finalBuildPreparationSha256: input.preparationCheckpoint ? input.successfulReceiptSha256 : null,
          preparationKind: input.preparationCheckpoint ? 'new-build-new-plan-m2-publication' : 'completed-historical-q8',
          priorSwitchResume: priorSwitch
            ? {
                failurePath: priorSwitch.failurePath,
                failureSha256: priorSwitch.failureSha256,
                cleanupPath: priorSwitch.cleanupPath,
                cleanupSha256: priorSwitch.cleanupSha256,
                originalFailureReclassified: false
              }
            : null,
          priorClosedNavigationResume: priorNavigation
            ? {
                failurePath: priorNavigation.failurePath,
                failureSha256: priorNavigation.failureSha256,
                controllerPath: priorNavigation.controllerPath,
                controllerSha256: priorNavigation.controllerSha256,
                sourceArtifacts: priorNavigation.sourceArtifacts,
                originalFailureReclassified: false
              }
            : null,
          historicalBackgroundRejected: input.historicalBackgroundRejected,
          mainHash,
          stages,
          rendererErrors,
          failures,
          network: meters,
          modelAuditFile,
          modelAuditSha256: hash(readFileSync(modelAuditFile)),
          newModelAttempts,
          classifiedModelAttempts,
          unknownDeniedRequests,
          schedulingInjection: 'exact-real-segmentTextFile-terminal-callback-barrier',
          businessWriters: 'compiled-Main-public-bridge-only',
          importCalls: 0,
          newEvaluationGenerations:
            baseline && latestObservation ? latestObservation.evaluationCounts.executions - baseline.evaluationCounts.executions : null,
          newEvaluationJudges:
            baseline && latestObservation ? latestObservation.evaluationCounts.scoring - baseline.evaluationCounts.scoring : null,
          localEmbedding:
            'pre-Main-global-fetch-attempts-forwards-success-responses; inputs known only for string init.body; tokens unknown; no protocol double-count',
          targetPid,
          targetWorkerExited,
          roundtripRequested,
          roundtripCompleted,
          p0Complete: false,
          realProviderCalled: false,
          humanAcceptance: false,
          qualityAccepted: false,
          p0HumanReviewed: '0/28'
        },
        null,
        2
      ),
      { mode: 0o600 }
    )
    await info.attach('governance-continuation-result', {
      path: join(output, 'governance-continuation-result.json'),
      contentType: 'application/json'
    })
  }
  expect(passed && appClosed && !failures.length && !rendererErrors.length).toBe(true)
})
