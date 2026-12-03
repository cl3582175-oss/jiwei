import { expect, type Locator, type Page } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import type { DraftView, GateContext, GateDecision, HealthResult, PublicationResult, SourceRef } from '../../src/shared/knowledgeHealth'
import type { GovernanceDetail, HistoryEntry } from '../../src/shared/knowledgeGovernance'
import type { Job } from '../../src/shared/types'

// Sequential drivers for a caller-owned real corpus and checkpoint. These helpers
// neither provide human judgments nor alter the public bridge or provider transport.
export type RealQualityActiveEdition = { manifestId: string; revisionId: string; sequence: number }
export type RealQualityUiAction =
  | 'save-draft'
  | 'preview-candidate'
  | 'confirm-candidate'
  | 'check-gate'
  | 'preview-publish'
  | 'confirm-publish'
  | 'preview-rollback'
  | 'confirm-rollback'
export type RealQualityUiHooks = {
  /** The caller durably checkpoints this intent before the UI can write. */
  beforeMutation?: (action: RealQualityUiAction, identity: unknown) => Promise<void>
  observed?: (action: RealQualityUiAction, observation: unknown) => Promise<void>
  timeoutMs?: number
}
export type RealQualityGateObservation = {
  decision: GateDecision['decision'] | 'not_collected'
  reasonCodes: string[]
  uiText: string
}
export type RealQualityCandidateObservation = {
  state: 'candidate_ready' | 'blocked' | 'failed' | 'canceled' | 'paused'
  draft: DraftView
  baseline: RealQualityActiveEdition
  sourceBaseRevisionId?: string
  candidateManifestId: string | null
  job: Job | null
  context: GateContext | null
  previewText: string | null
  reasonCodes: string[]
}
export type RealQualityPublicationObservation = {
  state: 'published' | 'rolled_back' | 'blocked'
  before: GateContext
  after: GateContext | null
  gate: RealQualityGateObservation | null
  previewText: string | null
  receiptText: string | null
  publication: GovernanceDetail | null
  result: PublicationResult | null
  reasonCodes: string[]
  blockedAt: 'gate' | 'preview' | 'confirmation' | null
}
export type RealQualityPublicationResume = { auditId: string; before: GateContext }

/** Retains the actual public failure/observation instead of manufacturing success. */
export class RealQualityUiError extends Error {
  constructor(
    readonly reasonCode: string,
    readonly observation?: unknown
  ) {
    super(reasonCode)
    this.name = 'RealQualityUiError'
  }
}
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const sameRoot = (left: SourceRef, right: SourceRef) =>
  left.vaultId === right.vaultId && left.entityType === right.entityType && left.entityId === right.entityId
const actual = <T>(result: HealthResult<T>): T => {
  if (!result.ok) throw new RealQualityUiError(result.error.code, result.error)
  return result.data
}
const timeout = (hooks: RealQualityUiHooks) => hooks.timeoutMs ?? 180_000
const hasOption = (select: Locator, value: string) =>
  select.locator('option').evaluateAll((options, value) => options.some((option) => (option as HTMLOptionElement).value === value), value)

async function navigationFailure(page: Page, reasonCode: string, step: string): Promise<never> {
  let observation: unknown
  try {
    observation = await page.evaluate(() => ({
      saveState: document.querySelector('[data-testid="knowledge-health-center"]')?.getAttribute('data-location-save-state') ?? null,
      tabs: [...document.querySelectorAll('[data-testid="knowledge-health-center"] [role="tab"]')].map((tab) => ({
        name: tab.textContent?.trim(),
        selected: tab.getAttribute('aria-selected')
      })),
      sourceDetailOpen: document.querySelector('[data-testid="health-source-detail"]')?.getAttribute('data-state') === 'open',
      leaveDecision: document.querySelector('[data-testid="health-leave-decision"]')?.textContent?.trim().slice(0, 1200) ?? null,
      saveError: document.querySelector('[data-testid="settings-leave-error"]')?.textContent?.trim().slice(0, 1200) ?? null
    }))
  } catch {
    observation = { unavailable: true }
  }
  throw new RealQualityUiError(reasonCode, { step, observation })
}

async function assertNavigationStart(page: Page, step: string) {
  if (await page.getByTestId('settings-leave-error').isVisible()) await navigationFailure(page, 'UI_NAVIGATION_SAVE_FAILED', step)
  // A pre-existing decision may belong to a quit or another caller's intent.
  // Only retain decisions caused by this helper's own navigation action.
  if (await page.getByTestId('health-leave-decision').isVisible()) await navigationFailure(page, 'UI_NAVIGATION_PENDING_DECISION', step)
}

async function waitForRealQualityNavigation(page: Page, step: string, ready: () => Promise<boolean>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs,
    decision = page.getByTestId('health-leave-decision'),
    center = page.getByTestId('knowledge-health-center')
  let kept = false
  while (true) {
    if (await page.getByTestId('settings-leave-error').isVisible()) await navigationFailure(page, 'UI_NAVIGATION_SAVE_FAILED', step)
    if (await decision.isVisible()) {
      if ((await decision.getByRole('alert').allTextContents()).some((text) => text.trim()))
        await navigationFailure(page, 'UI_NAVIGATION_SAVE_FAILED', step)
      if (!kept) {
        kept = true
        await decision.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
      }
    } else if ((await center.isVisible()) && (await center.getAttribute('data-location-save-state')) === 'saved' && (await ready())) return
    if (Date.now() >= deadline) await navigationFailure(page, 'UI_NAVIGATION_NOT_SETTLED', step)
    await page.waitForTimeout(50)
  }
}

/** Real UI navigation for the controlled quality path. Retaining a saved draft
 * is explicit; the selected tab and persisted location must both settle. */
export async function openRealQualityHealthTab(page: Page, tab: '解析与切片' | '质量评测' | '知识治理', timeoutMs = 30_000) {
  await assertNavigationStart(page, 'open-health')
  const dialog = page.getByTestId('settings-dialog'),
    center = page.getByTestId('knowledge-health-center')
  if (!(await dialog.isVisible())) {
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    // The health save marker does not exist on a legacy Settings entry yet.
    await expect(dialog).toBeVisible({ timeout: timeoutMs })
  }
  if (!(await center.isVisible())) await dialog.locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  await waitForRealQualityNavigation(page, 'health-hydration', () => center.isVisible(), timeoutMs)
  const detail = page.getByTestId('health-source-detail')
  if (await detail.isVisible()) {
    await detail.getByRole('button', { name: '关闭详情', exact: true }).click()
    await waitForRealQualityNavigation(page, 'close-source-detail', async () => !(await detail.isVisible()), timeoutMs)
  }
  const target = center.getByRole('tab', { name: tab, exact: true })
  if ((await target.getAttribute('aria-selected')) !== 'true') await target.click()
  await waitForRealQualityNavigation(
    page,
    'health-tab:' + tab,
    async () => (await target.getAttribute('aria-selected')) === 'true',
    timeoutMs
  )
  return center
}

/** A command select may disappear after committing (the manifest chooser).
 * Evaluate its supplied destination predicate only after the action and guard. */
export async function selectRealQualityUiOption(
  page: Page,
  select: Locator,
  value: string,
  input: {
    step: string
    timeoutMs: number
    ready?: () => Promise<boolean>
  }
) {
  await assertNavigationStart(page, input.step)
  await select.selectOption(value)
  await waitForRealQualityNavigation(page, input.step, input.ready ?? (async () => (await select.inputValue()) === value), input.timeoutMs)
}

async function rewind(previous: Locator) {
  for (let count = 0; await previous.isEnabled(); count++) {
    if (count >= 100) throw new RealQualityUiError('UI_PREVIOUS_PAGE_LIMIT')
    await previous.click()
  }
}
async function history(page: Page, root: SourceRef): Promise<HistoryEntry[]> {
  const items: HistoryEntry[] = [],
    cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const value = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.history(input), { ref: root, ...(cursor ? { cursor } : {}) })
    )
    if (value.subject.visibility !== 'available') throw new RealQualityUiError('HISTORY_UNAVAILABLE', value)
    items.push(...value.items)
    if (!value.nextCursor) return items
    if (cursors.has(value.nextCursor)) throw new RealQualityUiError('HISTORY_CURSOR_REPEATED', value)
    cursors.add(value.nextCursor)
    cursor = value.nextCursor
  } while (cursors.size < 100)
  throw new RealQualityUiError('HISTORY_PAGE_LIMIT')
}
async function manifestDetail(page: Page, root: SourceRef, manifestId: string, cursor?: string) {
  return actual(
    await page.evaluate((input) => window.jiwei.knowledgeHealth.governanceDetail(input), {
      ref: root,
      target: { type: 'manifest' as const, vaultId: root.vaultId, manifestId },
      ...(cursor ? { cursor } : {}),
      pageSize: 50
    })
  )
}
async function activeEdition(page: Page, root: SourceRef): Promise<RealQualityActiveEdition> {
  const entries = await history(page, root)
  for (const entry of [...entries].reverse()) {
    if (entry.target.type !== 'manifest' || entry.visibility !== 'available') continue
    const value = await manifestDetail(page, root, entry.target.manifestId)
    if (value.state !== 'available' || value.detail.type !== 'manifest' || !value.detail.active) continue
    const active = value.detail.active,
      cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const serving = await manifestDetail(page, root, active.target.manifestId, cursor)
      if (
        serving.state !== 'available' ||
        serving.detail.type !== 'manifest' ||
        serving.detail.active?.target.manifestId !== active.target.manifestId ||
        serving.detail.active.sequence !== active.sequence
      )
        throw new RealQualityUiError('ACTIVE_EDITION_CHANGED', serving)
      const member = serving.items.find((item) => item.type === 'member' && sameRoot(item.target.ref, root))
      if (member?.type === 'member')
        return { manifestId: active.target.manifestId, revisionId: member.target.revisionId, sequence: active.sequence }
      if (!serving.nextCursor) break
      if (cursors.has(serving.nextCursor)) throw new RealQualityUiError('MANIFEST_CURSOR_REPEATED', serving)
      cursors.add(serving.nextCursor)
      cursor = serving.nextCursor
    } while (cursors.size < 100)
  }
  throw new RealQualityUiError('ACTIVE_EDITION_NOT_DISCLOSED')
}
async function openParsing(page: Page, root: SourceRef, revisionId: string, timeoutMs: number) {
  const center = await openRealQualityHealthTab(page, '解析与切片', timeoutMs)
  await selectRealQualityUiOption(
    page,
    center.getByLabel('选择来源', { exact: true }),
    JSON.stringify([root.vaultId, root.entityType, root.entityId]),
    { step: 'parsing-source', timeoutMs }
  )
  await selectRealQualityUiOption(page, center.getByLabel('表示版本', { exact: true }), revisionId, { step: 'parsing-revision', timeoutMs })
  const editor = center.getByTestId('health-parsing-editor')
  await expect(editor).toBeVisible()
  for (const pane of ['source', 'structure', 'chunks']) await expect(editor.getByTestId('health-pane-' + pane)).toBeVisible()
  return editor
}
async function loadDraft(page: Page, root: SourceRef, revisionId: string, draftId?: string) {
  return actual(
    await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
      ref: root,
      baseRevisionId: revisionId,
      ...(draftId ? { draftId } : {})
    })
  )
}

export async function saveRealQualityTextDraft(
  page: Page,
  input: RealQualityUiHooks & {
    root: SourceRef
    revisionId: string
    unitId: string
    beforeTextSha256: string
    replacementText: string
    reason: string
  }
): Promise<DraftView> {
  // The current public text editor exposes this operation reason, not a free-text reason field.
  if (input.reason !== 'HUMAN_CORRECTION') throw new RealQualityUiError('UI_TEXT_REASON_NOT_SUPPORTED', { reason: input.reason })
  if (!/^[a-f0-9]{64}$/.test(input.beforeTextSha256)) throw new RealQualityUiError('BEFORE_TEXT_SHA256_REQUIRED')
  const view = actual(
    await page.evaluate((value) => window.jiwei.knowledgeHealth.loadRepresentation(value), {
      ref: input.root,
      revisionId: input.revisionId,
      view: 'machine' as const
    })
  )
  try {
    if (view.identity.kind !== 'immutable_revision' || view.identity.revisionId !== input.revisionId || !view.sourceIR)
      throw new RealQualityUiError('EXACT_REPRESENTATION_REQUIRED', view)
    const node = view.sourceIR.nodes.find((node) => node.id === input.unitId)
    if (!node || node.text === null || sha256(node.text) !== input.beforeTextSha256)
      throw new RealQualityUiError('BEFORE_TEXT_CHANGED', {
        unitId: input.unitId,
        actualSha256: node?.text === null || !node ? null : sha256(node.text)
      })
    const editor = await openParsing(page, input.root, input.revisionId, timeout(input))
    await editor.locator('#health-outline-search').fill('')
    const outline = editor.getByTestId('health-structure-outline'),
      previous = outline.getByRole('button', { name: '上一页', exact: true })
    await rewind(previous)
    const selected = outline.locator(`[data-native-unit=${JSON.stringify(input.unitId)}]`)
    for (let count = 0; !(await selected.count()); count++) {
      const next = outline.getByRole('button', { name: '下一页', exact: true })
      if (count >= 100 || !(await next.isEnabled())) throw new RealQualityUiError('UNIT_NOT_IN_PUBLIC_OUTLINE', { unitId: input.unitId })
      await next.click()
    }
    await selected.click()
    const text = editor.getByTestId('health-corrected-text')
    await expect(text).toBeEnabled()
    const stored = await loadDraft(page, input.root, input.revisionId)
    const prior = stored?.patches.find((patch) => patch.type === 'text_correct' && patch.targetSpan.unitId === input.unitId)
    if (prior?.type === 'text_correct' && prior.replacementText === input.replacementText && prior.reason === input.reason) {
      await expect(text).toHaveValue(input.replacementText)
      await input.observed?.('save-draft', stored)
      return stored!
    }
    if (sha256(await text.inputValue()) !== input.beforeTextSha256) throw new RealQualityUiError('WORKING_TEXT_CHANGED', stored)
    if (input.replacementText === (await text.inputValue())) throw new RealQualityUiError('TEXT_CORRECTION_HAS_NO_CHANGE')
    await text.fill(input.replacementText)
    await input.beforeMutation?.('save-draft', {
      root: input.root,
      revisionId: input.revisionId,
      unitId: input.unitId,
      previousDraft: stored
    })
    await editor.getByRole('button', { name: '保存草稿', exact: true }).click()
    await expect
      .poll(
        async () => {
          const saved = await loadDraft(page, input.root, input.revisionId)
          return saved?.patches.some(
            (patch) =>
              patch.type === 'text_correct' &&
              patch.targetSpan.unitId === input.unitId &&
              patch.replacementText === input.replacementText &&
              patch.reason === input.reason
          )
        },
        { timeout: timeout(input) }
      )
      .toBe(true)
    const saved = await loadDraft(page, input.root, input.revisionId)
    if (!saved || saved.validity !== 'valid') throw new RealQualityUiError('SAVED_DRAFT_NOT_VALID', saved)
    await input.observed?.('save-draft', saved)
    return saved
  } finally {
    if (view.previewId)
      actual(await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), view.previewId))
  }
}

async function observeCandidateEvents(page: Page, vaultId: string) {
  const key = randomUUID()
  await page.evaluate(
    ({ key, vaultId }) => {
      const host = window as unknown as { __realQualityCandidateObservers?: Record<string, { ids: string[]; stop(): void }> }
      const observers = (host.__realQualityCandidateObservers ??= {})
      const ids: string[] = []
      const stop = window.jiweiEvents.on('knowledgeHealth:changed', (event) => {
        if (event.vaultId === vaultId && event.kind === 'candidate') ids.push(...event.ids)
      })
      observers[key] = { ids, stop }
    },
    { key, vaultId }
  )
  return {
    read: () =>
      page.evaluate((key) => {
        const host = window as unknown as { __realQualityCandidateObservers: Record<string, { ids: string[] }> }
        return [...new Set(host.__realQualityCandidateObservers[key].ids)]
      }, key),
    close: () =>
      page.evaluate((key) => {
        const host = window as unknown as { __realQualityCandidateObservers: Record<string, { stop(): void }> }
        host.__realQualityCandidateObservers[key].stop()
        delete host.__realQualityCandidateObservers[key]
        if (!Object.keys(host.__realQualityCandidateObservers).length) delete (host as Partial<typeof host>).__realQualityCandidateObservers
      }, key)
  }
}

export async function buildRealQualityCandidate(
  page: Page,
  input: RealQualityUiHooks & {
    root: SourceRef
    revisionId: string
    draftId: string
    expectedEditSequence: number
    /** A checkpointed confirmation is observed only; it is never clicked again. */
    resume?: { candidateManifestId: string; jobId: string; baseline: RealQualityActiveEdition; sourceBaseRevisionId?: string }
  }
): Promise<RealQualityCandidateObservation> {
  const draft = await loadDraft(page, input.root, input.revisionId, input.draftId)
  if (!draft || draft.editSequence !== input.expectedEditSequence || draft.validity !== 'valid')
    throw new RealQualityUiError('EXACT_SAVED_DRAFT_REQUIRED', draft)
  const baseline = input.resume?.baseline ?? (await activeEdition(page, input.root))
  if (
    (input.resume?.sourceBaseRevisionId && input.resume.sourceBaseRevisionId !== input.revisionId) ||
    (baseline.revisionId !== input.revisionId && input.resume?.sourceBaseRevisionId !== input.revisionId)
  )
    throw new RealQualityUiError('DRAFT_BASELINE_REVISION_CHANGED', baseline)
  let candidateManifestId = input.resume?.candidateManifestId,
    jobId = input.resume?.jobId,
    previewText: string | null = null
  if (!input.resume) {
    const editor = await openParsing(page, input.root, input.revisionId, timeout(input))
    await input.beforeMutation?.('preview-candidate', { draft, baseline })
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    const preview = page.getByTestId('health-change-preview')
    await expect(preview).toBeVisible()
    previewText = await preview.innerText()
    const confirm = preview.getByRole('button', { name: '确认并构建候选', exact: true })
    if (!(await confirm.isEnabled()))
      return {
        state: 'blocked',
        draft,
        baseline,
        candidateManifestId: null,
        job: null,
        context: null,
        previewText,
        reasonCodes: await preview.getByRole('alert').allTextContents()
      }
    const beforeJobs = new Set((await page.evaluate(() => window.jiwei.jobs.list())).map((job) => job.id)),
      events = await observeCandidateEvents(page, input.root.vaultId)
    try {
      await input.beforeMutation?.('confirm-candidate', { draft, baseline, previewText })
      await confirm.click()
      await expect.poll(async () => (await events.read()).length, { timeout: timeout(input) }).toBe(1)
      const ids = await events.read()
      if (ids.length !== 1) throw new RealQualityUiError('CANDIDATE_EVENT_AMBIGUOUS', ids)
      candidateManifestId = ids[0]
      const jobs = (await page.evaluate(() => window.jiwei.jobs.list())).filter(
        (job) => job.kind === 'health.correction' && !beforeJobs.has(job.id)
      )
      if (jobs.length !== 1) throw new RealQualityUiError('CANDIDATE_JOB_AMBIGUOUS', { candidateManifestId, jobs })
      jobId = jobs[0].id
      await input.observed?.('confirm-candidate', { candidateManifestId, jobId, baseline, draft })
    } finally {
      await events.close().catch(() => {})
    }
  }
  await expect
    .poll(
      async () => {
        const job = (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === jobId)
        return job && ['done', 'failed', 'canceled', 'paused'].includes(job.status)
      },
      { timeout: timeout(input), intervals: [500] }
    )
    .toBe(true)
  const job = (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === jobId)
  if (!job || !candidateManifestId)
    throw new RealQualityUiError('CONFIRMED_CANDIDATE_IDENTITY_MISSING', { candidateManifestId, jobId, job })
  if (job.kind !== 'health.correction' || !['done', 'failed', 'canceled', 'paused'].includes(job.status))
    throw new RealQualityUiError('CANDIDATE_JOB_NOT_SETTLED', job)
  const serving = await activeEdition(page, input.root)
  if (serving.manifestId !== baseline.manifestId || serving.revisionId !== baseline.revisionId || serving.sequence !== baseline.sequence)
    throw new RealQualityUiError('CANDIDATE_REPLACED_BASELINE', { baseline, serving, candidateManifestId, job })
  const result: RealQualityCandidateObservation = {
    state: job.status === 'done' ? 'candidate_ready' : (job.status as 'failed' | 'canceled' | 'paused'),
    draft,
    baseline,
    ...(input.resume?.sourceBaseRevisionId ? { sourceBaseRevisionId: input.resume.sourceBaseRevisionId } : {}),
    candidateManifestId,
    job,
    context: null,
    previewText,
    reasonCodes: job.error ? [job.error] : []
  }
  if (job.status === 'done') {
    result.context = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.gateContext(input), { vaultId: input.root.vaultId, candidateManifestId })
    )
    if (
      result.context.candidate.baseManifestId !== baseline.manifestId ||
      result.context.active?.manifestId !== baseline.manifestId ||
      result.context.active.sequence !== baseline.sequence
    )
      throw new RealQualityUiError('CANDIDATE_REPLACED_BASELINE', result)
    if (result.context.candidate.state !== 'candidate_ready') throw new RealQualityUiError('CANDIDATE_NOT_READY', result)
  }
  await input.observed?.('confirm-candidate', result)
  return result
}

async function readGate(gate: Locator): Promise<RealQualityGateObservation> {
  const view = gate.getByTestId('gate-decision').first(),
    decision = await view.getAttribute('data-decision')
  if (!['pass', 'blocked', 'unconfigured', 'incomparable', 'not_collected'].includes(decision ?? ''))
    throw new RealQualityUiError('GATE_DECISION_UNAVAILABLE')
  return {
    decision: decision as RealQualityGateObservation['decision'],
    reasonCodes: await view.locator('ul').first().locator('li').allTextContents(),
    uiText: await view.innerText()
  }
}
async function gateContext(page: Page, root: SourceRef, candidateManifestId: string, evalRunId?: string) {
  return actual(
    await page.evaluate((input) => window.jiwei.knowledgeHealth.gateContext(input), {
      vaultId: root.vaultId,
      candidateManifestId,
      ...(evalRunId ? { evalRunId } : {})
    })
  )
}
function blocked(
  before: GateContext,
  blockedAt: RealQualityPublicationObservation['blockedAt'],
  gate: RealQualityGateObservation | null,
  previewText: string | null
): RealQualityPublicationObservation {
  return {
    state: 'blocked',
    before,
    after: null,
    gate,
    previewText,
    receiptText: null,
    publication: null,
    result: null,
    reasonCodes: [...(gate?.reasonCodes ?? []), ...(before.policyReasonCode ? [before.policyReasonCode] : [])],
    blockedAt
  }
}
async function publicationIdentity(page: Page, root: SourceRef, before: GateContext, action: 'publish' | 'rollback', auditId: string) {
  const publication = actual(
    await page.evaluate((input) => window.jiwei.knowledgeHealth.governanceDetail(input), {
      ref: root,
      target: { type: 'publication' as const, vaultId: root.vaultId, publicationId: auditId }
    })
  )
  if (
    publication.state !== 'available' ||
    publication.detail.type !== 'publication' ||
    publication.detail.action !== action ||
    !publication.detail.from ||
    publication.detail.sequence.state !== 'known'
  )
    throw new RealQualityUiError('PUBLICATION_DETAIL_INCOMPLETE', publication)
  if (action === 'rollback' && !publication.detail.rollbackOf)
    throw new RealQualityUiError('ROLLBACK_PUBLICATION_LINK_MISSING', publication)
  const result: PublicationResult = {
    fromManifestId: publication.detail.from.manifestId,
    toManifestId: publication.detail.to.manifestId,
    sequence: publication.detail.sequence.value,
    auditId
  }
  const after = await gateContext(page, root, before.candidate.manifestId)
  if (
    result.fromManifestId !== before.active?.manifestId ||
    result.toManifestId !== before.candidate.manifestId ||
    result.sequence !== before.active.sequence + 1 ||
    after.active?.manifestId !== result.toManifestId ||
    after.active.sequence !== result.sequence
  )
    throw new RealQualityUiError('PUBLICATION_IDENTITY_CHANGED', { before, after, result, publication })
  return { publication, result, after }
}
async function publicationReceipt(
  page: Page,
  root: SourceRef,
  actions: Locator,
  before: GateContext,
  action: 'publish' | 'rollback',
  oldAuditIds: Set<string>
) {
  const receipt = actions.getByTestId('gate-publication-receipt')
  await expect(receipt).toBeVisible()
  await receipt.locator('details > summary').click()
  const receiptText = await receipt.innerText(),
    entries = (await history(page, root)).filter(
      (entry) =>
        entry.action === (action === 'publish' ? 'publication' : 'rollback') &&
        entry.auditId &&
        !oldAuditIds.has(entry.auditId) &&
        receiptText.includes(entry.auditId)
    )
  if (entries.length !== 1 || entries[0].target.type !== 'publication' || !entries[0].auditId)
    throw new RealQualityUiError('PUBLICATION_RECEIPT_AMBIGUOUS', { entries, receiptText })
  return { receiptText, ...(await publicationIdentity(page, root, before, action, entries[0].auditId)) }
}

export async function publishRealQualityCandidate(
  page: Page,
  input: RealQualityUiHooks & {
    root: SourceRef
    candidateManifestId: string
    evalRunId: string
    resume?: RealQualityPublicationResume
  }
): Promise<RealQualityPublicationObservation> {
  if (input.resume) {
    if (
      input.resume.before.vaultId !== input.root.vaultId ||
      input.resume.before.candidate.manifestId !== input.candidateManifestId ||
      input.resume.before.selectedEvaluation?.evalRunId !== input.evalRunId
    )
      throw new RealQualityUiError('PUBLICATION_CHECKPOINT_IDENTITY_CHANGED', input.resume)
    const observed = await publicationIdentity(page, input.root, input.resume.before, 'publish', input.resume.auditId)
    if (
      observed.publication.state !== 'available' ||
      observed.publication.detail.type !== 'publication' ||
      observed.publication.detail.gate?.evalRunId !== input.evalRunId
    )
      throw new RealQualityUiError('PUBLICATION_EVALUATION_CHANGED', observed)
    const result: RealQualityPublicationObservation = {
      state: 'published',
      before: input.resume.before,
      gate: null,
      previewText: null,
      receiptText: null,
      ...observed,
      reasonCodes: [],
      blockedAt: null
    }
    await input.observed?.('confirm-publish', result)
    return result
  }
  const before = await gateContext(page, input.root, input.candidateManifestId, input.evalRunId)
  if (before.selectedEvaluation?.evalRunId !== input.evalRunId) throw new RealQualityUiError('EXACT_EVALUATION_REQUIRED', before)
  const center = await openRealQualityHealthTab(page, '质量评测', timeout(input))
  const advanced = center.getByRole('radio', { name: '专业', exact: true })
  if (!(await advanced.isChecked())) await advanced.click()
  await center.getByTestId('gate-choose-index').click()
  const gate = center.getByTestId('gate-workspace')
  await selectRealQualityUiOption(
    page,
    center.locator('#gate-source'),
    JSON.stringify([input.root.vaultId, input.root.entityType, input.root.entityId]),
    { step: 'gate-source', timeoutMs: timeout(input) }
  )
  await selectRealQualityUiOption(page, center.locator('#gate-manifest'), input.candidateManifestId, {
    step: 'gate-manifest',
    timeoutMs: timeout(input),
    ready: async () =>
      !(await center.getByTestId('gate-source-chooser').isVisible()) &&
      (await gate.getByText('所选索引版本: ' + input.candidateManifestId, { exact: true }).count()) === 1
  })
  const select = gate.locator('#gate-evaluation-run')
  await expect(select).toBeEnabled({ timeout: timeout(input) })
  for (let count = 0; !(await hasOption(select, input.evalRunId)); count++) {
    const next = gate.getByRole('button', { name: '下一页', exact: true }).first()
    if (count >= 100 || !(await next.isEnabled())) throw new RealQualityUiError('EVALUATION_NOT_IN_PUBLIC_GATE', before)
    await next.click()
    await expect(select).toBeEnabled({ timeout: timeout(input) })
  }
  await selectRealQualityUiOption(page, select, input.evalRunId, { step: 'gate-evaluation', timeoutMs: timeout(input) })
  const check = gate.getByTestId('gate-check')
  await expect(check).toBeVisible()
  if (!before.selectedEvaluation.policyVersion || !before.frozenPolicy)
    return blocked(before, 'gate', await readGate(gate), await gate.innerText())
  await expect(check).toBeEnabled({ timeout: timeout(input) })
  await input.beforeMutation?.('check-gate', before)
  await check.click()
  await expect(gate.getByTestId('gate-decision').first()).not.toHaveAttribute('data-decision', 'not_collected', { timeout: timeout(input) })
  const decision = await readGate(gate)
  await input.observed?.('check-gate', { context: before, gate: decision })
  if (decision.decision !== 'pass') return blocked(before, 'gate', decision, null)
  const actions = gate.getByTestId('gate-publication-actions'),
    previewButton = actions.getByTestId('gate-preview-publish')
  if (before.candidate.manifestId === before.active?.manifestId || before.candidate.purpose !== 'health_correction')
    return blocked(before, 'preview', decision, await actions.innerText())
  await expect(previewButton).toBeEnabled({ timeout: timeout(input) })
  await input.beforeMutation?.('preview-publish', before)
  await previewButton.click()
  const preview = actions.getByTestId('gate-action-preview')
  await expect(preview).toBeVisible()
  const previewText = await preview.innerText(),
    previewGate = await readGate(preview),
    confirm = preview.getByTestId('gate-confirm')
  if (previewGate.decision !== 'pass' || !(await confirm.isEnabled())) return blocked(before, 'confirmation', previewGate, previewText)
  const oldAuditIds = new Set((await history(page, input.root)).flatMap((entry) => (entry.auditId ? [entry.auditId] : [])))
  await input.beforeMutation?.('confirm-publish', { context: before, gate: previewGate, previewText })
  await confirm.click()
  const observed = await publicationReceipt(page, input.root, actions, before, 'publish', oldAuditIds)
  if (
    observed.publication.state !== 'available' ||
    observed.publication.detail.type !== 'publication' ||
    observed.publication.detail.gate?.evalRunId !== input.evalRunId
  )
    throw new RealQualityUiError('PUBLICATION_EVALUATION_CHANGED', observed)
  const result: RealQualityPublicationObservation = {
    state: 'published',
    before,
    gate: previewGate,
    previewText,
    ...observed,
    reasonCodes: [],
    blockedAt: null
  }
  await input.observed?.('confirm-publish', result)
  return result
}

export async function rollbackRealQualityPublication(
  page: Page,
  input: RealQualityUiHooks & {
    root: SourceRef
    baselineManifestId: string
    expectedActive: { manifestId: string; sequence: number }
    resume?: RealQualityPublicationResume
  }
): Promise<RealQualityPublicationObservation> {
  if (input.resume) {
    if (
      input.resume.before.vaultId !== input.root.vaultId ||
      input.resume.before.candidate.manifestId !== input.baselineManifestId ||
      input.resume.before.active?.manifestId !== input.expectedActive.manifestId ||
      input.resume.before.active.sequence !== input.expectedActive.sequence
    )
      throw new RealQualityUiError('ROLLBACK_CHECKPOINT_IDENTITY_CHANGED', input.resume)
    const observed = await publicationIdentity(page, input.root, input.resume.before, 'rollback', input.resume.auditId)
    const result: RealQualityPublicationObservation = {
      state: 'rolled_back',
      before: input.resume.before,
      gate: null,
      previewText: null,
      receiptText: null,
      ...observed,
      reasonCodes: [],
      blockedAt: null
    }
    await input.observed?.('confirm-rollback', result)
    return result
  }
  const before = await gateContext(page, input.root, input.baselineManifestId)
  if (before.active?.manifestId !== input.expectedActive.manifestId || before.active.sequence !== input.expectedActive.sequence)
    throw new RealQualityUiError('ROLLBACK_ACTIVE_CHANGED', before)
  const center = await openRealQualityHealthTab(page, '知识治理', timeout(input))
  const advanced = center.getByRole('radio', { name: '专业', exact: true })
  if (!(await advanced.isChecked())) await advanced.click()
  await selectRealQualityUiOption(
    page,
    center.locator('#health-governance-source'),
    JSON.stringify([input.root.vaultId, input.root.entityType, input.root.entityId]),
    { step: 'governance-source', timeoutMs: timeout(input) }
  )
  const historyPanel = center.getByTestId('governance-history'),
    previous = center.getByTestId('governance-history-previous')
  await expect(historyPanel).toBeVisible()
  await rewind(previous)
  const entries = historyPanel.getByTestId('governance-history-entry')
  await expect(entries.first()).toBeVisible({ timeout: timeout(input) })
  const row = entries.filter({
    has: page.locator(`[data-testid="governance-target"][data-governance-target-id="${input.baselineManifestId}"]`)
  })
  for (let count = 0; !(await row.count()); count++) {
    const next = historyPanel.getByTestId('governance-history-next')
    if (count >= 100 || !(await next.isEnabled()))
      throw new RealQualityUiError('BASELINE_NOT_IN_PUBLIC_HISTORY', { baselineManifestId: input.baselineManifestId })
    await next.click()
  }
  const restore = row.first().getByTestId('governance-restore')
  if (!(await restore.isEnabled())) return blocked(before, 'preview', null, await row.first().innerText())
  await restore.click()
  const gate = center.getByTestId('gate-workspace')
  await expect(gate).toContainText(input.baselineManifestId)
  const actions = gate.getByTestId('gate-publication-actions'),
    previewButton = actions.getByTestId('gate-preview-rollback')
  if (!(await previewButton.isVisible()) || !(await previewButton.isEnabled()))
    return blocked(before, 'preview', null, await actions.innerText())
  await input.beforeMutation?.('preview-rollback', before)
  await previewButton.click()
  const preview = actions.getByTestId('gate-action-preview')
  await expect(preview).toBeVisible()
  const previewText = await preview.innerText(),
    decision = await readGate(preview),
    confirm = preview.getByTestId('gate-confirm')
  if (!(await confirm.isEnabled()))
    return blocked(
      before,
      'confirmation',
      {
        ...decision,
        reasonCodes: (await preview.locator('li').allTextContents()).filter((reason) => /^[A-Z][A-Z0-9_]{0,127}$/.test(reason))
      },
      previewText
    )
  const oldAuditIds = new Set((await history(page, input.root)).flatMap((entry) => (entry.auditId ? [entry.auditId] : [])))
  await input.beforeMutation?.('confirm-rollback', { context: before, gate: decision, previewText })
  await confirm.click()
  const observed = await publicationReceipt(page, input.root, actions, before, 'rollback', oldAuditIds)
  const result: RealQualityPublicationObservation = {
    state: 'rolled_back',
    before,
    gate: decision,
    previewText,
    ...observed,
    reasonCodes: [],
    blockedAt: null
  }
  await input.observed?.('confirm-rollback', result)
  return result
}
