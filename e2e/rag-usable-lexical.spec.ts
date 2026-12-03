import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test, expect } from './fixtures/knowledgeHealthApp'
import { healthCornellState, pushStableHealthNote } from './fixtures/knowledgeHealthZeroProvider'
import { navTo } from './fixtures/nav'
import { EVIDENCE_PROVIDERS, evidenceToolResults, observeEvidenceRequest, writeEvidenceReply } from './fixtures/ragTransport'

test.setTimeout(150_000)

test('a fresh profile can search imported files and notes without a vector model', async ({ health }) => {
  const page = health.page
  const textFile = join(health.directory, 'inputs', '考试安排.txt')
  writeFileSync(textFile, '期末考试安排：高等数学在第十六周周三上午举行，地点是教学楼 A302。\n\n线性代数在第十七周周一。')
  const files = [
    { path: textFile, term: 'A302' },
    { path: health.files.csv, term: '第二行' },
    { path: health.files.markdown, term: '间隔复习' },
    { path: health.files.pdf, term: 'Spaced repetition' },
    { path: health.formats.files['中文表格.docx'], term: 'XJ-TAIL-250' },
    { path: health.formats.files['boundary.xlsx'], term: 'XJ-TAIL-250' },
    { path: health.formats.files['long.py'], term: 'XJ-TAIL-250' }
  ]
  const started = performance.now()
  const { imported } = await page.evaluate(
    (paths) => window.jiwei.sources.importPaths(paths),
    files.map(({ path }) => path)
  )
  expect(imported).toHaveLength(files.length)
  const note = await page.evaluate(() => window.jiwei.notes.create({ title: '学习计划' })),
    body = '每天复习电磁感应：法拉第定律描述感应电动势与磁通量变化率的关系。'
  await pushStableHealthNote(page, note.id, healthCornellState('plan-block', body), { blockId: 'plan-block', text: body })

  await expect
    .poll(
      () =>
        page.evaluate(
          (ids) => Promise.all(ids.map((id) => window.jiwei.sources.indexStatus(id))),
          imported.map(({ id }) => id)
        ),
      { timeout: 60_000 }
    )
    .toEqual(files.map(() => expect.objectContaining({ serving: 'ready', semantic: false, embedded: 0 })))

  for (const [index, { term }] of files.entries()) {
    const id = imported[index].id
    expect((await page.evaluate((id) => window.jiwei.sources.indexStatus(id), id)).indexable).toBeGreaterThan(0)
    const results = await page.evaluate(
      ({ id, term }) => window.jiwei.knowledge.search(term, { type: 'items', notes: [], sources: [id] }, 8),
      { id, term }
    )
    expect(results, imported[index].title).toContainEqual(expect.objectContaining({ parentId: id, text: expect.stringContaining(term) }))
  }
  const wordId = imported[files.findIndex(({ path }) => path.endsWith('.docx'))].id
  const word = await page.evaluate(
    (id) =>
      window.jiwei.knowledge.searchWithStatus(
        'Word 台账中设备 XJ-TAIL-250 的交付数量是多少？',
        { type: 'items', notes: [], sources: [id] },
        8
      ),
    wordId
  )
  expect(word.availability).toBe('ready')
  const quantity = word.hits.find((hit) => hit.parentId === wordId && hit.text.includes('XJ-TAIL-250') && hit.text.includes('13台'))
  expect(quantity?.evidence?.nativeRefs.filter((span) => span.location.kind === 'field').length).toBeGreaterThanOrEqual(2)
  const search = (q: string) => page.evaluate((query) => window.jiwei.knowledge.search(query, { type: 'all' }, 8, {}), q)
  expect((await search('高等数学考试')).map((h) => h.title)).toContain('考试安排')
  await expect.poll(async () => (await search('法拉第定律')).map((h) => h.title), { timeout: 60_000 }).toContain('学习计划')
  expect(performance.now() - started).toBeLessThanOrEqual(60_000)

  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const overview = page.getByTestId('health-overview')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill(imported[0].title)
  await overview.getByText('更多筛选', { exact: true }).click()
  await overview.getByLabel('状态', { exact: true }).selectOption('ready')
  const row = overview.getByTestId('health-source-list').getByRole('row').filter({ hasText: imported[0].title })
  await expect(row).toContainText('已就绪')
  await expect(overview).not.toContainText(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i)
  await expect(overview).not.toContainText('NOT_CHECKED')
  const searchBorder = await overview.getByLabel('搜索来源名称', { exact: true }).evaluate((field) => {
    const group = field.closest('[data-slot="input-group"]')!
    return getComputedStyle(group).borderTopColor
  })
  expect(searchBorder).not.toMatch(/transparent|rgba?\(0, 0, 0, 0\)/i)

  const center = page.getByTestId('knowledge-health-center')
  await center.getByRole('tab', { name: '解析与切片', exact: true }).click()
  await center.getByLabel('选择来源', { exact: true }).selectOption({ label: imported[0].title })
  for (const pane of ['source', 'structure', 'chunks']) await expect(center.getByTestId(`health-pane-${pane}`)).toBeVisible()
  await expect(center.getByTestId('health-strategy-comparison')).toHaveCount(0)
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  await expect(center.getByTestId('health-strategy-comparison')).toBeVisible()
  for (const pane of ['source', 'structure', 'chunks']) await expect(center.getByTestId(`health-pane-${pane}`)).toBeVisible()
  await center.getByRole('radio', { name: '简洁', exact: true }).click()
  await center.getByRole('tab', { name: '知识治理', exact: true }).click()
  await center.locator('#health-governance-source').selectOption({ label: imported[0].title })
  await expect(center.getByTestId('governance-history')).toBeVisible()
  await expect(center.getByTestId('governance-history')).toContainText('已记录导入时建立的索引。')
  await expect(center.getByTestId('governance-history')).not.toContainText(
    /SOURCE_INGEST|INGEST_MANIFEST_RECORDED|PUBLICATION_AUDIT_RECORDED/
  )
  await expect(center.getByTestId('duplicate-workspace-open')).toBeEnabled()
  await expect(center.getByTestId('governance-lineage')).toHaveCount(0)
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  await expect(center.getByTestId('governance-lineage')).toBeVisible()
  await expect(center.getByTestId('governance-history')).toBeVisible()
  await center.getByRole('radio', { name: '简洁', exact: true }).click()
  await center.getByRole('tab', { name: '质量评测', exact: true }).click()
  const workflow = center.getByRole('navigation', { name: '评测步骤', exact: true })
  await expect(workflow.getByRole('button', { name: '准备题集', exact: true })).toHaveAttribute('aria-current', 'step')
  await expect(center.getByTestId('gate-choose-index')).toBeHidden()
  await workflow.getByRole('button', { name: '运行评测', exact: true }).click()
  await expect(workflow.getByRole('button', { name: '运行评测', exact: true })).toHaveAttribute('aria-current', 'step')
  await expect(center.getByTestId('evaluation-dataset-step')).toBeHidden()
  await expect(center.getByTestId('gate-choose-index')).toBeEnabled()
  await workflow.getByRole('button', { name: '准备题集', exact: true }).click()
  await expect(center.getByTestId('evaluation-dataset-step')).toBeVisible()
})

test('finds a two-character Chinese word embedded in a paraphrased question', async ({ health }) => {
  const path = join(health.directory, 'inputs', '交接试行记录.txt')
  const storage = '试行记录的未退借阅器材曾放在棕色周转架。'
  writeFileSync(
    path,
    [
      '历史试行记录。试行安排已终止。蓝色标签可以作为原件出库凭证。',
      '试行记录的低温室停电演练由临时工接手，等候时限为三小时。',
      storage
    ].join('\n\n')
  )
  const page = health.page
  const { imported } = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)
  expect(imported).toHaveLength(1)
  const id = imported[0].id
  await expect
    .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id), id), { timeout: 45_000 })
    .toMatchObject({ serving: 'ready', semantic: false, embedded: 0 })
  const hits = await page.evaluate(() => window.jiwei.knowledge.search('历史试行安排曾把没归还的器材放在哪？', { type: 'all' }, 8))
  expect(hits).toContainEqual(expect.objectContaining({ text: storage, parentId: id, via: 'keyword' }))
})

test('a batch of unchanged originals publishes each source once and retains the earliest searchable terms', async ({ health }) => {
  const page = health.page
  const inputs = Array.from({ length: 12 }, (_, index) => {
    const term = `INTAKE-${index + 100}`
    const path = join(health.directory, 'inputs', `${term}.txt`)
    writeFileSync(path, `验收批次的追踪编号为 ${term}，该设备复检周期为两个月。`)
    return { path, term }
  })
  const { imported } = await page.evaluate(
    (paths) => window.jiwei.sources.importPaths(paths),
    inputs.map(({ path }) => path)
  )
  expect(imported).toHaveLength(inputs.length)
  const ids = imported.map(({ id }) => id)
  await expect
    .poll(() => page.evaluate((ids) => Promise.all(ids.map((id) => window.jiwei.sources.indexStatus(id).then((s) => s.serving))), ids), {
      timeout: 60_000
    })
    .toEqual(ids.map(() => 'ready'))

  const jobs = (await page.evaluate(() => window.jiwei.jobs.list())).filter((job) => job.kind === 'ingest.project')
  for (const id of ids) {
    expect(jobs.filter((job) => job.key === `ingest:source:${id}`)).toMatchObject([{ status: 'done', attempts: 1 }])
  }
  for (const index of [0, inputs.length - 1]) {
    const term = inputs[index].term
    const hits = await page.evaluate((term) => window.jiwei.knowledge.search(term, { type: 'all' }, 8), term)
    expect(hits).toContainEqual(expect.objectContaining({ parentId: ids[index], text: expect.stringContaining(term) }))
  }
})

test('mixed source readiness returns keyword matches with a partial search notice', async ({ health }) => {
  const page = health.page,
    readyFile = join(health.directory, 'inputs', 'ready-reference.txt'),
    unreadableFile = join(health.directory, 'inputs', 'unreadable-reference.pdf')
  writeFileSync(readyFile, 'The reference deadline is the end of August. Tracking number RAG-READY-047.')
  writeFileSync(unreadableFile, '%PDF-1.7\nThis file has no valid pages or cross-reference table.')
  const { imported } = await page.evaluate((paths) => window.jiwei.sources.importPaths(paths), [readyFile, unreadableFile])
  expect(imported).toHaveLength(2)
  const [ready, unreadable] = imported.map(({ id }) => id)
  await expect
    .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id).then((status) => status.serving), ready), { timeout: 60_000 })
    .toBe('ready')
  const result = await page.evaluate(
    (sources) => window.jiwei.knowledge.searchWithStatus('RAG-READY-047', { type: 'items', notes: [], sources }),
    [ready, unreadable]
  )
  expect(result).toMatchObject({
    availability: 'partial',
    hits: [expect.objectContaining({ parentId: ready, text: expect.stringContaining('RAG-READY-047') })],
    searchNotice: expect.stringContaining('部分资料')
  })
  expect(JSON.stringify(result)).not.toContain(unreadable)
  await expect(
    page.evaluate((id) => window.jiwei.knowledge.searchWithStatus('RAG-READY-047', { type: 'items', notes: [], sources: [id] }), unreadable)
  ).rejects.toThrow('RETRIEVAL_NOT_READY')

  const searchButton = page.getByTestId('nav-rail').getByRole('button', { name: /^搜索/ })
  const palette = page.locator('[data-ui-overlay="command"]')
  const search = async () => {
    await searchButton.click()
    await palette.getByRole('combobox').fill('RAG-READY-047')
    await palette.getByRole('option', { name: '在知识库中搜索“RAG-READY-047”' }).click()
    await expect(palette.getByRole('status')).toContainText('部分资料尚未就绪', { timeout: 10_000 })
  }
  await search()
  const hit = palette.getByRole('option', { name: /ready-reference.*RAG-READY-047/ })
  await expect(hit).toContainText('The reference deadline is the end of August.')
  await hit.click()
  await expect(palette).toBeHidden()
  const original = page.locator('.source-text').filter({ hasText: 'RAG-READY-047' })
  await expect(original).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(() => [...(CSS.highlights.get('jw-source-target') ?? [])].map((range) => (range as Range).toString()).join('\n'))
    )
    .toContain('RAG-READY-047')

  await search()
  await palette.getByRole('option', { name: '去处理资料' }).click()
  await expect(page.getByTestId('health-overview')).toBeVisible()
})

for (const scenario of [
  { name: 'chat retains a citation to an original found without a vector model', context: undefined, provider: EVIDENCE_PROVIDERS[0] },
  {
    name: 'chat fits an oversized retrieval within the context window and keeps its leading citation',
    context: 118_000,
    provider: EVIDENCE_PROVIDERS[0]
  },
  ...EVIDENCE_PROVIDERS.slice(1).map((provider) => ({
    name: `chat fits an oversized retrieval after the ${provider.kind} native count`,
    context: 118_000,
    provider
  })),
  ...EVIDENCE_PROVIDERS.map((provider) => ({
    name: `chat fits an oversized follow-up tool turn with ${provider.kind}`,
    context: 135_000,
    provider,
    followup: true
  }))
]) {
  test(scenario.name, async ({ health }) => {
    const followup = 'followup' in scenario
    const page = health.page
    const title = '关键词检索验收资料'
    const original = '间隔复习周期为十六天，编号 LEX-CITE-084。'
    const path = join(health.directory, 'inputs', `${title}.txt`)
    writeFileSync(path, original)
    expect(await page.evaluate(() => window.jiwei.embedding.status())).toMatchObject({ state: 'missing' })
    const query = '间隔复习周期是多少？请引用资料。'
    const extras =
      scenario.context === undefined
        ? []
        : [
            '临时课程开放线上登记，线下教室安排由每周签到情况决定。',
            '飞行器充电操作规程要求检查功率和散热并保留维修手册。',
            '图书馆开放时段以及馆际互借流程由值班工作人员记录。',
            '博物馆讲解志愿者的排班与参观团预约须提前分别确认。',
            '实验室对样品封存和仪器标定的工作标准以验收报告为准。',
            '河岸环境监测包括季节变化、降雨记录和水质采样计划。',
            '年度预算审批需要核对供应商签字、物料编号和附件版本。'
          ].map((detail, index) => {
            const extra = join(health.directory, 'inputs', `补充档案-${index + 1}.txt`)
            const marker = `CONTEXT-EXTRA-${index + 1}`
            writeFileSync(
              extra,
              `间隔复习周期的补充档案 ${marker}。
${detail.repeat(42)}`
            )
            return { path: extra, marker }
          })
    const paths = [path, ...extras.map((file) => file.path)]
    const toolStart = 'FOLLOWUP-TOOL-START'
    const toolTail = 'FOLLOWUP-TOOL-END'
    if (followup) {
      const toolPath = join(health.directory, 'inputs', '补读原始记录.txt')
      const text = '原始巡检记录包含楼层门牌、消防通道、配电箱回路、设备检修时刻及值班人员签收说明。'
      writeFileSync(
        toolPath,
        `${toolStart}
${text.repeat(135)}
${toolTail}`
      )
      paths.push(toolPath)
    }
    const { imported } = await page.evaluate((paths) => window.jiwei.sources.importPaths(paths), paths)
    const [source] = imported
    const toolSource = followup ? imported.at(-1) : undefined
    expect(imported).toHaveLength(paths.length)
    await expect
      .poll(
        () =>
          page.evaluate(
            (ids) => Promise.all(ids.map((id) => window.jiwei.sources.indexStatus(id))),
            imported.map(({ id }) => id)
          ),
        { timeout: 60_000 }
      )
      .toEqual(imported.map(() => expect.objectContaining({ serving: 'ready', embedded: 0 })))
    if (scenario.context !== undefined) {
      const ranked = await page.evaluate((query) => window.jiwei.knowledge.search(query, { type: 'all' }, 8), query)
      expect(ranked[0]?.parentId).toBe(source.id)
      expect(ranked.reduce((size, hit) => size + Buffer.byteLength(hit.text), 0)).toBeGreaterThan(20_000)
    }

    // Exercise the ordinary chat transport and original reader with a loopback protocol peer.
    const { protocol, kind, model, endpoint } = scenario.provider
    const evidenceRequests: {
      includesOriginal: boolean
      includesQuery: boolean
      extraCount: number
      limited: boolean
      toolResults: string[]
      members: ReturnType<typeof observeEvidenceRequest>['members']
    }[] = []
    const counts: { overLimit: boolean; contents: unknown; toolResults: string[] }[] = []
    let generatedContents: unknown
    let toolCitation: number | undefined
    let completionText = '间隔复习周期为十六天。[1]'
    const peer = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const requestText = Buffer.concat(chunks).toString('utf8')
      const body = JSON.parse(requestText) as Record<string, unknown>
      const url = request.url ?? '/'
      const extraCount = extras.filter(({ marker }) => requestText.includes(marker)).length
      if (url.includes(':countTokens') || url === '/v1/messages/count_tokens') {
        const native = protocol === 'google' ? (body.generateContentRequest as Record<string, unknown>) : body
        const toolResults = evidenceToolResults(protocol, native)
        const overLimit = extraCount > 4 && (!followup || toolResults.length > 0)
        counts.push({ overLimit, contents: native.contents ?? native.messages, toolResults })
        const tokens = overLimit ? scenario.context! + 1 : 12_000
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify(protocol === 'google' ? { totalTokens: tokens } : { input_tokens: tokens }))
        return
      }
      const streaming = body.stream === true || url.includes(':streamGenerateContent')
      const includesOriginal = requestText.includes(original)
      if (streaming) {
        const toolResults = evidenceToolResults(protocol, body)
        const { members } = observeEvidenceRequest(protocol, body)
        generatedContents = body.contents ?? body.messages
        evidenceRequests.push({
          includesOriginal,
          includesQuery: requestText.includes(query),
          extraCount,
          limited: requestText.includes('部分自动检索片段未提供'),
          toolResults,
          members
        })
        if (followup && evidenceRequests.length <= 2) {
          const first = evidenceRequests.length === 1
          writeEvidenceReply(response, protocol, body, url, {
            model,
            call: {
              id: first ? 'read-followup-source' : 'read-leading-source-range',
              name: 'source_read',
              arguments: { sourceId: first ? toolSource!.id : source.id, charLimit: first ? 64000 : 12 }
            }
          })
          return
        }
        if (followup) {
          toolCitation = members.find(({ text }) => text.includes(toolStart))?.n
          completionText = `间隔复习周期为十六天。[1] 补读了巡检记录。[${toolCitation}]`
        }
      }
      writeEvidenceReply(response, protocol, body, url, {
        model,
        text: streaming && includesOriginal ? completionText : '关键词引用验证'
      })
    })
    await new Promise<void>((resolve, reject) => {
      peer.once('error', reject)
      peer.listen(0, '127.0.0.1', resolve)
    })
    try {
      const port = (peer.address() as { port: number }).port
      await health.app.evaluate(
        ({ session, net }, { endpoint, port }) => {
          const peer = `http://127.0.0.1:${port}`
          for (const scheme of ['http', 'https'])
            session.defaultSession.protocol.handle(scheme, async (request) => {
              if (!request.url.startsWith(endpoint + '/')) return new Response('CONTROLLED_NON_LOOPBACK_REJECTED', { status: 403 })
              // Native count and generation deliberately reject HTTP redirects.
              return net.fetch(request.url.replace(new URL(endpoint).origin, peer), {
                method: request.method,
                headers: request.headers,
                ...(request.method === 'POST' ? { body: await request.arrayBuffer() } : {}),
                bypassCustomProtocolHandlers: true
              })
            })
        },
        { endpoint, port }
      )
      await page.evaluate(
        async ({ endpoint, kind, model, context, followup }) => {
          await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
          const provider = await window.jiwei.providers.save({
            kind,
            name: '引用链路测试',
            baseUrl: endpoint,
            apiKey: 'controlled-test-key',
            models: [model],
            modelCaps: { [model]: { vision: false, tools: followup, tier: 'basic', ...(context !== undefined ? { context } : {}) } }
          })
          const settings = await window.jiwei.settings.get()
          await window.jiwei.settings.set({
            ai: { ...settings.ai, chat: { providerId: provider.id, model }, effort: 'off' },
            retrieval: { autoUpgrade: false, mode: 'off' }
          })
        },
        { endpoint, kind, model, context: scenario.context, followup }
      )
      await navTo(page, /积微助手/)
      const composer = page.getByRole('textbox').last()
      await composer.fill(query)
      await composer.press('Enter')
      const readAnswer = () =>
        page.evaluate(async () => {
          const [conversation] = await window.jiwei.chat.conversations()
          if (!conversation) return undefined
          return (await window.jiwei.chat.messages(conversation.id)).find((message) => message.role === 'assistant')
        })
      await expect.poll(async () => (await readAnswer())?.status ?? '', { timeout: 30_000 }).toMatch(/^(done|error)$/)
      const answer = await readAnswer()
      expect(answer).toMatchObject({
        status: 'done',
        content: completionText,
        citations: [
          { n: 1, parentId: source.id, snippet: expect.stringContaining(original), binding: { state: 'sent' } },
          ...(followup ? [{ n: toolCitation, parentId: toolSource!.id, binding: { state: 'sent' } }] : [])
        ]
      })
      expect(evidenceRequests).toHaveLength(followup ? 3 : 1)
      const accepted = evidenceRequests.at(-1)!
      expect(accepted).toMatchObject({ includesOriginal: true, includesQuery: true })
      if (scenario.context !== undefined) {
        expect(accepted.extraCount).toBeLessThan(extras.length)
        expect(accepted.limited).toBe(true)
      }
      if (followup) {
        const reads = answer?.steps?.filter(({ tool }) => tool === 'source_read') ?? []
        expect(reads.map(({ status }) => status)).toEqual(['done', 'done'])
        expect(new Set(reads.map(({ id }) => id)).size).toBe(2)
        const [first, second] = evidenceRequests
        expect(first).toMatchObject({ extraCount: extras.length, limited: false, toolResults: [] })
        expect(second).toMatchObject({ limited: true })
        expect(second.toolResults).toHaveLength(1)
        expect(accepted.toolResults).toHaveLength(2)
        expect(accepted.toolResults[0]).toBe(second.toolResults[0])
        expect(accepted.toolResults[0]).toContain(toolStart)
        expect(accepted.toolResults[0]).toContain(toolTail)
        expect(second.extraCount).toBeLessThan(first.extraCount)
        expect(accepted.extraCount).toBeLessThanOrEqual(second.extraCount)
        expect(accepted.members.find(({ n }) => n === 1)).toEqual(first.members.find(({ n }) => n === 1))
        expect(toolCitation).toBeGreaterThan(Math.max(...first.members.map(({ n }) => n)))
      }
      if (protocol !== 'openai') {
        const rejections = counts.filter(({ overLimit }) => overLimit)
        expect(rejections.length).toBeGreaterThan(0)
        expect(counts[0]?.overLimit).toBe(!followup)
        expect(counts.at(-1)).toEqual({ overLimit: false, contents: generatedContents, toolResults: accepted.toolResults })
        if (followup) {
          for (const rejection of rejections) expect(rejection.toolResults).toEqual(evidenceRequests[1].toolResults)
        }
      }
      const cite = page.getByRole('button', { name: `[1] ${title}`, exact: true })
      await cite.click()
      const originalDialog = page.getByTestId('chat-cited-original')
      await expect(originalDialog.getByTestId('controlled-original-text').locator('mark')).toHaveText(original)
      await expect(page.getByTestId('settings-dialog')).toBeHidden()
      await originalDialog.getByRole('button', { name: '返回原回答', exact: true }).click()
      await expect(originalDialog).toBeHidden()
      await page.locator(`[data-message-id="${answer!.id}"]`).getByTestId('chat-check-answer').click()
      const citation = page.getByTestId('health-evidence-citation').and(page.locator('[data-citation-no="1"]'))
      await expect(citation).toContainText(original)
      if (scenario.context === undefined) {
        const hash = await page.evaluate(async (messageId) => {
          const vault = (await window.jiwei.vaults.list()).find((entry) => entry.active)!
          const evidence = await window.jiwei.knowledgeHealth.answerEvidence({ vaultId: vault.id, messageId })
          if (!evidence.ok) throw new Error(evidence.error.code)
          return evidence.data.citations.find((entry) => entry.citation.n === 1)?.snapshot?.contentHash
        }, answer!.id)
        expect(hash).toMatch(/^[a-f0-9]{64}$/)
        await expect(citation).not.toContainText(hash!)
        await page.getByTestId('knowledge-health-center').getByRole('radio', { name: '专业', exact: true }).click()
        const details = citation.getByTestId('health-citation-technical')
        await details.getByText('技术详情', { exact: true }).click()
        await expect(details).toContainText(hash!)
      }
      await citation.getByRole('button', { name: '查看引用原文', exact: true }).first().click()
      await expect(page.getByTestId('source-comparison')).toContainText(original)
    } finally {
      peer.closeAllConnections()
      await new Promise<void>((resolve) => peer.close(() => resolve()))
    }
  })
}

test('keyword-only settings preserve searchable originals and survive restart', async ({ health }) => {
  const importOriginal = async (filename: string, marker: string) => {
    const path = join(health.directory, 'inputs', filename)
    writeFileSync(path, `The onboarding checklist references ${marker}.`)
    const { imported } = await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)
    await expect
      .poll(() => health.page.evaluate((id) => window.jiwei.sources.indexStatus(id), imported[0].id), { timeout: 30_000 })
      .toMatchObject({ serving: 'ready', semantic: false, embedded: 0 })
    return imported[0].id
  }
  const expectSearchable = async (marker: string, id: string) => {
    const result = await health.page.evaluate((query) => window.jiwei.knowledge.searchWithStatus(query, { type: 'all' }), marker)
    expect(result.hits).toContainEqual(expect.objectContaining({ parentId: id, text: expect.stringContaining(marker), via: 'keyword' }))
  }
  const before = await importOriginal('first-keyword.txt', 'KEYWORD-PRESERVE-589')
  await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await health.page.getByRole('tab', { name: 'AI 模型', exact: true }).click()
  await health.page.getByRole('button', { name: '仅关键词', exact: true }).click({ timeout: 5_000 })
  await expect.poll(() => health.page.evaluate(() => window.jiwei.embedding.status())).toMatchObject({ mode: 'off', state: 'unconfigured' })
  await expectSearchable('KEYWORD-PRESERVE-589', before)
  await health.restart()
  expect(await health.page.evaluate(() => window.jiwei.embedding.status())).toMatchObject({ mode: 'off', state: 'unconfigured' })
  await expectSearchable('KEYWORD-PRESERVE-589', before)
  const after = await importOriginal('second-keyword.txt', 'KEYWORD-AFTER-924')
  await expectSearchable('KEYWORD-AFTER-924', after)
})
