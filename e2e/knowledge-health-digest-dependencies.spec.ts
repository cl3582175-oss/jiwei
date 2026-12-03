import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { inspectDerivedDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the explicitly authorized existing local model')
test('confirmed real digest maps and summary, mindmap and outline proposals retain their full source closure through UI acceptance, restart and revocation', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(240000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-digest-dependencies-')),
    helper = join(directory, 'digest-dependency-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'DIGEST_ORIGINAL_FIRST_SENTINEL ' + 'a'.repeat(6000) + '\n\nDIGEST_ORIGINAL_SECOND_SENTINEL ' + 'b'.repeat(6000),
    sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex'),
    markers = { summary: 'DIGEST_SUMMARY_SAVED_SENTINEL', mindmap: '导图产物标记', outline: 'DIGEST_OUTLINE_SAVED_SENTINEL' }
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical} from './e2e/fixtures/ragSemanticEvidence'",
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
  type Task = keyof typeof markers
  type Message = { role: string; content?: unknown }
  let sourceId = '',
    task: Task = 'summary',
    answering = false
  const requests: { task: Task; kind: string; body: unknown; inputHashes: string[] }[] = [],
    textOf = (value: unknown): string =>
      typeof value === 'string' ? value : Array.isArray(value) ? value.map((part) => part.text ?? '').join('') : ''
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; messages: Message[]; tools?: { function: { name: string } }[] },
        system = body.messages
          .filter((message) => message.role === 'system')
          .map((message) => textOf(message.content))
          .join('\n'),
        prompt = textOf(body.messages.filter((message) => message.role === 'user').at(-1)?.content),
        isMap = system.includes('每行写 - 要点 {片段ID}'),
        isReduce = system.includes('根据各部分要点'),
        starts = [...prompt.matchAll(/^\[([0-9a-f-]{36})(?: p\.\d+)?\] /gm)],
        slices = isMap
          ? starts.map((match, index) =>
              prompt.slice(match.index! + match[0].length, index + 1 < starts.length ? starts[index + 1].index! - 1 : prompt.length - 1)
            )
          : [],
        id = starts[0]?.[1] ?? /\{([0-9a-f-]{36})\}/.exec(prompt)?.[1] ?? '',
        call =
          isReduce && task !== 'summary'
            ? {
                name: 'submit',
                input:
                  task === 'mindmap'
                    ? { tree: { text: markers.mindmap, children: [{ text: '第一分支', segmentId: id }] } }
                    : { rows: [{ cue: '核心是什么？', body: markers.outline, segmentIds: [id] }] }
              }
            : !isMap && !isReduce && !answering
              ? { name: 'source_digest', input: { sourceId, task } }
              : null,
        content = isMap
          ? `# Selected map\n- MAP_DERIVED_SENTINEL {${id}}`
          : isReduce
            ? '# Summary\n\n' + markers.summary
            : answering
              ? 'DIGEST_REUSE_ANSWER_SENTINEL'
              : null
      requests.push({
        task,
        kind: isMap ? 'map' : isReduce ? 'reduce' : answering ? 'reuse' : 'handoff',
        body,
        inputHashes: slices.map(sha)
      })
      writeOpenAiCompletion(
        response,
        {
          id: 'digest-dependency-protocol',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : content,
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: 'digest-call-' + requests.length,
                          type: 'function' as const,
                          function: { name: call.name, arguments: JSON.stringify(call.input) }
                        }
                      ]
                    }
                  : {})
              },
              finish_reason: call ? 'tool_calls' : 'stop'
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
  const errors: string[] = [],
    noteIds: string[] = [],
    messageIds: string[] = [],
    owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, noteIds, messageIds]),
    route = () =>
      app.evaluate(({ session }, url) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
        )
      }, url)
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get(),
        provider = await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled digest dependencies',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-digest-key',
          models: ['deepseek-flash']
        })
      await window.jiwei.settings.set({
        ai: {
          ...settings.ai,
          chat: { providerId: provider.id, model: 'deepseek-flash' },
          effort: 'off',
          localCompute: 'cpu',
          embedding: { mode: 'local', providerId: null, model: null }
        }
      })
      await window.jiwei.embedding.installLocal()
      return provider.id
    })
    sourceId = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120000 })
      .toBe('ready')
    await route()
    await page.reload()
    await page.waitForSelector('nav')
    const inspections: Awaited<ReturnType<typeof inspect>>[] = []
    for (const current of ['summary', 'mindmap', 'outline'] as const) {
      task = current
      await navTo(page, /积微助手/)
      await page.getByRole('button', { name: '新对话', exact: true }).click()
      const existingJobs = new Set((await page.evaluate(() => window.jiwei.jobs.list())).map((job) => job.id))
      const existingNotes = new Set((await page.evaluate(() => window.jiwei.notes.list({}))).map((note) => note.id))
      await page.getByRole('textbox', { name: '问积微，或交代一件事……' }).fill(`请把整份资料后台整理为${current}并保存。`)
      await page.getByRole('button', { name: '发送', exact: true }).last().click()
      const approval = page.getByTestId('approval-card')
      await expect(approval).toContainText('预计费用')
      expect(
        (await page.evaluate(() => window.jiwei.jobs.list())).filter((job) => job.kind === 'source.digest' && !existingJobs.has(job.id))
      ).toHaveLength(0)
      await approval.getByRole('button', { name: '允许', exact: true }).click()
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.kind === 'source.digest' && !existingJobs.has(job.id))
              ?.status
        )
        .toBe('done')
      await page.getByRole('button', { name: '打开笔记', exact: true }).last().click()
      const note = (await page.evaluate(() => window.jiwei.notes.list({}))).find((note) => !existingNotes.has(note.id))!
      expect(note).toBeDefined()
      noteIds.push(note.id)
      await expect(page.getByRole('button', { name: '全部接受', exact: true })).toBeVisible()
      await page.getByRole('button', { name: '全部接受', exact: true }).click()
      await expect
        .poll(async () => {
          const result = await inspect(),
            saved = result.notes.find((entry) => entry.id === note.id)!
          return (
            JSON.stringify([saved.document, saved.embeds]).includes(markers[current]) &&
            saved.proposals.every((proposal) => (proposal as { status: string }).status === 'resolved')
          )
        })
        .toBe(true)
      const inspection = await inspect(),
        saved = inspection.notes.at(-1)!,
        graph = saved.graphs[0],
        inputHashes = requests
          .filter((request) => request.task === current && request.kind === 'map')
          .flatMap((request) => request.inputHashes)
      expect(inputHashes.length).toBeGreaterThanOrEqual(2)
      expect(saved.usable).toBe(true)
      expect(graph.completeness).toBe('complete')
      expect(
        graph.dependencies
          .flatMap((dependency) => (dependency.parent.type === 'snapshot' ? [dependency.parent.originalTextHash] : []))
          .sort()
      ).toEqual([...inputHashes].sort())
      expect(graph.dependencies.filter((dependency) => dependency.parent.type === 'artifact').length).toBeGreaterThanOrEqual(3)
      expect(requests.filter((request) => request.task === current && request.kind === 'reduce')).toHaveLength(1)
      inspections.push(inspection)
      await page.screenshot({ path: join(directory, current + '-accepted.png') })
      // Complete the accepted note's normal indexing before starting the next
      // independent digest. A queued digest must reject a changed selection.
      const root = graph.dependencies.find((dependency) => dependency.parent.type === 'snapshot')!.parent
      if (root.type !== 'snapshot') throw new Error('CONTROLLED_DIGEST_ROOT_MISSING')
      await expect
        .poll(
          async () => {
            const physical = await owner<{ readyProjectionIds: string[] } | null>('inspectSemanticPhysical', [
              join(directory, 'data', 'jiwei.db'),
              { vaultId: root.rootRef.vaultId, entityType: 'note', entityId: note.id }
            ])
            return (physical?.readyProjectionIds.length ?? 0) > 0
          },
          { timeout: 120000 }
        )
        .toBe(true)
    }
    const before = await inspect()
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const restarted = await inspect()
    expect(restarted.notes).toEqual(before.notes)
    answering = true
    const block = restarted.notes[0].paragraphs.find((paragraph) => paragraph.text.includes(markers.summary))!,
      read = await page.evaluate(
        ({ providerId, id, blockId }) =>
          window.jiwei.chat.send({
            conversationId: null,
            providerId,
            model: 'deepseek-flash',
            effort: 'off',
            text: '请读取当前总结笔记。',
            scope: { type: 'items', notes: [id], sources: [] },
            context: { targets: [{ kind: 'block', parentType: 'note', parentId: id, ownerId: blockId }] },
            web: 'off'
          }),
        { providerId, id: noteIds[0], blockId: block.id }
      )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), read.conversation.id)).at(-1)?.status)
      .toBe('done')
    expect(JSON.stringify(requests.at(-1)!.body)).toContain(markers.summary)
    messageIds.push(read.assistantMessageId)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
    const revoked = await inspect()
    expect(revoked.notes.every((note) => !note.usable)).toBe(true)
    expect(revoked.notes.map((note) => note.stateHash)).toEqual(before.notes.map((note) => note.stateHash))
    const fresh = await page.evaluate(
      ({ providerId, conversationId }) =>
        window.jiwei.chat.send({
          conversationId,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: '新问题：2加2等于几？',
          scope: { type: 'none' },
          web: 'off'
        }),
      { providerId, conversationId: read.conversation.id }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), fresh.conversation.id)).at(-1)?.status)
      .toBe('done')
    messageIds.push(fresh.assistantMessageId)
    for (const sentinel of [
      ...Object.values(markers),
      'MAP_DERIVED_SENTINEL',
      'DIGEST_REUSE_ANSWER_SENTINEL',
      'DIGEST_ORIGINAL_FIRST_SENTINEL',
      'DIGEST_ORIGINAL_SECOND_SENTINEL'
    ])
      expect(JSON.stringify(requests.at(-1)!.body)).not.toContain(sentinel)
    const after = await inspect()
    expect(after.messages.at(-1)!.omissions).toEqual({ omittedMessages: 1, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' })
    expect(after.notes.map((note) => note.stateHash)).toEqual(before.notes.map((note) => note.stateHash))
    for (const inspection of [...inspections, before, restarted, revoked, after]) {
      expect(inspection.readonly).toBe(true)
      expect(inspection.changesAfter).toEqual(inspection.changesBefore)
    }
    expect(sha(readFileSync(file))).toBe(sha(original))
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'digest-evidence.json'),
      JSON.stringify({ before, restarted, revoked, after, requests, originalHash: sha(original) }, null, 2)
    )
    passed = true
  } finally {
    const jobs = await page.evaluate(() => window.jiwei.jobs.list()).catch(() => [])
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'digest-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'digest-execution.json'),
      JSON.stringify({ passed, requests: requests.length, rendererErrors: errors, noteIds, jobs }, null, 2)
    )
  }
})
