import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test, expect } from './fixtures/knowledgeHealthApp'
import { navTo } from './fixtures/nav'
import { observeEvidenceRequest, writeEvidenceReply } from './fixtures/ragTransport'

const mediaQuestion = '字幕中联锁未恢复时的试运行限制是什么？'
const mediaLocation = { kind: 'media', startMs: 500, endMs: 1000 }
const restriction = '联锁未恢复禁止试运行'
const scenarios = [
  {
    format: 'Word',
    file: '中文表格.docx',
    question: 'Word 台账中设备 XJ-TAIL-250 的交付数量是多少？',
    evidence: /XJ-TAIL-250\s+13\s*台/u,
    answer: '核对交付数量为 13 台',
    location: { kind: 'field', fieldPath: expect.arrayContaining(['word/document.xml']) },
    highlighted: /XJ-TAIL-250\s+13台/u
  },
  {
    format: 'SRT',
    file: 'speech.srt',
    question: mediaQuestion,
    evidence: /联锁未恢复禁止试运行/u,
    answer: restriction,
    location: mediaLocation,
    highlighted: /00:00:00,500 --> 00:00:01,000\s+说话人乙：联锁未恢复禁止试运行。/u
  },
  {
    format: 'VTT',
    file: 'speech.vtt',
    generated: `WEBVTT\n\n1\n00:00:00.000 --> 00:00:00.500\n校验完成。\n\n2\n00:00:00.500 --> 00:00:01.000\n<v Reviewer>${restriction}。\n`,
    question: mediaQuestion,
    evidence: /联锁未恢复禁止试运行/u,
    answer: restriction,
    location: mediaLocation,
    highlighted: /00:00:00\.500 --> 00:00:01\.000\s+<v Reviewer>联锁未恢复禁止试运行。/u
  }
]

for (const scenario of scenarios) {
  test(`opens the ${scenario.format} answer citation in the native reader`, async ({ health }) => {
    test.setTimeout(90_000)
    const { app, page } = health
    const sourceFile = health.formats.files[scenario.file] ?? join(health.directory, 'inputs', scenario.file)
    if (scenario.generated) writeFileSync(sourceFile, scenario.generated, { flag: 'wx' })
    const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), sourceFile)
    expect(imported.imported).toHaveLength(1)
    const source = imported.imported[0]
    await expect
      .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id), { timeout: 45_000 })
      .toMatchObject({ serving: 'ready', embedded: 0 })

    const model = 'deepseek-flash'
    const baseUrl = 'https://api.deepseek.com/v1'
    let answerCitation = 0
    let sawDocumentOffset = false
    const peer = createServer(async (request, response) => {
      let raw = ''
      for await (const chunk of request) raw += chunk
      const body = JSON.parse(raw) as Record<string, unknown>
      const members = observeEvidenceRequest('openai', body).members
      const row = members.find(({ text }) => scenario.evidence.test(text))
      if (body.stream === true) {
        sawDocumentOffset ||= raw.includes('word/document.xml')
        if (row) answerCitation = row.n
      }
      const text = answerCitation ? `${scenario.answer}［${answerCitation}］。` : '等待证据'
      writeEvidenceReply(response, 'openai', body, request.url ?? '/', { model, text })
    })
    await new Promise<void>((done, reject) => {
      peer.once('error', reject)
      peer.listen(0, '127.0.0.1', done)
    })
    try {
      const loopback = 'http://127.0.0.1:' + (peer.address() as { port: number }).port
      await app.evaluate(
        ({ session }, { baseUrl, loopback }) => {
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
            if (details.url.startsWith(baseUrl + '/')) callback({ redirectURL: details.url.replace(baseUrl, loopback + '/v1') })
            else callback({ cancel: !details.url.startsWith(loopback + '/') })
          })
        },
        { baseUrl, loopback }
      )
      const provider = await page.evaluate(
        async ({ baseUrl, model }) => {
          await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
          const saved = await window.jiwei.providers.save({
            kind: 'deepseek',
            name: '受控原文定位',
            baseUrl,
            apiKey: 'controlled-word-navigation',
            models: [model],
            modelCaps: { [model]: { vision: false, tools: false, tier: 'basic' } }
          })
          const settings = await window.jiwei.settings.get()
          await window.jiwei.settings.set({
            ai: { ...settings.ai, chat: { providerId: saved.id, model }, effort: 'off' },
            retrieval: { autoUpgrade: false, mode: 'off' }
          })
          return saved.id
        },
        { baseUrl, model }
      )
      const turn = await page.evaluate(
        ({ provider, model, id, question }) =>
          window.jiwei.chat.send({
            providerId: provider,
            model,
            conversationId: null,
            effort: 'off',
            web: 'off',
            text: question,
            scope: { type: 'items', notes: [], sources: [id] }
          }),
        { provider, model, id: source.id, question: scenario.question }
      )
      const readReply = () =>
        page.evaluate(
          async (turn) => (await window.jiwei.chat.messages(turn.conversation.id)).find(({ id }) => id === turn.assistantMessageId),
          turn
        )
      await expect.poll(readReply, { timeout: 30_000 }).toMatchObject({ status: 'done', content: expect.stringContaining(scenario.answer) })
      expect(answerCitation).toBeGreaterThan(0)
      expect(sawDocumentOffset).toBe(false)
      const answer = await readReply()
      const citation = answer!.citations.find(({ n }) => n === answerCitation)!
      expect(citation.evidence?.nativeRefs).toContainEqual(
        expect.objectContaining({ location: expect.objectContaining({ ...scenario.location, validationStatus: 'verified' }) })
      )
      await navTo(page, /积微助手/)
      await page.locator('[data-conversation-id="' + turn.conversation.id + '"] [data-sidebar-row]').click()
      const message = page.locator('[data-message-id="' + turn.assistantMessageId + '"]')
      const chip = { name: `[${answerCitation}] ${citation.title}`, exact: true }
      await message.getByRole('button', chip).click()
      const dialog = page.getByTestId('chat-cited-original')
      await expect(dialog).toBeVisible()
      await expect(page.getByTestId('settings-dialog')).toBeHidden()
      const assertOriginalRow = async (reader: typeof dialog) => {
        await expect(reader.getByRole('radio', { name: '原件', exact: true })).toBeChecked()
        await expect(reader.getByText('原件文本视图', { exact: true })).toBeVisible()
        const located = reader.locator('[data-preview-row][aria-current=true]')
        await expect(located).toBeVisible({ timeout: 5000 })
        await expect(located).toHaveText(scenario.highlighted)
        return located.innerText()
      }
      const beforeRestart = await assertOriginalRow(dialog)
      await dialog.getByRole('button', { name: '返回原回答' }).click()
      await expect(dialog).toBeHidden()
      await health.restart()
      const reopened = health.page
      await navTo(reopened, /积微助手/)
      await reopened.locator('[data-conversation-id="' + turn.conversation.id + '"] [data-sidebar-row]').click()
      await reopened
        .locator('[data-message-id="' + turn.assistantMessageId + '"]')
        .getByRole('button', chip)
        .click()
      const afterRestart = await assertOriginalRow(reopened.getByTestId('chat-cited-original'))
      expect(afterRestart).toBe(beforeRestart)
    } finally {
      peer.closeAllConnections()
      await new Promise<void>((done) => peer.close(() => done()))
    }
  })
}
