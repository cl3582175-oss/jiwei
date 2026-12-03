import { test, expect } from '@playwright/test'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as Y from 'yjs'
import { jsonToYState } from '../src/main/lib/yjson'
import { DOC_FIELD } from '../src/shared/types'
import { launchRagApp } from './fixtures/ragApp'
import { EVIDENCE_PROVIDERS, observeEvidenceRequest, writeEvidenceReply } from './fixtures/ragTransport'
import { navTo } from './fixtures/nav'
import { makeImagePdf, scanImage } from './fixtures/makeScanPdf'

test('native note evidence keeps history separate from current source and continues normal chat after feedback across restart and revocation', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_NATIVE_EVIDENCE_OUTPUT
    ? resolve(process.env.JIWEI_NATIVE_EVIDENCE_OUTPUT)
    : mkdtempSync(join(tmpdir(), 'rag-health-native-evidence-'))
  mkdirSync(directory, { recursive: true })
  const original = 'NATIVE_CAPTURE_A retention is 13 days; approval is required.',
    current = 'CURRENT_NATIVE_B retention is 17 days; approval is required.',
    preset = EVIDENCE_PROVIDERS[0],
    sent: ReturnType<typeof observeEvidenceRequest>[] = []
  let requests = 0
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()),
      observed = observeEvidenceRequest('openai', body)
    if (body.stream === true) {
      requests++
      sent.push(observed)
    }
    const member = observed.members.find((item) => item.text.includes('NATIVE_CAPTURE_A'))
    writeEvidenceReply(response, 'openai', body, request.url ?? '', {
      model: preset.model,
      text:
        requests > 2
          ? '未就绪来源没有可认证的阅读范围。'
          : requests > 1
            ? '反馈后的普通对话继续完成。'
            : member
              ? `根据笔记，保留期为 13 天，仍需审批。[${member.n}]`
              : '原生笔记检查'
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('CONTROLLED_TRANSPORT_REQUIRED')
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow()
  const route = () =>
    app.evaluate(
      ({ session }, p) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: [p.original + '/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace(p.original, p.target) })
        )
      },
      { original: preset.endpoint, target: `http://127.0.0.1:${address.port}` }
    )
  const errors: string[] = []
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, embedding: { mode: 'cloud', providerId: null, model: null } },
        retrieval: { autoUpgrade: false }
      })
    })
    await route()
    const note = await page.evaluate(() => window.jiwei.notes.create({ title: '原生笔记证据' })),
      blockId = 'native-evidence-block',
      initial = jsonToYState({
        type: 'doc',
        content: [
          {
            type: 'cornellRow',
            attrs: { id: 'native-evidence-row' },
            content: [
              { type: 'cornellCue', content: [] },
              { type: 'cornellBody', content: [{ type: 'paragraph', attrs: { id: blockId }, content: [{ type: 'text', text: original }] }] }
            ]
          }
        ]
      })
    await page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), { id: note.id, bytes: [...initial] })
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.notes.blocks(id), note.id)).find((block) => block.id === blockId)?.text)
      .toBe(original)
    const provider = await page.evaluate(
      async (preset) =>
        window.jiwei.providers.save({
          kind: preset.kind,
          name: 'Controlled native evidence',
          baseUrl: preset.endpoint,
          apiKey: 'controlled-native-test-key',
          models: [preset.model]
        }),
      preset
    )
    await page.evaluate(
      async ({ providerId, model }) => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model } } })
      },
      { providerId: provider.id, model: preset.model }
    )
    const turn = await page.evaluate(
      ({ providerId, model, noteId, blockId, quote }) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model,
          effort: 'off',
          web: 'off',
          text: '根据所选笔记，保留期是多少天？所选范围包含 MISSING-ID-222 吗？',
          scope: { type: 'items', notes: [noteId], sources: [] },
          context: { targets: [{ kind: 'note-text', parentType: 'note', parentId: noteId, ownerId: blockId, quote }], noteId }
        }),
      { providerId: provider.id, model: preset.model, noteId: note.id, blockId, quote: original }
    )
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
            (message) => message.id === turn.assistantMessageId
          )?.status,
        { timeout: 30000 }
      )
      .toBe('done')
    expect(requests).toBe(1)
    expect(sent[0].members.some((member) => member.text.includes(original))).toBe(true)
    expect(sent[0].members.every((member) => member.actualHash === member.hash)).toBe(true)
    const vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
      request = { vaultId, messageId: turn.assistantMessageId }
    const originalView = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), request)
    if (!originalView.ok) throw new Error('ACTUAL_NATIVE_ANSWER_REQUIRED')
    expect(originalView.data.citations).toMatchObject([{ state: 'available', snapshot: { originalText: original } }])
    expect(originalView.data.evidence[0].identity).toHaveProperty('nativeBinding')
    expect(originalView.data.citations[0].snapshot?.selected?.nativeRefs).toEqual([])
    expect(
      originalView.data.readingInspection?.checks.some(
        (check) =>
          check.scope === 'checked_text_range' &&
          check.sourceAbsence === 'unverified' &&
          check.identifiers.some((identifier) => identifier.normalized === 'missing-id-222' && identifier.state === 'not_contained')
      )
    ).toBe(true)
    const oldState = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id),
      ydoc = new Y.Doc()
    Y.applyUpdate(ydoc, Uint8Array.from(oldState))
    const beforeVector = Y.encodeStateVector(ydoc),
      fragment = ydoc.getXmlFragment(DOC_FIELD)
    const find = (nodes: (Y.XmlElement | Y.XmlText | Y.XmlHook)[]): Y.XmlText | null => {
      for (const node of nodes) {
        if (!(node instanceof Y.XmlElement)) continue
        if (node.getAttribute('id') === blockId)
          return node.toArray().find((child): child is Y.XmlText => child instanceof Y.XmlText) ?? null
        const child = find(node.toArray())
        if (child) return child
      }
      return null
    }
    const body = find(fragment.toArray())
    if (!body) throw new Error('ACTUAL_NATIVE_BLOCK_REQUIRED')
    ydoc.transact(() => {
      body.delete(0, body.length)
      body.insert(0, current)
    })
    const update = Y.encodeStateAsUpdate(ydoc, beforeVector)
    ydoc.destroy()
    await page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), { id: note.id, bytes: [...update] })
    const changed = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)
    expect(createHash('sha256').update(Buffer.from(changed)).digest('hex')).not.toBe(
      createHash('sha256').update(Buffer.from(oldState)).digest('hex')
    )
    // Yjs persistence precedes its debounced paragraph/authority notification.
    // Wait for the actual new blocks, not just the unrelated job queue.
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.notes.blocks(id), note.id)).find((block) => block.id === blockId)?.text)
      .toBe(current)
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.jiwei.jobs.list())).some(
            (job) => job.key?.includes(note.id) && ['queued', 'running'].includes(job.status)
          ),
        { timeout: 30000 }
      )
      .toBe(false)
    await page.evaluate(() => {
      document.documentElement.dataset.nativeKnowledgeEvents = '[]'
      window.jiweiEvents.on('knowledge:invalidated', (event) => {
        const events = JSON.parse(document.documentElement.dataset.nativeKnowledgeEvents ?? '[]')
        document.documentElement.dataset.nativeKnowledgeEvents = JSON.stringify([...events, event])
      })
    })
    const stableSettings = await page.evaluate(() => window.jiwei.settings.get())
    const enter = async () => {
      await navTo(page, /积微助手/)
      await page.locator(`[data-conversation-id="${turn.conversation.id}"] [data-sidebar-row]`).click()
      await page.locator(`[data-message-id="${turn.assistantMessageId}"]`).getByTestId('chat-check-answer').click()
    }
    const open = async () => {
      await enter()
      await expect(page.getByTestId('health-evidence-citation').first()).toContainText(original)
    }
    await open()
    await expect(page.getByTestId('health-reading-inspection')).toContainText('仅限已检查文本范围')
    await expect(page.getByTestId('health-reading-inspection')).toContainText('该范围确认不包含此标识符')
    await expect(page.getByTestId('health-reading-inspection')).toContainText('未证明整份来源不包含')
    await page.getByLabel('反馈备注', { exact: true }).fill('NATIVE_UNSENT_FEEDBACK')
    await page.getByTestId('health-evidence-citation').first().getByRole('button', { name: '查看当前来源', exact: true }).click()
    await expect(page.getByTestId('health-evidence-current-source')).toContainText('历史引用文本')
    await expect(page.getByTestId('source-comparison')).toContainText('当前内容快照')
    await expect(page.getByTestId('source-comparison')).toContainText(current)
    await expect(page.getByTestId('source-comparison')).not.toContainText(original)
    writeFileSync(
      join(directory, 'native-before-return.json'),
      JSON.stringify(
        {
          events: await page.evaluate(() => document.documentElement.dataset.nativeKnowledgeEvents),
          draftValue: await page.getByLabel('反馈备注', { exact: true }).inputValue()
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
    await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    await expect(page.getByTestId('health-leave-decision')).toBeVisible()
    await page.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
    try {
      await expect(page.getByTestId('knowledge-health-center')).toHaveCount(0)
    } catch (error) {
      writeFileSync(
        join(directory, 'native-return-failure.json'),
        JSON.stringify(
          {
            events: await page.evaluate(() => document.documentElement.dataset.nativeKnowledgeEvents),
            center: await page.getByTestId('knowledge-health-center').innerText(),
            errors
          },
          null,
          2
        ) + '\n',
        { flag: 'wx' }
      )
      throw error
    }
    await open()
    await expect(page.getByLabel('反馈备注', { exact: true })).toHaveValue('NATIVE_UNSENT_FEEDBACK')
    await page.getByTestId('health-evidence-citation').first().getByRole('button', { name: '查看当前来源', exact: true }).click()
    await expect(page.getByTestId('source-comparison')).toContainText(current)
    await page.getByRole('button', { name: '返回回答证据', exact: true }).click()
    await expect(page.getByTestId('health-evidence-citation').first()).toContainText(original)
    expect(await page.evaluate(() => document.documentElement.dataset.nativeKnowledgeEvents)).toBe('[]')
    expect(await page.evaluate(() => window.jiwei.settings.get())).toEqual(stableSettings)
    expect(requests).toBe(1)
    await page.getByTestId('feedback-evidence-choice').first().check()
    await page.getByRole('button', { name: '提交反馈', exact: true }).click()
    await expect(page.getByTestId('health-feedback-record')).toHaveCount(1)
    await expect(page.getByTestId('health-feedback-record').first()).toContainText('NATIVE_UNSENT_FEEDBACK')
    expect(requests).toBe(1)
    await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    await expect(page.getByTestId('knowledge-health-center')).toHaveCount(0)
    const composer = page.getByRole('textbox', { name: '问积微，或交代一件事……' })
    await composer.fill('提交反馈后继续正常对话。')
    await composer.press('Enter')
    await expect
      .poll(
        async () => {
          const messages = await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)
          return messages.length === 4 && messages.at(-1)?.status === 'done' ? messages.at(-1)?.content : null
        },
        { timeout: 30000 }
      )
      .toBe('反馈后的普通对话继续完成。')
    expect(requests).toBe(2)
    const continuedMessages = await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)
    expect(continuedMessages.at(-2)?.content).toBe('提交反馈后继续正常对话。')
    expect(continuedMessages.find((message) => message.id === turn.assistantMessageId)?.content).toBe(originalView.data.answer)
    expect(await page.evaluate(() => window.jiwei.settings.get())).toEqual(stableSettings)
    expect(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)).toEqual(changed)
    const continuation = continuedMessages.at(-1)!
    await page.locator(`[data-message-id="${continuation.id}"]`).getByTestId('chat-check-answer').click()
    const noHit = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), {
      vaultId,
      messageId: continuation.id
    })
    expect(noHit).toMatchObject({
      ok: true,
      data: {
        citations: [],
        readingInspection: {
          inputs: [{ reading: { state: 'unread', evidenceRefs: [] }, lookup: { state: 'not_hit' } }],
          lookup: { state: 'not_hit', sourceAbsence: 'unverified' },
          checks: []
        }
      }
    })
    await expect(page.getByTestId('health-reading-inspection')).toContainText('未读取')
    await expect(page.getByTestId('health-reading-inspection')).toContainText('未命中')
    await expect(page.getByTestId('health-reading-inspection')).not.toContainText('该范围确认不包含此标识符')
    await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    await expect(page.getByTestId('knowledge-health-center')).toHaveCount(0)
    expect(requests).toBe(2)
    const unreadyFile = join(directory, 'unready-source.pdf')
    writeFileSync(unreadyFile, makeImagePdf([{ jpeg: scanImage(['UNREAD IMAGE 321']), w: 1240, h: 1754, text: [] }]), { flag: 'wx' })
    const unreadyImport = await page.evaluate((file) => window.jiwei.sources.importPaths([file]), unreadyFile)
    expect(unreadyImport.imported).toHaveLength(1)
    const unreadySource = unreadyImport.imported[0]
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.readiness([id]), unreadySource.id))[unreadySource.id], {
        timeout: 30000
      })
      .toMatchObject({ state: 'unreadable', reason: 'scan-pending' })
    const unreadyTurn = await page.evaluate(
      ({ providerId, model, sourceId }) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model,
          effort: 'off',
          web: 'off',
          text: '请核对这份来源的正文。',
          scope: { type: 'items', sources: [sourceId], notes: [] }
        }),
      { providerId: provider.id, model: preset.model, sourceId: unreadySource.id }
    )
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.jiwei.chat.messages(id), unreadyTurn.conversation.id)).find(
            (message) => message.id === unreadyTurn.assistantMessageId
          )?.status
      )
      .toBe('done')
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${unreadyTurn.conversation.id}"] [data-sidebar-row]`).click()
    await page.locator(`[data-message-id="${unreadyTurn.assistantMessageId}"]`).getByTestId('chat-check-answer').click()
    const notReady = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), {
      vaultId,
      messageId: unreadyTurn.assistantMessageId
    })
    writeFileSync(join(directory, 'unready-inspection.json'), JSON.stringify(notReady, null, 2) + '\n', { flag: 'wx' })
    expect(notReady).toMatchObject({
      ok: true,
      data: {
        citations: [],
        readingInspection: {
          inputs: [{ state: 'not_ready', reading: { state: 'not_ready', evidenceRefs: [] }, lookup: { state: 'not_ready' } }],
          lookup: { state: 'not_ready', availability: 'not_ready', sourceAbsence: 'unverified' },
          checks: []
        }
      }
    })
    await expect(page.getByTestId('health-reading-inspection')).toContainText('未就绪')
    await expect(page.getByTestId('health-reading-inspection')).not.toContainText('该范围确认不包含此标识符')
    await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    await expect(page.getByTestId('knowledge-health-center')).toHaveCount(0)
    expect(requests).toBe(3)
    await open()
    await expect(page.getByTestId('health-feedback-record')).toHaveCount(1)
    await page.getByLabel('反馈备注', { exact: true }).fill('NATIVE_UNSAVED_RESTART_DRAFT')
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    const restarted = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), request)
    expect(restarted).toMatchObject({ ok: true, data: { citations: [{ snapshot: { originalText: original } }] } })
    await open()
    await expect(page.getByLabel('反馈备注', { exact: true })).toHaveValue('')
    await expect(page.getByTestId('health-feedback-record')).toHaveCount(1)
    await expect(page.getByTestId('health-feedback-record').first()).toContainText('NATIVE_UNSENT_FEEDBACK')
    await page.getByTestId('health-evidence-citation').first().getByRole('button', { name: '查看当前来源', exact: true }).click()
    await expect(page.getByTestId('source-comparison')).toContainText(current)
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), note.id)
    await expect(page.getByTestId('source-comparison')).toHaveCount(0)
    await expect(page.getByTestId('health-evidence-citation')).toHaveCount(0)
    expect(await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), request)).toMatchObject({
      ok: true,
      data: { state: 'restricted', answer: null, citations: [], evidence: [] }
    })
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: false }), note.id)
    const restored = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), request)
    expect(restored).toMatchObject({
      ok: true,
      data: {
        answer: originalView.data.answer,
        evidence: [],
        citations: [{ state: 'unavailable', snapshot: null }]
      }
    })
    // Revocation clears the transient answer target. Reauthorization requires
    // entering from the actual conversation again, without reviving that state.
    await page.getByTestId('settings-dialog').getByRole('button', { name: '关闭', exact: true }).click()
    await expect(page.getByTestId('settings-dialog')).toHaveCount(0)
    await enter()
    await expect(page.getByTestId('health-evidence-citation')).toHaveCount(1)
    await expect(page.getByTestId('health-evidence-citation')).not.toContainText(original)
    await expect(page.getByTestId('health-evidence-tab')).not.toContainText('NATIVE_UNSENT_FEEDBACK')
    await page.getByTestId('health-evidence-citation').getByRole('button', { name: '查看当前来源', exact: true }).click()
    await expect(page.getByTestId('source-comparison')).toContainText(current)
    await expect(page.getByTestId('source-comparison')).not.toContainText(original)
    await page.getByRole('button', { name: '返回回答证据', exact: true }).click()
    expect(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)).toEqual(changed)
    expect(await page.evaluate(() => window.jiwei.settings.get())).toEqual(stableSettings)
    expect(requests).toBe(3)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'native-evidence-ui.json'),
      JSON.stringify(
        {
          kind: 'controlled-native-evidence-ui',
          messageId: turn.assistantMessageId,
          noteId: note.id,
          originalView: originalView.data,
          restarted,
          transportCalls: requests,
          currentNoteDifferent: true,
          historicalTextRetained: true,
          feedbackPreserved: true,
          normalChatContinued: true,
          noHit,
          notReady,
          revokedBodyCleared: true,
          restored,
          restoredHistoryUnavailable: true,
          qualityAccepted: false,
          humanAccepted: false
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
  } finally {
    await app.close()
    await new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())))
  }
})
