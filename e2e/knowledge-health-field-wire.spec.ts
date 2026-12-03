import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { RepresentationView } from '../src/shared/knowledgeHealth'
import type { SourceRef } from '../src/shared/ragCore'
import { launchRagApp } from './fixtures/ragApp'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import {
  installKnowledgeHealthLoopbackRoute,
  readKnowledgeHealthNetworkMeter,
  type NetworkMeter
} from './fixtures/knowledgeHealthNativeNetworkMeter'
import { EVIDENCE_PROVIDERS, evidenceToolResults, writeEvidenceReply } from './fixtures/ragTransport'
import {
  expectedFieldWireMembers,
  fieldWireHash,
  fieldWirePreflightRefusal,
  fieldWireXmlInput,
  readFieldWireBlocks
} from './fixtures/knowledgeHealthFieldWire'
import type { inspectStructuredEvidence } from './fixtures/knowledgeHealthStructuredEvidence'

test.skip(process.env.JIWEI_FIELD_WIRE_TEST !== '1', 'Requires an explicit fresh isolated runtime and existing verified local resources')

test('sends persisted XML field coordinates through real chat source_read after cold restart and refuses revoked reads', async () => {
  test.setTimeout(300_000)
  const output = process.env.JIWEI_FIELD_WIRE_OUTPUT,
    applicationRoot = process.env.JIWEI_RAG_APP_ROOT,
    applicationOutput = process.env.JIWEI_RAG_APP_OUT
  if (!output || !applicationRoot || !applicationOutput || ![output, applicationRoot, applicationOutput].every(isAbsolute))
    throw new Error('FIELD_WIRE_EXPLICIT_CANDIDATE_AND_OUTPUT_REQUIRED')
  if (process.env.JIWEI_IMPORT_PROVIDERS_FROM || process.env.JIWEI_OCR === '1') throw new Error('FIELD_WIRE_NO_PROVIDER_OR_OCR_IMPORT')
  const directory = resolve(output),
    runtime = join(directory, 'runtime'),
    candidate = realpathSync(applicationOutput),
    forbidden = /(?:^|\/)t074-real-quality-live-20261116-v1(?:\/|$)/
  if ([directory, runtime, candidate, realpathSync(applicationRoot)].some((path) => forbidden.test(path)))
    throw new Error('FIELD_WIRE_T074_RUNTIME_FORBIDDEN')
  if (existsSync(join(runtime, 'jiwei-config.json')) || existsSync(join(runtime, 'data', 'jiwei.db')))
    throw new Error('FIELD_WIRE_FRESH_DATABASE_REQUIRED')
  mkdirSync(directory, { recursive: true })
  mkdirSync(runtime, { recursive: true })
  const sample = fieldWireXmlInput(),
    originalHash = fieldWireHash(sample.bytes),
    file = join(directory, 'field-coordinates.xml'),
    helper = join(directory, 'structured-evidence.cjs'),
    preset = EVIDENCE_PROVIDERS.find((provider) => provider.protocol === 'openai')!,
    errors: string[] = [],
    protocolErrors: string[] = [],
    network: NetworkMeter[] = [],
    stops: { pid: number | null; exitCode: number | null; signalCode: string | null }[] = [],
    requests: { phase: string; bodyHash: string; toolResults: string[]; sourceInPrivilegedRole: boolean }[] = [],
    wire: { phase: string; body: string; blocks: ReturnType<typeof readFieldWireBlocks> }[] = []
  writeFileSync(file, sample.bytes, { flag: 'wx', mode: 0o444 })
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthStructuredEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  let app: ElectronApplication | undefined,
    page!: Page,
    sourceId = '',
    phase: 'initial' | 'restart' | 'revoked' = 'initial',
    phaseCalls = 0,
    passed = false
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') throw new Error('FIELD_WIRE_ONLY_CONTROLLED_COMPLETIONS')
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks).toString('utf8'),
        body = JSON.parse(raw) as Record<string, unknown>,
        toolResults = evidenceToolResults('openai', body),
        privileged = JSON.stringify(
          (body.messages as { role: string; content: unknown }[]).filter((message) => ['system', 'developer'].includes(message.role))
        )
      phaseCalls++
      requests.push({
        phase,
        bodyHash: fieldWireHash(raw),
        toolResults,
        sourceInPrivilegedRole: sample.markers.some((value) => privileged.includes(value))
      })
      if (phaseCalls > 2) throw new Error('FIELD_WIRE_UNEXPECTED_TOOL_ROUND')
      if (phase === 'revoked' && sample.markers.some((value) => raw.includes(value))) throw new Error('FIELD_WIRE_REVOKED_SOURCE_SENT')
      if (phaseCalls === 1) {
        writeEvidenceReply(response, 'openai', body, request.url, {
          model: preset.model,
          call: {
            id: 'field-wire-' + phase,
            name: 'source_read',
            arguments: { sourceId, select: { kind: 'all' }, count: 1000, charLimit: 64000 }
          }
        })
        return
      }
      const result = toolResults.at(-1)
      if (!result) throw new Error('FIELD_WIRE_ACTUAL_TOOL_RESULT_REQUIRED')
      if (phase === 'revoked') {
        if (!result.includes('TOOL_EXECUTION_FAILED') || result.includes('selectedNativeFieldCoordinates='))
          throw new Error('FIELD_WIRE_ACTUAL_REJECTION_REQUIRED')
        writeEvidenceReply(response, 'openai', body, request.url, { model: preset.model, text: 'CONTROLLED_FIELD_READ_REJECTED' })
        return
      }
      const blocks = readFieldWireBlocks(result)
      if (!blocks.length || blocks.some((block) => block.hash !== block.actualHash))
        throw new Error('FIELD_WIRE_ACTUAL_FIELD_WITNESSES_REQUIRED')
      wire.push({ phase, body: result, blocks })
      writeEvidenceReply(response, 'openai', body, request.url, {
        model: preset.model,
        text: `CONTROLLED_FIELD_WIRE_RECORDED [${blocks[0].n}]`
      })
    } catch (error) {
      protocolErrors.push(error instanceof Error ? error.message : 'FIELD_WIRE_PROTOCOL_FAILED')
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'CONTROLLED_FIELD_WIRE_PROTOCOL_FAILED' } }))
    }
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('FIELD_WIRE_LOOPBACK_REQUIRED')
  const endpoint = `http://127.0.0.1:${address.port}/v1`,
    auditFile = join(directory, 'network-audit.jsonl'),
    launch = async () => {
      app = await launchRagApp(runtime, '', {
        reuseRetainedModelCache: true,
        denyExternalNetworkUntilRouted: true,
        deniedModelAuditFile: auditFile,
        nativeNetworkMeter: { auditFile, modelRoute: { original: preset.endpoint, endpoint } }
      })
      page = await app.firstWindow()
      page.on('pageerror', (error) => errors.push(error.message))
      await page.waitForSelector('nav')
      await installKnowledgeHealthLoopbackRoute(app, { original: preset.endpoint, endpoint, auditFile })
    },
    owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app!.evaluate(
        (_electron, input) => {
          const fixture = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return fixture[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    close = async () => {
      if (!app) return
      const current = app,
        child = current.process(),
        failures: unknown[] = []
      try {
        network.push(await readKnowledgeHealthNetworkMeter(current))
      } catch (error) {
        failures.push(error)
      }
      try {
        await closeHealthApplication(current)
      } catch (error) {
        failures.push(error)
      }
      stops.push({ pid: child.pid ?? null, exitCode: child.exitCode, signalCode: child.signalCode })
      if (child.exitCode !== null || child.signalCode !== null) app = undefined
      if (failures.length) throw new AggregateError(failures, 'FIELD_WIRE_APP_CLOSE_FAILED')
      expect(child.exitCode).toBe(0)
      expect(child.signalCode).toBeNull()
    },
    readPersisted = async (ref: SourceRef) => {
      const workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
      if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('FIELD_WIRE_ACTIVE_INGEST_REVISION_REQUIRED')
      const view = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref,
        revisionId: workspace.data.activeRevisionId,
        view: 'machine' as const
      })
      if (!view.ok || !view.data.sourceIR || !view.data.unitTexts) throw new Error('FIELD_WIRE_PERSISTED_IR_AND_BODIES_REQUIRED')
      if (view.data.previewId) {
        const released = await page.evaluate(
          (previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }),
          view.data.previewId
        )
        expect(released.ok).toBe(true)
      }
      expect(view.data.units.nextCursor).toBeNull()
      expect(view.data.sourceIR.snapshotHash).toBe(originalHash)
      return view.data
    },
    assertWire = (view: RepresentationView, actual: (typeof wire)[number]) => {
      const expected = expectedFieldWireMembers(view.units.items, view.unitTexts!),
        members = actual.blocks.map(({ text, coordinates }) => ({ text, coordinates })),
        ordered = <T>(items: T[]) => items.map((item) => JSON.stringify(item)).sort(),
        ir = view.sourceIR!,
        native = new Set(
          ir.nodes.flatMap((node) =>
            node.nativeRefs
              .filter((span) => span.location.kind === 'field')
              .map(({ unitId, location }) => JSON.stringify({ unitId, location }))
          )
        )
      expect(expected.length).toBeGreaterThan(0)
      expect(ordered(members)).toEqual(ordered(expected))
      for (const block of actual.blocks)
        for (const coordinate of block.coordinates) expect(native.has(JSON.stringify(coordinate))).toBe(true)
      for (const value of sample.values) expect(actual.blocks.some((block) => block.text.includes(value))).toBe(true)
      const quantityNodes = ir.nodes.filter((node) => ['13', '17'].includes(node.text ?? ''))
      expect(quantityNodes).toHaveLength(2)
      const quantityFields = quantityNodes.map((node) => node.nativeRefs.find((span) => span.location.kind === 'field')!)
      expect(
        quantityFields.every(
          (span) =>
            span.location.kind === 'field' &&
            span.location.start === 0 &&
            span.location.end === 2 &&
            span.location.precision === 'unit' &&
            span.location.validationStatus === 'verified'
        )
      ).toBe(true)
      expect(quantityFields[0].unitId).not.toBe(quantityFields[1].unitId)
      expect(quantityFields[0].location).not.toEqual(quantityFields[1].location)
      for (const span of quantityFields)
        expect(
          actual.blocks
            .flatMap((block) => block.coordinates)
            .filter(
              (coordinate) => coordinate.unitId === span.unitId && JSON.stringify(coordinate.location) === JSON.stringify(span.location)
            ).length
        ).toBeGreaterThan(1)
      const metadata = actual.body
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line))
        .find((entry) => entry.requestedRange)
      expect(metadata.requestedRange).toEqual({ kind: 'all' })
      expect(metadata.next).toBeNull()
      expect(metadata.readState.scope).toBe('selected_input')
      expect(typeof metadata.readState.complete).toBe('boolean')
      expect(actual.body).toContain('仅元数据，不代表原文、推断关系或整份原件覆盖')
      return { expected, quantityFields, metadata }
    },
    send = async (providerId: string) => {
      phaseCalls = 0
      const turn = await page.evaluate(
        ({ sourceId, providerId, model }) =>
          window.jiwei.chat.send({
            conversationId: null,
            providerId,
            model,
            effort: 'off',
            web: 'off',
            text: '用source_read读取所选XML的全部已解析字段，并保留各字段坐标。',
            scope: { type: 'items', notes: [], sources: [sourceId] },
            context: { sourceId, targets: [] }
          }),
        { sourceId, providerId, model: preset.model }
      )
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (message) => message.id === turn.assistantMessageId
            )?.status,
          { timeout: 60_000 }
        )
        .toMatch(/^(done|error)$/)
      const answer = (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
        (message) => message.id === turn.assistantMessageId
      )!
      return { turn, answer }
    }
  let before: RepresentationView | undefined,
    cold: RepresentationView | undefined,
    initialTrace: Awaited<ReturnType<typeof inspectStructuredEvidence>> | undefined,
    coldTrace: Awaited<ReturnType<typeof inspectStructuredEvidence>> | undefined,
    revoked: unknown
  try {
    await launch()
    expect(await page.evaluate(() => window.jiwei.providers.list())).toEqual([])
    await owner('prepareStructuredEvidenceResources', [])
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
    })
    const imported = await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)
    expect(imported.imported).toHaveLength(1)
    sourceId = imported.imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 150_000 })
      .toBe('ready')
    const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!,
      ref = { vaultId: vault.id, entityType: 'source' as const, entityId: sourceId },
      provider = await page.evaluate(
        (preset) =>
          window.jiwei.providers.save({
            kind: preset.kind,
            name: 'Controlled XML field wire',
            baseUrl: preset.endpoint,
            apiKey: 'controlled-field-wire-key',
            models: [preset.model]
          }),
        preset
      )
    before = await readPersisted(ref)
    const first = await send(provider.id)
    expect(first.answer.status).toBe('done')
    expect(phaseCalls).toBe(2)
    assertWire(before, wire[0])
    initialTrace = await owner<Awaited<ReturnType<typeof inspectStructuredEvidence>>>('inspectStructuredEvidence', [
      runtime,
      sourceId,
      first.turn.assistantMessageId
    ])
    expect(initialTrace.connectionReadOnly).toBe(true)
    expect(initialTrace.changesAfter).toEqual(initialTrace.changesBefore)
    expect(initialTrace.revisions).toContainEqual(
      expect.objectContaining({ id: before.revisionId, originalHash, author: 'ordinary-ingest', reason: 'SOURCE_INGEST' })
    )
    expect(initialTrace.trace.formalAttempts).toHaveLength(2)
    expect(
      initialTrace.trace.formalAttempts.every(
        (attempt) =>
          attempt.protocol === 'openai' &&
          attempt.sendStatus === 'accepted' &&
          attempt.httpStatus === 200 &&
          attempt.captureState === 'complete'
      )
    ).toBe(true)
    await close()
    phase = 'restart'
    await launch()
    cold = await readPersisted(ref)
    expect(cold.sourceIR).toEqual(before.sourceIR)
    expect(cold.unitTexts).toEqual(before.unitTexts)
    const second = await send(provider.id)
    expect(second.answer.status).toBe('done')
    expect(phaseCalls).toBe(2)
    assertWire(cold, wire[1])
    coldTrace = await owner<Awaited<ReturnType<typeof inspectStructuredEvidence>>>('inspectStructuredEvidence', [
      runtime,
      sourceId,
      second.turn.assistantMessageId
    ])
    expect(coldTrace.revisions).toEqual(initialTrace.revisions)
    expect(coldTrace.trace.formalAttempts).toHaveLength(2)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
    const restricted = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), {
      vaultId: ref.vaultId,
      messageId: second.turn.assistantMessageId
    })
    expect(restricted).toMatchObject({ ok: true, data: { state: 'restricted', answer: null, citations: [], evidence: [] } })
    phase = 'revoked'
    const denial = await send(provider.id).then(
      () => null,
      (error: unknown) => {
        const refusal = fieldWirePreflightRefusal(error)
        if (!refusal) throw error
        return refusal
      }
    )
    expect(denial).not.toBeNull()
    expect(phaseCalls).toBe(0)
    revoked = { ...denial, phaseCalls }
    expect(wire).toHaveLength(2)
    expect(requests.every((request) => !request.sourceInPrivilegedRole)).toBe(true)
    expect(protocolErrors).toEqual([])
    expect(errors).toEqual([])
    expect(fieldWireHash(readFileSync(file))).toBe(originalHash)
    await close()
    expect(network).toHaveLength(2)
    expect(network.every((meter) => meter.externalDenied === 0 && meter.unknownInputRequests === 0)).toBe(true)
    passed = true
  } finally {
    try {
      await close()
    } finally {
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      writeFileSync(
        join(directory, 'field-wire-evidence.json'),
        JSON.stringify(
          {
            schemaVersion: 'field-wire-native-engineering-v1',
            passed,
            application: {
              root: applicationRoot,
              output: candidate,
              mainHash: fieldWireHash(readFileSync(join(candidate, 'main/index.js')))
            },
            original: { path: file, originalHash, bytes: sample.bytes.length },
            sourceId,
            before,
            cold,
            initialTrace,
            coldTrace,
            revoked,
            requests,
            wire,
            network,
            stops,
            errors,
            protocolErrors,
            realProviderCalled: false,
            semanticQualityAccepted: false,
            humanAccepted: false
          },
          null,
          2
        ) + '\n',
        { flag: 'wx' }
      )
    }
  }
})
