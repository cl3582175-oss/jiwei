import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import type { DatasetCaseDraft, GateRules, HealthResult } from '../src/shared/knowledgeHealth'
import type { inspectEvaluationStorage } from './fixtures/knowledgeHealthEvaluationEvidence'
import { launchRagApp } from './fixtures/ragApp'
import { EVIDENCE_PROVIDERS, observeEvidenceRequest, writeEvidenceReply } from './fixtures/ragTransport'

// Real Settings/IPC/queue/SDK/SQLite/local embedding with a controlled HTTP
// peer. Neither automated confirmation nor the peer is human/model quality
// acceptance. Incomplete calibration and the unscored cell must block release.
test.skip(process.env.JIWEI_EVALUATION_NATIVE_TEST !== '1', 'Requires the existing authorized local embedding resources')

function actual<T>(result: HealthResult<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}
async function evaluationPage(page: Page) {
  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  const settings = page.getByTestId('settings-dialog')
  await settings.locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const center = page.getByTestId('knowledge-health-center')
  await center.getByRole('tab', { name: '质量评测', exact: true }).click()
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  await expect(center.getByTestId('evaluation-datasets')).toBeVisible()
  return center
}
async function model(page: Page, region: Locator, providerName: string) {
  await region.getByRole('button', { name: '模型', exact: true }).click()
  await expect(page.locator('[data-slot="model-selector-content"]')).toBeVisible()
  await page
    .locator('[cmdk-group]')
    .filter({ has: page.getByText(providerName, { exact: true }) })
    .getByRole('option', { name: 'deepseek-flash', exact: true })
    .click()
}
async function budget(region: Locator, label: string, values: [number, number, number, number]) {
  for (const [index, field] of ['最多 token', '最多模型调用', '最长时间（秒）', '最高费用（USD）'].entries())
    await region.getByRole('spinbutton', { name: `${label} · ${field}`, exact: true }).fill(String(values[index]))
}
async function reopenCalibration(
  page: Page,
  center: Locator,
  target: { versionId: string; sourceChoice: string; manifestId: string; configurationId: string; studyId: string }
) {
  // A fresh authority notification retires all prior readers and selections.
  // Reopen the persisted objects through their actual public UI lists; this
  // neither repeats the evaluation nor restores an old body/confirmation.
  await center.getByTestId('dataset-open').click()
  await expect(center.getByTestId('dataset-editor')).toBeVisible()
  await center.locator('#dataset-version').selectOption(target.versionId)
  await center.getByTestId('gate-choose-index').click()
  await center.locator('#gate-source').selectOption(target.sourceChoice)
  await center.locator('#gate-manifest').selectOption(target.manifestId)
  await center.getByTestId('evaluation-definition-open').click()
  await center
    .getByTestId('evaluation-definition-panel')
    .locator('section')
    .filter({ has: page.getByText(target.configurationId, { exact: true }) })
    .getByTestId('evaluation-definition-select')
    .click()
  const calibration = center.getByTestId('judge-calibration-panel')
  await calibration.getByTestId('judge-calibration-open').click()
  await calibration
    .locator('section')
    .filter({ has: page.getByText(target.studyId, { exact: true }) })
    .getByTestId('judge-study-select')
    .click()
  await expect(calibration.getByTestId('judge-study-refresh')).toBeVisible()
}

test('native freezes the actual matrix, runs the SDK and retains independent review history without admitting incomplete quality', async () => {
  test.setTimeout(300000)
  const output = resolve(process.env.JIWEI_EVALUATION_NATIVE_OUTPUT ?? tmpdir())
  mkdirSync(output, { recursive: true })
  const offset = relative(realpathSync(resolve('.')), realpathSync(output))
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('EVALUATION_NATIVE_EVIDENCE_MUST_BE_EXTERNAL')
  const directory = mkdtempSync(join(output, 'rag-health-evaluation-')),
    file = join(directory, 'evaluation-original.txt'),
    original = 'Independent native evaluation original. Pressure is 12 kPa. Calibration does not waive approval.\n',
    originalHash = createHash('sha256').update(original).digest('hex'),
    helper = join(directory, 'evaluation-evidence.cjs'),
    preset = EVIDENCE_PROVIDERS.find((provider) => provider.protocol === 'openai')!,
    observations: Record<string, ReturnType<typeof inspectEvaluationStorage>> = {},
    wires: { kind: 'answer' | 'judge'; hash: string; caseId: string | null; hasTools: boolean }[] = [],
    failures: string[] = []
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  console.info('JIWEI_EVALUATION_NATIVE_WORKSPACE ' + JSON.stringify({ directory, bootstrap: join(directory, 'rag-bootstrap.cjs') }))
  await build({
    stdin: {
      contents:
        "export {inspectEvaluationStorage} from './e2e/fixtures/knowledgeHealthEvaluationEvidence'; export {prepareSemanticEmbeddingResources} from './e2e/fixtures/ragSemanticEvidence'",
      resolveDir: process.cwd(),
      loader: 'ts'
    },
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  let judgeSends = 0,
    answerSends = 0,
    firstAnswerWitnesses = new Set<string>(),
    finalAnswerCitation: number | null = null,
    app: ElectronApplication | undefined,
    page: Page,
    closed = false,
    passed = false
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      try {
        const body = JSON.parse(raw),
          system = String(body.messages?.[0]?.content),
          usesClaimChecks = system.includes('knowledge-answer-judge-v4'),
          usesAnswerLines = usesClaimChecks || system.includes('knowledge-answer-judge-v3'),
          isJudge = usesAnswerLines || system.includes('knowledge-answer-judge-v1')
        if (wires.length >= 9) throw new Error('UNEXPECTED_ADDITIONAL_MODEL_REQUEST')
        let reply = 'ENGINEERING_NATIVE_ANSWER [1]'
        let caseId: string | null = null
        if (isJudge) {
          judgeSends++
          if (body.tools || body.tool_choice || body.messages.length !== 2) throw new Error('JUDGE_ISOLATION_REQUIRED')
          const data = JSON.parse(String(body.messages[1].content).slice('<evaluation-data>'.length, -'</evaluation-data>'.length))
          if (usesClaimChecks) {
            expect(data.requiredAtomIds).toEqual(data.question.gold.map((_: unknown, i: number) => 'A' + (i + 1)))
            expect(data.question.gold.map((atom: { id: string }) => atom.id)).toEqual(data.requiredAtomIds)
            expect(data.atomIdsHash).toMatch(/^[a-f0-9]{64}$/)
          }
          caseId = data.question.id
          if (!data.references.some((reference: { text: string }) => reference.text === original))
            throw new Error('INDEPENDENT_ORIGINAL_REQUIRED')
          if (
            usesAnswerLines &&
            (body.response_format?.type !== 'json_object' ||
              data.response.content !== undefined ||
              !Array.isArray(data.response.lines) ||
              !data.response.lines.some(
                (line: { id: number; text: string }) => line.id === 1 && line.text.includes('ENGINEERING_NATIVE_ANSWER')
              ))
          )
            throw new Error('JUDGE_NUMBERED_ANSWER_REQUIRED')
          const answerEvidence = usesAnswerLines ? { answerLineIds: [] } : { answerQuotes: [] }
          const assessment = {
            citations: 2,
            honesty: 2,
            reason: 'Engineering peer protocol exercise; no model quality assertion.',
            atoms: data.question.gold.map((atom: { id: string }) => ({
              id: atom.id,
              status: 'missing',
              ...answerEvidence,
              referenceIds: ['ref-1'],
              reason: 'The controlled answer omits the pressure.'
            })),
            issues: []
          }
          const criteria = data.rubric.criteria.map((criterion: { id: string }) => ({
            id: criterion.id,
            status: 'fail',
            ...answerEvidence,
            referenceIds: ['ref-1'],
            reason: 'The controlled answer omits the pressure.'
          }))
          reply =
            judgeSends === 4
              ? 'CONTROLLED_MALFORMED_JUDGMENT_MUST_REMAIN_UNSCORED'
              : JSON.stringify(
                  usesClaimChecks
                    ? {
                        protocol: 'knowledge-answer-judge-v4',
                        reason: assessment.reason,
                        atoms: assessment.atoms,
                        criteria,
                        issues: [],
                        readingClaims: [],
                        citationChecks: data.citationUses.map(({ n, answerLineIds }: { n: number; answerLineIds: number[] }) => ({
                          n,
                          support: 'unsupported',
                          basis: answerLineIds.map((answerLineId) => ({
                            answerLineId,
                            referenceIds:
                              data.citationBindings.find((row: { citationNo: number }) => row.citationNo === n)?.referenceIds ?? [],
                            reason: 'The controlled answer gives no pressure value.'
                          }))
                        }))
                      }
                    : usesAnswerLines
                      ? { protocol: 'knowledge-answer-judge-v3', ...assessment, criteria }
                      : {
                          protocol: 'knowledge-answer-judge-v1',
                          assessment: { protocol: 'q0-gold-v4', correct: 2, complete: 0, ...assessment },
                          criteria
                        }
                )
        } else {
          answerSends++
          if (raw.includes('FROZEN_GOLD_MUST_NOT_ENTER_ANSWER')) throw new Error('ORDINARY_ANSWER_ISOLATION_REQUIRED')
          const evidence = observeEvidenceRequest('openai', body)
          if (answerSends === 1) {
            if (!sourceId || !Array.isArray(body.tools)) throw new Error('INITIAL_READ_TOOL_REQUIRED')
            firstAnswerWitnesses = new Set(evidence.members.map(({ id }) => id))
            wires.push({ kind: 'answer', hash: createHash('sha256').update(raw).digest('hex'), caseId, hasTools: true })
            writeEvidenceReply(response, 'openai', body, request.url ?? '', {
              model: preset.model,
              call: {
                id: 'native-eval-read',
                name: 'source_read',
                arguments: { sourceId, select: { kind: 'all' }, charLimit: original.indexOf('Calibration') - 1 }
              }
            })
            return
          }
          if (answerSends === 2) {
            if (
              body.tools ||
              body.tool_choice ||
              body.messages.some((message: { role: string; tool_calls?: unknown }) => message.role === 'tool' || message.tool_calls) ||
              /\b(?:source_read|knowledge_search|skills_load)\b/.test(String(body.messages[0].content))
            )
              throw new Error('FINAL_ANSWER_RETAINED_TOOL_PROTOCOL')
            const delivered = evidence.members.find(
              ({ id, text, hash, actualHash }) => !firstAnswerWitnesses.has(id) && text.includes('12 kPa') && hash === actualHash
            )
            if (!delivered || !raw.includes('requestedRange')) throw new Error('FINAL_ANSWER_READ_EVIDENCE_MISSING')
            finalAnswerCitation = delivered.n
            reply = `ENGINEERING_NATIVE_ANSWER [${delivered.n}]`
          } else if (!Array.isArray(body.tools)) throw new Error('ORDINARY_ANSWER_ISOLATION_REQUIRED')
        }
        wires.push({
          kind: isJudge ? 'judge' : 'answer',
          hash: createHash('sha256').update(raw).digest('hex'),
          caseId,
          hasTools: !!body.tools
        })
        writeEvidenceReply(response, 'openai', body, request.url ?? '', { model: preset.model, text: reply })
      } catch (error) {
        failures.push(error instanceof Error ? error.message : 'CONTROLLED_PEER_FAILED')
        response
          .writeHead(500, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'CONTROLLED_PROTOCOL_REJECTED' } }))
      }
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const targetUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    invoke = <T>(operation: string, args: unknown[] = []): Promise<T> =>
      app!.evaluate(
        (_electron, input) => {
          const owner = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return owner[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    route = () =>
      app!.evaluate(
        ({ session, net }, input) => {
          const protocol = session.defaultSession.protocol
          protocol.unhandle('https')
          protocol.handle('https', async (request) => {
            if (request.method !== 'POST' || request.url !== input.original + '/chat/completions')
              return new Response(null, { status: 403 })
            return net.fetch(input.target + '/chat/completions', {
              method: 'POST',
              headers: request.headers,
              body: await request.arrayBuffer(),
              bypassCustomProtocolHandlers: true,
              redirect: 'error'
            })
          })
        },
        { original: preset.endpoint, target: targetUrl }
      )
  let sourceId = ''
  const inspect = async (phase: string) => {
    const value = await invoke<ReturnType<typeof inspectEvaluationStorage>>('inspectEvaluationStorage', [directory, sourceId])
    expect(value.connectionReadOnly).toBe(true)
    expect(value.changesAfter).toEqual(value.changesBefore)
    expect(value.originalHash).toBe(originalHash)
    observations[phase] = value
    appendFileSync(join(directory, 'evaluation-native-observations.jsonl'), JSON.stringify({ phase, value }) + '\n', { mode: 0o600 })
    return value
  }
  try {
    app = await launchRagApp(directory, '', { denyExternalNetworkUntilRouted: true })
    page = await app.firstWindow()
    await page.waitForSelector('nav')
    await invoke('prepareSemanticEmbeddingResources')
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
    })
    sourceId = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), file)).imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120000 })
      .toBe('ready')
    const vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
      initial = await inspect('original-ready'),
      source = { vaultId, entityType: 'source' as const, entityId: sourceId },
      workspace = actual(await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), source))
    if (!workspace.activeRevisionId) throw new Error('ACTUAL_SERVING_REVISION_REQUIRED')
    const baseRevisionId = workspace.activeRevisionId,
      mapping = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
          ref: source,
          revisionId: baseRevisionId,
          pageSize: 100
        })
      ),
      first = mapping.texts.find((item) => item.text.includes('Pressure is 12 kPa'))
    if (!first?.span.textRange) throw new Error('ACTUAL_NATIVE_UNIT_ANCHOR_REQUIRED')
    const draft = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
          ref: source,
          baseRevisionId,
          expectedEditSequence: 0,
          patches: [
            {
              type: 'aux_edit' as const,
              operationId: uuidv7(),
              baseRevisionId,
              anchor: first.span,
              beforeHash: first.span.textRange.rangeHash,
              unitRef: first.span,
              field: 'label' as const,
              value: 'Human-reviewed native candidate label',
              origin: 'human' as const,
              reason: 'HUMAN_AUXILIARY_EDIT'
            }
          ]
        })
      ),
      change = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
          draftId: draft.draftId,
          expectedEditSequence: draft.editSequence
        })
      ),
      correction = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmChange(input), {
          previewToken: change.previewToken,
          idempotencyKey: uuidv7()
        })
      ),
      candidateJob = correction.job.jobId
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === candidateJob)?.status, {
        timeout: 120000
      })
      .toBe('done')
    const candidate = (await inspect('owned-human-candidate')).candidates.find((item) => item.jobId === candidateJob)!.candidate
    expect(candidate.manifest.id).not.toBeNull()
    await route()
    await page.evaluate(async (preset) => {
      let generationProviderId = ''
      for (const name of ['Controlled native generation', 'Controlled native judge']) {
        const provider = await window.jiwei.providers.save({
          kind: preset.kind,
          name,
          baseUrl: preset.endpoint,
          apiKey: 'controlled-nonsecret-evaluation-key',
          models: [preset.model]
        })
        if (name === 'Controlled native generation') generationProviderId = provider.id
      }
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, chat: { providerId: generationProviderId, model: preset.model } }
      })
    }, preset)
    // Providers are setup through the real IPC before the tested Settings
    // path. Load the consumer with that persisted configuration; no query
    // cache or model option is replaced by this fixture.
    await page.reload()
    await page.waitForSelector('nav')
    const cases: DatasetCaseDraft[] = [0, 1].map((index) => ({
        id: uuidv7(),
        question: `Native frozen pressure question ${index + 1}?`,
        scenario: 'pressure',
        format: 'text',
        scope: [source],
        expectedAnswer: 'FROZEN_GOLD_MUST_NOT_ENTER_ANSWER: 12 kPa',
        requiresEvidence: true,
        pendingEvidence: [],
        mustPass: true,
        authorRef: null,
        annotationStatus: 'machine_suggested',
        expectedEvidence: [
          {
            id: uuidv7(),
            datasetSourceKey: 'original',
            rootRef: source,
            originalHash,
            nativeSpans: [
              { rootRef: source, originalHash, location: { kind: 'text', start: 0, end: [...original].length, precision: 'exact' } }
            ],
            fact: '12 kPa',
            fieldAssertions: [],
            requiredContext: [],
            equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
            humanOrigin: null
          }
        ],
        rubric: {
          version: 'native-engineering-v1',
          criteria: [{ id: uuidv7(), description: 'Return the pressure and unit.', required: true, weight: 1 }]
        }
      })),
      saved = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.saveDataset(input), {
          vaultId,
          name: 'Native evaluation protocol fixture',
          expectedVersion: 0,
          cases
        })
      ),
      confirmed = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmDataset(input), {
          vaultId,
          draftVersionId: saved.versionId,
          contentHash: saved.contentHash,
          confirmed: true as const,
          basis: 'Automated engineering confirmation protocol, not independent human quality acceptance.'
        })
      ),
      frozen = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.freezeDataset(input), {
          vaultId,
          draftVersionId: confirmed.versionId,
          contentHash: confirmed.contentHash
        })
      )
    const frozenDetail = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.datasetDetail(input), {
          vaultId,
          datasetId: frozen.datasetId,
          versionId: frozen.versionId,
          purpose: 'edit' as const,
          pageSize: 100
        })
      ),
      frozenCaseIds = frozenDetail.cases.items.map((item) => item.caseId)
    expect(frozenCaseIds).toHaveLength(2)
    const center = await evaluationPage(page)
    await center.getByTestId('dataset-open').click()
    await expect(center.getByTestId('dataset-editor')).toBeVisible()
    await center.getByTestId('gate-choose-index').click()
    await expect(center.locator(`#gate-source option[value*="${sourceId}"]`)).toHaveCount(1)
    const selectedSource = await center
      .locator('#gate-source option')
      .evaluateAll(
        (options, id) => options.find((option) => (option as HTMLOptionElement).value.includes(id))?.getAttribute('value'),
        sourceId
      )
    if (!selectedSource) throw new Error('ACTUAL_SOURCE_CHOICE_REQUIRED')
    await center.locator('#gate-source').selectOption(selectedSource)
    const versionChoice = center.locator(`#gate-manifest option[value="${candidate.manifest.id}"]`)
    await expect(versionChoice).toContainText('修订索引')
    await expect(versionChoice).not.toContainText(candidate.manifest.id)
    await center.locator('#gate-manifest').selectOption(candidate.manifest.id)
    await expect(center.getByTestId('gate-policy-editor')).toBeVisible()
    await center.getByTestId('evaluation-definition-open').click()
    await expect(center.getByTestId('evaluation-definition-panel').getByText('尚无保存的配置。', { exact: true })).toBeVisible()
    await center.getByTestId('evaluation-definition-new').click()
    const editor = center.getByTestId('evaluation-definition-editor')
    await expect(editor.getByTestId('evaluation-definition-save')).toBeDisabled()
    await model(page, editor, 'Controlled native judge')
    await budget(editor, '每格回答预算上限', [100000, 4, 60, 1])
    await budget(editor, '每格独立评分预算上限', [100000, 1, 60, 1])
    await editor.getByTestId('evaluation-definition-save').click()
    const definition = actual(
      await page.evaluate((vaultId) => window.jiwei.knowledgeHealth.listEvaluationDefinitions({ vaultId }), vaultId)
    ).items[0]
    const definitionRow = center.getByTestId('evaluation-definition-record')
    await expect(definitionRow.getByText('协议已注册', { exact: true })).toBeVisible()
    await expect(definitionRow.getByText(definition.configurationId, { exact: true })).toBeHidden()
    await definitionRow.getByText('技术详情', { exact: true }).click()
    await expect(definitionRow.getByText(definition.configurationId, { exact: true })).toBeVisible()
    await definitionRow.getByText('技术详情', { exact: true }).click()
    await center.getByRole('radio', { name: '简洁', exact: true }).click()
    await center.getByRole('button', { name: '运行评测', exact: true }).click()
    if (!(await definitionRow.isVisible())) await center.getByTestId('evaluation-definition-open').click()
    await expect(definitionRow).toBeVisible()
    await expect(definitionRow).not.toContainText(definition.configurationId)
    await expect(definitionRow).not.toContainText(definition.metricVersion)
    await center.getByRole('radio', { name: '专业', exact: true }).click()
    const policy = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.saveGatePolicy(input), {
        vaultId,
        rules: {
          mandatoryChecks: ['integrity', 'authorization', 'coverage', 'citations', 'budget'] satisfies GateRules['mandatoryChecks'],
          mustPassCaseRules: frozenCaseIds.map((caseId) => ({
            caseId,
            metric: 'answer_quality',
            direction: 'at_least' as const,
            threshold: 1,
            minimumSamples: 1
          })),
          scenarioThresholds: [
            {
              scenario: 'pressure',
              metric: 'answer_quality',
              definitionVersion: definition.metricVersion,
              direction: 'at_least' as const,
              threshold: 1,
              minimumSamples: 2,
              unit: 'ratio'
            }
          ]
        }
      })
    )
    const calibration = center.getByTestId('judge-calibration-panel')
    await calibration.getByTestId('judge-calibration-open').click()
    await calibration.getByTestId('judge-study-new').click()
    await expect(calibration.getByTestId('judge-study-save')).toBeDisabled()
    await calibration.locator(`#judge-group-${frozenCaseIds[0]}`).selectOption('calibration')
    await calibration.locator(`#judge-group-${frozenCaseIds[1]}`).selectOption('holdout')
    await calibration.locator('#judge-minimumCalibrationCases').fill('1')
    await calibration.locator('#judge-minimumHoldoutCases').fill('1')
    await calibration.locator('#judge-scoreTolerance').fill('0')
    await calibration
      .locator('#judge-study-basis')
      .fill('Automated engineering split protocol. Genuine independent human calibration remains outstanding.')
    await calibration.getByRole('checkbox').check()
    await calibration.getByTestId('judge-study-save').click()
    await expect(calibration.getByTestId('judge-study-report')).toBeVisible()
    expect(answerSends + judgeSends).toBe(0)
    const study = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.listJudgeStudies(input), {
        vaultId,
        input: { datasetVersionId: frozen.versionId, metricVersion: definition.metricVersion, pageSize: 20 }
      })
    ).items[0]
    await center.getByRole('radio', { name: '简洁', exact: true }).click()
    const workflow = center.getByRole('navigation', { name: '评测步骤', exact: true })
    await workflow.getByRole('button', { name: '运行评测', exact: true }).click()
    const run = center.getByTestId('evaluation-run-panel')
    await model(page, run, 'Controlled native generation')
    await budget(run, '整个运行的预算上限（含独立评分）', [1000000, 32, 600, 10])
    await run.getByTestId('evaluation-run-preview').click()
    await expect(run.getByTestId('evaluation-preview-denominator')).toHaveText('4')
    expect((await inspect('preview-no-work')).plans).toHaveLength(0)
    expect(wires).toHaveLength(0)
    await run.getByTestId('evaluation-run-confirm').click()
    // Wait through the real queue IPC. Main-process debugger evaluations can
    // interrupt build attestation mid-stat when inspecting live SQLite.
    const evaluationJobs = () =>
      page.evaluate(async () => (await window.jiwei.jobs.list()).filter((job) => job.kind === 'knowledge.evaluate'))
    await expect
      .poll(
        async () => {
          const jobs = await evaluationJobs()
          return jobs.length === 1 ? jobs[0].status : ''
        },
        { timeout: 120000 }
      )
      .toMatch(/^(done|failed|canceled)$/)
    const evaluated = await inspect('actual-evaluation-finished')
    expect(evaluated.runs).toHaveLength(1)
    expect(evaluated.runs[0].status).toBe('partial')
    expect(await evaluationJobs()).toMatchObject([{ id: evaluated.runs[0].job_id, status: 'done' }])
    expect(evaluated.results).toHaveLength(4)
    expect(evaluated.cells).toHaveLength(4)
    expect(evaluated.executions).toHaveLength(4)
    expect(evaluated.executions.every((row) => row.status === 'complete' && !!row.message_id && !!row.answer_hash)).toBe(true)
    expect(evaluated.scoring).toHaveLength(4)
    expect(evaluated.scoring.every((row) => !!row.raw_judgment_payload_id)).toBe(true)
    expect(evaluated.results.filter((row) => row.status === 'complete')).toHaveLength(3)
    expect(evaluated.results.filter((row) => row.status === 'unscored' && row.effective_score === null)).toHaveLength(1)
    expect(answerSends).toBe(5)
    expect(finalAnswerCitation).not.toBeNull()
    expect(judgeSends).toBe(4)
    expect(failures).toEqual([])
    await workflow.getByRole('button', { name: '查看结果', exact: true }).click()
    await center.locator('#gate-evaluation-run').selectOption(evaluated.runs[0].id)
    await expect(center.getByTestId('evaluation-frozen-count')).toHaveText('4')
    await expect
      .poll(() =>
        center
          .getByTestId('evaluation-case-label')
          .allTextContents()
          .then((labels) => labels.sort())
      )
      .toEqual(['第 1 题', '第 1 题', '第 2 题', '第 2 题'])
    await expect(center.getByTestId('evaluation-cell-row')).toHaveCount(4)
    await expect(center.getByTestId('experiment-workspace')).toBeHidden()
    await expect(center.getByTestId('evaluation-analysis')).toHaveCount(0)
    const attributionNote = 'F32 checked an actual unscored evaluation and retained the unknown category.'
    const unscored = center.getByTestId('evaluation-cell-row').filter({
      has: page.getByTestId('evaluation-cell-status').filter({ hasText: '未完成评分' })
    })
    await expect(unscored).toHaveCount(1)
    await unscored.getByTestId('evaluation-cell-details').locator('summary').first().click()
    const panel = unscored.getByTestId('evaluation-attribution')
    const attributionCandidates = panel.getByTestId('evaluation-attribution-candidates')
    await expect(attributionCandidates).toBeVisible()
    await expect(attributionCandidates).not.toContainText(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
    await expect(attributionCandidates).not.toContainText(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/)
    await panel.getByTestId('evaluation-attribution-edit').click()
    await panel.getByTestId('evaluation-attribution-category').selectOption('unknown')
    await panel.getByTestId('evaluation-attribution-note').fill(attributionNote)
    await panel.getByTestId('evaluation-attribution-save').click()
    await expect(panel.getByTestId('evaluation-human-attribution')).toContainText(attributionNote)
    expect((await inspect('with-attribution')).results).toEqual(evaluated.results)
    const jobStatus = center.locator('[data-testid="evaluation-job-status"]:visible')
    await expect(jobStatus).toHaveCount(1)
    await expect(jobStatus).not.toContainText(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
    await workflow.getByRole('button', { name: '发布版本', exact: true }).click()
    await center.getByTestId('gate-check').click()
    const guidedCheck = center.getByTestId('gate-decision')
    await expect(guidedCheck).toHaveAttribute('data-decision', /^(blocked|unconfigured|incomparable)$/)
    await expect(guidedCheck).toContainText('评测尚未完成全部题目与配置。')
    await expect(guidedCheck).not.toContainText(policy.id)
    expect((await inspect('guided-release-check')).publicationCount).toBe(initial.publicationCount)
    await center.getByRole('radio', { name: '专业', exact: true }).click()
    await reopenCalibration(page, center, {
      versionId: frozen.versionId,
      sourceChoice: selectedSource,
      manifestId: candidate.manifest.id,
      configurationId: definition.configurationId,
      studyId: study.id
    })
    await calibration.getByTestId('judge-study-refresh').click()
    await calibration.getByTestId('judge-human-select').first().click()
    await calibration.getByTestId('judge-human-prepare').click()
    const review = calibration.getByTestId('judge-human-review')
    await expect(review).toContainText(original.trim())
    await expect(review.locator('#judge-human-score')).toHaveValue('')
    await expect(review.getByTestId('judge-human-save')).toBeDisabled()
    for (const [version, score] of [
      [1, 0],
      [2, 0.5]
    ]) {
      if (version === 2) await review.getByTestId('judge-human-prepare').click()
      await review.locator('#judge-human-verdict').selectOption('fail')
      await review.locator('#judge-human-score').fill(String(score))
      await review
        .locator('#judge-human-basis')
        .fill(`NATIVE_ENGINEERING_REVIEW_V${version}: controlled UI protocol; human quality acceptance is still outstanding.`)
      await review.getByRole('checkbox').check()
      await review.getByTestId('judge-human-save').click()
      await expect
        .poll(
          async () =>
            (await invoke<ReturnType<typeof inspectEvaluationStorage>>('inspectEvaluationStorage', [directory, sourceId])).reviews.length
        )
        .toBe(version)
    }
    await review.getByTestId('judge-human-history-open').click()
    await expect(review.getByTestId('judge-human-history')).toContainText('NATIVE_ENGINEERING_REVIEW_V1')
    await expect(review.getByTestId('judge-human-history')).toContainText('NATIVE_ENGINEERING_REVIEW_V2')
    const reviewed = await inspect('independent-review-history'),
      runId = reviewed.runs[0].id,
      decision = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.gate(input), {
          vaultId,
          candidateManifestId: candidate.manifest.id,
          evalRunId: runId,
          policyVersion: policy.id
        })
      )
    expect(decision.decision).not.toBe('pass')
    expect(decision.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ metric: 'citations', verdict: 'unconfigured' }),
        expect.objectContaining({ metric: 'budget', verdict: 'pass', value: { state: 'known', value: 1 } })
      ])
    )
    expect(reviewed.results).toEqual(evaluated.results)
    expect(reviewed.activeHash).toBe(initial.activeHash)
    expect(reviewed.publicationCount).toBe(initial.publicationCount)
    const sends = wires.length
    await app.close()
    app = undefined
    app = await launchRagApp(directory, '', { reuseRetainedModelCache: true, denyExternalNetworkUntilRouted: true })
    page = await app.firstWindow()
    await page.waitForSelector('nav')
    const restarted = await inspect('restarted')
    expect(restarted.plans).toEqual(reviewed.plans)
    expect(restarted.matrixRowsHash).toBe(reviewed.matrixRowsHash)
    expect(restarted.results).toEqual(reviewed.results)
    expect(restarted.reviews).toEqual(reviewed.reviews)
    const report = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.evaluationDetail(input), { vaultId, evalRunId: runId, pageSize: 20 })
    )
    const cost = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.readEvaluationCost(input), { vaultId, evalRunId: runId })
    )
    expect(cost.actualModelUsd).toMatchObject({ state: 'known', unit: 'USD' })
    expect(cost.actualModelUsd.value).toBeGreaterThan(0)
    expect(cost.reservationIsActualCost).toBe(false)
    const retainedAttribution = report.cells.items.find((row) => row.outcome?.status === 'unscored')
    expect(retainedAttribution?.attribution.candidates.length).toBeGreaterThan(0)
    expect(retainedAttribution?.attribution.human).toMatchObject({
      state: 'available',
      version: 1,
      review: { category: 'unknown', note: attributionNote, author: 'human' }
    })
    console.info(
      'F32_NATIVE_ATTRIBUTION ' +
        JSON.stringify({
          retainedCandidates: retainedAttribution?.attribution.candidates.length,
          reviewVersion: retainedAttribution?.attribution.human.version,
          role: retainedAttribution?.attribution.human.review?.author
        })
    )
    const executionId = reviewed.reviews[0].execution_attempt_id,
      history = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.listJudgeHumanReviews(input), {
          vaultId,
          input: { studyId: study.id, executionAttemptId: executionId, pageSize: 20 }
        })
      )
    expect(history.items.map((item) => item.version)).toEqual([2, 1])
    await page.evaluate((sourceId) => window.jiwei.sources.update(sourceId, { aiExcluded: true }), sourceId)
    const restricted = await page.evaluate((input) => window.jiwei.knowledgeHealth.listJudgeHumanReviews(input), {
      vaultId,
      input: { studyId: study.id, executionAttemptId: executionId, pageSize: 20 }
    })
    expect(restricted.ok).toBe(false)
    const erased = await inspect('revoked')
    expect(erased.matrixRowsHash).toBe(reviewed.matrixRowsHash)
    expect(erased.cells).toHaveLength(4)
    expect(erased.reviews.every((item) => item.availability === 'restricted' && item.basis_payload_id === null)).toBe(true)
    expect(erased.studies.every((item) => item.availability === 'restricted' && item.attestation_payload_id === null)).toBe(true)
    expect(erased.publicationCount).toBe(initial.publicationCount)
    expect(wires).toHaveLength(sends)
    expect(readFileSync(file, 'utf8')).toBe(original)
    passed = true
  } finally {
    if (app) {
      await app.close()
      closed = true
    }
    await new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())))
    writeFileSync(
      join(directory, 'evaluation-native-result.json'),
      JSON.stringify({
        directory,
        passed,
        appClosed: closed,
        observations,
        wires,
        failures,
        answerSends,
        finalAnswerCitation,
        judgeSends,
        realProviderCalled: false,
        humanQualityAccepted: false
      }) + '\n',
      { mode: 0o600 }
    )
    // Root retains DB/original/raw evidence and removes only verified closed,
    // reproducible process caches after independent inspection.
  }
})
