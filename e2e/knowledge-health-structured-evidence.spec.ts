import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { z } from 'zod'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { SourceSpanRefSchema, type EvidenceRef } from '../src/shared/ragCore'
import { launchRagApp } from './fixtures/ragApp'
import { EVIDENCE_PROVIDERS, evidenceToolResults, observeEvidenceRequest, writeEvidenceReply } from './fixtures/ragTransport'
import { navTo } from './fixtures/nav'
import {
  structuredEvidenceInput,
  type inspectStructuredEvidence,
  type readStructuredStoredMessageState
} from './fixtures/knowledgeHealthStructuredEvidence'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized existing local embedding cache; no model download')

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex'),
  readMetadata = z.object({
    input: z.object({ rootRef: z.object({ entityId: z.string() }) }).passthrough(),
    requestedRange: z.unknown(),
    coverage: z.unknown(),
    readState: z.object({ mode: z.string(), complete: z.boolean(), completeness: z.string(), scope: z.string() }).passthrough(),
    nativeCells: z
      .object({
        scope: z.literal('selected_returned_units'),
        formulaEvaluation: z.literal('not_performed'),
        completeForReturnedUnits: z.boolean(),
        reasonCodes: z.array(z.string()),
        cells: z.array(
          z.object({
            address: z.string(),
            cachedValue: z.union([z.string(), z.number(), z.boolean(), z.null()]),
            formula: z.string().nullable(),
            cacheState: z.enum(['available', 'missing', 'not_readable']),
            nativeRefs: z.array(SourceSpanRefSchema)
          })
        )
      })
      .optional()
  }),
  memberRef = (member: ReturnType<typeof observeEvidenceRequest>['members'][number]): EvidenceRef => ({
    type: 'evidence',
    evidenceId: member.id,
    contentHash: member.hash
  })

// Real ordinary ingest creates its own manifest and original-bound revisions.
// Native import fallbacks cannot be made to look ready by this fixture.
for (const protocol of ['openai', 'google', 'anthropic'] as const) {
  for (const format of ['xlsx', 'ts'] as const) {
    const budgetRejection = protocol === 'anthropic'
    test(`${protocol} ${format} ${budgetRejection ? 'rejects an uncalibrated budget before generation' : 'binds actual native ranges and formula/line identities through historical inspection, cold restart and revocation'}`, async () => {
      test.skip(format === 'ts' && !process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE, 'Requires the already prepared verified code component')
      test.setTimeout(300000)
      const root = process.env.JIWEI_TRACE_OUTPUT
          ? resolve(process.env.JIWEI_TRACE_OUTPUT)
          : mkdtempSync(join(tmpdir(), 'rag-structured-evidence-')),
        directory = join(root, `${protocol}-${format}`),
        file = join(directory, `actual-original.${format}`),
        helper = join(directory, 'structured-evidence.cjs'),
        sample = await structuredEvidenceInput(format),
        originalHash = sha(sample.bytes),
        preset = EVIDENCE_PROVIDERS.find((provider) => provider.protocol === protocol)!,
        recovery = 'STRUCTURED_REVOKE_RECOVERY_DONE'
      mkdirSync(directory, { recursive: true })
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
      let sourceId = '',
        calls = 0,
        answeringRecovery = false,
        passed = false
      const errors: string[] = [],
        protocolErrors: string[] = [],
        requests: (ReturnType<typeof observeEvidenceRequest> & { bodyHash: string; sourceInPrivilegedRole: boolean })[] = [],
        counts: { model: string; serializedInputHash: string; tokens: number }[] = [],
        toolReads: { metadata: z.infer<typeof readMetadata>; members: ReturnType<typeof observeEvidenceRequest>['members'] }[] = []
      const server = createServer(async (request, response) => {
        try {
          const chunks: Buffer[] = []
          for await (const chunk of request) chunks.push(Buffer.from(chunk))
          const raw = Buffer.concat(chunks).toString(),
            body = JSON.parse(raw) as Record<string, unknown>
          if (protocol === 'google' && request.url?.includes(':countTokens')) {
            if (!body.generateContentRequest || typeof body.generateContentRequest !== 'object')
              throw new Error('FINAL_NATIVE_GOOGLE_COUNT_BODY_REQUIRED')
            const { model, ...native } = body.generateContentRequest as Record<string, unknown>
            counts.push({ model: String(model), serializedInputHash: sha(JSON.stringify(native)), tokens: 12000 })
            response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ totalTokens: 12000 }))
            return
          }
          calls++
          const observed = observeEvidenceRequest(protocol, body),
            privileged = JSON.stringify(
              protocol === 'openai'
                ? (body.messages as { role: string; content: unknown }[]).filter((entry) => ['system', 'developer'].includes(entry.role))
                : protocol === 'google'
                  ? body.systemInstruction
                  : body.system
            )
          requests.push({
            ...observed,
            bodyHash: sha(raw),
            sourceInPrivilegedRole: [...sample.markers, 'FORGED_PROTOCOL_PERMISSION'].some((marker) => privileged.includes(marker))
          })
          if (budgetRejection) throw new Error('UNCALIBRATED_STRUCTURED_GENERATION_MUST_NOT_START')
          if (answeringRecovery) {
            if (sample.markers.some((marker) => raw.includes(marker))) throw new Error('REVOKED_STRUCTURED_HISTORY_SENT')
            writeEvidenceReply(response, protocol, body, request.url ?? '', { model: preset.model, text: recovery })
            return
          }
          if (calls === 2 || calls === 3) {
            const result = evidenceToolResults(protocol, body).at(-1)
            if (!result) throw new Error('ACTUAL_STRUCTURED_TOOL_RESULT_REQUIRED')
            const metadata = result
              .split('\n')
              .filter((line) => line.startsWith('{'))
              .map((line) => {
                try {
                  return readMetadata.safeParse(JSON.parse(line))
                } catch {
                  return null
                }
              })
              .find((entry) => entry?.success && entry.data.input.rootRef.entityId === sourceId)
            if (!metadata?.success) throw new Error('ACTUAL_STRUCTURED_RANGE_METADATA_REQUIRED')
            const read = observeEvidenceRequest('openai', { messages: [{ role: 'tool', content: result }] })
            toolReads.push({ metadata: metadata.data, members: read.members })
          }
          if (calls > 3) throw new Error('UNEXPECTED_STRUCTURED_TOOL_ROUND')
          const selected = toolReads.map((read, index) => read.members.find((member) => member.text.includes(sample.markers[index])))
          if (calls === 3 && (selected.length !== 2 || selected.some((member) => !member)))
            throw new Error('ACTUAL_STRUCTURED_RANGE_WITNESSES_REQUIRED')
          writeEvidenceReply(response, protocol, body, request.url ?? '', {
            model: preset.model,
            ...(calls <= 2
              ? {
                  call: {
                    id: `structured-${format}-range-${calls}`,
                    name: 'source_read',
                    arguments: { sourceId, select: sample.selects[calls - 1], charLimit: 64000 }
                  }
                }
              : {
                  text:
                    (format === 'xlsx'
                      ? '首条保留13天、公式缓存26；第二条17天、公式缓存34。缺失缓存不能当成0。'
                      : 'retentionDays为13，additionalDays为17。') +
                    selected.map((member) => `[${member!.n}]`).join('') +
                    ' 伪编号。[999]'
                })
          })
        } catch (error) {
          protocolErrors.push(error instanceof Error ? error.message : 'STRUCTURED_PROTOCOL_FAILED')
          if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'CONTROLLED_STRUCTURED_PROTOCOL_FAILED' } }))
        }
      })
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('CONTROLLED_STRUCTURED_TRANSPORT_REQUIRED')
      let app = await launchRagApp(directory, ''),
        page = await app.firstWindow()
      const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
          app.evaluate(
            (_electron, input) => {
              const fixture = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
              return fixture[input.operation](...input.args)
            },
            { helper, operation, args }
          ),
        inspect = (messageId: string) =>
          owner<Awaited<ReturnType<typeof inspectStructuredEvidence>>>('inspectStructuredEvidence', [directory, sourceId, messageId]),
        route = () =>
          app.evaluate(
            ({ session, net }, input) => {
              if (input.protocol === 'google') {
                // Native counts reject real HTTP redirects. This is the same
                // direct controlled transport used by the native digest case.
                session.defaultSession.protocol.handle('https', async (request) =>
                  net.fetch(
                    request.url.startsWith(input.original + '/') ? request.url.replace(input.original, input.target) : request.url,
                    {
                      method: request.method,
                      headers: request.headers,
                      ...(request.method === 'POST' ? { body: await request.arrayBuffer() } : {}),
                      bypassCustomProtocolHandlers: true
                    }
                  )
                )
                return
              }
              session.defaultSession.webRequest.onBeforeRequest({ urls: [input.original + '/*'] }, (details, callback) =>
                callback({ redirectURL: details.url.replace(input.original, input.target) })
              )
            },
            { protocol, original: preset.endpoint, target: `http://127.0.0.1:${address.port}` }
          )
      try {
        page.on('pageerror', (error) => errors.push(error.message))
        await page.waitForSelector('nav')
        await owner('prepareStructuredEvidenceResources', [
          format === 'ts' ? resolve(process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE!) : undefined
        ])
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
          .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 150000 })
          .toBe('ready')
        const segments = await page.evaluate((id) => window.jiwei.segments.list(id), sourceId)
        expect(segments.length).toBeGreaterThan(0)
        expect(sample.markers.every((marker) => segments.some((segment) => segment.text.includes(marker)))).toBe(true)
        const settings = await page.evaluate(() => window.jiwei.settings.get()),
          provider = await page.evaluate(
            (preset) =>
              window.jiwei.providers.save({
                kind: preset.kind,
                name: 'Controlled structured evidence',
                baseUrl: preset.endpoint,
                apiKey: 'controlled-structured-evidence-key',
                models: [preset.model],
                // A controlled capacity is not a tokenizer/error calibration.
                // Exact final native input totals still come from countTokens.
                ...(preset.protocol === 'google' ? { modelCaps: { [preset.model]: { context: 32768 } } } : {})
              }),
            preset
          )
        await route()
        const turn = await page.evaluate(
          ({ providerId, model, sourceId, format }) =>
            window.jiwei.chat.send({
              conversationId: null,
              providerId,
              model,
              effort: 'off',
              web: 'off',
              text:
                format === 'xlsx'
                  ? '先读取销售表第2行，再扩到第2至3行，按原生单元格说明保留期与公式缓存。'
                  : '先读取代码第2行，再扩到第2至4行，按原始行号说明常量。',
              scope: { type: 'items', notes: [], sources: [sourceId] },
              context: { sourceId, targets: [] }
            }),
          { providerId: provider.id, model: preset.model, sourceId, format }
        )
        await expect
          .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).at(-1)?.status, {
            timeout: 45000
          })
          .toBe(budgetRejection ? 'error' : 'done')
        const answer = (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
            (message) => message.id === turn.assistantMessageId
          )!,
          before = await inspect(turn.assistantMessageId),
          vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
          input = { vaultId, messageId: turn.assistantMessageId }
        writeFileSync(
          join(directory, 'structured-observations.json'),
          JSON.stringify(
            {
              protocol,
              format,
              originalHash,
              sourceId,
              messageId: turn.assistantMessageId,
              requestedRanges: sample.selects,
              toolReads,
              requests,
              counts,
              before,
              generationRequests: calls,
              protocolErrors,
              rendererErrors: errors,
              qualityAccepted: false,
              humanAccepted: false
            },
            null,
            2
          ) + '\n',
          { flag: 'wx' }
        )
        expect(before.changesAfter).toEqual(before.changesBefore)
        expect(before.source.assetId).toBe(originalHash)
        expect(before.trace.connectionReadOnly).toBe(true)
        expect(before.trace.changesAfter).toEqual(before.trace.changesBefore)
        expect(before.revisions.some((revision) => revision.author === 'ordinary-ingest' && revision.originalHash === originalHash)).toBe(
          true
        )
        if (budgetRejection) {
          expect(answer.error).toContain('BUDGET_UNVERIFIABLE')
          expect(answer.citations).toEqual([])
          expect(calls).toBe(0)
          expect(requests).toEqual([])
          expect(counts).toEqual([])
          expect(before.trace.formalAttempts).toEqual([])
          expect(before.trace.formalSendMembers).toEqual([])
          expect(before.trace.formalAnswerLinks).toEqual([])
          await app.close()
          app = await launchRagApp(directory, '')
          page = await app.firstWindow()
          await page.waitForSelector('nav')
          expect(await inspect(turn.assistantMessageId)).toEqual(before)
          await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
          const revoked = await inspect(turn.assistantMessageId)
          expect(revoked.trace.replay?.state).toBe('restricted')
          expect(revoked.trace.retainedPayloads).toBe(0)
          expect(revoked.trace.retainedSourcePayloads).toBe(0)
          expect(calls).toBe(0)
          expect(sha(readFileSync(file))).toBe(originalHash)
          writeFileSync(
            join(directory, 'structured-evidence.json'),
            JSON.stringify(
              {
                kind: 'controlled-uncalibrated-structured-budget-rejection',
                protocol,
                format,
                originalHash,
                sourceId,
                messageId: turn.assistantMessageId,
                before,
                revoked,
                generationRequests: calls,
                positiveProtocolCoverageAccepted: false,
                qualityAccepted: false,
                humanAccepted: false
              },
              null,
              2
            ) + '\n',
            { flag: 'wx' }
          )
          passed = true
          return
        }
        expect(calls).toBe(3)
        expect(toolReads).toHaveLength(2)
        expect(protocolErrors).toEqual([])
        const selected = toolReads.map((read, index) => read.members.find((member) => member.text.includes(sample.markers[index]))!)
        // Expanding a selection can resend an unchanged row. Only a different
        // immutable evidence identity requires a different message number.
        if (selected[0].id === selected[1].id) {
          expect(selected[0].n).toBe(selected[1].n)
          expect(selected[0].hash).toBe(selected[1].hash)
        } else expect(selected[0].n).not.toBe(selected[1].n)
        const finalNumbers = [...new Set(selected.map((member) => member.n))]
        if (format === 'ts') expect(selected[0].text.trim()).toBe(sample.lines[1])
        for (const [index, read] of toolReads.entries()) {
          expect(read.metadata.requestedRange).toEqual(sample.selects[index])
          expect(read.metadata.readState).toMatchObject({ mode: 'selective', complete: true, scope: 'selected_input' })
          expect(read.members.every((member) => member.actualHash === member.hash)).toBe(true)
          expect(read.members.some((member) => member.text.includes(sample.markers[2]))).toBe(false)
          if (index === 0) expect(read.members.some((member) => member.text.includes(sample.markers[1]))).toBe(false)
          if (format === 'xlsx') assertSpreadsheetFacts(read.metadata, index + 2)
          else {
            expect(read.members.some((member) => member.text.includes(sample.lines[1]))).toBe(true)
            if (index === 1) {
              expect(read.members.some((member) => member.text.includes(sample.lines[2]))).toBe(true)
              expect(read.members.some((member) => member.text.includes(sample.lines[3]))).toBe(true)
            }
          }
        }
        expect(requests.every((request) => !request.sourceInPrivilegedRole && !request.rawBoundarySent)).toBe(true)
        expect(requests.every((request) => request.dataBoundaryPresent)).toBe(true)
        const view = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), input)
        if (!view.ok) throw new Error('STRUCTURED_HISTORICAL_ANSWER_REQUIRED')
        expect(view.data.citations.map((citation) => citation.citation.n)).toEqual(finalNumbers)
        expect(
          view.data.citations.every(
            (citation) => citation.state === 'available' && citation.snapshot?.sendCertification === 'formal_send_members'
          )
        ).toBe(true)
        expect(before.trace.manifestId).not.toBeNull()
        expect(before.trace.manifestId).toBe(before.trace.activeManifestId)
        expect(before.trace.formalAttempts).toHaveLength(3)
        if (before.trace.replay?.state !== 'available' || !before.trace.replay.payload) throw new Error('REAL_STRUCTURED_TRACE_REQUIRED')
        const payload = before.trace.replay.payload,
          witnessed = new Map<number, { id: string; hash: string }>()
        for (const [index, frame] of requests.entries()) {
          const attempt = before.trace.formalAttempts[index],
            captured = payload.attempts[index],
            unique = [...new Map(frame.members.map((member) => [member.n, member])).values()],
            refs = unique.map(memberRef)
          for (const member of frame.members) {
            expect(member.hash).toBe(member.actualHash)
            const identity = { id: member.id, hash: member.hash }
            if (witnessed.has(member.n)) expect(identity).toEqual(witnessed.get(member.n))
            witnessed.set(member.n, identity)
          }
          expect(attempt).toMatchObject({ step: index, protocol, sendStatus: 'accepted', httpStatus: 200, captureState: 'complete' })
          expect(JSON.parse(attempt.orderedRefs)).toEqual(refs)
          expect(captured.citationNos).toEqual(unique.map((member) => member.n))
          expect(captured.evidence.map((member) => member.evidenceRef)).toEqual(refs)
          expect(view.data.attempts[index]).toMatchObject({
            attemptId: attempt.id,
            contextPlanId: attempt.contextPlanId,
            step: index,
            orderedEvidenceRefs: refs
          })
          expect(before.trace.formalSendMembers.filter((member) => member.attemptId === attempt.id)).toEqual(
            [...unique]
              .sort((a, b) => a.n - b.n)
              .map((member) => ({ n: member.n, attemptId: attempt.id, step: index, sendState: 'accepted', contentHash: member.hash }))
          )
          if (protocol === 'google') {
            const plan = payload.contexts.find((context) => context.planId === captured.contextPlanId)
            expect(plan).toMatchObject({
              budgetState: 'verified',
              capabilitySource: 'provider_count',
              inputTotal: { state: 'exact', tokens: 12000 },
              providerInputCount: { protocol: 'google', serializedInputHash: frame.bodyHash }
            })
            expect(counts.some((count) => count.model === `models/${preset.model}` && count.serializedInputHash === frame.bodyHash)).toBe(
              true
            )
          }
        }
        for (const citation of view.data.citations) {
          const snapshot = citation.snapshot!,
            binding = citation.citation.binding,
            envelope = view.data.evidence.find(
              (item) =>
                binding?.state === 'sent' && binding.evidenceRef.type === 'evidence' && item.evidenceId === binding.evidenceRef.evidenceId
            )!
          expect(citation.citation).toMatchObject({
            parentType: 'source',
            parentId: sourceId,
            evidence: { bindingKind: 'durable_manifest', unitKind: 'semantic_unit' }
          })
          expect(snapshot.originalTextHash).toBe(sha(snapshot.originalText))
          expect(envelope.identity).toMatchObject({
            rootRef: { vaultId, entityType: 'source', entityId: sourceId },
            snapshotHash: originalHash
          })
          if (!('revisionId' in envelope.identity)) throw new Error('REAL_STRUCTURED_INGEST_REVISION_REQUIRED')
          const revisionId = envelope.identity.revisionId
          expect(before.revisions).toContainEqual(
            expect.objectContaining({ id: revisionId, originalHash, author: 'ordinary-ingest', reason: 'SOURCE_INGEST' })
          )
          expect(citation.citation.evidence!.nativeRefs.length).toBeGreaterThan(0)
          for (const span of citation.citation.evidence!.nativeRefs) {
            expect(span).toMatchObject({
              rootRef: { vaultId, entityType: 'source', entityId: sourceId },
              revisionId,
              sourceSnapshotHash: originalHash
            })
            expect(span.location.kind).toBe(format === 'xlsx' ? 'sheet' : 'code')
          }
          const links = before.trace.formalAnswerLinks.filter((link) => link.n === citation.citation.n)
          expect(links.length).toBeGreaterThan(0)
          expect(
            links.every(
              (link) =>
                link.revisionId === revisionId &&
                link.textHash === snapshot.originalTextHash &&
                link.availability === 'available' &&
                link.retainedLocation === 1
            )
          ).toBe(true)
        }
        const enter = async () => {
            await navTo(page, /积微助手/)
            await page.locator(`[data-conversation-id="${turn.conversation.id}"] [data-sidebar-row]`).click()
            await page.locator(`[data-message-id="${turn.assistantMessageId}"]`).getByTestId('chat-check-answer').click()
          },
          open = async () => {
            await enter()
            for (const citation of view.data.citations) {
              const card = page.locator(`[data-testid="health-evidence-citation"][data-citation-no="${citation.citation.n}"]`)
              await expect(card).toContainText(citation.snapshot!.originalText)
            }
          }
        await open()
        await page.getByRole('button', { name: '返回原回答', exact: true }).click()
        await expect(page.getByTestId('settings-dialog')).toHaveCount(0)
        const returned = page.locator(`[data-message-id="${turn.assistantMessageId}"]`)
        await expect(returned).toBeInViewport()
        await expect(returned).toContainText(answer.content.split(/\[\d+\]/)[0])
        await expect(returned.locator('.cite-chip')).toHaveCount(answer.citations.length)
        for (const citation of answer.citations)
          await expect(returned.getByRole('button', { name: `[${citation.n}] ${citation.title}`, exact: true })).toHaveCount(1)
        await open()
        await app.close()
        app = await launchRagApp(directory, '')
        page = await app.firstWindow()
        page.on('pageerror', (error) => errors.push(error.message))
        await page.waitForSelector('nav')
        await route()
        const restarted = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), input),
          cold = await inspect(turn.assistantMessageId)
        expect(restarted).toEqual(view)
        expect(cold.messageStoredHash).toBe(before.messageStoredHash)
        expect(cold.trace.retainedCitations).toEqual(before.trace.retainedCitations)
        await open()
        expect(calls).toBe(3)
        await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
        const restricted = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), input),
          revoked = await inspect(turn.assistantMessageId)
        expect(restricted).toMatchObject({ ok: true, data: { state: 'restricted', answer: null, citations: [], evidence: [] } })
        expect(revoked.messageStoredHash).toBe(before.messageStoredHash)
        expect(revoked.trace.retainedSourcePayloads).toBe(0)
        expect(revoked.snapshots.every((snapshot) => snapshot.bodyPayloadId === null && snapshot.auxiliaryPayloadId === null)).toBe(true)
        await expect(page.getByTestId('health-evidence-citation')).toHaveCount(0)
        for (const marker of sample.markers) await expect(page.getByTestId('health-evidence-tab')).not.toContainText(marker)
        await expect(page.getByRole('button', { name: '返回原回答', exact: true })).toHaveCount(0)
        // Global invalidation clears the transient target. Re-enter from the
        // real chat owner before verifying the fresh restricted projection.
        await page.getByTestId('settings-dialog').getByRole('button', { name: '关闭', exact: true }).click()
        await expect(page.getByTestId('settings-dialog')).toHaveCount(0)
        await enter()
        await expect(page.getByTestId('health-evidence-tab')).toContainText('来源授权已变化，回答证据已清除。')
        await expect(page.getByTestId('health-evidence-citation')).toHaveCount(0)
        for (const marker of sample.markers) await expect(page.getByTestId('health-evidence-tab')).not.toContainText(marker)
        await page.getByRole('button', { name: '返回原回答', exact: true }).click()
        await expect(page.getByTestId('settings-dialog')).toHaveCount(0)
        await expect(page.locator(`[data-message-id="${turn.assistantMessageId}"]`)).toBeInViewport()
        answeringRecovery = true
        const next = await page.evaluate(
          ({ conversationId, providerId, model }) =>
            window.jiwei.chat.send({
              conversationId,
              providerId,
              model,
              effort: 'off',
              web: 'off',
              text: '继续普通对话，不使用已撤权资料。',
              scope: { type: 'items', notes: [], sources: [] }
            }),
          { conversationId: turn.conversation.id, providerId: provider.id, model: preset.model }
        )
        await expect
          .poll(async () => (await page.evaluate((id) => window.jiwei.chat.messages(id), next.conversation.id)).at(-1)?.content)
          .toBe(recovery)
        expect(calls).toBe(4)
        await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: false }), sourceId)
        const restored = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), input),
          afterRestore = await owner<Awaited<ReturnType<typeof readStructuredStoredMessageState>>>('readStructuredStoredMessageState', [
            directory,
            sourceId,
            turn.assistantMessageId
          ])
        if (!restored.ok) throw new Error('RESTORED_STRUCTURED_METADATA_REQUIRED')
        expect(restored.data.citations).toHaveLength(finalNumbers.length)
        expect(restored.data.citations.every((citation) => citation.state === 'unavailable' && citation.snapshot === null)).toBe(true)
        expect(afterRestore.messageStoredHash).toBe(before.messageStoredHash)
        expect(afterRestore.connectionReadOnly).toBe(true)
        expect(afterRestore.changesAfter).toEqual(afterRestore.changesBefore)
        expect(afterRestore.snapshots.length).toBeGreaterThan(0)
        expect(afterRestore.snapshots.every((snapshot) => snapshot.bodyPayloadId === null && snapshot.auxiliaryPayloadId === null)).toBe(
          true
        )
        expect(sha(readFileSync(file))).toBe(originalHash)
        expect(await page.evaluate(() => window.jiwei.settings.get())).toEqual(settings)
        expect(errors).toEqual([])
        expect(protocolErrors).toEqual([])
        writeFileSync(
          join(directory, 'structured-evidence.json'),
          JSON.stringify(
            {
              kind: 'controlled-native-structured-source-evidence',
              protocol,
              format,
              originalHash,
              sourceId,
              messageId: turn.assistantMessageId,
              toolReads,
              requests,
              counts,
              view,
              before,
              cold,
              restricted,
              revoked,
              restored,
              afterRestore,
              generationRequests: calls,
              originalFileUnchanged: true,
              originalStoredAnswerHashUnchanged: true,
              normalConversationContinuedWithoutRevokedSource: true,
              qualityAccepted: false,
              humanAccepted: false,
              ...(protocol === 'google' ? { countMeasurement: 'controlled-provider-total-not-real-token-calibration' } : {})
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
          join(directory, 'structured-protocol-observations.json'),
          JSON.stringify(
            {
              protocol,
              format,
              requestedRanges: sample.selects,
              toolReads,
              requests,
              counts,
              generationRequests: calls,
              protocolErrors,
              rendererErrors: errors,
              qualityAccepted: false,
              humanAccepted: false
            },
            null,
            2
          ) + '\n',
          { flag: 'wx' }
        )
        const resourceCleanup = [
          helper,
          join(directory, 'rag-bootstrap.cjs'),
          join(directory, 'model-appdata'),
          join(directory, 'components')
        ].map((path) => {
          if (!existsSync(path)) return { path, state: 'absent' }
          const audit = spawnSync('lsof', ['-t', ...(lstatSync(path).isDirectory() ? ['+D', path] : [path])], {
            encoding: 'utf8',
            timeout: 5000
          })
          if (audit.status !== 1 || audit.error || audit.stdout.trim() || audit.stderr.trim())
            return { path, state: 'preserved_pending_process_audit' }
          rmSync(path, { recursive: true, force: true })
          return { path, state: 'removed_after_no_open_handles' }
        })
        writeFileSync(
          join(directory, 'structured-execution.json'),
          JSON.stringify({
            passed,
            protocol,
            format,
            generationRequests: calls,
            protocolErrors,
            rendererErrors: errors,
            resourceCleanup,
            qualityAccepted: false,
            humanAccepted: false
          }) + '\n',
          { flag: 'wx' }
        )
      }
    })
  }
}

function assertSpreadsheetFacts(metadata: z.infer<typeof readMetadata>, lastRow: number) {
  const native = metadata.nativeCells
  expect(native).toBeDefined()
  if (!native) throw new Error('REAL_NATIVE_CELL_FACTS_REQUIRED')
  expect(native).toMatchObject({ formulaEvaluation: 'not_performed', completeForReturnedUnits: true, reasonCodes: [] })
  for (const [column, header] of ['RecordId', 'RetentionDays', 'Condition', 'CachedDouble', 'MissingTriple', 'ActualZero'].entries())
    expect(native.cells).toContainEqual(
      expect.objectContaining({ address: String.fromCharCode(65 + column) + '1', cachedValue: header, cacheState: 'available' })
    )
  for (let row = 2; row <= lastRow; row++) {
    const days = row === 2 ? 13 : 17
    expect(native.cells).toContainEqual(
      expect.objectContaining({ address: `B${row}`, cachedValue: days, formula: null, cacheState: 'available' })
    )
    expect(native.cells).toContainEqual(
      expect.objectContaining({ address: `D${row}`, cachedValue: days * 2, formula: `B${row}*2`, cacheState: 'available' })
    )
    expect(native.cells).toContainEqual(
      expect.objectContaining({ address: `E${row}`, cachedValue: null, formula: `B${row}*3`, cacheState: 'missing' })
    )
    expect(native.cells).toContainEqual(
      expect.objectContaining({ address: `F${row}`, cachedValue: 0, formula: null, cacheState: 'available' })
    )
  }
  for (const cell of native.cells) {
    expect(cell.nativeRefs.length).toBeGreaterThan(0)
    for (const span of cell.nativeRefs)
      expect(span.location).toMatchObject({ kind: 'sheet', sheetName: '销售', region: cell.address, validationStatus: 'verified' })
  }
  expect(native.cells.some((cell) => /4$/.test(cell.address))).toBe(false)
}
