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
import type {
  inspectDerivedDependencies,
  inspectFeynmanDependencies,
  inspectConceptDependencies
} from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized existing local model')
test('actual Feynman reference, structured diagnosis, concept and UI-applied cues retain their source permissions through restart and revocation', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(240000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-feynman-lineage-')),
    helper = join(directory, 'feynman-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'FEYNMAN_ORIGINAL_SOURCE_SENTINEL。条件概率是给定一个事件发生后另一个事件发生的概率。',
    cueAnswer = 'FEYNMAN_ACTUAL_CUE_SENTINEL',
    reportGap = 'FEYNMAN_ACTUAL_REPORT_GAP_SENTINEL',
    reply = 'FEYNMAN_UNCITED_REPLY_SENTINEL',
    requests: unknown[] = [],
    errors: string[] = [],
    noteIds: string[] = [],
    messageIds: string[] = []
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectDerivedDependencies,inspectFeynmanDependencies,inspectConceptDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical} from './e2e/fixtures/ragSemanticEvidence'",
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
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; tools?: { function?: { name: string } }[] },
        diagnosis = !!body.tools?.some((tool) => tool.function?.name === 'submit')
      requests.push(body)
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-feynman-lineage',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: diagnosis ? null : reply,
                ...(diagnosis
                  ? {
                      tool_calls: [
                        {
                          id: 'actual-feynman-diagnosis',
                          type: 'function' as const,
                          function: {
                            name: 'submit',
                            arguments: JSON.stringify({
                              verdict: 'FEYNMAN_ACTUAL_REPORT_SENTINEL',
                              level: 'weak',
                              clear: [],
                              gaps: [{ point: reportGap, hint: 'Review the definition.' }],
                              misconceptions: [],
                              cues: [{ question: 'How is conditional probability defined?', answer: cueAnswer }]
                            })
                          }
                        }
                      ]
                    }
                  : {})
              },
              finish_reason: diagnosis ? 'tool_calls' : 'stop'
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
    inspect = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, noteIds, messageIds]),
    route = () =>
      app.evaluate(({ session }, url) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
        )
      }, url),
    send = async (input: ChatSend) => {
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
    await owner('prepareSemanticEmbeddingResources', [])
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
    })
    const source = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0]
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 120000 })
      .toBe('ready')
    await route()
    const providerId = await page.evaluate(
        async () =>
          (
            await window.jiwei.providers.save({
              kind: 'deepseek',
              name: 'Controlled Feynman lineage',
              baseUrl: 'https://api.deepseek.com/v1',
              apiKey: 'controlled-feynman-key',
              models: ['deepseek-flash']
            })
          ).id
      ),
      base = { conversationId: null, providerId, model: 'deepseek-flash', effort: 'off' as const, web: 'off' as const },
      practice = await send({
        ...base,
        text: '我来解释条件概率。',
        scope: { type: 'items', notes: [], sources: [source.id] },
        feynman: { concept: '条件概率' }
      })
    expect(JSON.stringify(requests[0])).toContain(original)
    await page.evaluate(() => window.jiwei.memory.setSettings({ autoLearn: true, learnSkills: false }))
    const report = await page.evaluate((id) => window.jiwei.feynman.finish(id), practice.conversation.id)
    await page.evaluate(() => window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false }))
    expect(report.gaps[0].point).toBe(reportGap)
    expect(JSON.stringify(requests[1])).toContain(original)
    const reportEvidence = await owner<ReturnType<typeof inspectFeynmanDependencies>>('inspectFeynmanDependencies', [
      directory,
      practice.conversation.id
    ])
    expect(reportEvidence.hashMatches).toBe(true)
    expect(reportEvidence.graph.artifactRef).toBe(reportEvidence.reportId)
    expect(reportEvidence.graph.completeness).toBe('complete')
    const sourceParent = reportEvidence.graph.dependencies.find(
      (dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === source.id
    )?.parent
    expect(sourceParent?.type).toBe('snapshot')
    if (sourceParent?.type !== 'snapshot') throw new Error('CONTROLLED_FEYNMAN_SOURCE_DEPENDENCY_MISSING')
    const concepts = await page.evaluate(() => window.jiwei.memory.concepts()),
      concept = concepts.find((item) => item.name === '条件概率')!
    expect(concept.note).toBe(reportGap)
    const conceptEvidence = await owner<ReturnType<typeof inspectConceptDependencies>>('inspectConceptDependencies', [
      directory,
      concept.id
    ])
    expect(conceptEvidence.events).toHaveLength(1)
    expect(conceptEvidence.events[0].graph.completeness).toBe('complete')
    const saved = await page.evaluate((id) => window.jiwei.feynman.addCues(id, [0]), practice.conversation.id)
    expect(saved.created).toBe(true)
    noteIds.push(saved.noteId)
    const note = await page.evaluate((id) => window.jiwei.notes.get(id), saved.noteId)
    await navTo(page, /^笔记/)
    await page.getByText(note!.title, { exact: true }).first().click()
    await expect(page.locator('.cornell-row').first()).toContainText(cueAnswer)
    await expect.poll(async () => (await inspect()).notes[0]?.paragraphs.some((paragraph) => paragraph.text.includes(cueAnswer))).toBe(true)
    await expect
      .poll(
        async () =>
          (
            await owner<{ readyProjectionIds: string[] } | null>('inspectSemanticPhysical', [
              join(directory, 'data', 'jiwei.db'),
              { vaultId: sourceParent.rootRef.vaultId, entityType: 'note', entityId: saved.noteId }
            ])
          )?.readyProjectionIds.length ?? 0,
        { timeout: 120000 }
      )
      .toBeGreaterThan(0)
    const savedState = await inspect(),
      block = savedState.notes[0].paragraphs.find((paragraph) => paragraph.text.includes(cueAnswer))!
    expect(savedState.notes[0].usable).toBe(true)
    expect(
      savedState.notes[0].graphs[0].dependencies.some(
        (dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === source.id
      )
    ).toBe(true)
    const followup = await send({
      ...base,
      text: '请读取这份笔记。',
      scope: { type: 'items', notes: [saved.noteId], sources: [] },
      context: { targets: [{ kind: 'block', parentType: 'note', parentId: saved.noteId, ownerId: block.id }] }
    })
    expect(JSON.stringify(requests[2])).toContain(cueAnswer)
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
    expect(await owner('inspectFeynmanDependencies', [directory, practice.conversation.id])).toEqual(reportEvidence)
    await send({ ...base, conversationId: followup.conversation.id, text: '继续回答。', scope: { type: 'none' } })
    expect(JSON.stringify(requests[3])).toContain(reply)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), source.id)
    await send({ ...base, conversationId: followup.conversation.id, text: '新问题：2加2等于几？', scope: { type: 'none' } })
    for (const marker of [original, cueAnswer, reportGap, reply]) expect(JSON.stringify(requests[4])).not.toContain(marker)
    const after = await inspect()
    expect(after.notes[0].usable).toBe(false)
    expect(after.notes[0].stateHash).toBe(before.notes[0].stateHash)
    expect(after.notes[0].document).toEqual(before.notes[0].document)
    expect(after.messages.slice(0, 3).map((message) => message.content)).toEqual(Array(3).fill(reply))
    expect(after.messages.at(-1)?.omissions?.omittedMessages).toBeGreaterThan(0)
    expect(await page.evaluate(() => window.jiwei.memory.concepts())).toEqual(concepts)
    expect(await owner('inspectFeynmanDependencies', [directory, practice.conversation.id])).toEqual(reportEvidence)
    for (const proof of [reportEvidence, conceptEvidence, before, restarted, after]) {
      expect(proof.readonly).toBe(true)
      expect(proof.changesAfter).toEqual(proof.changesBefore)
    }
    await navTo(page, /^笔记/, { again: true })
    await page.getByText(note!.title, { exact: true }).first().click()
    await expect(page.locator('.cornell-row').first()).toContainText(cueAnswer)
    await page.screenshot({ path: join(directory, 'revoked-local-feynman-note.png') })
    expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(createHash('sha256').update(original).digest('hex'))
    expect(requests).toHaveLength(5)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'feynman-evidence.json'),
      JSON.stringify({ reportEvidence, conceptEvidence, before, restarted, after }, null, 2)
    )
    passed = true
  } finally {
    const jobs = await page.evaluate(() => window.jiwei.jobs.list()).catch(() => [])
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'feynman-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'feynman-execution.json'),
      JSON.stringify({ passed, requests: requests.length, rendererErrors: errors, messageIds, noteIds, jobs }, null, 2)
    )
  }
})
