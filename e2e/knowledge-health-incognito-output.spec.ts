import { test, expect, type ElectronApplication } from '@playwright/test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isolatedElectron } from './fixtures/isolateElectron'
import { healthEnvironment } from './fixtures/knowledgeHealthAssets'
import { attachmentModel, textOf } from './fixtures/attachment-model'

// Real IPC + SDK HTTP transport + file-backed vault. Generated content only;
// this establishes retention/lifecycle behavior, never real-model answer quality.
test('incognito output stays live through the bridge, off disk, and unavailable after reopen; ordinary chat survives', async () => {
  test.setTimeout(90_000)
  const directory = mkdtempSync(join(tmpdir(), 'jiwei-output-owner-'))
  const marker = 'EPHEMERAL_OUTPUT_OWNER_SENTINEL'
  const model = await attachmentModel({ chunkDelayMs: 35, chunkSize: 8, reasoning: `${marker}_REASONING` })
  let app: ElectronApplication | undefined
  // Use the same production budget profile as the chat-completion protocol
  // fixture, then redirect actual HTTP to loopback. This tests retention, not
  // the capacity or quality of the controlled protocol peer.
  const route = (application: ElectronApplication, url: string) =>
    application.evaluate(({ session }, url) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
        callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
      )
    }, url)
  const launch = async () => {
    const instance = await isolatedElectron.launch({
      args: ['.', '--use-mock-keychain', `--user-data-dir=${directory}`],
      env: { ...healthEnvironment(directory), JIWEI_MEMORY_DELAY_MS: '3600000' }
    })
    await route(instance, model.url)
    return instance
  }
  const inspect = async () =>
    app!.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('fs'),
        path = process.getBuiltinModule('path')
      const { createRequire } = process.getBuiltinModule('module')
      const directory = app.getPath('userData')
      const config = JSON.parse(fs.readFileSync(path.join(directory, 'jiwei-config.json'), 'utf8'))
      const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
      const db = new Database(path.join(config.dataDir, 'jiwei.db'), { readonly: true })
      try {
        return {
          content: JSON.stringify(
            ['messages', 'conversations', 'agent_audit', 'ui_states', 'ai_usage'].map((table) => db.prepare(`SELECT * FROM ${table}`).all())
          ),
          messages: db.prepare('SELECT conversation_id AS conversationId,role,status,content,context FROM messages').all(),
          saveCounts: {
            notes: (db.prepare('SELECT count(*) n FROM notes').get() as { n: number }).n,
            proposals: (db.prepare('SELECT count(*) n FROM proposals').get() as { n: number }).n
          },
          proposals: db.prepare('SELECT id,note_id AS noteId,ops FROM proposals').all(),
          usage: db
            .prepare('SELECT conversation_id AS conversationId,input_tokens AS inputTokens,output_tokens AS outputTokens FROM ai_usage')
            .all()
        }
      } finally {
        db.close()
      }
    })
  const scanFiles = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const next = join(path, entry.name)
      if (entry.isDirectory()) scanFiles(next)
      else if (entry.isFile()) expect(readFileSync(next).includes(Buffer.from(marker)), `No private bytes in ${entry.name}`).toBe(false)
    }
  }
  try {
    app = await launch()
    let page = await app.firstWindow()
    await page.waitForSelector('nav')
    const providerId = await page.evaluate(
      async () =>
        (
          await window.jiwei.providers.save({
            kind: 'deepseek',
            name: 'Controlled retention transport',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'generated-test-key',
            models: ['deepseek-flash']
          })
        ).id
    )
    model.setAnswer(`${marker}_ANSWER `.repeat(12))
    const first = await page.evaluate(
      ({ providerId, marker }) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: `${marker}_QUESTION`,
          incognito: true,
          scope: { type: 'none' },
          web: 'off',
          context: { targets: [], page: { title: `${marker}_TITLE`, text: `${marker}_CONTEXT` } }
        }),
      { providerId, marker }
    )
    try {
      await expect
        .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), first.conversation.id)).at(-1)?.content.length ?? 0)
        .toBeGreaterThan(8)
    } catch (error) {
      const message = (await page.evaluate((id) => window.jiwei.chat.messages(id), first.conversation.id)).at(-1)
      await test.info().attach('initial-request-state', {
        body: JSON.stringify({
          status: message?.status,
          errorCode: message?.error?.match(/\b[A-Z][A-Z_]{4,}\b/)?.[0] ?? null,
          transportCalls: model.requests.length
        }),
        contentType: 'application/json'
      })
      throw error
    }
    expect((await inspect()).content).not.toContain(marker)
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), first.conversation.id)).at(-1)?.status)
      .toBe('done')
    expect((await page.evaluate((id) => window.jiwei.chat.messages(id), first.conversation.id)).at(-1)?.reasoning).toContain(marker)
    const followup = await page.evaluate(
      ({ providerId, id }) =>
        window.jiwei.chat.send({
          conversationId: id,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: 'Explain your previous answer',
          scope: { type: 'none' },
          web: 'off'
        }),
      { providerId, id: first.conversation.id }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), followup.conversation.id)).at(-1)?.status)
      .toBe('done')
    expect(
      model.requests
        .at(-1)
        ?.messages.filter((m) => m.role === 'assistant')
        .map((m) => textOf(m.content))
        .join('\n')
    ).toContain(marker)
    expect((await page.evaluate((query) => window.jiwei.chat.search(query), marker))[0].conversationId).toBe(first.conversation.id)
    const privateState = await inspect()
    expect(privateState.content).not.toContain(marker)
    expect(privateState.messages.filter((m: { conversationId: string }) => m.conversationId === first.conversation.id)).toEqual([])
    expect(
      privateState.usage.some(
        (u: { conversationId: string; inputTokens: number }) => u.conversationId === first.conversation.id && u.inputTokens > 0
      )
    ).toBe(true)
    // Metering is real; ordinary output from here intentionally contains no private marker.
    await app.close()
    app = undefined
    scanFiles(directory)
    app = await launch()
    page = await app.firstWindow()
    await page.waitForSelector('nav')
    expect(await page.evaluate((id) => window.jiwei.chat.get(id), first.conversation.id)).toBeNull()
    const unavailable = await page.evaluate(async (id) => {
      try {
        await window.jiwei.chat.messages(id)
        return false
      } catch {
        return true
      }
    }, first.conversation.id)
    expect(unavailable).toBe(true)
    const beforeStaleSave = (await inspect()).saveCounts
    const staleSaveError = await page.evaluate(
      async ({ conversationId, messageId, marker }) => {
        try {
          await window.jiwei.chat.saveAnswer({
            conversationId,
            messageId,
            noteId: null,
            cue: 'Explicit late save',
            answer: `${marker}_ANSWER`
          })
          return null
        } catch (error) {
          return String(error)
        }
      },
      { conversationId: first.conversation.id, messageId: first.assistantMessageId, marker }
    )
    expect(staleSaveError).toContain('CHAT_SESSION_UNAVAILABLE')
    expect((await inspect()).saveCounts).toEqual(beforeStaleSave)
    // A fresh controlled server has no private reasoning in ordinary output.
    const regularModel = await attachmentModel()
    try {
      await route(app, regularModel.url)
      regularModel.setAnswer('Ordinary retained answer')
      const ordinaryProvider = await page.evaluate(
        async () =>
          (
            await window.jiwei.providers.save({
              kind: 'deepseek',
              name: 'Ordinary transport',
              baseUrl: 'https://api.deepseek.com/v1',
              apiKey: 'generated-test-key',
              models: ['deepseek-flash']
            })
          ).id
      )
      const ordinary = await page.evaluate(
        (providerId) =>
          window.jiwei.chat.send({
            conversationId: null,
            providerId,
            model: 'deepseek-flash',
            effort: 'off',
            text: 'Ordinary retained question',
            incognito: false,
            scope: { type: 'none' },
            web: 'off'
          }),
        ordinaryProvider
      )
      await expect
        .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), ordinary.conversation.id)).at(-1)?.status)
        .toBe('done')
      expect(
        (await inspect()).messages.some(
          (m: { content: string; status: string }) => m.content === 'Ordinary retained answer' && m.status === 'done'
        )
      ).toBe(true)
      const beforeOrdinarySave = (await inspect()).saveCounts
      const saved = await page.evaluate(
        ({ conversationId, messageId }) =>
          window.jiwei.chat.saveAnswer({
            conversationId,
            messageId,
            noteId: null,
            cue: 'Ordinary retained question',
            answer: 'Ordinary retained answer'
          }),
        { conversationId: ordinary.conversation.id, messageId: ordinary.assistantMessageId }
      )
      const savedState = await inspect()
      expect(saved.created).toBe(true)
      expect(savedState.saveCounts).toEqual({ notes: beforeOrdinarySave.notes + 1, proposals: beforeOrdinarySave.proposals + 1 })
      expect(savedState.proposals.find((p: { noteId: string }) => p.noteId === saved.noteId)).toMatchObject({
        noteId: saved.noteId,
        ops: expect.stringContaining('Ordinary retained answer')
      })
      await app.close()
      app = undefined
      app = await launch()
      page = await app.firstWindow()
      await page.waitForSelector('nav')
      expect((await page.evaluate((id) => window.jiwei.chat.messages(id), ordinary.conversation.id)).at(-1)?.content).toBe(
        'Ordinary retained answer'
      )
      await app.close()
      app = undefined
      scanFiles(directory)
    } finally {
      regularModel.server.closeAllConnections()
      await new Promise<void>((resolve) => regularModel.server.close(() => resolve()))
    }
  } finally {
    if (app) await app.close()
    model.server.closeAllConnections()
    await new Promise<void>((resolve) => model.server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
})
