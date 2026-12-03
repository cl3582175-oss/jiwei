import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import JSZip from 'jszip'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import { inspectChatTraceInPage } from './fixtures/knowledgeHealthTraceClient'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the explicitly authorized existing local model')
test('ordinary XLSX import and a real aggregate tool send a derived BundleRef without certifying raw inputs as final quotations', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(240000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
    ? resolve(process.env.JIWEI_TRACE_OUTPUT)
    : mkdtempSync(join(tmpdir(), 'rag-aggregate-ledger-'))
  mkdirSync(directory, { recursive: true })
  const helper = join(directory, 'aggregate-evidence.cjs'),
    file = join(directory, 'aggregate-original.xlsx'),
    sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')
  const zip = new JSZip(),
    spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    relationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const parts = {
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/></Types>',
    '_rels/.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationships}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${spreadsheet}" xmlns:r="${relationships}"><sheets><sheet name="Values" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationships}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${spreadsheet}" xmlns:r="${relationships}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>amount</t></is></c></row>${[10, 20, 30].map((value, index) => `<row r="${index + 2}"><c r="A${index + 2}" t="inlineStr"><is><t>row-${index + 1}</t></is></c><c r="B${index + 2}" t="n"><v>${value}</v></c></row>`).join('')}</sheetData><tableParts count="1"><tablePart r:id="rIdTable1"/></tableParts></worksheet>`,
    'xl/worksheets/_rels/sheet1.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdTable1" Type="${relationships}/table" Target="../tables/table1.xml"/></Relationships>`,
    'xl/tables/table1.xml': `<table xmlns="${spreadsheet}" id="1" name="Amounts" displayName="Amounts" ref="A1:B4" headerRowCount="1"><autoFilter ref="A1:B4"/><tableColumns count="2"><tableColumn id="1" name="id"/><tableColumn id="2" name="amount"/></tableColumns></table>`
  }
  for (const [name, body] of Object.entries(parts)) zip.file(name, body, { date: new Date('2026-01-01T00:00:00Z'), createFolders: false })
  const original = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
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
  const schemaChecks: {
    found: boolean
    unscopedKeyRejected: boolean
    columnOnlyKeyRejected: boolean
    unscopedSheetRejected: boolean
    unqualifiedCountRejected: boolean
    nativeSheetAccepted: boolean
    nativeKeyAccepted: boolean
    nativeCountAccepted: boolean
  }[] = []
  let sourceId = '',
    calls = 0,
    totalRequests = 0
  const server = createServer((request, response) => {
    totalRequests++
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      const body = JSON.parse(raw) as {
          stream?: boolean
          messages?: { role?: string; content?: unknown }[]
          tools?: { function?: { name?: string; parameters?: object } }[]
        },
        members: Member[] = []
      const parameters = body.tools?.find((entry) => entry.function?.name === 'source_read')?.function?.parameters,
        validate = parameters ? new AjvJsonSchemaValidator().getValidator(parameters) : null
      schemaChecks.push({
        found: !!validate,
        unscopedKeyRejected: validate?.({ sourceId, select: { kind: 'key', value: 'row-2' } }).valid === false,
        columnOnlyKeyRejected: validate?.({ sourceId, select: { kind: 'key', column: 'A', value: 'row-2' } }).valid === false,
        unscopedSheetRejected: validate?.({ sourceId, select: { kind: 'sheet', region: 'A1:B4' } }).valid === false,
        unqualifiedCountRejected: validate?.({ sourceId, aggregate: { operation: 'count' } }).valid === false,
        nativeSheetAccepted: validate?.({ sourceId, select: { kind: 'sheet', sheetName: 'Values', region: 'B2:B4' } }).valid === true,
        nativeKeyAccepted:
          validate?.({ sourceId, select: { kind: 'key', sheetName: 'Values', column: 'A', value: 'row-2' } }).valid === true,
        nativeCountAccepted: validate?.({ sourceId, aggregate: { operation: 'count', countBy: 'rows' } }).valid === true
      })
      for (const message of body.messages ?? [])
        if (typeof message.content === 'string')
          for (const match of message.content.matchAll(
            /<jiwei-evidence id="([0-9a-f-]{36})" n="([1-9]\d*)" hash="([0-9a-f]{64})">\n([\s\S]*?)\n<\/jiwei-evidence id="\1">/g
          ))
            members.push({ id: match[1], n: Number(match[2]), hash: match[3], text: match[4] })
      requests.push(members)
      const read = ++calls === 1,
        aggregate = members.find((member) => member.text.includes('"kind":"derived_native_aggregate"'))
      writeOpenAiCompletion(
        response,
        {
          id: 'aggregate-protocol',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: read
                  ? null
                  : aggregate
                    ? `按实际原生缓存计算，合计为60。[${aggregate.n}] 虚构编号不应成为来源。[999]`
                    : '工具没有返回已绑定的聚合结果。',
                ...(read
                  ? {
                      tool_calls: [
                        {
                          id: 'aggregate-tool',
                          type: 'function' as const,
                          function: {
                            name: 'source_read',
                            arguments: JSON.stringify({
                              sourceId,
                              select: { kind: 'sheet', sheetName: 'Values', region: 'B2:B4' },
                              aggregate: { operation: 'sum' }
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
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
    app.evaluate(
      (_electron, input) => {
        const fixture = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
        return fixture[input.operation](...input.args)
      },
      { helper, operation, args }
    )
  const inspect = (messageId: string) => inspectChatTraceInPage({ app, page, helper, directory, messageId })
  try {
    page.on('pageerror', (error) => rendererErrors.push(error.message))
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
    sourceId = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120000 })
      .toBe('ready')
    await app.evaluate(({ session }, url) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
        callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
      )
    }, url)
    const providerId = await page.evaluate(
      async () =>
        (
          await window.jiwei.providers.save({
            kind: 'deepseek',
            name: 'Controlled aggregate ledger',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'controlled-aggregate-key',
            models: ['deepseek-flash']
          })
        ).id
    )
    const turn = await page.evaluate(
      ({ providerId, sourceId }) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: '请按指定工作簿Values!B2:B4的原生缓存数值计算合计。',
          scope: { type: 'items', notes: [], sources: [sourceId] },
          context: { sourceId, targets: [] },
          web: 'off'
        }),
      { providerId, sourceId }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)?.status)
      .toBe('done')
    const answer = (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)!,
      actual = requests.at(-1)!.find((member) => member.text.includes('"kind":"derived_native_aggregate"'))
    expect(actual).toBeDefined()
    if (!actual) throw new Error('CONTROLLED_AGGREGATE_WITNESS_MISSING')
    const result = JSON.parse(actual.text)
    expect(calls).toBe(2)
    expect(totalRequests).toBe(2)
    expect(schemaChecks).toHaveLength(2)
    for (const check of schemaChecks)
      expect(check).toEqual({
        found: true,
        unscopedKeyRejected: true,
        columnOnlyKeyRejected: true,
        unscopedSheetRejected: true,
        unqualifiedCountRejected: true,
        nativeSheetAccepted: true,
        nativeKeyAccepted: true,
        nativeCountAccepted: true
      })
    expect(result.aggregate).toMatchObject({
      operation: 'sum',
      value: 60,
      complete: true,
      inputCount: 3,
      arithmetic: 'native_cache_binary64'
    })
    expect(result.note).toContain('not a verbatim source quotation')
    expect(result.orderedInputsHash).toMatch(/^[a-f0-9]{64}$/)
    expect(actual.n).toBeGreaterThan(Math.max(...requests[0].map((member) => member.n)))
    expect(answer.citations).toHaveLength(1)
    expect(answer.citations[0]).toMatchObject({
      n: actual.n,
      parentType: 'source',
      parentId: sourceId,
      ownerId: '',
      binding: {
        state: 'sent',
        evidenceRef: { type: 'bundle', bundleId: actual.id, contentHash: actual.hash },
        snapshotState: 'available'
      }
    })
    for (const member of requests.flat()) expect(sha(member.text)).toBe(member.hash)
    const first = await inspect(turn.assistantMessageId)
    expect(first.replay?.state).toBe('available')
    if (first.replay?.state !== 'available' || !first.replay.payload) throw new Error('ACTUAL_AGGREGATE_TRACE_REQUIRED')
    expect(first.replay.payload.attempts).toHaveLength(2)
    expect(first.replay.payload.attempts.every((attempt) => attempt.sendStatus === 'accepted' && attempt.captureState === 'complete')).toBe(
      true
    )
    expect(first.replay.payload.reasonCodes).not.toContain('EVIDENCE_SNAPSHOT_UNAVAILABLE')
    expect(first.citationLedger).toMatchObject({ state: 'available', ledger: { nextCitationNo: actual.n + 1 } })
    expect(first.citationLedger.ledger!.entries).toHaveLength(actual.n)
    expect(first.citationLedger.ledger!.entries.at(-1)).toEqual({
      citationNo: actual.n,
      target: { type: 'bundle', bundleId: actual.id, contentHash: actual.hash },
      retired: false
    })
    expect(first.formalAnswerLinks).toHaveLength(1)
    expect(first.formalAnswerLinks[0]).toMatchObject({ n: actual.n, textHash: actual.hash, availability: 'available', retainedLocation: 1 })
    expect(first.retainedCitations).toHaveLength(1)
    expect(first.retainedCitations[0]).toMatchObject({
      n: actual.n,
      state: 'available',
      snapshot: {
        sentText: actual.text,
        contentHash: actual.hash,
        selected: null,
        sendCertification: 'formal_send_members',
        bundle: { bundleId: actual.id, contentHash: actual.hash }
      }
    })
    const retained = first.retainedCitations[0].snapshot!
    if (!retained.bundle) throw new Error('ACTUAL_BUNDLE_MEMBERS_REQUIRED')
    expect(retained.bundle.members).toHaveLength(result.inputMembers)
    expect(
      sha(
        JSON.stringify(
          retained.bundle.members.map((member) => ({
            type: 'evidence',
            evidenceId: member.evidenceId,
            contentHash: member.identity.contentHash
          }))
        )
      )
    ).toBe(result.orderedInputsHash)
    expect(first.ledgerBodies.at(-1)).toMatchObject({ n: actual.n, contentHash: actual.hash, sentText: actual.text })
    expect(first.connectionReadOnly).toBe(true)
    expect(first.changesAfter).toEqual(first.changesBefore)
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => rendererErrors.push(error.message))
    await page.waitForSelector('nav')
    expect(await inspect(turn.assistantMessageId)).toEqual(first)
    expect((await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)!.citations).toEqual(answer.citations)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
    const revoked = await inspect(turn.assistantMessageId)
    expect(revoked.replay?.state).toBe('restricted')
    expect(revoked.retainedSourcePayloads).toBe(0)
    expect(revoked.citationPins).toBe(0)
    expect(revoked.retainedCitations).toEqual([{ n: actual.n, state: 'restricted', snapshot: null }])
    expect(revoked.formalAnswerLinks).toHaveLength(1)
    expect(revoked.formalAnswerLinks[0]).toMatchObject({ n: actual.n, availability: 'unavailable', retainedLocation: 0 })
    expect(revoked.changesAfter).toEqual(revoked.changesBefore)
    expect(totalRequests).toBe(2)
    expect(rendererErrors).toEqual([])
    expect(sha(readFileSync(file))).toBe(sha(original))
    writeFileSync(
      join(directory, 'aggregate-ledger-evidence.json'),
      JSON.stringify(
        {
          kind: 'controlled-protocol-engineering',
          qualityAccepted: false,
          humanAccepted: false,
          requests,
          schemaChecks,
          citations: answer.citations,
          first,
          revoked,
          allProtocolRequests: totalRequests,
          originalUnchanged: true,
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
      join(directory, 'aggregate-wire-observation.json'),
      JSON.stringify({
        kind: 'controlled-protocol-engineering',
        qualityAccepted: false,
        humanAccepted: false,
        requests,
        schemaChecks,
        allProtocolRequests: totalRequests
      }) + '\n',
      { flag: 'wx' }
    )
    writeFileSync(
      join(directory, 'aggregate-ledger-execution.json'),
      JSON.stringify({
        passed,
        qualityAccepted: false,
        humanAccepted: false,
        mainSha256: sha(readFileSync(resolve('out/main/index.js'))),
        workerSha256: sha(readFileSync(resolve('out/main/worker.js')))
      }) + '\n',
      { flag: 'wx' }
    )
  }
})
