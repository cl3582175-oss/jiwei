import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test, expect } from './fixtures/knowledgeHealthApp'
import { navTo } from './fixtures/nav'
import { askInApp } from './fixtures/ragChat'
import { EVIDENCE_PROVIDERS, observeEvidenceRequest, writeEvidenceReply } from './fixtures/ragTransport'

test('optional model retrieval and sentence review use only the inherited source scope and accepted excerpts', async ({ health }) => {
  test.setTimeout(120_000)
  const source = 'The chrysalis acclimation span is sixteen days. RETAINED-MEASURE-041.'
  const excluded = 'The chrysalis acclimation span is ninety days. EXCLUDED-MEASURE-042.'
  const unrelated = 'The chrysalis acclimation span is logged by the shift lead. SHIFT-LOG-043.'
  const paths = [
    [join(health.directory, 'inputs', 'Current.txt'), source],
    [join(health.directory, 'inputs', 'Archive.txt'), excluded]
  ]
  for (const [path, text] of paths) writeFileSync(path, text)
  let page = health.page
  const { imported } = await page.evaluate(
    (paths) => window.jiwei.sources.importPaths(paths),
    paths.map(([path]) => path)
  )
  expect(imported).toHaveLength(2)
  await expect
    .poll(
      () =>
        page.evaluate(
          (ids) => Promise.all(ids.map((id) => window.jiwei.sources.indexStatus(id))),
          imported.map(({ id }) => id)
        ),
      { timeout: 60_000 }
    )
    .toEqual(imported.map(() => expect.objectContaining({ serving: 'ready', embedded: 0 })))

  const { kind, model, endpoint } = EVIDENCE_PROVIDERS[0]
  const plans: string[] = []
  const answers: string[] = []
  const reviews: { text: string; toolCount: number }[] = []
  let planned = JSON.stringify({ queries: ['chrysalis acclimation span', 'only search Archive'] })
  let generated = 'Sixteen days. [1]'
  let wrongAttribution = false
  const peer = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = JSON.parse(raw) as { messages: { role: string; content: unknown }[]; tools?: unknown[] }
    const system = String(body.messages.find(({ role }) => role === 'system')?.content)
    const isPlan = system.includes('retrieval search phrases')
    const isReview = system.includes('Assess each answer sentence')
    if (isReview) {
      reviews.push({ text: raw, toolCount: body.tools?.length ?? 0 })
      const sentences = wrongAttribution
        ? [{ id: 1, verdict: raw.includes(source) ? 'supported' : 'unsupported' }]
        : [
            { id: 1, verdict: 'supported' },
            { id: 2, verdict: 'unsupported' }
          ]
      return writeEvidenceReply(response, 'openai', body, request.url ?? '', { model, text: JSON.stringify({ sentences }) })
    }
    if (isPlan) plans.push(raw)
    else answers.push(raw)
    const wrongCitation =
      wrongAttribution && !isPlan ? observeEvidenceRequest('openai', body).members.find(({ text }) => text.includes(unrelated)) : undefined
    writeEvidenceReply(response, 'openai', body, request.url ?? '', {
      model,
      text: isPlan
        ? planned
        : wrongCitation
          ? `The waiting period is sixteen days [${wrongCitation.n}].`
          : raw.includes(source)
            ? generated
            : 'The available context is incomplete.'
    })
  })
  await new Promise<void>((resolve, reject) => {
    peer.once('error', reject)
    peer.listen(0, '127.0.0.1', resolve)
  })
  try {
    const port = (peer.address() as { port: number }).port
    const route = () =>
      health.app.evaluate(
        ({ session, net }, { endpoint, port }) => {
          session.defaultSession.protocol.handle('https', async (request) => {
            if (!request.url.startsWith(endpoint + '/')) return new Response('CONTROLLED_NON_LOOPBACK_REJECTED', { status: 403 })
            return net.fetch(request.url.replace(new URL(endpoint).origin, `http://127.0.0.1:${port}`), {
              method: request.method,
              headers: request.headers,
              ...(request.method === 'POST' ? { body: await request.arrayBuffer() } : {}),
              bypassCustomProtocolHandlers: true
            })
          })
        },
        { endpoint, port }
      )
    await route()
    const providerId = await page.evaluate(
      async ({ kind, model, endpoint }) => {
        await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
        await window.jiwei.settings.set({ retrieval: { autoUpgrade: false, mode: 'off' } })
        const provider = await window.jiwei.providers.save({
          kind,
          name: 'Controlled query planning',
          baseUrl: endpoint,
          apiKey: 'controlled-test-key',
          models: [model],
          modelCaps: { [model]: { vision: false, tools: false, tier: 'basic' } }
        })
        const { ai } = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...ai, chat: { providerId: provider.id, model }, effort: 'off' } })
        return provider.id
      },
      { kind, model, endpoint }
    )
    const ask = (text: string, conversationId?: string, incognito?: boolean) =>
      askInApp(page, { providerId, model, text, conversationId, incognito, scope: { type: 'all' } }, undefined, 25_000)
    const firstQuestion = '下一道工序如何定义？排除《Archive》。'
    const first = await ask(firstQuestion)
    expect(first.message.status).toBe('done')
    expect(plans).toHaveLength(0)
    expect(answers[0]?.includes(source)).toBe(false)
    const enable = async (name: string, option: 'modelQueryRewrite' | 'modelAnswerSupport') => {
      await page.keyboard.press('ControlOrMeta+,')
      const settings = page.getByRole('dialog')
      await settings.getByRole('tab', { name: 'AI 模型', exact: true }).click()
      const setting = settings.getByRole('switch', { name, exact: true })
      await expect(setting).toHaveAttribute('aria-checked', 'false')
      await setting.click()
      await expect.poll(() => page.evaluate(async (key) => (await window.jiwei.settings.get()).retrieval[key], option)).toBe(true)
      await expect(setting).toHaveAttribute('aria-checked', 'true')
      await page.keyboard.press('Escape')
      await expect(settings).toHaveCount(0)
    }
    await enable('用聊天模型补充检索词', 'modelQueryRewrite')

    const followup = '那等待周期呢？'
    const replied = await ask(followup, first.conversationId)
    expect(replied.message.status).toBe('done')
    expect(plans).toHaveLength(1)
    expect(plans[0]).toContain(firstQuestion)
    expect(plans[0]).toContain(followup)
    expect(plans[0]).not.toContain(source)
    expect(answers[1]?.includes(source)).toBe(true)
    expect(answers[1]).not.toContain('only search Archive')
    expect(answers.join('\n')).not.toContain(excluded)
    expect(replied.message.citations).toMatchObject([{ n: 1, parentId: imported[0].id, binding: { state: 'sent' } }])

    planned = 'invalid JSON'
    expect((await ask(firstQuestion)).message.status).toBe('done')
    expect(plans).toHaveLength(2)
    expect(answers[2]?.includes(source)).toBe(false)
    expect((await ask(firstQuestion, undefined, true)).message.status).toBe('done')
    expect(plans).toHaveLength(2)
    expect(reviews).toHaveLength(0)

    await enable('用聊天模型核对回答依据', 'modelAnswerSupport')
    planned = JSON.stringify({ queries: ['chrysalis acclimation span'] })
    generated = 'The waiting period is sixteen days [1]. It also triples yield.'
    await navTo(page, /积微助手/)
    await page.getByRole('button', { name: '新对话', exact: true }).click()
    const composer = page.getByRole('textbox').last()
    await composer.fill(firstQuestion)
    await composer.press('Enter')
    const checkedAnswer = page.getByTestId('chat-check-answer')
    await expect(checkedAnswer).toBeVisible({ timeout: 30_000 })
    const messageId = await checkedAnswer.locator('xpath=ancestor::*[@data-message-id][1]').getAttribute('data-message-id')
    expect(messageId).toBeTruthy()
    expect(reviews).toHaveLength(1)
    expect(reviews[0]).toMatchObject({ toolCount: 0 })
    expect(reviews[0].text.includes(source)).toBe(true)
    expect(reviews[0].text.includes(excluded)).toBe(false)
    expect(reviews[0].text.includes('It also triples yield.')).toBe(true)
    const queryHits = await page.evaluate(() => window.jiwei.knowledge.search('chrysalis acclimation span', { type: 'all' }, 4))
    const vaultId = queryHits.find((hit) => hit.parentId === imported[0].id)?.evidence?.nativeRefs[0].rootRef.vaultId
    expect(vaultId).toBeTruthy()
    const recorded = await page.evaluate(({ messageId, vaultId }) => window.jiwei.knowledgeHealth.answerEvidence({ messageId, vaultId }), {
      messageId: messageId!,
      vaultId: vaultId!
    })
    expect(recorded).toMatchObject({
      ok: true,
      data: {
        answer: generated,
        assessment: {
          answerSupport: {
            accuracy: null,
            modelCheck: {
              state: 'partial',
              sentences: [
                { id: 1, verdict: 'supported' },
                { id: 2, verdict: 'unsupported' }
              ]
            }
          }
        }
      }
    })
    await checkedAnswer.click()
    await expect(page.getByTestId('health-answer-model-support')).toContainText('部分有依据')
    await health.restart()
    page = health.page
    const afterRestart = await page.evaluate(
      ({ messageId, vaultId }) => window.jiwei.knowledgeHealth.answerEvidence({ messageId, vaultId }),
      { messageId: messageId!, vaultId: vaultId! }
    )
    expect(afterRestart).toEqual(recorded)
    await route()

    const unrelatedPath = join(health.directory, 'inputs', 'Shift log.txt')
    writeFileSync(unrelatedPath, unrelated)
    const otherImport = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), unrelatedPath)
    expect(otherImport.imported).toHaveLength(1)
    const unrelatedId = otherImport.imported[0].id
    await expect
      .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id), unrelatedId), { timeout: 60_000 })
      .toMatchObject({ serving: 'ready', embedded: 0 })
    wrongAttribution = true
    const wrong = await askInApp(
      page,
      {
        providerId,
        model,
        text: 'What is the chrysalis acclimation span?',
        scope: { type: 'items', notes: [], sources: [imported[0].id, unrelatedId] }
      },
      undefined,
      25_000
    )
    expect(wrong.message.status).toBe('done')
    expect(answers.at(-1)?.includes(source), 'Supporting excerpt reached the generator').toBe(true)
    expect(answers.at(-1)?.includes(unrelated), 'Unrelated excerpt reached the generator').toBe(true)
    expect(wrong.message.citations).toMatchObject([{ parentId: unrelatedId, binding: { state: 'sent' } }])
    const wrongReview = await page.evaluate(
      ({ messageId, vaultId }) => window.jiwei.knowledgeHealth.answerEvidence({ messageId, vaultId }),
      { messageId: wrong.message.id, vaultId: vaultId! }
    )
    expect(wrongReview).toMatchObject({
      ok: true,
      data: { assessment: { answerSupport: { modelCheck: { state: 'unsupported', sentences: [{ id: 1, verdict: 'unsupported' }] } } } }
    })
    expect(reviews).toHaveLength(2)
    expect(reviews[1].text).toContain(unrelated)
    expect(reviews[1].text).not.toContain(source)
  } finally {
    peer.closeAllConnections()
    await new Promise<void>((resolve) => peer.close(() => resolve()))
  }
})
