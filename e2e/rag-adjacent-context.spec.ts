import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test, expect } from './fixtures/knowledgeHealthApp'
import { navTo } from './fixtures/nav'
import { observeEvidenceRequest, writeEvidenceReply } from './fixtures/ragTransport'

test('chat retains separately cited adjacent paragraphs and their chapter after restart', async ({ health }) => {
  test.setTimeout(90_000)
  const { page } = health,
    heading = 'Thermal acceptance',
    previous = 'Testing applies at ambient pressure.',
    original = 'COOLANT-497 uses a 48-hour cycle.',
    following = 'A blocked line requires a manual check.',
    outside = 'Other chapters use a separate reference plan.',
    query = 'COOLANT-497',
    path = join(health.directory, 'inputs', 'Engineering source.md')
  writeFileSync(path, ['# ' + heading, previous, original, following, '# Different procedure', outside].join('\n\n'))
  const {
    imported: [source]
  } = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)
  await expect
    .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id), { timeout: 45_000 })
    .toMatchObject({ serving: 'ready', embedded: 0 })
  const hits = await page.evaluate((query) => window.jiwei.knowledge.search(query, { type: 'all' }, 8), query)
  expect(hits.map((hit) => hit.text)).toEqual([original])
  const rankedEvidence = hits[0].evidence!
  const model = 'deepseek-flash',
    sends: ReturnType<typeof observeEvidenceRequest>['members'][] = []
  const peer = createServer(async (request, response) => {
    let json = ''
    for await (const chunk of request) json += chunk
    const body = JSON.parse(json) as Record<string, unknown>,
      evidence = observeEvidenceRequest('openai', body).members
    if (body.stream === true) sends.push(evidence)
    writeEvidenceReply(response, 'openai', body, request.url ?? '/', {
      model,
      text: body.stream === true ? '引用验证。' + evidence.map(({ n }) => `[${n}]`).join(' ') : '设备验收'
    })
  })
  await new Promise<void>((resolve, reject) => {
    peer.once('error', reject)
    peer.listen(0, '127.0.0.1', resolve)
  })
  try {
    const baseUrl = 'https://api.deepseek.com/v1',
      loopback = `http://127.0.0.1:${(peer.address() as { port: number }).port}`
    await health.app.evaluate(
      ({ session }, { baseUrl, loopback }) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
          if (details.url.startsWith(baseUrl + '/')) callback({ redirectURL: details.url.replace(baseUrl, loopback + '/v1') })
          else callback({ cancel: !details.url.startsWith(loopback + '/') })
        })
      },
      { baseUrl, loopback }
    )
    await page.evaluate(
      async ({ baseUrl, model }) => {
        await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
        const provider = await window.jiwei.providers.save({
          kind: 'deepseek',
          name: '受控证据服务',
          baseUrl,
          apiKey: 'controlled-test-key',
          models: [model],
          modelCaps: { [model]: { vision: false, tools: false, tier: 'basic' } }
        })
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({
          ai: { ...settings.ai, chat: { providerId: provider.id, model }, effort: 'off' },
          retrieval: { autoUpgrade: false, mode: 'off' }
        })
      },
      { baseUrl, model }
    )
    await navTo(page, /积微助手/)
    const composer = page.getByRole('textbox').last()
    await composer.fill(query)
    await composer.press('Enter')
    const readAnswer = () =>
      page.evaluate(async () => {
        const [chat] = await window.jiwei.chat.conversations()
        return chat ? (await window.jiwei.chat.messages(chat.id)).find(({ role }) => role === 'assistant') : undefined
      })
    await expect.poll(readAnswer, { timeout: 30_000 }).toMatchObject({
      status: 'done',
      content: expect.stringContaining('引用验证。')
    })
    expect(sends).toHaveLength(1)
    const observed = sends[0]
    expect(observed.map(({ text }) => text)).toEqual([original, heading, previous, following])
    expect(observed.every(({ hash, actualHash }) => hash === actualHash)).toBe(true)
    const { citations, id: messageId } = (await readAnswer())!
    expect(citations.map(({ snippet }) => snippet)).toEqual(observed.map(({ text }) => text))
    expect(new Set(citations.map((citation) => citation.evidence?.unitId)).size).toBe(observed.length)
    for (const [index, citation] of citations.entries()) {
      expect(citation).toMatchObject({
        n: index + 1,
        parentId: source.id,
        evidence: { unitKind: 'semantic_unit', versionId: rankedEvidence.versionId },
        binding: { state: 'sent' }
      })
    }

    await health.restart()
    const history = await health.page.evaluate(
      ({ messageId, vaultId }) => window.jiwei.knowledgeHealth.answerEvidence({ messageId, vaultId }),
      { messageId, vaultId: rankedEvidence.nativeRefs[0].rootRef.vaultId }
    )
    expect(history.ok).toBe(true)
    if (!history.ok) throw new Error(history.error.code)
    expect(history.data.citations).toMatchObject(
      observed.map(({ n, text, hash }) => ({
        citation: { n },
        state: 'available',
        snapshot: { originalText: text, sentText: text, contentHash: hash, sendCertification: 'formal_send_members' }
      }))
    )
  } finally {
    peer.closeAllConnections()
    await new Promise<void>((resolve) => peer.close(() => resolve()))
  }
})
