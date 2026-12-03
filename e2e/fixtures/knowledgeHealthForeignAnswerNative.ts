import { expect, type ElectronApplication, type Page, type TestInfo } from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type { FeedbackResult, HealthResult, SourceRef } from '../../src/shared/knowledgeHealth'
import type { inspectForeignAnswerStorage, inspectPublicationStorage } from './knowledgeHealthPublicationEvidence'
import { openHealthTab } from './knowledgeHealthZeroProvider'
import {
  beginReadonlySourcePhase,
  captureReadonlySourceProcessTree,
  observeReadonlySourcePhase,
  readonlySourceProcessesExited,
  type ReadonlySourcePhase
} from './knowledgeHealthReadonlySidecars'

const actual = <T>(value: HealthResult<T>): T => {
  if (!value.ok) throw new Error(value.error.code)
  return value.data
}
type Storage = ReturnType<typeof inspectForeignAnswerStorage>
type StartupJob = Storage['current']['jobs'][number]
type IndexStartup = Storage['current']['indexStartup']

/** A current empty vault settles after Main configures its real recipes. The
 * historical suite can still validate its recorded legacy no-op jobs. */
export function foreignStartupIndexState(jobs: readonly StartupJob[], indexStartup?: IndexStartup): 'pending' | 'settled' {
  if (indexStartup) {
    if (jobs.length) throw new Error('Q8_FOREIGN_UNEXPECTED_STARTUP_JOBS')
    if (indexStartup.notes !== 0 || indexStartup.sources !== 0) throw new Error('Q8_FOREIGN_CURRENT_LIBRARY_NOT_EMPTY')
    return indexStartup.configured ? 'settled' : 'pending'
  }
  const digest = (value: string) => createHash('sha256').update(value).digest('hex')
  if (jobs.length > 2 || new Set(jobs.map((job) => job.id)).size !== jobs.length) throw new Error('Q8_FOREIGN_UNEXPECTED_STARTUP_JOBS')
  for (const job of jobs) {
    if (
      job.kind !== 'index.sync' ||
      job.key !== 'index.sync' ||
      job.payloadHash !== digest('{}') ||
      job.attempts > 1 ||
      job.status === 'failed' ||
      job.status === 'canceled' ||
      job.error !== null
    )
      throw new Error('Q8_FOREIGN_UNEXPECTED_STARTUP_JOB')
    if (job.status === 'done' && (job.attempts !== 1 || job.progress !== 1 || job.resultHash !== digest('{"added":0,"removed":0}')))
      throw new Error('Q8_FOREIGN_STARTUP_INDEX_NOT_NOOP')
  }
  return jobs.length === 2 && jobs.every((job) => job.status === 'done') ? 'settled' : 'pending'
}

type ForeignInput = {
  app: ElectronApplication
  directory: string
  info: TestInfo
  root: SourceRef
  originalChat: { conversationId: string; message: { id: string; content: string } }
  feedback: FeedbackResult
  expectedResults: ReturnType<typeof inspectPublicationStorage>['evaluation']['results']
  engineeringBasis: string
  restart(beforeLaunch?: () => void | Promise<void>): Promise<{ app: ElectronApplication; page: Page }>
  peerCounts(): { generations: number; judges: number }
  historicalPeerCounts?: { generations: number; judges: number }
  observationHelper?: string
  onReadonlySourcePhase?(phase: ReadonlySourcePhase): void
  existingForeign?: { page: Page; currentVaultId: string; currentData: string; phase: ReadonlySourcePhase; startupJobs: StartupJob[] }
}

const sourceFiles = (directory: string) => {
  const db = join(directory, 'jiwei.db'),
    hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  let wal: Buffer | undefined
  try {
    wal = readFileSync(db + '-wal')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // Read-only WAL opens may create an empty WAL and shared-memory locks. An
  // absent/empty WAL has no retained frames; every nonempty byte remains bound.
  return { database: hash(readFileSync(db)), wal: wal?.length ? hash(wal) : null }
}

/** Opt-in continuation of the existing Q8, never another evaluation producer.
 * Only the owned fixture's BootConfig changes while its app is closed. The real
 * compiled Main initializes the empty current vault with its independent actor. */
export async function runNativeForeignAnswer(input: ForeignInput): Promise<void> {
  const assertSends = () => {
    if (input.historicalPeerCounts) {
      expect(input.historicalPeerCounts).toEqual({ generations: 30, judges: 8 })
      expect(input.peerCounts()).toEqual({ generations: 0, judges: 0 })
    } else expect(input.peerCounts()).toEqual({ generations: 30, judges: 8 })
  }
  const { directory, root } = input,
    currentVaultId = input.existingForeign?.currentVaultId ?? uuidv7(),
    oldData = realpathSync(join(directory, 'data')),
    writer = input.app.process(),
    writerPids = input.onReadonlySourcePhase && !input.existingForeign ? captureReadonlySourceProcessTree(writer.pid!) : []
  let filesBefore!: ReturnType<typeof sourceFiles>,
    currentData = input.existingForeign?.currentData ?? '',
    readonlyPhase: ReadonlySourcePhase | undefined = input.existingForeign?.phase
  if (input.existingForeign) {
    const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as {
      dataDir: string
      vaults: { id: string; path: string }[]
    }
    if (
      realpathSync(config.dataDir) !== realpathSync(currentData) ||
      realpathSync(currentData) === oldData ||
      !config.vaults.some((vault) => vault.id === currentVaultId && realpathSync(vault.path) === realpathSync(currentData)) ||
      !readonlyPhase ||
      readonlyPhase.currentData !== realpathSync(currentData) ||
      readonlyPhase.failures.length
    )
      throw new Error('Q8_FOREIGN_TAIL_EXISTING_CURRENT_REQUIRED')
    filesBefore = sourceFiles(oldData)
  }
  const { app, page } = await (input.existingForeign
      ? Promise.resolve({ app: input.app, page: input.existingForeign.page })
      : input.restart(async () => {
          const file = join(directory, 'jiwei-config.json'),
            config = JSON.parse(readFileSync(file, 'utf8')) as {
              dataDir: string
              vaults: { id: string; name: string; path: string }[]
            }
          expect(realpathSync(config.dataDir)).toBe(oldData)
          const source = config.vaults.filter((vault) => vault.id === root.vaultId)
          expect(source).toHaveLength(1)
          expect(realpathSync(source[0].path)).toBe(oldData)
          filesBefore = sourceFiles(oldData)
          currentData = mkdtempSync(join(directory, 'native-q8-empty-current-'))
          expect(readdirSync(currentData)).toEqual([])
          writeFileSync(
            file + '.tmp',
            JSON.stringify(
              {
                ...config,
                dataDir: currentData,
                vaults: [...config.vaults, { id: currentVaultId, name: 'Native Q8 empty current vault', path: currentData }]
              },
              null,
              2
            ),
            { flag: 'wx', mode: 0o600 }
          )
          renameSync(file + '.tmp', file)
          if (input.onReadonlySourcePhase) {
            await expect.poll(() => readonlySourceProcessesExited(writerPids), { timeout: 15_000 }).toBe(true)
            const appRoot = process.env.JIWEI_RAG_APP_ROOT ? realpathSync(process.env.JIWEI_RAG_APP_ROOT) : realpathSync('.'),
              out = process.env.JIWEI_RAG_APP_OUT ? realpathSync(process.env.JIWEI_RAG_APP_OUT) : join(appRoot, 'out')
            readonlyPhase = beginReadonlySourcePhase({ directory, mainEntry: join(out, 'main/index.js'), writer, writerPids })
            input.onReadonlySourcePhase(readonlyPhase)
          }
        })),
    track = (label: string) => {
      if (readonlyPhase) observeReadonlySourcePhase(readonlyPhase, label, app.process().pid!)
    },
    observe = async (): Promise<Storage> => {
      track('before-foreign-readonly-storage-observer')
      const state = (await app.evaluate(
        (_electron, value) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(value.helper)(value.helper)
            .inspectForeignAnswerStorage(value.directory, value.sourceVaultId, value.currentVaultId),
        {
          helper: input.observationHelper ?? join(directory, 'publication-evidence.cjs'),
          directory,
          sourceVaultId: root.vaultId,
          currentVaultId
        }
      )) as Storage
      track('after-foreign-readonly-storage-observer')
      for (const vault of [state.source, state.current]) {
        expect(vault.connectionReadOnly).toBe(true)
        expect(vault.changesBefore).toEqual({ n: 0 })
        expect(vault.changesAfter).toEqual({ n: 0 })
      }
      return state
    }
  track('after-foreign-launch-before-first-driver-api')
  const registry = await page.evaluate(() => window.jiwei.vaults.list())
  track('after-foreign-vault-registry-api')
  expect(registry.filter((vault) => vault.active)).toEqual([expect.objectContaining({ id: currentVaultId, path: currentData })])
  const source = registry.find((vault) => vault.id === root.vaultId)
  expect(source).toMatchObject({ active: false })
  expect(realpathSync(source!.path)).toBe(oldData)
  expect(sourceFiles(oldData)).toEqual(filesBefore)
  const pendingStartup = (jobs: StartupJob[]) => {
    if (!input.existingForeign) return jobs
    for (const prior of input.existingForeign.startupJobs) expect(jobs.find((job) => job.id === prior.id)).toEqual(prior)
    return jobs.filter((job) => !input.existingForeign!.startupJobs.some((prior) => prior.id === job.id))
  }
  await expect
    .poll(
      async () => {
        const startup = await observe()
        expect(sourceFiles(oldData)).toEqual(filesBefore)
        return foreignStartupIndexState(pendingStartup(startup.current.jobs), startup.current.indexStartup)
      },
      { timeout: 60_000, intervals: [100, 250, 500] }
    )
    .toBe('settled')
  const before = await observe()
  expect(foreignStartupIndexState(pendingStartup(before.current.jobs), before.current.indexStartup)).toBe('settled')
  await input.info.attach('native-q8-foreign-startup-index-settled', {
    body: JSON.stringify(
      { currentVaultId, jobs: before.current.jobs, jobsFingerprint: before.current.rows.jobs, indexStartup: before.current.indexStartup },
      null,
      2
    ),
    contentType: 'application/json'
  })
  expect(before.current.actorId).not.toBe(before.source.actorId)
  expect(before.source.results).toEqual(input.expectedResults)
  expect(before.source.results).toHaveLength(8)
  expect(before.current.results).toEqual([])
  expect(before.current.rows.messages.count).toBe(0)
  expect(before.current.rows.answer_feedback.count).toBe(0)
  assertSends()

  // Choose the old vault through the real overview drilldown; no session,
  // answer target, conversation or permission is installed by this harness.
  const center = await openHealthTab(page, '健康概览'),
    overview = center.getByTestId('health-overview')
  track('before-foreign-overview-and-lineage-ui')
  await overview.getByLabel('查看范围', { exact: true }).selectOption('all-accessible')
  const sourceSummary = overview.locator(`[data-testid="health-vault-summary"][data-vault-id="${root.vaultId}"]`)
  await expect(sourceSummary).toHaveAccessibleName(source!.name)
  await sourceSummary
    .locator('[data-health-card="total"]')
    .getByRole('button', { name: '来源清单', exact: true })
    .click()
  await expect(overview.getByLabel('查看范围', { exact: true })).toHaveValue('vault')
  await expect(overview.getByLabel('查看范围', { exact: true }).locator('option:checked')).toContainText(source!.name)
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  await center.getByRole('tab', { name: '知识治理', exact: true }).click()
  const governance = center.getByTestId('health-governance'),
    sourceKey = JSON.stringify([root.vaultId, root.entityType, root.entityId])
  await governance.locator('#health-governance-source').selectOption(sourceKey)
  let cursor: string | undefined,
    opened = false
  for (let index = 0; index < 100; index++) {
    // The bridge only identifies an actual authorized edge already supplied to
    // this UI page. Navigation still uses that edge's real button and app preflight.
    track('before-foreign-public-lineage-' + index)
    const lineage = actual(
      await page.evaluate((value) => window.jiwei.knowledgeHealth.lineage(value), {
        ref: root,
        ...(cursor ? { cursor } : {})
      })
    )
    track('after-foreign-public-lineage-' + index)
    const target = lineage.items
      .flatMap((entry) => [entry.from, entry.to])
      .find(
        (candidate) =>
          candidate.type === 'citation' && candidate.scopeType === 'message' && candidate.scopeId === input.originalChat.message.id
      )
    expect(lineage.subject).toMatchObject({ visibility: 'available', target: { type: 'source', ref: root } })
    await expect(governance.getByTestId('governance-edge')).toHaveCount(lineage.items.length)
    if (target?.type === 'citation') {
      const citation = `[data-governance-target-id="${target.citationEntryId}"]`,
        edge = governance.getByTestId('governance-edge').filter({ has: page.locator(citation) }).first()
      await edge.locator(':scope > details > summary').click()
      await edge.locator(citation).click()
      opened = true
      break
    }
    if (!lineage.nextCursor) break
    cursor = lineage.nextCursor
    await governance.getByTestId('governance-lineage-next').click()
  }
  expect(opened, 'Actual retained original-message citation must be navigable through source lineage').toBe(true)
  const evidence = center.getByTestId('health-evidence-tab'),
    answer = evidence.getByTestId('health-evidence-answer'),
    history = evidence.getByTestId('health-feedback-history'),
    record = history.getByTestId('health-feedback-record').filter({ hasText: input.engineeringBasis })
  await expect(answer.locator('.chat-md')).toHaveText(input.originalChat.message.content)
  await expect(record).toContainText(input.engineeringBasis)
  await expect(record).toContainText('记录可读取')
  await expect(record).toContainText('已保存在本机')
  await record.locator(':scope > details > summary').click()
  await expect(record).toContainText(input.feedback.feedbackId)
  expect(input.feedback.issueId).not.toBeNull()
  await expect(record).toContainText(input.feedback.issueId!)
  for (const testId of [
    'health-feedback-form',
    'feedback-evaluation-section',
    'health-issue-resolution',
    'claim-model-work',
    'health-reexecution'
  ])
    await expect(evidence.getByTestId(testId)).toHaveCount(0)
  track('before-foreign-public-answer-evidence')
  const foreign = actual(
    await page.evaluate((value) => window.jiwei.knowledgeHealth.answerEvidence(value), {
      vaultId: root.vaultId,
      messageId: input.originalChat.message.id
    })
  )
  track('after-foreign-public-answer-evidence')
  expect(foreign).toMatchObject({
    messageId: input.originalChat.message.id,
    conversationId: input.originalChat.conversationId,
    answer: input.originalChat.message.content,
    feedback: expect.arrayContaining([
      expect.objectContaining({
        feedbackId: input.feedback.feedbackId,
        issueId: input.feedback.issueId,
        state: 'available',
        persistence: 'local',
        note: input.engineeringBasis
      })
    ])
  })

  await center.getByRole('tab', { name: '健康概览', exact: true }).click()
  await overview.getByLabel('查看范围', { exact: true }).selectOption('current')
  await expect(overview.getByLabel('查看范围', { exact: true })).toHaveValue('current')
  await center.getByRole('tab', { name: '答案证据', exact: true }).click()
  await expect(evidence).toBeVisible()
  await expect(evidence.getByTestId('health-evidence-answer')).toHaveCount(0)
  await expect(evidence.getByTestId('health-feedback-history')).toHaveCount(0)
  await expect(evidence).not.toContainText(input.engineeringBasis)
  const after = await observe()
  expect(after).toEqual(before)
  expect(sourceFiles(oldData)).toEqual(filesBefore)
  assertSends()
  await input.info.attach('native-q8-foreign-answer-readonly', {
    body: JSON.stringify(
      {
        sourceVaultId: root.vaultId,
        currentVaultId,
        originalChat: input.originalChat,
        sourceFiles: filesBefore,
        before,
        after,
        historicalSdkSends: input.historicalPeerCounts ?? null,
        currentSdkSends: input.peerCounts(),
        readonlySourcePhase: readonlyPhase
      },
      null,
      2
    ),
    contentType: 'application/json'
  })
}
