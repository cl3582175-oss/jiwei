import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import type { inspectDocumentCpuJob } from './fixtures/documentCpuDiagnostics'

const enabled = process.env.JIWEI_DOCUMENT_CPU_DIAGNOSTIC === '1'
test.skip(!enabled, 'Explicit isolated diagnostic run only; it cannot certify Q0 quality')

test('an actual large-document ingest retains a source-bound CPU diagnostic while the prior active index continues serving', async () => {
  // Includes ordinary legacy extraction and the unchanged bounded document
  // worker. This observer deadline does not alter any production resource cap.
  test.setTimeout(22 * 60_000)
  const input = process.env.JIWEI_DOCUMENT_LARGE_FIXTURE,
    components = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE
  if (!input || !components) throw new Error('EXISTING_APPROVED_DOCUMENT_AND_COMPONENTS_REQUIRED')
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-document-cpu-diagnostic-')),
    helper = join(directory, 'document-cpu-diagnostics.cjs'),
    sentinel = join(directory, 'previous-active.txt'),
    marker = 'PREVIOUS_ACTIVE_CPU_DIAGNOSTIC_SOURCE',
    sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex'),
    originalHash = sha(readFileSync(input))
  mkdirSync(directory, { recursive: true })
  writeFileSync(sentinel, marker + ': an already active source remains readable when another document fails.', { flag: 'wx' })
  await build({
    entryPoints: ['e2e/fixtures/documentCpuDiagnostics.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  const app = await launchRagApp(directory, ''),
    page = await app.firstWindow(),
    observations: { at: string; state: Awaited<ReturnType<typeof inspectDocumentCpuJob>> }[] = [],
    rendererErrors: string[] = []
  let passed = false,
    importedSourceId: string | null = null,
    lastObserved: Awaited<ReturnType<typeof inspectDocumentCpuJob>> | null = null
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const fixture = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return fixture[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = (sourceId: string) => owner<ReturnType<typeof inspectDocumentCpuJob>>('inspectDocumentCpuJob', [directory, sourceId])
  try {
    page.on('pageerror', (error) => rendererErrors.push(error.message))
    await page.waitForSelector('nav')
    await owner('assertSemanticEmbeddingResources', [])
    await owner('installDocumentEvidenceComponents', [resolve(components)])
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
    })
    const previous = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), sentinel)).imported[0]
    await expect
      .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id).then((status) => status.serving), previous.id), {
        timeout: 120_000
      })
      .toBe('ready')
    const before = await inspect(previous.id)
    expect(before.active).not.toBeNull()
    expect(before.documentConfigured, 'The actual current document producer must be configured before the large import').toBe(true)
    const imported = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), resolve(input))).imported[0]
    importedSourceId = imported.id
    await expect
      .poll(
        async () => {
          const state = await inspect(imported.id)
          lastObserved = state
          observations.push({ at: new Date().toISOString(), state })
          writeFileSync(join(directory, 'document-cpu-observations.json'), JSON.stringify(observations, null, 2) + '\n')
          return ['done', 'failed', 'canceled'].includes(state.job?.status ?? '')
        },
        { timeout: 19 * 60_000, intervals: [1000, 5000, 15_000] }
      )
      .toBe(true)
    const terminal = await inspect(imported.id)
    expect(terminal.readonly).toBe(true)
    expect(terminal.changesAfter).toEqual(terminal.changesBefore)
    expect(terminal.original?.assetId).toBe(originalHash)
    expect(terminal.providers).toBe(0)
    expect(terminal.usage).toBe(0)
    expect(terminal.limits).toEqual({ cpuSeconds: 1080, wallMs: 600000, rssBytes: 4294967296 })
    // This is a diagnosis of the observed Q0 failure, not a passing large-book
    // quality score. A different outcome must be reviewed explicitly.
    expect(terminal.job).toMatchObject({ status: 'failed', error: 'DOCUMENT_CPU_LIMIT' })
    expect(terminal.job?.result).toMatchObject({ schema: 'job-attempt-failure-v1' })
    const diagnostic = terminal.job?.result
    if (!diagnostic || !terminal.job) throw new Error('ACTUAL_OWNED_DOCUMENT_CPU_DIAGNOSTIC_REQUIRED')
    expect(diagnostic.binding).toMatchObject({
      jobId: terminal.job.id,
      attempt: terminal.job.attempts,
      root: { entityType: 'source', entityId: imported.id },
      sourceHash: originalHash
    })
    expect(diagnostic.binding.parserHash).toMatch(/^[a-f0-9]{64}$/)
    expect(diagnostic.failure.state).toBe('failed')
    expect(diagnostic.failure.cpuLimitKind).not.toBeNull()
    if (diagnostic.failure.cpuLimitKind !== 'remaining_budget')
      expect(diagnostic.failure.componentProfileHash).toBe(
        ['docling', 'syntax'].includes(diagnostic.failure.operation)
          ? terminal.componentProfiles.docling
          : terminal.componentProfiles.native
      )
    if (diagnostic.failure.cpuLimitKind === 'remaining_budget') {
      expect(diagnostic.failure.cpuSeconds).toBeNull()
      expect(diagnostic.completedStages.some((stage) => stage.cpuSeconds !== null && stage.cpuSeconds > 0)).toBe(true)
    } else if (['docling', 'syntax'].includes(diagnostic.failure.operation)) {
      expect(diagnostic.failure.phaseSamples.length).toBeGreaterThan(0)
      expect(diagnostic.failure.lastObservedChildPhase).toBe(diagnostic.failure.phaseSamples.at(-1)!.phase)
      expect(diagnostic.failure.phaseSamples.some((sample) => sample.cpuSeconds !== null)).toBe(true)
    } else {
      // The unchanged native Node component does not emit Python phase facts.
      // Its real operation/counters remain usable without inventing phases.
      expect(diagnostic.failure.phaseSamples).toEqual([])
      expect(diagnostic.failure.lastObservedChildPhase).toBeNull()
    }
    expect(terminal.revisions).toEqual([])
    expect(terminal.active).toEqual(before.active)
    const hits = await page.evaluate(
      ({ marker, sourceId }) => window.jiwei.knowledge.search(marker, { type: 'items', notes: [], sources: [sourceId] }, 8),
      { marker, sourceId: previous.id }
    )
    expect(hits.some((hit) => hit.text.includes(marker))).toBe(true)
    expect(sha(readFileSync(input))).toBe(originalHash)
    expect(rendererErrors).toEqual([])
    writeFileSync(
      join(directory, 'document-cpu-diagnostic.json'),
      JSON.stringify(
        { before, terminal, oldSourceStillRetrieved: true, originalHash, qualityAccepted: false, humanAccepted: false },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
    passed = true
  } finally {
    if (!passed && importedSourceId) {
      // Capture the queue's actual last state while its owner still runs. An
      // observer deadline is not a product failure or a CPU-limit receipt.
      lastObserved = await inspect(importedSourceId).catch(() => lastObserved)
    }
    await app.close()
    writeFileSync(
      join(directory, 'document-cpu-execution.json'),
      JSON.stringify({
        passed,
        outcome: passed
          ? 'source_bound_cpu_failure_observed'
          : lastObserved?.job && !['done', 'failed', 'canceled'].includes(lastObserved.job.status)
            ? 'observer_stopped_before_product_terminal'
            : 'diagnostic_assertion_not_satisfied',
        lastObserved,
        qualityAccepted: false,
        humanAccepted: false,
        processCleanupPending: true,
        rendererErrors
      }) + '\n',
      { flag: 'wx' }
    )
  }
})
