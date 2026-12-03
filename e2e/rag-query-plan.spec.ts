import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { attachmentModel, textOf } from './fixtures/attachment-model'
import { askInApp } from './fixtures/ragChat'

// Real ordinary import/index/read owners and real SDK HTTP serialization. The
// loopback response only drives tool calls; this is not a model-quality score.
test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Explicit installed local model test')
test.describe.configure({ mode: 'serial', timeout: 240_000 })
let app: ElectronApplication,
  page: Page,
  providerId = ''
let model: Awaited<ReturnType<typeof attachmentModel>>
const directory = mkdtempSync(join(tmpdir(), 'rag-query-plan-'))
const ids: string[] = []
const keep = 'KEPT-ORIGINAL-EVIDENCE 的验收条件是 16 小时稳定运行。'
const excluded = 'EXCLUDED-ORIGINAL-SECRET 的旧验收条件是 99 小时。'
const longQuestion = '🧭' + '背景说明'.repeat(700) + '；排除《旧方案》；请查《甲方案》的验收条件。'

test.beforeAll(async () => {
  model = await attachmentModel()
  app = await launchRagApp(directory)
  page = await app.firstWindow()
  await page.waitForSelector('nav')
  providerId = await page.evaluate(async (baseUrl) => {
    const provider = await window.jiwei.providers.save({
      kind: 'openai',
      name: 'Query-plan loopback',
      baseUrl,
      apiKey: 'controlled-test-key',
      models: ['query-controlled'],
      modelCaps: { 'query-controlled': { vision: false, tools: true, tier: 'strong' } }
    })
    const settings = await window.jiwei.settings.get()
    await window.jiwei.settings.set({
      ai: { ...settings.ai, localCompute: 'cpu', chat: { providerId: provider.id, model: 'query-controlled' }, effort: 'off' },
      retrieval: { mode: 'off', autoUpgrade: false }
    })
    return provider.id
  }, model.url)
  await page.evaluate(() => window.jiwei.embedding.installLocal())
  for (const [name, text] of [
    ['甲方案.txt', keep],
    ['旧方案.txt', excluded]
  ]) {
    const path = join(directory, name)
    writeFileSync(path, text)
    const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)
    expect(imported.imported).toHaveLength(1)
    const id = imported.imported[0].id
    ids.push(id)
    await expect
      .poll(
        async () => {
          const jobs = (await page.evaluate(() => window.jiwei.jobs.list())).filter(
            (job) => job.kind === 'ingest.project' && job.key?.endsWith(id)
          )
          return jobs.length > 0 && jobs.every((job) => job.status === 'done')
        },
        { timeout: 120_000, intervals: [500] }
      )
      .toBe(true)
  }
})
test.afterAll(async () => {
  await app?.close()
  await new Promise<void>((resolve) => model?.server.close(() => resolve()))
})

test('public query composition and actual retrieval preserve a long tail exclusion', async () => {
  expect(await page.evaluate((text) => window.jiwei.knowledge.queryFor(text, null), longQuestion)).toBe(longQuestion)
  expect(await page.evaluate(() => window.jiwei.knowledge.queryFor('北京天气？', '合成设备的验收条件是什么？'))).toBe('北京天气？')
  const hits = await page.evaluate(
    ({ query, ids }) => window.jiwei.knowledge.search(query, { type: 'items', notes: [], sources: ids }, 8),
    { query: longQuestion, ids }
  )
  expect(hits.map((hit) => hit.text).join('\n')).toContain(keep)
  expect(hits.some((hit) => hit.parentId === ids[1])).toBe(false)
})

test('a followup retrieves its tail fact ahead of repeated source-title and history matches', async () => {
  const answer = '纸样打包用的蓝夹归装订台保管，夹背沾着石墨，混放会弄脏白色封套。',
    path = join(directory, '纸样工坊.txt')
  writeFileSync(
    path,
    [...Array.from({ length: 60 }, (_, i) => `纸样打包工序从清点花纹纸开始。纸样打包工序的值班人负责贴封条。${i}`), answer].join('\n\n')
  )
  const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)
  expect(imported.imported).toHaveLength(1)
  const id = imported.imported[0].id
  await expect
    .poll(
      async () => {
        const jobs = (await page.evaluate(() => window.jiwei.jobs.list())).filter(
          (job) => job.kind === 'ingest.project' && job.key?.endsWith(id)
        )
        return jobs.length > 0 && jobs.every((job) => job.status === 'done')
      },
      { timeout: 120_000, intervals: [500] }
    )
    .toBe(true)
  const hits = await page.evaluate(async (sourceId) => {
    const query = await window.jiwei.knowledge.queryFor('那纸样打包用的蓝夹为什么收在装订台？', '《纸样工坊》的纸样打包工序包括哪些步骤？')
    return window.jiwei.knowledge.search(query, { type: 'items', notes: [], sources: [sourceId] }, 8)
  }, id)
  expect(hits.map((hit) => hit.text).join('\n')).toContain(answer)
})

test('actual chat and consecutive tool reads retain original exclusions, then an independent turn resets them', async () => {
  const ask = (text: string, conversationId?: string) =>
    askInApp(page, { providerId, model: 'query-controlled', text, scope: { type: 'items', notes: [], sources: ids }, conversationId })
  const firstRequest = model.requests.length
  model.setAnswer('已按本次允许资料回答。')
  const first = await ask(longQuestion)
  expect(first.message.status, first.message.error ?? '').toBe('done')
  const initial = JSON.stringify(model.requests.slice(firstRequest))
  expect(initial).toContain(keep)
  expect(initial.includes('EXCLUDED-ORIGINAL-SECRET')).toBe(false)
  expect(initial).toContain(longQuestion)
  await app.close()
  app = await launchRagApp(directory)
  page = await app.firstWindow()
  await page.waitForSelector('nav')
  model.tool('source_read', { sourceId: ids[1] })
  const second = await ask('那请继续读取其原文。', first.conversationId)
  expect(second.message.status, second.message.error ?? '').toBe('done')
  expect(
    second.message.steps.some((step) => step.tool === 'source_read' && step.status === 'error' && step.detail === 'TOOL_EXECUTION_FAILED')
  ).toBe(true)
  model.tool('knowledge_search', { query: '旧验收条件', sourceIds: [ids[1]] })
  const third = await ask('那响应条件呢？', first.conversationId)
  expect(third.message.status, third.message.error ?? '').toBe('done')
  expect(
    third.message.steps.some(
      (step) => step.tool === 'knowledge_search' && step.status === 'error' && step.detail === 'TOOL_EXECUTION_FAILED'
    )
  ).toBe(true)
  expect(JSON.stringify(model.requests.slice(firstRequest)).includes('EXCLUDED-ORIGINAL-SECRET')).toBe(false)
  const resetRequest = model.requests.length
  model.tool('source_read', { sourceId: ids[1] })
  const independent = await ask('新问题：请读取《旧方案》的验收条件。', first.conversationId)
  expect(independent.message.status, independent.message.error ?? '').toBe('done')
  expect(independent.message.steps.some((step) => step.tool === 'source_read' && step.status === 'done')).toBe(true)
  expect(
    model.requests
      .slice(resetRequest)
      .flatMap((request) => request.messages.map((m) => textOf(m.content)))
      .join('\n')
  ).toContain('EXCLUDED-ORIGINAL-SECRET')
})

test('actual guarded knowledge_search returns numbered permitted evidence to the next model round', async () => {
  const firstRequest = model.requests.length
  model.tool('knowledge_search', { query: '验收条件', sourceIds: [ids[0]] })
  const answer = await askInApp(page, {
    providerId,
    model: 'query-controlled',
    text: '只查《甲方案》的验收条件，并继续检索原文。',
    scope: { type: 'items', notes: [], sources: ids }
  })
  expect(answer.message.status, answer.message.error ?? '').toBe('done')
  expect(answer.message.steps.some((step) => step.tool === 'knowledge_search' && step.status === 'done')).toBe(true)
  const toolResults = model.requests.slice(firstRequest).flatMap((request) => request.messages.filter((message) => message.role === 'tool'))
  const text = JSON.stringify(toolResults)
  expect(text).toContain(keep)
  expect(text).toContain('selectedEvidence')
  expect(text).not.toContain('EXCLUDED-ORIGINAL-SECRET')
  expect(text).not.toContain('tool-execution-deadline')
})
