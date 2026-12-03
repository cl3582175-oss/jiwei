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
import type { ChatSend } from '../src/shared/schemas'
import type { inspectDerivedDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized existing local model')
test('actual existing-note row and chart tools preserve proposal lineage through UI application, restart and source revocation', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-note-proposals-')),
    helper = join(directory, 'proposal-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'PROPOSAL_ORIGINAL_SOURCE_SENTINEL. The actual retention period is 13 days.',
    markers = { rows: 'ACTUAL_ROW_PROPOSAL_SENTINEL', chart: 'ACTUAL_CHART_PROPOSAL_SENTINEL' },
    requests: { mode: string; body: unknown }[] = [],
    noteIds: string[] = [],
    messageIds: string[] = [],
    buildObservations: unknown[] = [],
    errors: string[] = []
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical} from './e2e/fixtures/ragSemanticEvidence'; export {captureCompiledWorkerBuild} from './src/main/lib/workerBuild'",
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
  let mode: 'rows' | 'chart' | 'reuse' = 'rows',
    destination = '',
    firstInTurn = true
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean },
        call =
          mode !== 'reuse' && firstInTurn
            ? {
                name: mode === 'rows' ? 'note_add_rows' : 'note_add_chart',
                input:
                  mode === 'rows'
                    ? { noteId: destination, title: 'Actual source-derived row', rows: [{ cue: 'Retention', body: markers.rows }] }
                    : {
                        noteId: destination,
                        title: 'Actual source-derived chart',
                        cue: 'Retention chart',
                        chart: { type: 'bar', categories: [markers.chart], series: [{ name: 'days', data: [13] }] }
                      }
              }
            : null
      firstInTurn = false
      requests.push({ mode, body })
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-note-proposal',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : 'PROPOSAL_UNCITED_REPLY_SENTINEL',
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: 'proposal-call-' + requests.length,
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
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    observeBuild = () =>
      app.evaluate(({ app }, helper) => {
        const require = process.getBuiltinModule('module').createRequire(helper),
          probe = require(helper),
          fs = require('node:fs') as typeof import('node:fs'),
          path = require('node:path') as typeof import('node:path'),
          entry = path.join(app.getAppPath(), 'out', 'main', 'worker.js'),
          root = path.dirname(entry),
          stamps = () => {
            const values: { path: string; identity: string }[] = [],
              pending = [root]
            while (pending.length) {
              const current = pending.pop()!,
                stat = fs.lstatSync(current, { bigint: true })
              values.push({
                path: path.relative(root, current),
                identity: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
              })
              if (stat.isDirectory())
                for (const item of fs.readdirSync(current, { withFileTypes: true })) {
                  if (item.isDirectory() || item.name.endsWith('.js')) pending.push(path.join(current, item.name))
                }
            }
            return values.sort((a, b) => a.path.localeCompare(b.path))
          },
          state = globalThis as typeof globalThis & {
            proposalBuildProbe?: { receipt: { hash: string; files: unknown; assertCurrent(): void }; initial: ReturnType<typeof stamps> }
          }
        if (!state.proposalBuildProbe) state.proposalBuildProbe = { receipt: probe.captureCompiledWorkerBuild(entry), initial: stamps() }
        const saved = state.proposalBuildProbe
        let reasonCode: string | null = null
        try {
          saved.receipt.assertCurrent()
        } catch (error) {
          reasonCode = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'BUILD_CHECK_FAILED'
        }
        return {
          runtime: process.versions.electron,
          hash: saved.receipt.hash,
          freshHash: probe.captureCompiledWorkerBuild(entry).hash,
          reasonCode,
          initial: saved.initial,
          current: stamps(),
          files: saved.receipt.files
        }
      }, helper),
    inspect = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, noteIds, messageIds]),
    route = () =>
      app.evaluate(({ session }, url) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
        )
      }, url),
    send = async (input: ChatSend) => {
      firstInTurn = true
      const turn = await page.evaluate((input) => window.jiwei.chat.send(input), input)
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (message) => message.id === turn.assistantMessageId
            )?.status
        )
        .toBe('done')
      messageIds.push(turn.assistantMessageId)
      return turn
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    buildObservations.push(await observeBuild())
    await owner('prepareSemanticEmbeddingResources', [])
    const providerId = await page.evaluate(async () => {
        await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({
          ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
        })
        await window.jiwei.embedding.installLocal()
        return (
          await window.jiwei.providers.save({
            kind: 'deepseek',
            name: 'Controlled proposal lineage',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'controlled-proposal-key',
            models: ['deepseek-flash']
          })
        ).id
      }),
      source = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0],
      base = { conversationId: null, providerId, model: 'deepseek-flash', effort: 'off' as const, web: 'off' as const }
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 120000 })
      .toBe('ready')
    await route()
    for (const kind of ['rows', 'chart'] as const) {
      mode = kind
      const title = 'Actual existing note ' + kind
      await navTo(page, /^笔记/)
      await page.keyboard.press('ControlOrMeta+n')
      await page.getByPlaceholder('笔记标题').fill(title)
      await page.keyboard.press('Enter')
      await page.keyboard.type('EXISTING_LOCAL_BODY_' + kind)
      await expect.poll(async () => (await page.evaluate((search) => window.jiwei.notes.list({ search }), title)).length).toBe(1)
      const note = (await page.evaluate((search) => window.jiwei.notes.list({ search }), title))[0]
      destination = note.id
      noteIds.push(note.id)
      await expect(page.locator('.tiptap')).toContainText('EXISTING_LOCAL_BODY_' + kind)
      const start = requests.length
      await send({
        ...base,
        text: `读取当前资料并把要点写入指定笔记的提案，目标 noteId：${note.id}。`,
        scope: { type: 'items', notes: [], sources: [source.id] },
        context: { sourceId: source.id, targets: [] }
      })
      expect(requests.length - start).toBe(2)
      expect(JSON.stringify(requests[start].body)).toContain(original)
      const continuation = requests[start + 1].body as { messages: { role: string; content: unknown }[] }
      expect(
        continuation.messages.some((message) => message.role === 'tool' && JSON.stringify(message.content).includes('已提交提案'))
      ).toBe(true)
      await page.getByRole('button', { name: '全部接受', exact: true }).click()
      await expect
        .poll(async () => {
          const saved = (await inspect()).notes.find((entry) => entry.id === note.id)!
          return (
            JSON.stringify([saved.document, saved.embeds]).includes(markers[kind]) &&
            saved.proposals.every((proposal) => (proposal as { status: string }).status === 'resolved')
          )
        })
        .toBe(true)
      const saved = (await inspect()).notes.find((entry) => entry.id === note.id)!,
        graph = saved.graphs[0],
        sourceDependency = graph.dependencies.find(
          (dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === source.id
        )!
      expect(graph.completeness).toBe('complete')
      expect(saved.usable).toBe(true)
      expect(sourceDependency).toBeDefined()
      if (sourceDependency.parent.type !== 'snapshot') throw new Error('EXPECTED_REAL_SOURCE_DEPENDENCY')
      const vaultId = sourceDependency.parent.rootRef.vaultId
      buildObservations.push(await observeBuild())
      await expect
        .poll(
          async () =>
            (
              await owner<{ readyProjectionIds: string[] } | null>('inspectSemanticPhysical', [
                join(directory, 'data', 'jiwei.db'),
                { vaultId, entityType: 'note', entityId: note.id }
              ])
            )?.readyProjectionIds.length ?? 0,
          { timeout: 120000 }
        )
        .toBeGreaterThan(0)
      await page.screenshot({ path: join(directory, kind + '-accepted.png') })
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
    expect(restarted.messages).toEqual(before.messages)
    mode = 'reuse'
    const block = restarted.notes[0].paragraphs.find((paragraph) => paragraph.text.includes(markers.rows))!,
      reuse = await send({
        ...base,
        text: '请读取当前笔记里的总结。',
        scope: { type: 'items', notes: [noteIds[0]], sources: [] },
        context: { targets: [{ kind: 'block', parentType: 'note', parentId: noteIds[0], ownerId: block.id }] }
      })
    expect(JSON.stringify(requests.at(-1)!.body)).toContain(markers.rows)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), source.id)
    const revoked = await inspect()
    expect(revoked.notes.every((note) => !note.usable)).toBe(true)
    await send({ ...base, conversationId: reuse.conversation.id, text: '新问题：2加2等于几？', scope: { type: 'none' } })
    for (const sentinel of [original, ...Object.values(markers), 'PROPOSAL_UNCITED_REPLY_SENTINEL'])
      expect(JSON.stringify(requests.at(-1)!.body)).not.toContain(sentinel)
    const after = await inspect()
    expect(after.messages.at(-1)!.omissions?.omittedMessages).toBeGreaterThan(0)
    expect(after.notes.map((note) => note.stateHash)).toEqual(before.notes.map((note) => note.stateHash))
    expect(after.notes.map((note) => [note.document, note.embeds])).toEqual(before.notes.map((note) => [note.document, note.embeds]))
    expect(after.messages.slice(0, 3).map((message) => message.content)).toEqual(Array(3).fill('PROPOSAL_UNCITED_REPLY_SENTINEL'))
    for (const inspection of [before, restarted, revoked, after]) {
      expect(inspection.readonly).toBe(true)
      expect(inspection.changesAfter).toEqual(inspection.changesBefore)
    }
    expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(createHash('sha256').update(original).digest('hex'))
    expect(requests).toHaveLength(6)
    expect(errors).toEqual([])
    await navTo(page, /^笔记/)
    await page.getByPlaceholder('搜索笔记').fill('Actual existing note rows')
    await page
      .getByRole('button', { name: /Actual existing note rows/ })
      .first()
      .click()
    await expect(page.locator('.tiptap')).toContainText(markers.rows)
    await page.screenshot({ path: join(directory, 'revoked-local-note.png') })
    writeFileSync(join(directory, 'proposal-evidence.json'), JSON.stringify({ before, restarted, revoked, after }, null, 2))
    passed = true
  } finally {
    try {
      buildObservations.push(await observeBuild())
    } catch {
      buildObservations.push({ reasonCode: 'BUILD_OBSERVATION_UNAVAILABLE' })
    }
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'proposal-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'proposal-build-observations.json'), JSON.stringify(buildObservations, null, 2))
    writeFileSync(
      join(directory, 'proposal-execution.json'),
      JSON.stringify({ passed, requests: requests.length, rendererErrors: errors, noteIds, messageIds }, null, 2)
    )
  }
})
