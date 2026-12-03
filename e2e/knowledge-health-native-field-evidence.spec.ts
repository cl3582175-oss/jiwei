import { expect, test, type ElectronApplication } from '@playwright/test'
import { build } from 'esbuild'
import JSZip from 'jszip'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { EVIDENCE_PROVIDERS, observeEvidenceRequest, writeEvidenceReply } from './fixtures/ragTransport'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the existing authorized local embedding cache, without downloads')

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

/** A valid original package with no displayed/cached cell text. Neither source
 * segments nor SourceIR, vectors, jobs or evidence are supplied by the fixture. */
async function formulaOnlyWorkbook() {
  const zip = new JSZip(),
    spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    relationships = 'http://schemas.openxmlformats.org/package/2006/relationships'
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'
  )
  zip.file(
    '_rels/.rels',
    `<Relationships xmlns="${relationships}"><Relationship Id="book" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  )
  zip.file(
    'xl/workbook.xml',
    `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets><sheet name="公式" sheetId="1" r:id="sheet"/></sheets></workbook>`
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<Relationships xmlns="${relationships}"><Relationship Id="sheet" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<worksheet xmlns="${spreadsheet}"><dimension ref="D8"/><sheetData><row r="8"><c r="D8"><f>SUM(B2,1)</f></c></row></sheetData></worksheet>`
  )
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

test('formula-only original reaches initial native field evidence, retained history and revocation through ordinary chat', async () => {
  test.setTimeout(300_000)
  const directory = process.env.JIWEI_NATIVE_FIELD_EVIDENCE_OUTPUT
      ? resolve(process.env.JIWEI_NATIVE_FIELD_EVIDENCE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-native-field-evidence-')),
    offset = relative(resolve('.'), directory)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('NATIVE_FIELD_EVIDENCE_MUST_BE_EXTERNAL')
  // A configured output must be new, including its database and provider store.
  if (process.env.JIWEI_NATIVE_FIELD_EVIDENCE_OUTPUT) mkdirSync(directory, { recursive: false })
  const file = join(directory, 'original.xlsx'),
    helper = join(directory, 'field-resources.cjs'),
    original = await formulaOnlyWorkbook(),
    originalHash = hash(original),
    preset = EVIDENCE_PROVIDERS.find((provider) => provider.protocol === 'openai')!,
    requests: ReturnType<typeof observeEvidenceRequest>[] = [],
    errors: string[] = [],
    rendererErrors: string[] = []
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export { prepareStructuredEvidenceResources } from './e2e/fixtures/knowledgeHealthStructuredEvidence'; export { inspectHistoryLearningFootprint } from './e2e/fixtures/knowledgeHealthHistoryEvidence';",
      resolveDir: resolve('.'),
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
  let recovering = false,
    passed = false,
    app: ElectronApplication | undefined,
    expectedRoot: { vaultId: string; entityType: 'source'; entityId: string } | undefined
  const assertNativeFields = (text: string) => {
    if (!expectedRoot) throw new Error('NATIVE_FIELD_ORDINARY_SOURCE_REQUIRED')
    const value = JSON.parse(text)
    expect(value).toMatchObject({
      kind: 'native_cell_fields',
      body: '',
      cells: [
        {
          nativeRef: {
            rootRef: expectedRoot,
            sourceSnapshotHash: originalHash,
            location: { kind: 'sheet', sheetName: '公式', region: 'D8', rowStart: 8, rowEnd: 8, columnStart: 4, columnEnd: 4 }
          },
          cell: { address: 'D8', formula: 'SUM(B2,1)', cachedValue: null, display: null, cacheState: 'missing' }
        }
      ]
    })
    expect(value.cells).toHaveLength(1)
    expect(value.cells[0].nativeRef.textRange).toBeUndefined()
    return value
  }
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>,
        observed = observeEvidenceRequest('openai', body)
      requests.push(observed)
      if (recovering) {
        if (observed.members.length) throw new Error('REVOKED_NATIVE_FIELD_EVIDENCE_SENT')
        if (JSON.stringify(body.messages).includes('FIELD_DEPENDENT_ANSWER_SENTINEL')) throw new Error('REVOKED_FIELD_DERIVED_ANSWER_SENT')
        writeEvidenceReply(response, 'openai', body, request.url ?? '', { model: preset.model, text: 'NATIVE_FIELD_RECOVERY_DONE' })
        return
      }
      const field = observed.members.find((member) => member.text.includes('native_cell_fields') && member.text.includes('SUM(B2,1)'))
      if (requests.length !== 1 || !field || field.hash !== field.actualHash || !observed.dataBoundaryPresent)
        throw new Error('INITIAL_NATIVE_FIELD_EVIDENCE_REQUIRED')
      assertNativeFields(field.text)
      const privileged = JSON.stringify(
        (body.messages as { role: string; content: unknown }[]).filter((entry) => ['system', 'developer'].includes(entry.role))
      )
      if (privileged.includes('SUM(B2,1)')) throw new Error('NATIVE_FIELDS_IN_PRIVILEGED_ROLE')
      // This controlled response proves the product transport/receipt chain,
      // not semantic answer correctness or a real provider's behavior.
      writeEvidenceReply(response, 'openai', body, request.url ?? '', {
        model: preset.model,
        text: `FIELD_DEPENDENT_ANSWER_SENTINEL [${field.n}]`
      })
    } catch (error) {
      errors.push(error instanceof Error ? error.message : 'CONTROLLED_NATIVE_FIELD_TRANSPORT_FAILED')
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'CONTROLLED_NATIVE_FIELD_TRANSPORT_FAILED' } }))
    }
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('CONTROLLED_NATIVE_FIELD_TRANSPORT_REQUIRED')
  let observations: unknown = null
  try {
    app = await launchRagApp(directory, '')
    let page = await app.firstWindow()
    const watch = () => page.on('pageerror', (error) => rendererErrors.push(error.message)),
      route = () =>
        app!.evaluate(
          ({ session }, input) => {
            session.defaultSession.webRequest.onBeforeRequest({ urls: [input.original + '/*'] }, (details, callback) =>
              callback({ redirectURL: details.url.replace(input.original, input.target) })
            )
          },
          { original: preset.endpoint, target: `http://127.0.0.1:${address.port}` }
        )
    watch()
    await page.waitForSelector('nav')
    await app.evaluate(async (_electron, helper) => {
      await process.getBuiltinModule('module').createRequire(helper)(helper).prepareStructuredEvidenceResources()
    }, helper)
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } },
        retrieval: { autoUpgrade: false }
      })
      await window.jiwei.embedding.installLocal()
    })
    const imported = await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)
    expect(imported.imported).toHaveLength(1)
    const sourceId = imported.imported[0].id,
      vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id
    expectedRoot = { vaultId, entityType: 'source', entityId: sourceId }
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 150_000 })
      .toBe('ready')
    const provider = await page.evaluate(
      (preset) =>
        window.jiwei.providers.save({
          kind: preset.kind,
          name: 'Controlled native-field transport',
          baseUrl: preset.endpoint,
          apiKey: 'controlled-native-field-test-key',
          models: [preset.model]
        }),
      preset
    )
    await route()
    const turn = await page.evaluate(
      ({ sourceId, providerId, model }) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model,
          effort: 'off',
          web: 'off',
          text: '定位公式“SUM(B2,1)”所在的原生字段；缺缓存不要补零。',
          scope: { type: 'items', notes: [], sources: [sourceId] }
        }),
      { sourceId, providerId: provider.id, model: preset.model }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)?.status, {
        timeout: 45_000
      })
      .toBe('done')
    const messages = await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id),
      saved = messages.find((message) => message.id === turn.assistantMessageId)!,
      input = { vaultId, messageId: turn.assistantMessageId },
      before = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), input)
    expect(saved.citations.length).toBeGreaterThan(0)
    expect(
      saved.citations.every(
        (citation) =>
          !!citation.evidence &&
          Reflect.get(citation.evidence, 'fieldSelection')?.representation === 'native_cell_fields_v1' &&
          !citation.evidence.textRange
      )
    ).toBe(true)
    if (!before.ok) throw new Error('NATIVE_FIELD_HISTORY_REQUIRED')
    for (const envelope of before.data.evidence) assertNativeFields(envelope.text)
    expect(
      before.data.evidence.some(
        (envelope) =>
          Reflect.get(envelope, 'fieldSelection')?.representation === 'native_cell_fields_v1' &&
          envelope.text.includes('SUM(B2,1)') &&
          !Reflect.get(envelope, 'selection')
      )
    ).toBe(true)
    expect(
      before.data.citations.every(
        (citation) => citation.state === 'available' && citation.snapshot?.sendCertification === 'formal_send_members'
      )
    ).toBe(true)
    const openEvidence = async () => {
      await navTo(page, /积微助手/)
      await page.locator(`[data-conversation-id="${turn.conversation.id}"] [data-sidebar-row]`).click()
      await page.locator(`[data-message-id="${turn.assistantMessageId}"]`).getByTestId('chat-check-answer').click()
      await expect(page.getByTestId('health-evidence-citation')).toContainText('SUM(B2,1)')
    }
    await openEvidence()
    await page.getByTestId('health-evidence-citation').getByRole('button', { name: '查看引用原文', exact: true }).first().click()
    const comparison = page.getByTestId('source-comparison')
    await comparison.getByRole('radio', { name: '原件', exact: true }).click()
    const nativeTable = comparison.getByTestId('controlled-native-table')
    await expect(nativeTable).toContainText('D8')
    await expect(nativeTable).toContainText('SUM(B2,1)')
    await comparison.getByRole('button', { name: '返回回答证据', exact: true }).click()
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    watch()
    await page.waitForSelector('nav')
    await route()
    expect(await page.evaluate(() => window.jiwei.memory.settings())).toEqual({ autoLearn: false, learnSkills: false })
    const restarted = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), input)
    expect(restarted).toEqual(before)
    await openEvidence()
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
    const restricted = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), input)
    expect(restricted).toMatchObject({ ok: true, data: { state: 'restricted', answer: null, citations: [], evidence: [] } })
    await expect(page.getByTestId('health-evidence-citation')).toHaveCount(0)
    recovering = true
    const next = await page.evaluate(
      ({ conversationId, providerId, model }) =>
        window.jiwei.chat.send({
          conversationId,
          providerId,
          model,
          effort: 'off',
          web: 'off',
          text: '继续正常对话。',
          scope: { type: 'items', notes: [], sources: [] }
        }),
      { conversationId: turn.conversation.id, providerId: provider.id, model: preset.model }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), next.conversation.id)).at(-1)?.status, {
        timeout: 45_000
      })
      .toBe('done')
    expect(requests).toHaveLength(2)
    expect(errors).toEqual([])
    expect(rendererErrors).toEqual([])
    expect(hash(readFileSync(file))).toBe(originalHash)
    const learning = await app.evaluate(
      (_electron, input) =>
        process.getBuiltinModule('module').createRequire(input.helper)(input.helper).inspectHistoryLearningFootprint(input.directory),
      { helper, directory }
    )
    expect(learning).toMatchObject({
      readonly: true,
      counts: { memories: 0, concepts: 0, concept_events: 0, skill_feedback: 0, extract_state: 0 },
      switches: { autoLearn: '0', learnSkills: '0' },
      changesBefore: 0,
      changesAfter: 0
    })
    observations = { sourceId, messageId: turn.assistantMessageId, before, restarted, restricted, learning }
    passed = true
  } finally {
    if (app) await app.close()
    await new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())))
    writeFileSync(
      join(directory, 'native-field-evidence-result.json'),
      JSON.stringify(
        {
          passed,
          originalHash,
          observations,
          requests,
          errors,
          rendererErrors,
          generatedEngineeringInput: true,
          responseKind: 'controlled_transport',
          qualityAccepted: false,
          humanAccepted: false
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
  }
})
