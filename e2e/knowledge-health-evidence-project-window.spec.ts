import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { EVIDENCE_PROVIDERS, writeEvidenceReply } from './fixtures/ragTransport'

test('a real project deletion failure hides an uncited answer before cleanup, including cold restart and a successful retry', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-evidence-project-window-')),
    preset = EVIDENCE_PROVIDERS[0],
    answer = 'PROJECT_CONTEXT_OWNED_ANSWER_WITHOUT_CITATIONS',
    recovery = 'PROJECT_DELETE_RECOVERY_CONVERSATION_DONE'
  mkdirSync(directory, { recursive: true })
  let calls = 0
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = []
    for await (const part of request) parts.push(Buffer.from(part))
    const body = JSON.parse(Buffer.concat(parts).toString())
    calls++
    writeEvidenceReply(response, 'openai', body, request.url ?? '', {
      model: preset.model,
      text: calls === 1 ? answer : recovery
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('CONTROLLED_PROTOCOL_REQUIRED')
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow(),
    passed = false
  const errors: string[] = []
  const route = () =>
    app.evaluate(
      ({ session }, input) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: [input.original + '/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace(input.original, input.target) })
        )
      },
      { original: preset.endpoint, target: `http://127.0.0.1:${address.port}` }
    )
  const observe = (action: 'read' | 'hold-delete' | 'release-delete', projectId: string, conversationId: string, messageId: string) =>
    app.evaluate(
      ({ app }, input) => {
        const fs = process.getBuiltinModule('fs'),
          path = process.getBuiltinModule('path'),
          crypto = process.getBuiltinModule('crypto'),
          require = process.getBuiltinModule('module').createRequire(path.join(app.getAppPath(), 'package.json'))
        if (fs.realpathSync(app.getPath('userData')) !== fs.realpathSync(input.directory)) throw new Error('ISOLATED_OWNER_REQUIRED')
        const config = JSON.parse(fs.readFileSync(path.join(input.directory, 'jiwei-config.json'), 'utf8'))
        if (fs.realpathSync(config.dataDir) !== fs.realpathSync(path.join(input.directory, 'data')))
          throw new Error('ISOLATED_DATABASE_REQUIRED')
        const Database = require('better-sqlite3'),
          db = new Database(path.join(config.dataDir, 'jiwei.db'), { readonly: input.action === 'read' })
        try {
          if (input.action === 'hold-delete') {
            const literal = db.prepare('SELECT quote(?) value').get(input.conversationId).value
            // Fault injection exercises the real idempotent delete error path.
            // It never seeds answers or alters evidence/authorization decisions.
            db.exec(
              `CREATE TRIGGER evidence_matrix_hold_delete BEFORE DELETE ON messages WHEN OLD.conversation_id=${literal} BEGIN SELECT RAISE(ABORT,'CONTROLLED_PROJECT_DELETE_HOLD'); END`
            )
          } else if (input.action === 'release-delete') db.exec('DROP TRIGGER evidence_matrix_hold_delete')
          const project = db.prepare('SELECT id,deleted_at deletedAt FROM chat_projects WHERE id=?').get(input.projectId) ?? null,
            conversation = db.prepare('SELECT id,project_id projectId FROM conversations WHERE id=?').get(input.conversationId) ?? null,
            message = db.prepare('SELECT content,citations,context,status FROM messages WHERE id=?').get(input.messageId) ?? null
          return {
            project,
            conversation,
            message: message
              ? { status: message.status, storedHash: crypto.createHash('sha256').update(JSON.stringify(message)).digest('hex') }
              : null
          }
        } finally {
          db.close()
        }
      },
      { directory, action, projectId, conversationId, messageId }
    )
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
    const provider = await page.evaluate(
        (preset) =>
          window.jiwei.providers.save({
            kind: preset.kind,
            name: 'Controlled project evidence',
            baseUrl: preset.endpoint,
            apiKey: 'controlled-project-evidence-key',
            models: [preset.model]
          }),
        preset
      ),
      project = await page.evaluate(() =>
        window.jiwei.chatProjects.create({ name: 'Evidence owner project', instructions: '', memory: 'project', libraryScope: 'none' })
      )
    await route()
    const turn = await page.evaluate(
      ({ providerId, model, projectId }) =>
        window.jiwei.chat.send({
          conversationId: null,
          projectId,
          providerId,
          model,
          effort: 'off',
          web: 'off',
          text: '请给出一条普通答复。',
          scope: { type: 'items', notes: [], sources: [] }
        }),
      { providerId: provider.id, model: preset.model, projectId: project.id }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)?.status)
      .toBe('done')
    const vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
      input = { vaultId, messageId: turn.assistantMessageId },
      read = () => page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), input),
      before = await read()
    expect(before).toMatchObject({ ok: true, data: { answer, citations: [], evidence: [] } })
    const settingsBefore = await page.evaluate(() => window.jiwei.settings.get()),
      original = await observe('hold-delete', project.id, turn.conversation.id, turn.assistantMessageId)
    let rejected = false
    try {
      await page.evaluate((id) => window.jiwei.chatProjects.remove(id, 'delete'), project.id)
    } catch {
      rejected = true
    }
    expect(rejected).toBe(true)
    const ended = await observe('read', project.id, turn.conversation.id, turn.assistantMessageId)
    expect(ended.project?.deletedAt).toBeGreaterThan(0)
    expect(ended.conversation?.projectId).toBe(project.id)
    expect(ended.message).toEqual(original.message)
    const deniedBeforeRestart = await read()
    writeFileSync(
      join(directory, 'project-evidence-before-restart.json'),
      JSON.stringify(
        {
          kind: 'controlled-project-delete-error-observation',
          original,
          ended,
          deniedBeforeRestart,
          protocolCalls: calls,
          originalStoredHashUnchanged: ended.message?.storedHash === original.message?.storedHash,
          qualityAccepted: false,
          humanAccepted: false
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
    // The actual live ChatStorage already invalidated this owner before its
    // SQLite cleanup failed. Preserve its existing public NOT_FOUND contract.
    expect(deniedBeforeRestart).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'NOT_FOUND', retryable: false } })
    expect(calls).toBe(1)
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const restarted = await read(),
      cold = await observe('read', project.id, turn.conversation.id, turn.assistantMessageId)
    writeFileSync(
      join(directory, 'project-evidence-after-restart.json'),
      JSON.stringify(
        {
          kind: 'controlled-project-delete-cold-observation',
          original,
          cold,
          restarted,
          protocolCalls: calls,
          originalStoredHashUnchanged: cold.message?.storedHash === original.message?.storedHash,
          qualityAccepted: false,
          humanAccepted: false
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
    // Cold startup cannot rely on the earlier process's in-memory ended set.
    // Persisted context ownership must protect the still-present answer too.
    expect(restarted).toMatchObject({
      ok: true,
      data: {
        state: 'restricted',
        answer: null,
        runId: null,
        ledger: null,
        evidence: [],
        bundles: [],
        citations: [],
        attempts: [],
        coverage: [],
        readingInspection: null,
        assessment: null,
        feedback: [],
        reasonCodes: ['EVIDENCE_RESTRICTED']
      }
    })
    expect(calls).toBe(1)
    expect(cold.message).toEqual(original.message)
    expect(await page.evaluate(() => window.jiwei.settings.get())).toEqual(settingsBefore)
    await observe('release-delete', project.id, turn.conversation.id, turn.assistantMessageId)
    await page.evaluate((id) => window.jiwei.chatProjects.remove(id, 'delete'), project.id)
    const removed = await observe('read', project.id, turn.conversation.id, turn.assistantMessageId)
    expect(removed.message).toBeNull()
    expect(removed.conversation).toBeNull()
    expect(await read()).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'NOT_FOUND', retryable: false } })
    const next = await page.evaluate(
      ({ providerId, model }) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model,
          effort: 'off',
          web: 'off',
          text: '删除恢复后继续普通对话。',
          scope: { type: 'items', notes: [], sources: [] }
        }),
      { providerId: provider.id, model: preset.model }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), next.conversation.id)).at(-1)?.content)
      .toBe(recovery)
    expect(calls).toBe(2)
    expect(await page.evaluate(() => window.jiwei.settings.get())).toEqual(settingsBefore)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'project-evidence-window.json'),
      JSON.stringify(
        {
          kind: 'controlled-project-delete-error-path',
          projectId: project.id,
          messageId: turn.assistantMessageId,
          original,
          ended,
          cold,
          removed,
          deniedBeforeRestart,
          restarted,
          protocolCalls: calls,
          originalAnswerStoredHashPreservedUntilAuthorizedDeletion: true,
          normalChatContinued: true,
          qualityAccepted: false,
          humanAccepted: false
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
    passed = true
  } finally {
    await app.close()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(
      join(directory, 'project-evidence-execution.json'),
      JSON.stringify({ passed, protocolCalls: calls, qualityAccepted: false, humanAccepted: false }) + '\n',
      { flag: 'wx' }
    )
  }
})
