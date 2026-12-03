import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as Y from 'yjs'
import { DOC_FIELD } from '../src/shared/types'
import type { AnswerReadingInspection } from '../src/shared/knowledgeHealth'
import { launchRagApp } from './fixtures/ragApp'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import { messageText } from './fixtures/webRetrievalServer'

test('actual uncited reading coverage follows accepted evidence across a context retry and restart', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-accepted-coverage-')),
    body = 'XJ-017: NATIVE_ACCEPTED_COVERAGE. The author retains the original note.',
    answer = 'A controlled answer without a reference number.',
    errors: string[] = [],
    requests: { phase: string; status: number; members: { id: string; n: number; hash: string; text: string }[]; hasOriginal: boolean }[] =
      [],
    observations: unknown[] = [],
    previousCache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT,
    emptyCache = join(directory, 'empty-cache'),
    sha = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')
  mkdirSync(emptyCache, { recursive: true })
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
  let phase = 'ordinary',
    rejected = false,
    passed = false
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const input = JSON.parse(raw) as { stream?: boolean; messages: { role: string; content: unknown }[] },
        texts = input.messages.map((message) => messageText(message.content)),
        members = texts.flatMap((text) =>
          [
            ...text.matchAll(
              /<jiwei-evidence id="([0-9a-f-]{36})" n="([1-9]\d*)" hash="([0-9a-f]{64})">\n([\s\S]*?)\n<\/jiwei-evidence id="\1">/g
            )
          ].map((match) => ({ id: match[1], n: Number(match[2]), hash: match[3], text: match[4] }))
        ),
        fail = phase === 'retry' && !rejected
      requests.push({ phase, status: fail ? 400 : 200, members, hasOriginal: texts.some((text) => text.includes(body)) })
      if (fail) {
        rejected = true
        response
          .writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'maximum context length is 131072 tokens', code: 'context_length_exceeded' } }))
        return
      }
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-accepted-coverage',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
        },
        input.stream === true
      )
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  let app = await launchRagApp(directory),
    page = await app.firstWindow()
  const route = async () => {
      await page.waitForSelector('nav')
      page.on('pageerror', (error) => errors.push(error.message))
      await app.evaluate(({ session }, target) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', target) })
        )
      }, endpoint)
    },
    observe = (messageId: string) =>
      app.evaluate(
        ({ app }, input) => {
          if (app.getPath('userData') !== input.directory) throw new Error('COVERAGE_ISOLATED_OBSERVER_REQUIRED')
          const Database = process.getBuiltinModule('module').createRequire(input.packageJson)('better-sqlite3'),
            connection = new Database(input.database, { readonly: true })
          try {
            const before = connection.prepare('SELECT total_changes() n').get().n,
              row = connection.prepare('SELECT content,context FROM messages WHERE id=?').get(input.messageId)
            return {
              content: row.content,
              context: JSON.parse(row.context),
              changes: connection.prepare('SELECT total_changes() n').get().n - before
            }
          } finally {
            connection.close()
          }
        },
        { directory, database: join(directory, 'data', 'jiwei.db'), packageJson: resolve('package.json'), messageId }
      ),
    finish = async (conversationId: string, messageId: string) => {
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), conversationId)).find((message) => message.id === messageId)
              ?.status
        )
        .toBe('done')
      return (await page.evaluate((id) => window.jiwei.chat.messages(id), conversationId)).find((message) => message.id === messageId)!
    }
  try {
    await route()
    const providerId = await page.evaluate(async () => {
        await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...settings.ai, embedding: { mode: 'local', providerId: null, model: null } } })
        return (
          await window.jiwei.providers.save({
            kind: 'deepseek',
            name: 'Controlled accepted coverage',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'controlled-coverage-key',
            models: ['deepseek-flash']
          })
        ).id
      }),
      noteId = (await page.evaluate(() => window.jiwei.notes.create({ title: 'Original coverage note' }))).id,
      unreadNoteId = (await page.evaluate(() => window.jiwei.notes.create({ title: 'Unselected coverage note' }))).id
    const populate = async (note: string, body: string) => {
      const initial = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note),
        doc = new Y.Doc()
      try {
        Y.applyUpdate(doc, Uint8Array.from(initial))
        const vector = Y.encodeStateVector(doc),
          row = doc.getXmlFragment(DOC_FIELD).toArray()[0] as Y.XmlElement,
          owner = row.toArray().find((node) => node instanceof Y.XmlElement && node.nodeName === 'cornellBody') as Y.XmlElement,
          paragraph = owner.toArray()[0] as Y.XmlElement,
          text = new Y.XmlText(),
          blockId = paragraph.getAttribute('id')!
        text.insert(0, body)
        paragraph.insert(0, [text])
        await page.evaluate(({ id, update }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(update)), {
          id: note,
          update: [...Y.encodeStateAsUpdate(doc, vector)]
        })
        return blockId
      } finally {
        doc.destroy()
      }
    }
    const blockId = await populate(noteId, body)
    await populate(unreadNoteId, 'UNREAD_SECOND_SOURCE_BODY')
    const originalHash = sha(Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], noteId))),
      unreadHash = sha(Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], unreadNoteId)))
    let savedMessageId = '',
      savedConversationId = '',
      saved: Awaited<ReturnType<typeof observe>> | null = null
    for (phase of ['ordinary', 'retry']) {
      const turn = await page.evaluate(
          ({ providerId, noteId, unreadNoteId, blockId, phase }) =>
            window.jiwei.chat.send({
              conversationId: null,
              providerId,
              model: 'deepseek-flash',
              effort: 'off',
              web: 'off',
              text: '请比较 XJ-017 与 XJ-0177，依据已附笔记说明 ' + phase,
              scope: { type: 'items', notes: [noteId, unreadNoteId], sources: [] },
              attachments: ['note:' + noteId],
              context: { noteId, targets: [{ kind: 'block', parentType: 'note', parentId: noteId, ownerId: blockId }] }
            }),
          { providerId, noteId, unreadNoteId, blockId, phase }
        ),
        reply = await finish(turn.conversation.id, turn.assistantMessageId),
        observed = await observe(reply.id),
        wire = requests.filter((request) => request.phase === phase),
        accepted = wire.at(-1)!,
        coverage = observed.context.evidenceCoverage
      expect(reply.content).toBe(answer)
      expect(reply.citations).toEqual([])
      expect(wire).toHaveLength(phase === 'retry' ? 2 : 1)
      expect(accepted.status).toBe(200)
      expect(accepted.members.length).toBeGreaterThan(0)
      for (const member of accepted.members) expect(member.hash).toBe(sha(member.text))
      expect(coverage.inputBasis).toBe('accepted_transport')
      const inspection = coverage.readingInspection as AnswerReadingInspection
      expect(inspection.version).toBe('answer-reading-inspection-v2')
      expect(inspection.inputs).toHaveLength(2)
      const readInput = inspection.inputs.find((input) => input.rootRef.entityId === noteId)!,
        unreadInput = inspection.inputs.find((input) => input.rootRef.entityId === unreadNoteId)!
      expect(readInput).toMatchObject({
        state: 'selected',
        reading: { state: 'read', basis: 'accepted_transport' }
      })
      expect(readInput.reading.evidenceRefs.map((ref) => (ref.type === 'evidence' ? ref.evidenceId : ref.bundleId)).sort()).toEqual(
        [...new Set(accepted.members.map((member) => member.id))].sort()
      )
      expect(unreadInput).toMatchObject({
        state: 'selected',
        reading: { state: 'unread', evidenceRefs: [] },
        lookup: { returnedEvidenceCount: 0 }
      })
      expect(accepted.members.some((member) => member.text.includes('UNREAD_SECOND_SOURCE_BODY'))).toBe(false)
      expect(inspection.checks).toHaveLength(new Set(accepted.members.map((member) => member.id)).size)
      for (const check of inspection.checks) {
        const ref = check.evidenceRef
        if (ref.type !== 'evidence') throw new Error('EXPECTED_SELECTED_RANGE')
        const member = accepted.members.find((member) => member.id === ref.evidenceId)!
        expect(member).toBeDefined()
        expect(check.originalTextHash).toBe(member.hash)
        expect(check.scope).toBe('checked_text_range')
        expect(check.sourceAbsence).toBe('unverified')
        expect(check.identifiers).toEqual([
          { normalized: 'xj-017', state: 'present' },
          { normalized: 'xj-0177', state: 'not_contained' }
        ])
      }
      expect(inspection.lookup.sourceAbsence).toBe('unverified')
      expect(JSON.stringify(inspection)).not.toContain('NATIVE_ACCEPTED_COVERAGE')
      expect(coverage.suppliedEvidenceKeys).toHaveLength(new Set(accepted.members.map((member) => member.id)).size)
      expect(coverage.sources).toHaveLength(2)
      expect(coverage.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ root: { type: 'note', id: noteId }, textComplete: true, readTextUnits: 1 }),
          expect.objectContaining({ root: { type: 'note', id: unreadNoteId }, state: 'unread', readTextUnits: 0 })
        ])
      )
      expect(coverage.sourceCompleteness).toBe('partial')
      expect(coverage.answerSupport).toMatchObject({ state: 'unverified', citationState: 'missing', accuracy: null })
      expect(observed.changes).toBe(0)
      if (phase === 'retry') {
        expect(Math.min(...accepted.members.map((member) => member.n))).toBeGreaterThan(
          Math.max(...wire[0].members.map((member) => member.n))
        )
        savedMessageId = reply.id
        savedConversationId = turn.conversation.id
        saved = observed
      }
      observations.push(observed)
    }
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    await route()
    expect(await observe(savedMessageId)).toEqual(saved)
    expect(sha(Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], noteId)))).toBe(originalHash)
    expect(sha(Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], unreadNoteId)))).toBe(
      unreadHash
    )
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteId)
    phase = 'revoked'
    const next = await page.evaluate(
      ({ providerId, conversationId }) =>
        window.jiwei.chat.send({
          conversationId,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          web: 'off',
          text: 'A new independent question.',
          scope: { type: 'none' }
        }),
      { providerId, conversationId: savedConversationId }
    )
    await finish(next.conversation.id, next.assistantMessageId)
    expect(requests.filter((request) => request.phase === 'revoked').every((request) => !request.hasOriginal)).toBe(true)
    expect(
      (await page.evaluate((id) => window.jiwei.chat.messages(id), savedConversationId)).find((message) => message.id === savedMessageId)
        ?.content
    ).toBe(answer)
    expect(errors).toEqual([])
    passed = true
  } finally {
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(
      join(directory, 'accepted-coverage-evidence.json'),
      JSON.stringify(
        { passed, requests, observations, errors, controlledProtocolOnly: true, realProviderAccepted: false, humanAccepted: false },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
  }
})
