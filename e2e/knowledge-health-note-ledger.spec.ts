import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import * as Y from 'yjs'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DOC_FIELD } from '../src/shared/types'
import { launchRagApp } from './fixtures/ragApp'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import { inspectChatTraceInPage } from './fixtures/knowledgeHealthTraceClient'

test('real note editor updates and two note_read pages share immutable citation identities in actual SDK requests', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
    ? resolve(process.env.JIWEI_TRACE_OUTPUT)
    : mkdtempSync(join(tmpdir(), 'rag-note-ledger-'))
  mkdirSync(directory, { recursive: true })
  const helper = join(directory, 'note-evidence.cjs'),
    original = 'NOTE-017 retention is 13 days; approval remains mandatory. ' + 'read range '.repeat(100) + 'NOTE-TAIL-END.',
    sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthTraceEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  type Witness = { id: string; n: number; hash: string; text: string }
  const requests: { members: Witness[]; toolResults: string[] }[] = []
  let calls = 0,
    allRequests = 0,
    noteId = '',
    firstLimit = 0,
    continuation: number | null = null
  const server = createServer((request, response) => {
    allRequests++
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; messages?: { role?: string; content?: unknown }[] },
        members: Witness[] = [],
        toolResults: string[] = []
      for (const message of body.messages ?? []) {
        if (typeof message.content !== 'string') continue
        if (message.role === 'tool') toolResults.push(message.content)
        for (const match of message.content.matchAll(
          /<jiwei-evidence id="([0-9a-f-]{36})" n="([1-9]\d*)" hash="([0-9a-f]{64})">\n([\s\S]*?)\n<\/jiwei-evidence id="\1">/g
        ))
          members.push({ id: match[1], n: Number(match[2]), hash: match[3], text: match[4] })
      }
      requests.push({ members, toolResults })
      calls++
      if (calls === 2) {
        for (const line of toolResults.at(-1)?.split('\n') ?? []) {
          if (!line.startsWith('{')) continue
          try {
            const metadata = JSON.parse(line)
            if (metadata.input?.rootRef?.entityId === noteId && Number.isSafeInteger(metadata.nextCharOffset))
              continuation = metadata.nextCharOffset
          } catch {
            /* Text is not pagination metadata. */
          }
        }
        if (continuation === null) {
          response
            .writeHead(500, { 'content-type': 'application/json' })
            .end(JSON.stringify({ error: { message: 'CONTROLLED_NOTE_CURSOR_MISSING' } }))
          return
        }
      }
      const read = calls <= 2,
        numbers = [...new Set(members.map((member) => member.n))].sort((a, b) => a - b)
      writeOpenAiCompletion(
        response,
        {
          id: 'note-ledger-protocol',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: read ? null : '已读取该笔记的两个范围。' + numbers.map((n) => `[${n}]`).join('') + '虚构编号不应成为来源。[999]',
                ...(read
                  ? {
                      tool_calls: [
                        {
                          id: `note-read-${calls}`,
                          type: 'function' as const,
                          function: {
                            name: 'note_read',
                            arguments: JSON.stringify({
                              noteId,
                              charOffset: calls === 2 ? continuation : 0,
                              charLimit: calls === 1 ? firstLimit : 12000
                            })
                          }
                        }
                      ]
                    }
                  : {})
              },
              finish_reason: read ? 'tool_calls' : 'stop'
            }
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
        },
        body.stream ?? false
      )
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow(),
    passed = false
  const rendererErrors: string[] = []
  const inspect = (messageId: string) => inspectChatTraceInPage({ app, page, helper, directory, messageId })
  try {
    page.on('pageerror', (error) => rendererErrors.push(error.message))
    await page.waitForSelector('nav')
    await app.evaluate(({ session }, url) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
        callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
      )
    }, url)
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, embedding: { mode: 'local', providerId: null, model: null } } })
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled note ledger',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-note-ledger-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    noteId = (await page.evaluate(() => window.jiwei.notes.create({ title: 'NOTE-017 actual note read' }))).id
    const initialState = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], noteId),
      doc = new Y.Doc()
    let blockId: string
    try {
      Y.applyUpdate(doc, Uint8Array.from(initialState))
      const vector = Y.encodeStateVector(doc),
        row = doc.getXmlFragment(DOC_FIELD).toArray()[0] as Y.XmlElement,
        cue = row.toArray().find((node) => node instanceof Y.XmlElement && node.nodeName === 'cornellCue') as Y.XmlElement,
        body = row.toArray().find((node) => node instanceof Y.XmlElement && node.nodeName === 'cornellBody') as Y.XmlElement,
        paragraph = body.toArray()[0] as Y.XmlElement,
        text = new Y.XmlText()
      blockId = paragraph.getAttribute('id')!
      firstLimit =
        `行 1（ID：${row.getAttribute('id')}）\n  线索[${(cue.toArray()[0] as Y.XmlElement).getAttribute('id')}] （空）\n  笔记[${blockId}] `
          .length + 20
      text.insert(0, original)
      paragraph.insert(0, [text])
      await page.evaluate(({ id, update }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(update)), {
        id: noteId,
        update: [...Y.encodeStateAsUpdate(doc, vector)]
      })
    } finally {
      doc.destroy()
    }
    const originalState = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], noteId)
    const turn = await page.evaluate(
      ({ providerId, noteId }) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: '请读取 NOTE-017 笔记，说明保留期和审批要求。',
          scope: { type: 'items', notes: [noteId], sources: [] },
          context: { noteId, targets: [] },
          web: 'off'
        }),
      { providerId, noteId }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)?.status)
      .toBe('done')
    const answer = (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)!,
      toolMembers = requests
        .at(-1)!
        .toolResults.flatMap((result) =>
          [
            ...result.matchAll(
              /<jiwei-evidence id="([0-9a-f-]{36})" n="([1-9]\d*)" hash="([0-9a-f]{64})">\n([\s\S]*?)\n<\/jiwei-evidence id="\1">/g
            )
          ].map((match) => ({ id: match[1], n: Number(match[2]), hash: match[3], text: match[4] }))
        )
    expect(calls).toBe(3)
    expect(allRequests).toBe(3)
    expect(toolMembers).toHaveLength(2)
    expect(toolMembers[0].text.length).toBeGreaterThan(0)
    expect(toolMembers[0].text.length).toBeLessThan(original.length)
    expect(toolMembers.map((member) => member.text).join('')).toBe(original)
    expect(toolMembers[0].n).toBeLessThan(toolMembers[1].n)
    for (const member of requests.flatMap((request) => request.members)) expect(member.hash).toBe(sha(member.text))
    for (const member of toolMembers) {
      const citation = answer.citations.find((item) => item.n === member.n)
      expect(citation).toMatchObject({
        parentType: 'note',
        parentId: noteId,
        ownerId: blockId!,
        binding: {
          state: 'sent',
          evidenceRef: { type: 'evidence', evidenceId: member.id, contentHash: member.hash },
          originalTextHash: sha(member.text)
        }
      })
    }
    expect(answer.citations.map((item) => item.n)).toEqual(
      [...new Set(requests.at(-1)!.members.map((member) => member.n))].sort((a, b) => a - b)
    )
    expect(answer.citations.some((item) => item.n === 999)).toBe(false)
    const before = await inspect(turn.assistantMessageId)
    expect(before.connectionReadOnly).toBe(true)
    expect(before.changesAfter).toEqual(before.changesBefore)
    expect(sha(Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], noteId)))).toBe(
      sha(Uint8Array.from(originalState))
    )
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => rendererErrors.push(error.message))
    await page.waitForSelector('nav')
    expect((await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)!.citations).toEqual(answer.citations)
    const restarted = await inspect(turn.assistantMessageId)
    expect(restarted.citationLedger).toEqual(before.citationLedger)
    expect(restarted.changesAfter).toEqual(restarted.changesBefore)
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteId)
    const revoked = await inspect(turn.assistantMessageId)
    expect(revoked.retainedSourcePayloads).toBe(0)
    expect(revoked.citationPins).toBe(0)
    expect(revoked.changesAfter).toEqual(revoked.changesBefore)
    expect(allRequests).toBe(3)
    expect(rendererErrors).toEqual([])
    expect(sha(Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], noteId)))).toBe(
      sha(Uint8Array.from(originalState))
    )
    writeFileSync(
      join(directory, 'note-ledger-evidence.json'),
      JSON.stringify(
        {
          kind: 'controlled-protocol-engineering',
          qualityAccepted: false,
          humanAccepted: false,
          noteId,
          blockId: blockId!,
          originalHash: sha(original),
          originalStateHash: sha(Uint8Array.from(originalState)),
          requests,
          citations: answer.citations,
          before,
          restarted,
          revoked,
          allRequests,
          rendererErrors,
          mainSha256: sha(readFileSync(resolve('out/main/index.js')))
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
      join(directory, 'note-ledger-execution.json'),
      JSON.stringify({ passed, qualityAccepted: false, humanAccepted: false }) + '\n',
      { flag: 'wx' }
    )
  }
})
