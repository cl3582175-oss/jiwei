import { expect, test, type ElectronApplication } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { writeEvidenceReply } from './fixtures/ragTransport'
import type { NativeDigestReport } from './fixtures/nativeDigestBudgetEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized installed local model, without downloads')

// Bundles the current actual main services. This controlled protocol evidence
// neither certifies real Gemini quality nor replaces complete product UI review.
test('native digest jobs count each real map/reduce wire and retain dependencies, with no generation after count cancellation or revocation', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(240000)
  if (process.env.JIWEI_RAG_APP_OUT && realpathSync(resolve(process.env.JIWEI_RAG_APP_OUT)) !== realpathSync(resolve('out')))
    throw new Error('DIGEST_CURRENT_SOURCE_BUILD_REQUIRED')
  const directory = process.env.JIWEI_TRACE_OUTPUT
    ? resolve(process.env.JIWEI_TRACE_OUTPUT)
    : mkdtempSync(join(tmpdir(), 'rag-native-digest-'))
  const helper = join(directory, 'native-digest-budget-evidence.cjs'),
    file = join(directory, 'native-digest-original.txt')
  const original =
    'NATIVE_DIGEST_ORIGINAL: the retention period is 13 days; approval requires two reviewers. NATIVE_DIGEST_TAIL: all exceptions must be recorded.'
  const model = 'gemini-2.5-flash',
    endpoint = 'https://generativelanguage.googleapis.com/v1beta'
  const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export * from './e2e/fixtures/nativeDigestBudgetEvidence'; export {prepareSemanticEmbeddingResources} from './e2e/fixtures/ragSemanticEvidence'",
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
  const helperHash = sha(readFileSync(helper))
  type Mode = 'bootstrap' | 'summary' | 'outline' | 'cancel' | 'revoke'
  type DigestPhase = 'map' | 'summary' | 'outline' | 'mindmap'
  type Wire = {
    mode: Mode
    kind: 'count' | 'generation'
    hash: string
    systemHash: string
    hasSubmit: boolean
    map: boolean
    originalInInput: boolean
    tailInInput: boolean
    originalInSystem: boolean
    sourceBudgetHashes: string[]
    owner: 'digest_job' | 'ambient' | 'unassigned_digest'
    digestPhase: DigestPhase | null
    selectedInputMarker: boolean
  }
  let mode: Mode = 'bootstrap'
  let selectedUnitIds: string[] = [],
    sourceTitle = ''
  const wire: Wire[] = [],
    gates = new Map<Mode, () => void>(),
    reports: NativeDigestReport[] = [],
    failures: string[] = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', async () => {
      try {
        const body = JSON.parse(raw) as Record<string, unknown>,
          counting = request.url?.includes(':countTokens') ?? false
        const native = counting ? (body.generateContentRequest as Record<string, unknown>) : body
        const { model: _countModel, ...countedInput } = native,
          input = counting ? countedInput : native
        const system = JSON.stringify(input.systemInstruction ?? null)
        const systemText =
          (input.systemInstruction as { parts?: { text?: string }[] } | undefined)?.parts?.map((part) => part.text ?? '').join('\n') ?? ''
        const contents =
          (input.contents as { parts?: { text?: string }[] }[] | undefined)
            ?.flatMap((entry) => entry.parts?.flatMap((part) => part.text ?? []) ?? [])
            .join('\n') ?? ''
        const prefixes: [DigestPhase, string[]][] = [
          ['map', ['你在帮用户通读一份长资料。', 'Read this consecutive part of a long source.']],
          ['summary', ['根据各部分要点写整份资料的总结：', 'Summarize the whole source from these part summaries:']],
          ['outline', ['根据各部分要点起草整份资料的康奈尔笔记提纲：', 'Draft a Cornell outline from the summaries:']],
          ['mindmap', ['根据各部分要点画整份资料的思维导图。', 'Draw a mind map from the part summaries:']]
        ]
        const digestPhase = prefixes.find(([, choices]) => choices.some((prefix) => systemText.startsWith(prefix)))?.[0] ?? null
        const map = digestPhase === 'map',
          hasSubmit = !!(input.tools as { functionDeclarations?: { name: string }[] }[] | undefined)?.some((tool) =>
            tool.functionDeclarations?.some((entry) => entry.name === 'submit')
          )
        const selectedInputMarker =
          selectedUnitIds.some((id) => contents.includes(`[${id}`) || contents.includes(`{${id}}`)) &&
          (map || (!!sourceTitle && contents.includes(`《${sourceTitle}》`)))
        const owned =
          digestPhase !== null &&
          mode !== 'bootstrap' &&
          selectedInputMarker &&
          (map || digestPhase === (mode === 'outline' ? 'outline' : 'summary'))
        const requestOwner: Wire['owner'] = digestPhase === null ? 'ambient' : owned ? 'digest_job' : 'unassigned_digest'
        const requestMode = owned ? mode : 'bootstrap'
        wire.push({
          mode: requestMode,
          kind: counting ? 'count' : 'generation',
          hash: sha(counting ? JSON.stringify(input) : raw),
          systemHash: sha(system),
          map,
          hasSubmit,
          owner: requestOwner,
          digestPhase,
          selectedInputMarker,
          originalInInput: contents.includes('NATIVE_DIGEST_ORIGINAL'),
          tailInInput: contents.includes('NATIVE_DIGEST_TAIL'),
          originalInSystem: system.includes('NATIVE_DIGEST_ORIGINAL'),
          sourceBudgetHashes: map
            ? contents
                .split('\n')
                .flatMap((line) => (/^\[[^\]]+\] /.test(line) ? [sha(JSON.stringify(line.slice(line.indexOf('] ') + 2)))] : []))
            : []
        })
        if (requestOwner === 'unassigned_digest') throw new Error('DIGEST_REQUEST_OWNER_MISMATCH')
        if (counting) {
          if (requestMode === 'cancel' || requestMode === 'revoke')
            await new Promise<void>((release) => {
              gates.set(requestMode, release)
            })
          if (!response.destroyed)
            response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ totalTokens: 4000 }))
          return
        }
        const id = (map ? /^\[([^\s\]]+)/m.exec(contents)?.[1] : /\{([0-9a-f-]{36})\}/.exec(contents)?.[1]) ?? ''
        const text = map
          ? `# Source rules\n- Retention is 13 days and approval needs two reviewers. {${id}}\n- All exceptions must be recorded. {${id}}`
          : requestMode === 'outline'
            ? hasSubmit
              ? 'No submitted tool result'
              : JSON.stringify({
                  rows: [
                    {
                      cue: 'Which rules apply?',
                      body: 'Retention is 13 days, two reviewers approve, and exceptions are recorded.',
                      segmentIds: [id]
                    }
                  ]
                })
            : '# Source summary\n\nRetention is 13 days. Two reviewers approve. All exceptions are recorded.'
        writeEvidenceReply(response, 'google', input, request.url ?? '', { model, text })
      } catch {
        failures.push('CONTROLLED_DIGEST_PROTOCOL_FAILED')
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
    if (!app) throw new Error('DIGEST_APP_OWNER_REQUIRED')
    return app.evaluate(
      (_electron, data) => {
        const probe = process.getBuiltinModule('module').createRequire(data.helper)(data.helper)
        return probe[data.operation](...data.args)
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
        const settings = await window.jiwei.settings.get()
        const provider = await window.jiwei.providers.save({
          kind: 'google',
          name: 'Controlled native digest count',
          baseUrl: endpoint,
          apiKey: 'controlled-native-digest-key',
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
    const source = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), file)).imported[0]
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 120000 })
      .toBe('ready')
    await app.evaluate(
      ({ session, net }, routing) => {
        session.defaultSession.protocol.handle('https', async (request) =>
          net.fetch(request.url.startsWith(routing.endpoint + '/') ? request.url.replace(routing.endpoint, routing.target) : request.url, {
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
          text: 'NATIVE_DIGEST_BOOTSTRAP',
          scope: { type: 'items', notes: [], sources: [sourceId] },
          web: 'off'
        }),
      { providerId, model, sourceId: source.id }
    )
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)?.status)
      .toBe('done')
    const base = { sourceId: source.id, conversationId: turn.conversation.id, providerId, model }
    const beforePreview = wire.length
    const preview = await owner<Awaited<ReturnType<typeof import('./fixtures/nativeDigestBudgetEvidence').nativeDigestPreview>>>(
      'nativeDigestPreview',
      [directory, { ...base, task: 'summary' }]
    )
    expect(preview.estimate).toMatchObject({ batches: null, cost: null })
    expect(preview.description.detail).toContain('价格未知')
    expect(preview.actualBindings.some((binding) => binding.rootRef.entityId === source.id)).toBe(true)
    selectedUnitIds = preview.selectedUnitIds
    sourceTitle = preview.sourceTitle
    expect(selectedUnitIds.length).toBeGreaterThan(0)
    expect(wire).toHaveLength(beforePreview)
    for (const task of ['summary', 'outline'] as const) {
      mode = task
      const jobId = await owner<string>('startNativeDigestEvidence', [directory, { ...base, task }])
      await expect
        .poll(async () => owner<{ status: string }>('nativeDigestStatus', [directory, jobId]).then((row) => row.status), { timeout: 90000 })
        .toBe('done')
      const report = await owner<NativeDigestReport>('finishNativeDigestEvidence', [directory, jobId])
      reports.push(report)
      expect(report.proposalCount).toBe(1)
      expect(report.actualBindings.some((binding) => binding.rootRef.entityId === source.id)).toBe(true)
      expect(report.unavailableCaches).toBe(0)
      expect(report.readerPinsAfter).toBe(report.readerPinsBefore)
      const generations = wire.filter((entry) => entry.mode === task && entry.kind === 'generation')
      const plans = report.records.flatMap((record) => record.plans)
      expect(generations).toHaveLength(task === 'summary' ? 2 : 3)
      expect(plans).toHaveLength(generations.length)
      expect(report.records.filter((record) => record.kind === 'map')).toHaveLength(1)
      const final = report.records.find((record) => record.kind === 'reduce')!
      const actualHashes = new Set(
        final.dependencies.dependencies.flatMap((dependency) =>
          dependency.parent.type === 'snapshot' ? [dependency.parent.originalTextHash] : []
        )
      )
      expect(actualHashes).toEqual(new Set(report.selectedTextHashes))
      expect(final.dependencies.dependencies.some((dependency) => dependency.parent.type === 'artifact')).toBe(true)
      expect(report.deliveredGraphs).toHaveLength(1)
      expect(
        report.deliveredGraphs[0].dependencies.some(
          (dependency) => dependency.parent.type === 'artifact' && dependency.parent.artifactRef === final.dependencies.artifactRef
        )
      ).toBe(true)
      for (const generation of generations) {
        const count = wire
          .slice(0, wire.indexOf(generation))
          .filter((entry) => entry.mode === task && entry.kind === 'count')
          .at(-1)!
        expect(count.hash).toBe(generation.hash)
        const plan = plans.find((entry) => entry.providerInputCount?.serializedInputHash === generation.hash)!
        expect(plan.plan).toMatchObject({
          budgetState: 'verified',
          capabilitySource: 'provider_count',
          inputTotal: { state: 'exact', tokens: 4000 }
        })
        expect(plan.plan.tokenLedger.user.state).toBe('unknown')
        expect(generation.owner).toBe('digest_job')
        expect(generation.selectedInputMarker).toBe(true)
        expect(plan.manifestId).toBe(report.manifestId)
        expect(generation.originalInSystem).toBe(false)
        if (generation.map) {
          expect(generation).toMatchObject({ originalInInput: true, tailInInput: true })
          expect(generation.sourceBudgetHashes).toEqual(plan.evidence.filter((entry) => entry.included).map((entry) => entry.contentHash))
        }
      }
      if (task === 'outline') {
        expect(generations.slice(-2).map((entry) => entry.hasSubmit)).toEqual([true, false])
        expect(generations.at(-1)!.systemHash).not.toBe(generations.at(-2)!.systemHash)
      }
    }
    for (const stopped of ['cancel', 'revoke'] as const) {
      mode = stopped
      const jobId = await owner<string>('startNativeDigestEvidence', [directory, { ...base, task: 'summary' }])
      await expect.poll(() => gates.has(stopped)).toBe(true)
      if (stopped === 'cancel') await owner('cancelNativeDigestEvidence', [directory, jobId])
      else await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), source.id)
      gates.get(stopped)!()
      gates.delete(stopped)
      await expect
        .poll(async () => owner<{ status: string }>('nativeDigestStatus', [directory, jobId]).then((row) => row.status), { timeout: 30000 })
        .toBe(stopped === 'cancel' ? 'canceled' : 'failed')
      const report = await owner<NativeDigestReport>('finishNativeDigestEvidence', [directory, jobId])
      reports.push(report)
      expect(report.proposalCount).toBe(0)
      expect(report.readerPinsAfter).toBe(report.readerPinsBefore)
      expect(report.records).toEqual([])
      expect(report.deliveredGraphs).toEqual([])
      expect(wire.filter((entry) => entry.mode === stopped && entry.kind === 'count')).toHaveLength(1)
      expect(wire.filter((entry) => entry.mode === stopped && entry.kind === 'generation')).toHaveLength(0)
    }
    expect(readFileSync(file, 'utf8')).toBe(original)
    expect(rendererErrors).toEqual([])
    expect(failures).toEqual([])
    writeFileSync(
      join(directory, 'native-digest-budget-evidence.json'),
      JSON.stringify(
        {
          kind: 'controlled-native-digest-engineering',
          qualityEvaluation: false,
          humanAcceptance: false,
          serviceHelperNotCompleteProductUI: true,
          controlledCountNotRealTokenCalibration: true,
          callAssertionsScope: 'actual_digest_jobs',
          ambientRequestsObserved: wire.filter((entry) => entry.owner === 'ambient').length,
          applicationMainHash: sha(readFileSync(resolve('out/main/index.js'))),
          helperHash,
          productionSourceHashes: ['src/main/services/digest.ts', 'src/main/services/ai/request.ts'].map((path) => ({
            path,
            hash: sha(readFileSync(resolve(path)))
          })),
          actualSourceId: source.id,
          actualConversationId: turn.conversation.id,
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
        await owner('closeNativeDigestEvidence', [directory])
      } catch {
        cleanupFailures.push('DIGEST_HELPER_CLOSE_FAILED')
      }
      try {
        await app.close()
      } catch {
        cleanupFailures.push('DIGEST_APP_CLOSE_FAILED')
      }
    }
    server.closeAllConnections()
    await new Promise<void>((done) =>
      server.close((error) => {
        if (error) cleanupFailures.push('DIGEST_SERVER_CLOSE_FAILED')
        done()
      })
    )
    try {
      rmSync(helper, { force: true })
    } catch {
      cleanupFailures.push('DIGEST_TRANSIENT_HELPER_CLEANUP_FAILED')
    }
    writeFileSync(
      join(directory, 'native-digest-budget-execution.json'),
      JSON.stringify({
        passed: passed && !cleanupFailures.length,
        qualityEvaluation: false,
        humanAcceptance: false,
        callAssertionsScope: 'actual_digest_jobs',
        ambientRequestsObserved: wire.filter((entry) => entry.owner === 'ambient').length,
        wire,
        reports,
        failures,
        cleanupFailures
      }) + '\n',
      { flag: 'wx' }
    )
  }
  if (cleanupFailures.length) throw new Error('DIGEST_FIXTURE_CLEANUP_FAILED')
})
