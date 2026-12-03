import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import { navTo } from './fixtures/nav'
import { inspectChatTraceInPage } from './fixtures/knowledgeHealthTraceClient'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test('captured note and source annotations retain their own immutable evidence and page cursors across actual tool sends and restart', async () => {
  if (process.env.JIWEI_INDEXED_ANNOTATIONS_TEST === '1') skipWithoutLlamaRuntime()
  test.setTimeout(120000)
  const indexedSource = process.env.JIWEI_INDEXED_ANNOTATIONS_TEST === '1'
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-annotation-')),
    helper = join(directory, 'annotation-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'SOURCE_ORIGINAL_ONLY. No saved annotation quotation is original text.',
    noteBody = 'CAPTURED_note_COMMENT🧭_TAIL',
    sourceBody = 'CAPTURED_source_COMMENT🧭_TAIL',
    sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx' })
  await build({
    stdin: {
      contents:
        "export {inspectChatTrace} from './e2e/fixtures/knowledgeHealthTraceEvidence'; export {prepareSemanticEmbeddingResources} from './e2e/fixtures/ragSemanticEvidence'",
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
  type Member = { id: string; n: number; hash: string; text: string }
  const requests: Member[][] = []
  const assistantHistory: string[][] = []
  let calls = 0,
    allRequests = 0,
    noteId = '',
    sourceId = '',
    noteAnnotation = '',
    sourceAnnotation = '',
    next: number | null = null,
    updateComments: () => Promise<void> = async () => {}
  const server = createServer((request, response) => {
    allRequests++
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      void (async () => {
        const body = JSON.parse(raw) as { stream?: boolean; messages?: { role?: string; content?: unknown }[] },
          members: Member[] = []
        assistantHistory.push(
          (body.messages ?? []).flatMap((message) =>
            message.role === 'assistant' && typeof message.content === 'string' ? [message.content] : []
          )
        )
        for (const message of body.messages ?? []) {
          if (typeof message.content !== 'string') continue
          for (const match of message.content.matchAll(
            /<jiwei-evidence id="([0-9a-f-]{36})" n="([1-9]\d*)" hash="([0-9a-f]{64})">\n([\s\S]*?)\n<\/jiwei-evidence id="\1">/g
          ))
            members.push({ id: match[1], n: Number(match[2]), hash: match[3], text: match[4] })
        }
        requests.push(members)
        calls++
        if (calls === 1) await updateComments()
        if (calls === 2) {
          const result = body.messages?.filter((message) => message.role === 'tool').at(-1)?.content
          for (const line of typeof result === 'string' ? result.split('\n') : []) {
            if (!line.startsWith('{')) continue
            try {
              const metadata = JSON.parse(line)
              if (metadata.annotationId === noteAnnotation && Number.isSafeInteger(metadata.nextCharOffset)) next = metadata.nextCharOffset
            } catch {
              /* Captured text is not a cursor. */
            }
          }
          if (next === null) throw new Error('CONTROLLED_ANNOTATION_CURSOR_MISSING')
        }
        const read = calls <= 3,
          numbers = [
            ...new Set(
              members
                .filter((member) => [noteBody, noteBody.slice(0, 21), noteBody.slice(21), sourceBody].includes(member.text))
                .map((member) => member.n)
            )
          ].sort((a, b) => a - b),
          toolName = calls <= 2 ? 'note_read' : 'source_read',
          input =
            calls <= 2
              ? { noteId, annotationId: noteAnnotation, charOffset: calls === 2 ? next : 0, charLimit: calls === 1 ? 22 : 12000 }
              : { sourceId, annotationId: sourceAnnotation }
        writeOpenAiCompletion(
          response,
          {
            id: 'annotation-protocol',
            object: 'chat.completion',
            created: 1,
            model: 'deepseek-flash',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: read ? null : '已读取用户批注。' + numbers.map((n) => `[${n}]`).join('') + '伪编号不得作为来源。[999]',
                  ...(read
                    ? {
                        tool_calls: [
                          {
                            id: `annotation-read-${calls}`,
                            type: 'function' as const,
                            function: { name: toolName, arguments: JSON.stringify(input) }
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
      })().catch(() => {
        if (!response.headersSent) response.writeHead(500)
        response.end('CONTROLLED_ANNOTATION_PROTOCOL_FAILED')
      })
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow(),
    passed = false
  const rendererErrors: string[] = [],
    inspect = (messageId: string) => inspectChatTraceInPage({ app, page, helper, directory, messageId })
  try {
    page.on('pageerror', (error) => rendererErrors.push(error.message))
    await page.waitForSelector('nav')
    if (indexedSource) {
      await app.evaluate(
        (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).prepareSemanticEmbeddingResources(),
        helper
      )
      await page.evaluate(async () => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({
          ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
        })
        await window.jiwei.embedding.installLocal()
      })
    }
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
          name: 'Controlled annotation protocol',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-annotation-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    noteId = (await page.evaluate(() => window.jiwei.notes.create({ title: 'Captured annotation note' }))).id
    sourceId = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0].id
    await expect.poll(() => page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), sourceId)).toBeGreaterThan(0)
    if (indexedSource)
      await expect
        .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120000 })
        .toBe('ready')
    const noteState = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], noteId)
    noteAnnotation = (
      await page.evaluate(
        ({ id, body }) =>
          window.jiwei.annotations.create({
            targetType: 'note',
            targetId: id,
            selector: { quote: 'SAVED_QUOTE_IS_NOT_ORIGINAL' },
            motivation: 'commenting',
            body
          }),
        { id: noteId, body: noteBody }
      )
    ).id
    sourceAnnotation = (
      await page.evaluate(
        ({ id, body }) =>
          window.jiwei.annotations.create({
            targetType: 'source',
            targetId: id,
            selector: { quote: 'SAVED_QUOTE_IS_NOT_ORIGINAL' },
            motivation: 'questioning',
            body
          }),
        { id: sourceId, body: sourceBody }
      )
    ).id
    updateComments = () =>
      page.evaluate(
        async (ids) => {
          for (const id of ids) await window.jiwei.annotations.update(id, { body: 'UPDATED_COMMENT_B_MUST_NOT_REPLACE_CAPTURED' })
        },
        [noteAnnotation, sourceAnnotation]
      )
    const turn = await page.evaluate(
      ({ providerId, noteId, sourceId }) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: '请检查指定笔记和资料的用户批注，并继续读取批注末尾。',
          scope: { type: 'items', notes: [noteId], sources: [sourceId] },
          web: 'off'
        }),
      { providerId, noteId, sourceId }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)?.status)
      .toBe('done')
    const answer = (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)!,
      unique = new Map(requests.at(-1)!.map((member) => [member.n, member]))
    expect(calls).toBe(4)
    expect(allRequests).toBe(4)
    expect(next).toBe(21)
    for (const member of requests.flat()) expect(member.hash).toBe(sha(member.text))
    expect(requests.flat().some((member) => member.text.includes('UPDATED_COMMENT_B'))).toBe(false)
    expect(requests.flat().some((member) => member.text.includes('SAVED_QUOTE_IS_NOT_ORIGINAL'))).toBe(false)
    for (const [text, owner, parent, type] of [
      [noteBody.slice(0, 21), noteAnnotation, noteId, 'note'],
      [noteBody.slice(21), noteAnnotation, noteId, 'note'],
      [sourceBody, sourceAnnotation, sourceId, 'source']
    ] as const) {
      const member = [...unique.values()].find((member) => member.text === text)
      expect(member).toBeDefined()
      expect(answer.citations.find((citation) => citation.n === member!.n)).toMatchObject({
        parentType: type,
        parentId: parent,
        ownerId: owner,
        evidence: { bindingKind: 'transient_snapshot', unitKind: 'native_annotation', unitId: owner, nativeRefs: [] },
        binding: { state: 'sent', originalTextHash: sha(text), snapshotState: 'available' }
      })
    }
    const originalCitations = answer.citations.filter((citation) => citation.evidence?.unitKind !== 'native_annotation')
    if (indexedSource) {
      for (const citation of originalCitations)
        expect(citation).toMatchObject({
          parentType: 'source',
          parentId: sourceId,
          snippet: original,
          evidence: { bindingKind: 'durable_manifest', unitKind: 'semantic_unit' }
        })
    } else expect(originalCitations).toEqual([])
    expect(answer.citations.some((citation) => citation.n === 999)).toBe(false)
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${turn.conversation.id}"] [data-sidebar-row]`).click()
    const noteCitation = answer.citations.find((citation) => citation.parentType === 'note')!
    await page.getByRole('button', { name: `[${noteCitation.n}] ${noteCitation.title}`, exact: true }).click()
    const noteCard = page.locator(`[data-testid="health-evidence-citation"][data-citation-no="${noteCitation.n}"]`)
    await expect(noteCard).toContainText(noteBody)
    await expect(noteCard).toContainText('Captured annotation note')
    await expect(noteCard).toContainText('精确原件定位不可用')
    await noteCard.getByRole('button', { name: '查看当前来源', exact: true }).click()
    const parentNote = page.getByTestId('source-comparison')
    await expect(parentNote.getByRole('heading', { name: 'Captured annotation note', exact: true })).toBeVisible()
    await expect(parentNote).toContainText('只读')
    await expect(parentNote).not.toContainText(noteBody)
    await expect(parentNote).not.toContainText('UPDATED_COMMENT_B_MUST_NOT_REPLACE_CAPTURED')
    await expect(parentNote).not.toContainText('SAVED_QUOTE_IS_NOT_ORIGINAL')
    await expect(parentNote.locator('mark')).toHaveCount(0)
    await page.screenshot({ path: join(directory, 'annotation-parent-note.png') })
    await page.getByRole('button', { name: '返回回答证据', exact: true }).click()
    await expect(noteCard).toContainText(noteBody)
    await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    await expect(page.getByTestId('settings-dialog')).toHaveCount(0)
    await expect(page.locator(`[data-message-id="${turn.assistantMessageId}"]`)).toBeInViewport()
    const before = await inspect(turn.assistantMessageId)
    expect(before.changesAfter).toEqual(before.changesBefore)
    expect(before.retainedSourcePayloads).toBeGreaterThan(0)
    expect(before.citationLedger.state).toBe('available')
    expect(before.retainedCitations.map((citation) => citation.state)).toEqual(answer.citations.map(() => 'available'))
    for (const citation of before.retainedCitations) {
      const member = unique.get(citation.n)!
      expect(citation.snapshot).toMatchObject({
        originalText: member.text,
        sentText: member.text,
        contentHash: member.hash,
        sendCertification: 'formal_send_members'
      })
      expect(citation.snapshot).toMatchObject({
        nativeBinding: originalCitations.some((original) => original.n === citation.n) ? null : { kind: 'transient_snapshot' }
      })
    }
    expect(before.citationPins).toBe(indexedSource ? 1 : 0)
    expect(before.runId).not.toBeNull()
    expect(before.formalAttempts).toHaveLength(4)
    for (const [index, attempt] of before.formalAttempts.entries()) {
      const observed = new Map(requests[index].map((member) => [member.id, member])),
        refs = JSON.parse(attempt.orderedRefs) as { type: string; evidenceId: string; contentHash: string }[]
      expect(attempt).toMatchObject({ step: index, protocol: 'openai', sendStatus: 'accepted', httpStatus: 200, captureState: 'complete' })
      expect(refs).toHaveLength(observed.size)
      for (const ref of refs) {
        const member = observed.get(ref.evidenceId)!
        expect(ref).toEqual({ type: 'evidence', evidenceId: member.id, contentHash: member.hash })
      }
      expect(before.formalSendMembers.filter((member) => member.attemptId === attempt.id)).toEqual(
        [...observed.values()]
          .sort((a, b) => a.n - b.n)
          .map((member) => ({
            n: member.n,
            attemptId: attempt.id,
            step: index,
            sendState: 'accepted',
            contentHash: member.hash
          }))
      )
    }
    if (!indexedSource) expect(before.manifestId).toBeNull()
    if (indexedSource) {
      expect(before.ledgerBodies.map((body) => body.sentText)).toContain(original)
      expect(before.runId).not.toBeNull()
      expect(before.formalAttempts).toHaveLength(4)
      expect(before.retainedCitations.find((citation) => citation.snapshot?.selected?.unitId === sourceAnnotation)?.snapshot).toMatchObject(
        { nativeBinding: { provenance: 'captured_annotation_state' } }
      )
    }
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => rendererErrors.push(error.message))
    await page.waitForSelector('nav')
    expect((await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)!.citations).toEqual(answer.citations)
    expect((await page.evaluate((id) => window.jiwei.annotations.list('note', id), noteId))[0].body).toBe(
      'UPDATED_COMMENT_B_MUST_NOT_REPLACE_CAPTURED'
    )
    const restarted = await inspect(turn.assistantMessageId)
    expect(restarted.changesAfter).toEqual(restarted.changesBefore)
    expect(restarted.retainedCitations).toEqual(before.retainedCitations)
    expect(restarted.ledgerBodies).toEqual(before.ledgerBodies)
    expect(restarted.formalAttempts).toEqual(before.formalAttempts)
    expect(restarted.formalSendMembers).toEqual(before.formalSendMembers)
    expect(restarted.formalAnswerLinks).toEqual(before.formalAnswerLinks)
    await app.evaluate(({ session }, url) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
        callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
      )
    }, url)
    const intermediate = await page.evaluate(
      ({ providerId, conversationId }) =>
        window.jiwei.chat.send({
          conversationId,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: '这是权限尚未变化时的独立问题。',
          scope: { type: 'none' },
          web: 'off'
        }),
      { providerId, conversationId: turn.conversation.id }
    )
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
            (message) => message.id === intermediate.assistantMessageId
          )?.status
      )
      .toBe('done')
    expect(calls).toBe(5)
    expect(assistantHistory[4].join('\n')).toContain('已读取用户批注。')
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteId)
    const afterNoteRevocation = await page.evaluate(
      ({ providerId, conversationId }) =>
        window.jiwei.chat.send({
          conversationId,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: '这是一个独立的新问题：2加2等于几？',
          scope: { type: 'none' },
          web: 'off'
        }),
      { providerId, conversationId: turn.conversation.id }
    )
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
            (message) => message.id === afterNoteRevocation.assistantMessageId
          )?.status
      )
      .toBe('done')
    expect(calls).toBe(6)
    expect(assistantHistory[5].join('\n')).not.toContain('已读取用户批注。')
    expect(
      (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
        (message) => message.id === turn.assistantMessageId
      )?.content
    ).toBe(answer.content)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
    const revoked = await inspect(turn.assistantMessageId)
    expect(revoked.changesAfter).toEqual(revoked.changesBefore)
    expect(revoked.retainedSourcePayloads).toBe(0)
    expect(revoked.citationPins).toBe(0)
    expect(revoked.retainedCitations).toEqual(answer.citations.map((citation) => ({ n: citation.n, state: 'restricted', snapshot: null })))
    expect(sha(readFileSync(file))).toBe(sha(original))
    expect(sha(Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], noteId)))).toBe(
      sha(Uint8Array.from(noteState))
    )
    expect(rendererErrors).toEqual([])
    expect(allRequests).toBe(6)
    writeFileSync(
      join(directory, 'annotation-ledger-evidence.json'),
      JSON.stringify(
        {
          kind: 'controlled-protocol-engineering',
          indexedSource,
          qualityAccepted: false,
          humanAccepted: false,
          noteId,
          sourceId,
          noteAnnotation,
          sourceAnnotation,
          calls,
          allRequests,
          next,
          requests,
          assistantHistory,
          citations: answer.citations,
          before,
          restarted,
          revoked,
          rendererErrors,
          originalHash: sha(original),
          nativeStateHash: sha(Uint8Array.from(noteState)),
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
      join(directory, 'annotation-ledger-execution.json'),
      JSON.stringify({ passed, qualityAccepted: false, humanAccepted: false }) + '\n',
      { flag: 'wx' }
    )
  }
})
