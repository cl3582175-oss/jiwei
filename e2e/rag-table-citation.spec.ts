import { writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { test, expect, type KnowledgeHealthApp } from './fixtures/knowledgeHealthApp'
import { navTo } from './fixtures/nav'
import { EVIDENCE_PROVIDERS, evidenceToolResults, observeEvidenceRequest, writeEvidenceReply } from './fixtures/ragTransport'

const catalog = `包件编号,主保管点,借阅天数,展陈复核
BX-713,竹纹柜,17,需水印
BX-714,荷叶柜,11,仅周三
BX-715,松影柜,19,需水印
BX-716,鹤羽柜,11,暂停
BX-717,苔纹柜,9,仅周三
BX-718,朱砂柜,19,两人签收
BX-719,银杏柜,27,外借暂停
BX-720,松影柜,7,暂停
BX-721,荷叶柜,14,仅周五
`

async function importCsv(health: KnowledgeHealthApp, name: string, content: string) {
  const path = join(health.directory, 'inputs', name)
  writeFileSync(path, content)
  const { imported } = await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)
  expect(imported).toHaveLength(1)
  const [{ id }] = imported
  await expect
    .poll(() => health.page.evaluate((id) => window.jiwei.sources.indexStatus(id), id), { timeout: 45_000 })
    .toMatchObject({ serving: 'ready', embedded: 0 })
  return id
}

type Body = Record<string, unknown>
type Provider = (typeof EVIDENCE_PROVIDERS)[number]

async function withChatPeer(
  health: KnowledgeHealthApp,
  { endpoint, kind, model }: Provider,
  context: number | undefined,
  reply: (body: Body, response: ServerResponse, url: string) => void,
  run: (providerId: string) => Promise<void>
) {
  const peer = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    reply(JSON.parse(raw) as Body, response, request.url ?? '/')
  })
  await new Promise<void>((done, reject) => {
    peer.once('error', reject)
    peer.listen(0, '127.0.0.1', done)
  })
  try {
    await health.app.evaluate(
      ({ session, net }, { endpoint, port }) => {
        session.defaultSession.protocol.handle('https', async (request) => {
          if (!request.url.startsWith(endpoint + '/')) return new Response('CONTROLLED_NON_LOOPBACK_REJECTED', { status: 403 })
          return net.fetch(request.url.replace(new URL(endpoint).origin, `http://127.0.0.1:${port}`), {
            method: request.method,
            headers: request.headers,
            body: await request.arrayBuffer(),
            bypassCustomProtocolHandlers: true
          })
        })
      },
      { endpoint, port: (peer.address() as { port: number }).port }
    )
    const providerId = await health.page.evaluate(
      async ({ endpoint, kind, model, context }) => {
        await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
        const provider = await window.jiwei.providers.save({
          kind,
          name: '受控表格引用',
          baseUrl: endpoint,
          apiKey: 'controlled-csv-key',
          models: [model],
          modelCaps: { [model]: { vision: false, tools: true, tier: 'basic', ...(context === undefined ? {} : { context }) } }
        })
        await window.jiwei.settings.set({ retrieval: { autoUpgrade: false, mode: 'off' } })
        return provider.id
      },
      { endpoint, kind, model, context }
    )
    await run(providerId)
  } finally {
    peer.closeAllConnections()
    await new Promise<void>((done) => peer.close(() => done()))
  }
}

async function ask(health: KnowledgeHealthApp, providerId: string, model: string, text: string) {
  const turn = await health.page.evaluate(
    ({ providerId, model, text }) =>
      window.jiwei.chat.send({
        providerId,
        model,
        conversationId: null,
        effort: 'off',
        web: 'off',
        text,
        scope: { type: 'all' }
      }),
    { providerId, model, text }
  )
  const readReply = () =>
    health.page.evaluate(
      async ({ conversation, assistantMessageId }) =>
        (await window.jiwei.chat.messages(conversation.id)).find(({ id }) => id === assistantMessageId),
      turn
    )
  await expect.poll(async () => (await readReply())?.status, { timeout: 30_000 }).toMatch(/^(done|error)$/)
  return (await readReply())!
}

function tableMatches(body: Body): { coverage: string; rows: { citation: string; matches: string[]; columns?: unknown }[] } | null {
  const messages = body.messages as { role: string; content: string | { type: string; text?: string }[] }[]
  for (const { role, content } of messages) {
    if (role !== 'user') continue
    const text =
      typeof content === 'string'
        ? content
        : content
            .filter(({ type }) => type === 'text')
            .map(({ text }) => text)
            .join('\n')
    const table = /<external-data source="matching-table-citations">\n([^\n]+)\n<\/external-data>/.exec(text)
    if (table) return JSON.parse(table[1])
  }
  return null
}

test('ordinary chat sends citeable CSV column labels for matched records', async ({ health }, info) => {
  test.setTimeout(90_000)
  const sourceId = await importCsv(health, '包件借阅目录.csv', catalog)
  const provider = EVIDENCE_PROVIDERS[0]
  const { protocol, model } = provider
  const requests: Body[] = []
  let selection: { kind: 'sheet'; sheetName: string; region: string }
  let rowText = ''
  await withChatPeer(
    health,
    provider,
    undefined,
    (body, response, url) => {
      requests.push(body)
      const toolResults = evidenceToolResults(protocol, body)
      const first = observeEvidenceRequest(protocol, requests[0]).members
      const row = first.find(({ text }) => text === rowText)
      const header = first.find(({ text }) => text.includes('借阅天数'))
      writeEvidenceReply(response, protocol, body, url, {
        model,
        ...(toolResults.length < 2
          ? {
              call: {
                id: toolResults.length ? 'read-csv-labels' : 'read-csv-row',
                name: 'source_read',
                arguments: { sourceId, select: toolResults.length ? { ...selection, region: 'A1:D1' } : selection }
              }
            }
          : { text: `保管点为松影柜，借阅天数见记录。[${row?.n ?? 0}]${header ? ` [${header.n}]` : ''}` })
      })
    },
    async (providerId) => {
      for (const scenario of [
        { row: 4, question: '包件 BX-715 的主保管点和允许借阅天数是什么？', text: 'BX-715\n松影柜\n19\n需水印' },
        { row: 9, question: 'BX-720 在哪里保管，可以借多久？', text: 'BX-720\n松影柜\n7\n暂停' }
      ]) {
        requests.length = 0
        rowText = scenario.text
        const found = await health.page.evaluate((query) => window.jiwei.knowledge.search(query, { type: 'all' }, 8), scenario.question)
        const location = found.find(({ text }) => text === rowText)?.evidence?.nativeRefs[0]?.location
        expect(location).toMatchObject({ kind: 'sheet', rowStart: scenario.row })
        if (location?.kind !== 'sheet') throw new Error('CSV_ROW_NOT_LOCATED')
        selection = { kind: 'sheet', sheetName: location.sheetName, region: `A${scenario.row}:D${scenario.row}` }
        const answer = await ask(health, providerId, model, scenario.question)
        writeFileSync(info.outputPath(`csv-row-${scenario.row}-requests.json`), JSON.stringify(requests, null, 2))
        expect(answer.status).toBe('done')
        expect(requests).toHaveLength(3)
        expect(requests[0].tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'source_read' }) }))
        expect(evidenceToolResults(protocol, requests[1]).join('\n')).toContain('松影柜')
        expect(evidenceToolResults(protocol, requests[1]).join('\n')).not.toContain('借阅天数')
        expect(evidenceToolResults(protocol, requests[2]).join('\n')).toContain('借阅天数')

        const first = observeEvidenceRequest(protocol, requests[0]).members
        const row = first.find(({ text }) => text === rowText)
        const header = first.find(({ text }) => text.includes('借阅天数'))
        expect.soft(row, scenario.question).toBeDefined()
        expect.soft(header, scenario.question).toBeDefined()
        if (!row || !header) continue
        expect(header.n).not.toBe(row.n)
        expect(tableMatches(requests[0])).toMatchObject({
          coverage: 'matched_rows',
          rows: [
            {
              citation: `[${row.n}]`,
              row: scenario.row,
              columns: expect.arrayContaining([
                {
                  address: `C${scenario.row}`,
                  value: scenario.row === 4 ? '19' : '7',
                  relationship: 'suggested',
                  labelCitation: `[${header.n}]`
                }
              ])
            }
          ]
        })
        expect(answer.citations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ n: row.n, parentId: sourceId, binding: expect.objectContaining({ state: 'sent' }) }),
            expect.objectContaining({
              n: header.n,
              parentId: sourceId,
              binding: expect.objectContaining({ state: 'sent' }),
              evidence: expect.objectContaining({
                nativeRefs: expect.arrayContaining([
                  expect.objectContaining({
                    location: expect.objectContaining({ kind: 'sheet', region: 'C1', rowStart: 1, validationStatus: 'verified' })
                  })
                ])
              })
            })
          ])
        )
        const page = health.page
        await navTo(page, /积微助手/)
        await page.locator(`[data-conversation-id="${answer.conversationId}"] [data-sidebar-row]`).click()
        await page
          .locator(`[data-message-id="${answer.id}"]`)
          .getByRole('button', { name: `[${header.n}] 包件借阅目录`, exact: true })
          .click()
        const original = page.getByTestId('chat-cited-original')
        await expect(original.locator('[data-preview-row][aria-current="true"]')).toContainText('借阅天数')
        await expect(original.locator('[data-preview-row][aria-current="true"]')).toContainText('C1')
        await original.getByRole('button', { name: '返回原回答', exact: true }).click()
        await expect(original).toBeHidden()
      }
    }
  )
})

test('native count retries remove omitted table rows and their column labels together', async ({ health }, info) => {
  test.setTimeout(90_000)
  await importCsv(health, '包件借阅目录.csv', catalog)
  await importCsv(health, '证件验收目录.csv', '证件编号,盒柜,有效天数,核验证书\nYY-312,冰裂盒,11,盖蓝章\nYY-313,刻度盒,5,需复印\n')
  const path = join(health.directory, 'inputs', '补读备注.txt')
  writeFileSync(path, '库房记录由值班员更新。')
  const {
    imported: [record]
  } = await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)
  await expect
    .poll(() => health.page.evaluate((id) => window.jiwei.sources.indexStatus(id), record.id), { timeout: 45_000 })
    .toMatchObject({ serving: 'ready' })
  const provider = EVIDENCE_PROVIDERS[1]
  const { protocol, model } = provider
  const context = 118_000
  const generations: Body[] = []
  const counts: { overLimit: boolean; body: Body }[] = []
  const records = [
    { key: 'BX-720', text: 'BX-720\n松影柜\n7\n暂停', label: '借阅天数' },
    { key: 'YY-312', text: 'YY-312\n冰裂盒\n11\n盖蓝章', label: '有效天数' }
  ]
  await withChatPeer(
    health,
    provider,
    context,
    (body, response, url) => {
      const members = observeEvidenceRequest(protocol, body).members
      const toolResults = evidenceToolResults(protocol, body)
      if (url.endsWith('/count_tokens')) {
        const overLimit = toolResults.length > 0 && records.every((row) => members.some(({ text }) => text === row.text))
        counts.push({ overLimit, body })
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ input_tokens: overLimit ? context + 1 : 12_000 }))
        return
      }
      generations.push(body)
      if (!toolResults.length) {
        writeEvidenceReply(response, protocol, body, url, {
          model,
          call: { id: 'read-warehouse-note', name: 'source_read', arguments: { sourceId: record.id } }
        })
        return
      }
      const row = members.find(({ text }) => records.some((record) => record.text === text))
      writeEvidenceReply(response, protocol, body, url, { model, text: `已核对保管记录。[${row?.n ?? 0}]` })
    },
    async (providerId) => {
      const answer = await ask(health, providerId, model, 'BX-720 可以借多久？YY-312 可以用多久？')
      writeFileSync(info.outputPath('csv-native-count-requests.json'), JSON.stringify({ generations, counts }, null, 2))
      expect(answer.status).toBe('done')
      expect(generations).toHaveLength(2)
      const [initial, accepted] = generations.map((body) => observeEvidenceRequest(protocol, body).members)
      const first = tableMatches(generations[0])!
      expect(first.rows).toHaveLength(2)
      for (const { text, key, label } of records) {
        const n = initial.find((member) => member.text === text)?.n
        const labelNumber = initial.find((member) => member.text === label)?.n
        expect(labelNumber).toBeDefined()
        expect(first.rows).toContainEqual(
          expect.objectContaining({
            citation: `[${n}]`,
            matches: [key],
            columns: expect.arrayContaining([expect.objectContaining({ labelCitation: `[${labelNumber}]` })])
          })
        )
      }
      expect(counts.some(({ overLimit }) => overLimit)).toBe(true)
      const surviving = records.find(({ text }) => accepted.some((member) => member.text === text))!
      const omitted = records.find(({ key }) => key !== surviving.key)!
      const survivingNumber = initial.find(({ text }) => text === surviving.text)!.n
      expect(tableMatches(generations[1])?.rows).toEqual([first.rows.find(({ citation }) => citation === `[${survivingNumber}]`)])
      expect(accepted.map(({ text }) => text)).toContain(surviving.label)
      expect(accepted.map(({ text }) => text)).not.toContain(omitted.label)
      expect(accepted.map(({ text }) => text)).not.toContain(omitted.text)
      expect(answer.steps?.filter(({ tool }) => tool === 'source_read')).toMatchObject([{ status: 'done' }])
      expect(answer.citations).toMatchObject([{ n: survivingNumber, binding: { state: 'sent' } }])
    }
  )
})
