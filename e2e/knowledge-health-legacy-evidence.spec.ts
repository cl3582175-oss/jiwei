import { test, expect } from '@playwright/test'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import * as Y from 'yjs'
import { DOC_FIELD } from '../src/shared/types'
import { jsonToYState } from '../src/main/lib/yjson'
import { launchRagApp } from './fixtures/ragApp'
import { EVIDENCE_PROVIDERS, writeEvidenceReply } from './fixtures/ragTransport'
import { navTo } from './fixtures/nav'

test.skip(!process.env.JIWEI_LEGACY_RAG_APP_OUT, 'Requires a genuine built b1e0d61 application, not edited citation fixtures')
test('a genuine legacy reply stays legacy after upgrade, current-source navigation, feedback, restart and revocation', async () => {
  test.setTimeout(180000)
  const repo = process.cwd(),
    legacyOut = resolve(process.env.JIWEI_LEGACY_RAG_APP_OUT!),
    legacyRepo = dirname(legacyOut),
    legacyCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: legacyRepo, encoding: 'utf8' }).trim(),
    directory = process.env.JIWEI_LEGACY_EVIDENCE_OUTPUT
      ? resolve(process.env.JIWEI_LEGACY_EVIDENCE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-health-legacy-evidence-')),
    original = 'LEGACY_CAPTURE_A retention is 13 days; approval remains required.',
    current = 'LEGACY_CURRENT_B retention is 17 days; approval remains required.',
    blockId = 'legacy-evidence-block',
    preset = EVIDENCE_PROVIDERS[0]
  expect(legacyCommit).toBe('b1e0d61652be1ed85b89df35cbae15a2191a14db')
  expect(execFileSync('git', ['status', '--porcelain'], { cwd: legacyRepo, encoding: 'utf8' }).trim()).toBe('')
  mkdirSync(directory, { recursive: true })
  const launch = async (legacy: boolean) => {
    const previous = process.env.JIWEI_RAG_APP_OUT
    try {
      process.chdir(legacy ? legacyRepo : repo)
      process.env.JIWEI_RAG_APP_OUT = legacy ? legacyOut : resolve(repo, 'out')
      return await launchRagApp(directory, '')
    } finally {
      process.chdir(repo)
      if (previous === undefined) delete process.env.JIWEI_RAG_APP_OUT
      else process.env.JIWEI_RAG_APP_OUT = previous
    }
  }
  let requests = 0,
    suppliedNo: number | null = null
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()),
      text = (body.messages ?? [])
        .map((message: { content?: unknown }) =>
          typeof message.content === 'string'
            ? message.content
            : Array.isArray(message.content)
              ? message.content.map((part) => part.text ?? '').join('\n')
              : ''
        )
        .join('\n'),
      member = [...text.matchAll(/\[(\d+)\][^[]*LEGACY_CAPTURE_A/gu)].at(-1)
    if (body.stream === true) {
      requests++
      suppliedNo = member ? Number(member[1]) : null
    }
    writeEvidenceReply(response, 'openai', body, request.url ?? '', {
      model: preset.model,
      text: suppliedNo ? `旧版回答：保留期为 13 天，仍需审批。[${suppliedNo}]` : '未观察到带编号的原文。'
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('CONTROLLED_TRANSPORT_REQUIRED')
  let app = await launch(true),
    page = await app.firstWindow()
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
    await app.evaluate(
      ({ session }, input) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: [input.original + '/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace(input.original, input.target) })
        )
      },
      { original: preset.endpoint, target: `http://127.0.0.1:${address.port}` }
    )
    const note = await page.evaluate(() => window.jiwei.notes.create({ title: '真实旧版引用' })),
      initial = jsonToYState({
        type: 'doc',
        content: [
          {
            type: 'cornellRow',
            attrs: { id: 'legacy-row' },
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
      (preset) =>
        window.jiwei.providers.save({
          kind: preset.kind,
          name: 'Controlled genuine legacy',
          baseUrl: preset.endpoint,
          apiKey: 'controlled-legacy-test-key',
          models: [preset.model]
        }),
      preset
    )
    const turn = await page.evaluate(
      ({ providerId, model, noteId, blockId, quote }) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model,
          effort: 'off',
          web: 'off',
          text: '根据所选笔记回答保留期。',
          scope: { type: 'items', notes: [noteId], sources: [] },
          context: { targets: [{ kind: 'note-text', parentType: 'note', parentId: noteId, ownerId: blockId, quote }], noteId }
        }),
      { providerId: provider.id, model: preset.model, noteId: note.id, blockId, quote: original }
    )
    const message = async () =>
      (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
        (item) => item.id === turn.assistantMessageId
      )!
    await expect.poll(async () => (await message())?.status, { timeout: 30000 }).toBe('done')
    const old = await message()
    expect(suppliedNo).not.toBeNull()
    expect(old.citations).toMatchObject([{ n: suppliedNo, parentType: 'note', parentId: note.id, snippet: original }])
    expect(old.citations.every((citation) => !citation.binding)).toBe(true)
    expect(requests).toBe(1)
    writeFileSync(
      join(directory, 'legacy-produced-message.json'),
      JSON.stringify(
        {
          legacyCommit,
          legacyMainSha256: createHash('sha256')
            .update(readFileSync(join(legacyOut, 'main/index.js')))
            .digest('hex'),
          message: old,
          transportCalls: requests,
          observedCitationNo: suppliedNo,
          controlledProtocolOnly: true
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
    await app.close()
    app = await launch(false)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    const vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
      request = { vaultId, messageId: turn.assistantMessageId },
      inspect = () => page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), request),
      open = async () => {
        await navTo(page, /积微助手/)
        await page.locator(`[data-conversation-id="${turn.conversation.id}"] [data-sidebar-row]`).click()
        await page.locator(`[data-message-id="${turn.assistantMessageId}"]`).getByTestId('chat-check-answer').click()
      },
      upgraded = await inspect()
    expect(upgraded).toMatchObject({
      ok: true,
      data: {
        answer: old.content,
        ledger: null,
        evidence: [],
        bundles: [],
        readingInspection: null,
        supportState: 'unverified',
        citations: [{ state: 'legacy', snapshot: null, citation: { n: suppliedNo } }]
      }
    })
    const state = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id),
      doc = new Y.Doc()
    Y.applyUpdate(doc, Uint8Array.from(state))
    const vector = Y.encodeStateVector(doc)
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
    const text = find(doc.getXmlFragment(DOC_FIELD).toArray())
    if (!text) throw new Error('ACTUAL_LEGACY_BLOCK_REQUIRED')
    doc.transact(() => {
      text.delete(0, text.length)
      text.insert(0, current)
    })
    const update = Y.encodeStateAsUpdate(doc, vector)
    doc.destroy()
    await page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), { id: note.id, bytes: [...update] })
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.notes.blocks(id), note.id)).find((block) => block.id === blockId)?.text)
      .toBe(current)
    const stableDoc = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id),
      stableSettings = await page.evaluate(() => window.jiwei.settings.get())
    await open()
    await expect(page.getByTestId('health-evidence-answer')).toContainText(old.content)
    await expect(page.getByTestId('health-evidence-citation')).not.toContainText(original)
    await page.getByRole('button', { name: '查看当前来源', exact: true }).click()
    await expect(page.getByTestId('source-comparison')).toContainText(current)
    await expect(page.getByTestId('source-comparison')).not.toContainText(original)
    await page.getByRole('button', { name: '返回回答证据', exact: true }).click()
    await page.getByLabel('反馈类型', { exact: true }).selectOption('outdated')
    await page.getByLabel('反馈备注', { exact: true }).fill('LEGACY_UPGRADE_FEEDBACK')
    await page.getByRole('button', { name: '提交反馈', exact: true }).click()
    await expect(page.getByTestId('health-feedback-record')).toHaveCount(1)
    await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    await expect(page.getByTestId('knowledge-health-center')).toHaveCount(0)
    expect((await message()).content).toBe(old.content)
    expect(await page.evaluate(() => window.jiwei.settings.get())).toEqual(stableSettings)
    expect(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)).toEqual(stableDoc)
    await app.close()
    app = await launch(false)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await open()
    await expect(page.getByTestId('health-feedback-record')).toHaveCount(1)
    await expect(page.getByTestId('health-feedback-record')).toContainText('LEGACY_UPGRADE_FEEDBACK')
    expect(await inspect()).toMatchObject({ ok: true, data: { citations: [{ state: 'legacy', snapshot: null }], readingInspection: null } })
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), note.id)
    await expect(page.getByTestId('health-evidence-answer')).toHaveCount(0)
    await expect(page.getByTestId('health-feedback-record')).toHaveCount(0)
    const revoked = await inspect()
    expect(revoked).toMatchObject({ ok: true, data: { state: 'restricted', answer: null, citations: [], feedback: [] } })
    expect(requests).toBe(1)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'legacy-upgrade-evidence.json'),
      JSON.stringify(
        {
          legacyCommit,
          upgraded,
          revoked,
          oldMessageBodyUnchanged: true,
          feedbackPersisted: true,
          currentNoteUnchangedByFeedback: true,
          settingsUnchanged: true,
          transportCalls: requests,
          historicalSnapshotFabricated: false,
          qualityAccepted: false,
          humanAccepted: false
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
  } finally {
    await app.close().catch(() => {})
    await new Promise<void>((done) => server.close(() => done()))
  }
})
