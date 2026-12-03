import { expect, test, type ElectronApplication } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { writeEvidenceReply } from './fixtures/ragTransport'
import type { NativeAuxMode, NativeAuxReport } from './fixtures/nativeAuxCountEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized existing local embedding model without downloads')

// The helper bundles current main services. An old application out directory
// alone cannot make this an old-code RED. This is current engineering coverage,
// not a substitute for complete product UI or semantic acceptance.
test('actual native auxiliary requests bind structured and JSON fallback counts and stop on live source revocation or cancellation', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(240000)
  if (process.env.JIWEI_RAG_APP_OUT && realpathSync(resolve(process.env.JIWEI_RAG_APP_OUT)) !== realpathSync(resolve('out')))
    throw new Error('AUX_CURRENT_SOURCE_BUILD_REQUIRED')
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-native-aux-')),
    helper = join(directory, 'native-aux-count-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'AUX_ORIGINAL_SENTINEL: retention is 13 days. This is actual imported source text.',
    model = 'gemini-2.5-flash',
    endpoint = 'https://generativelanguage.googleapis.com/v1beta',
    sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export * from './e2e/fixtures/nativeAuxCountEvidence'; export {prepareSemanticEmbeddingResources} from './e2e/fixtures/ragSemanticEvidence'",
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
  type Mode = NativeAuxMode | 'bootstrap'
  type Wire = {
    mode: Mode
    kind: 'count' | 'generation'
    hash: string
    systemHash: string
    hasSubmitTool: boolean
    sourceInSystem: boolean
    sourceInInput: boolean
    dataBoundary: boolean
    model: string
  }
  const wire: Wire[] = [],
    gates = new Map<NativeAuxMode, () => void>(),
    reports: NativeAuxReport[] = [],
    failures: string[] = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', async () => {
      try {
        const body = JSON.parse(raw) as Record<string, unknown>,
          counting = request.url?.includes(':countTokens') ?? false,
          native = counting ? (body.generateContentRequest as Record<string, unknown>) : body,
          { model: countedModel, ...nativeInput } = native,
          input = counting ? nativeInput : native,
          content = JSON.stringify(input.contents ?? []),
          system = JSON.stringify(input.systemInstruction ?? null),
          mode = (/AUX_NATIVE_MODE:(submit|fallback|cancel|revoke)/.exec(content)?.[1] ?? 'bootstrap') as Mode,
          tools = input.tools as { functionDeclarations?: { name: string }[] }[] | undefined,
          hasSubmitTool = !!tools?.some((tool) => tool.functionDeclarations?.some((entry) => entry.name === 'submit'))
        wire.push({
          mode,
          kind: counting ? 'count' : 'generation',
          hash: sha(counting ? JSON.stringify(input) : raw),
          systemHash: sha(system),
          hasSubmitTool,
          model: counting ? String(countedModel) : model,
          sourceInSystem: system.includes('AUX_ORIGINAL_SENTINEL'),
          sourceInInput: content.includes('AUX_ORIGINAL_SENTINEL'),
          dataBoundary: content.includes('<external-data source=')
        })
        if (counting) {
          if (mode === 'cancel' || mode === 'revoke')
            await new Promise<void>((done) => {
              gates.set(mode, done)
            })
          if (!response.destroyed)
            response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ totalTokens: 4000 }))
          return
        }
        writeEvidenceReply(response, 'google', input, request.url ?? '', {
          model,
          ...(hasSubmitTool && mode !== 'fallback'
            ? { call: { id: 'native-aux-submit', name: 'submit', arguments: { ok: true } } }
            : { text: mode === 'fallback' && !hasSubmitTool ? '{"ok":true}' : 'AUX_BOOTSTRAP_OR_TOOL_FALLBACK' })
        })
      } catch {
        failures.push('CONTROLLED_PROTOCOL_FAILURE')
        if (!response.destroyed) response.writeHead(500).end()
      }
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const target = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1beta`
  let app: ElectronApplication | undefined,
    passed = false
  const cleanupFailures: string[] = []
  const owner = <T>(operation: string, args: unknown[]): Promise<T> => {
    const current = app
    if (!current) throw new Error('AUX_APP_OWNER_REQUIRED')
    return current.evaluate(
      (_electron, input) => {
        const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
        return probe[input.operation](...input.args)
      },
      { helper, operation, args }
    )
  }
  try {
    app = await launchRagApp(directory, '')
    const page = await app.firstWindow(),
      rendererErrors: string[] = []
    page.on('pageerror', (error) => {
      rendererErrors.push(error.message)
    })
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    const providerId = await page.evaluate(
      async ({ endpoint, model }) => {
        await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
        const settings = await window.jiwei.settings.get(),
          provider = await window.jiwei.providers.save({
            kind: 'google',
            name: 'Controlled native auxiliary count',
            baseUrl: endpoint,
            apiKey: 'controlled-auxiliary-key',
            models: [model],
            modelCaps: { [model]: { context: 32768 } }
          })
        await window.jiwei.settings.set({
          ai: {
            ...settings.ai,
            chat: { providerId: provider.id, model },
            effort: 'off',
            localCompute: 'cpu',
            embedding: { mode: 'local', providerId: null, model: null },
            recognition: { ...settings.ai.recognition, auto: false, figures: false, mode: 'off', providerId: null, model: null }
          }
        })
        await window.jiwei.embedding.installLocal()
        return provider.id
      },
      { endpoint, model }
    )
    const source = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0]
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 120000 })
      .toBe('ready')
    await app.evaluate(
      ({ session, net }, input) => {
        // Do not weaken production count's redirect:error. A protocol handler
        // routes these controlled requests without an HTTP redirect.
        session.defaultSession.protocol.handle('https', async (request) =>
          net.fetch(request.url.startsWith(input.endpoint + '/') ? request.url.replace(input.endpoint, input.target) : request.url, {
            method: request.method,
            headers: request.headers,
            ...(request.method === 'POST' ? { body: await request.arrayBuffer() } : {}),
            bypassCustomProtocolHandlers: true
          })
        )
      },
      { endpoint, target }
    )
    const turn = await page.evaluate(
      ({ providerId, model, sourceId }) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model,
          effort: 'off',
          text: 'AUX_BOOTSTRAP_CONVERSATION',
          scope: { type: 'items', notes: [], sources: [sourceId] },
          web: 'off'
        }),
      { providerId, model, sourceId: source.id }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)?.status)
      .toBe('done')
    const begin = (mode: NativeAuxMode) =>
      owner<string>('startNativeAuxCount', [
        directory,
        {
          sourceId: source.id,
          conversationId: turn.conversation.id,
          providerId,
          model,
          mode
        }
      ])
    for (const mode of ['submit', 'fallback'] as const) {
      const id = await begin(mode),
        report = await owner<NativeAuxReport>('finishNativeAuxCount', [directory, id])
      reports.push(report)
      expect(report.completed, JSON.stringify({ mode, failure: report.failure })).toBe(true)
      expect(report.value).toEqual({ ok: true })
      expect(report.cloudAuthorizedInitially).toBe(true)
      expect(report.actualBindings.some((binding) => binding.kind === 'durable_manifest' && binding.rootRef.entityId === source.id)).toBe(
        true
      )
      expect(report.readerReleased).toBe(true)
      expect(report.retainedReaderBytes).toBe(0)
      const generations = wire.filter((entry) => entry.mode === mode && entry.kind === 'generation'),
        counts = wire.filter((entry) => entry.mode === mode && entry.kind === 'count')
      expect(generations).toHaveLength(mode === 'submit' ? 1 : 2)
      expect(counts).toHaveLength(generations.length)
      expect(report.plans).toHaveLength(generations.length)
      expect(report.attempts).toHaveLength(generations.length)
      for (const [index, generation] of generations.entries()) {
        const plan = report.plans[index],
          attempt = report.attempts[index]
        expect(counts[index].model).toBe(`models/${model}`)
        expect(counts[index].hash).toBe(generation.hash)
        expect(plan.plan).toMatchObject({
          budgetState: 'verified',
          capabilitySource: 'provider_count',
          inputTotal: { state: 'exact', tokens: 4000 }
        })
        expect(plan.providerInputCount).toEqual({ protocol: 'google', serializedInputHash: generation.hash })
        expect(attempt.providerInputCount).toEqual(plan.providerInputCount)
        expect(attempt.inputTotal).toEqual(plan.plan.inputTotal)
        expect(attempt.contextPlanId).toBe(plan.plan.id)
        expect(attempt.sendStatus).toBe('accepted')
        expect(plan.plan.tokenLedger.user.state).toBe('unknown')
        expect(plan.evidence.every((entry) => entry.included)).toBe(true)
        expect(plan.evidence.map((entry) => entry.contentHash)).toEqual(report.selectedBudgetHashes)
        expect(generation).toMatchObject({ sourceInInput: true, sourceInSystem: false, dataBoundary: true })
      }
      if (mode === 'fallback') {
        expect(generations.map((entry) => entry.hasSubmitTool)).toEqual([true, false])
        expect(generations[0].systemHash).not.toBe(generations[1].systemHash)
        expect(report.plans[0].inputHash).not.toBe(report.plans[1].inputHash)
        expect(report.plans.map((entry) => entry.plan.step)).toEqual([0, 1])
      }
      expect(readFileSync(file, 'utf8')).toBe(original)
    }
    for (const mode of ['cancel', 'revoke'] as const) {
      const id = await begin(mode)
      await expect.poll(() => gates.has(mode)).toBe(true)
      if (mode === 'cancel') await owner('cancelNativeAuxCount', [directory, id])
      else await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), source.id)
      gates.get(mode)!()
      gates.delete(mode)
      const report = await owner<NativeAuxReport>('finishNativeAuxCount', [directory, id])
      reports.push(report)
      expect(report.completed).toBe(false)
      expect(report.failure).toBe(mode === 'cancel' ? 'CALL_CANCELED' : 'OWNER_GUARD_REJECTED')
      expect(wire.filter((entry) => entry.mode === mode && entry.kind === 'count')).toHaveLength(1)
      expect(wire.filter((entry) => entry.mode === mode && entry.kind === 'generation')).toHaveLength(0)
      expect(report.plans).toEqual([])
      expect(report.attempts).toEqual([])
      expect(report.readerReleased).toBe(true)
      expect(report.retainedReaderBytes).toBe(0)
      expect(readFileSync(file, 'utf8')).toBe(original)
    }
    expect(rendererErrors).toEqual([])
    expect(failures).toEqual([])
    writeFileSync(
      join(directory, 'native-aux-count-evidence.json'),
      JSON.stringify(
        {
          kind: 'controlled-native-auxiliary-engineering',
          serviceHelperNotCompleteProductUI: true,
          qualityEvaluation: false,
          humanAcceptance: false,
          controlledCountNotRealTokenCalibration: true,
          applicationMainHash: sha(readFileSync(resolve('out/main/index.js'))),
          productionRequestSourceHash: sha(readFileSync(resolve('src/main/services/ai/request.ts'))),
          actualConversationId: turn.conversation.id,
          actualSourceId: source.id,
          originalHash: sha(original),
          originalUnchanged: true,
          reports,
          wire,
          rendererErrors
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
    passed = true
  } finally {
    for (const release of gates.values()) release()
    if (app) {
      try {
        await owner('closeNativeAuxCountEvidence', [directory])
      } catch {
        cleanupFailures.push('AUX_HELPER_CLEANUP_FAILED')
      }
      try {
        await app.close()
      } catch {
        cleanupFailures.push('AUX_APP_CLOSE_FAILED')
      }
    }
    try {
      server.closeAllConnections()
      await new Promise<void>((done) =>
        server.close((error) => {
          if (error) cleanupFailures.push('AUX_SERVER_CLOSE_FAILED')
          done()
        })
      )
    } catch {
      cleanupFailures.push('AUX_SERVER_CLOSE_FAILED')
    }
    try {
      writeFileSync(
        join(directory, 'native-aux-count-execution.json'),
        JSON.stringify({
          passed: passed && !cleanupFailures.length,
          qualityEvaluation: false,
          humanAcceptance: false,
          wire,
          reports,
          failures,
          cleanupFailed: cleanupFailures.length > 0,
          cleanupFailures
        }) + '\n',
        { flag: 'wx' }
      )
    } catch {
      cleanupFailures.push('AUX_EXECUTION_EVIDENCE_WRITE_FAILED')
    }
  }
  // An exception from the main test propagates through finally unchanged. A
  // cleanup-only failure is reported after the normal execution has finished.
  if (cleanupFailures.length) throw new Error('AUX_FIXTURE_CLEANUP_FAILED')
})
