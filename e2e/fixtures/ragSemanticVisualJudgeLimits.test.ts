import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { semanticJudgeInputsStillMatch } from './ragSemanticOriginal'

const fixture = vi.hoisted(() => ({
  directory: '',
  fail: false,
  defer: false,
  release: (() => {}) as () => void,
  handlers: new Map<string, (request: Request) => Promise<Response>>(),
  requests: [] as { maxPhysicalSends?: number; model: string; purpose?: string; system: string; prompt: string }[]
}))
// Offline owner wiring only: neither Electron nor a database/provider process
// is started. Physical forwarding limits are exercised separately above.
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory },
  net: { fetch: vi.fn() },
  session: {
    defaultSession: {
      protocol: {
        unhandle: vi.fn(),
        handle: (scheme: string, handler: (request: Request) => Promise<Response>) => fixture.handlers.set(scheme, handler)
      }
    }
  }
}))
vi.mock('../../src/main/db', () => ({
  dataDir: () => join(fixture.directory, 'data'),
  openDatabase: async () => {},
  closeDatabase() {},
  getSqlite: vi.fn()
}))
vi.mock('../../src/main/services/ai/providers', () => ({
  getProviderRow: () => ({
    kind: 'deepseek',
    enabled: true,
    models: '["deepseek-flash"]',
    baseUrl: 'https://api.deepseek.com/v1'
  })
}))
vi.mock('../../src/main/services/knowledgeHealth/access', () => ({ endpointIdentity: (value: string) => value }))
vi.mock('./ragNativeJudgeRuntime', () => ({ assertSemanticNativeJudgeRuntime: vi.fn() }))
vi.mock('../../src/main/services/ai/request', () => ({
  createModelRequest: (options: { maxPhysicalSends?: number; model: string; purpose?: string; system: string; prompt: string }) => {
    fixture.requests.push(options)
    return {
      generate: async () => {
        if (fixture.defer)
          await new Promise<void>((resolve) => {
            fixture.release = resolve
          })
        if (fixture.fail) throw new Error('OFFLINE_CONTROLLED_FAILURE')
        return { text: 'offline saved judge response', toolCalls: [], usage: {} }
      }
    }
  }
}))

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
beforeEach(() => {
  vi.resetModules()
  fixture.directory = mkdtempSync(join(tmpdir(), 'rag-v5-limits-'))
  mkdirSync(join(fixture.directory, 'data'))
  fixture.fail = false
  fixture.defer = false
  fixture.handlers.clear()
  fixture.requests.length = 0
  const audit = join(fixture.directory, 'audit.jsonl')
  writeFileSync(audit, '')
  Object.assign(globalThis, { __q8ResumeNetworkAuditFile: audit, __q8ResumeNetworkFence: { blockedRequests: [] } })
})
afterEach(() => {
  rmSync(fixture.directory, { recursive: true, force: true })
  Reflect.deleteProperty(globalThis, '__q8ResumeNetworkAuditFile')
  Reflect.deleteProperty(globalThis, '__q8ResumeNetworkFence')
})
function frozen(index: number, visual = true) {
  const answer = 'offline answer ' + index,
    pack = visual
      ? {
          protocol: 'q3-independent-visual-judge-v5',
          caseId: 'case-' + index,
          original: {
            sourceKey: 'source-' + index,
            format: 'pdf',
            sha256: 'a'.repeat(64),
            referenceSha256: 'b'.repeat(64),
            referenceProtocol: 'q3-independent-original-visual-reference-v1',
            scope: 'complete_observed_visible_layer',
            rasterBytesVerified: false,
            hiddenLayers: 'unscored',
            logicalReadingOrder: 'unscored',
            citationTextRanges: 'unscored',
            humanAccepted: false,
            blindReview: false,
            pages: [{ page: 1, visibleTextBlocks: ['12 kPa'], historicalRasterSha256: 'c'.repeat(64) }]
          },
          answer: { id: 'answer-' + index, content: answer, sha256: hash(answer) },
          citations: [],
          assessment: { citations: null, total: null }
        }
      : { protocol: 'q3-original-text-judge-v2', index },
    serialized = JSON.stringify(pack),
    bytes = JSON.stringify({ package: pack, prompt: 'Frozen independent input: ' + serialized }),
    inputPath = join(fixture.directory, 'input-' + index + '.json')
  writeFileSync(inputPath, bytes, { flag: 'wx' })
  return {
    directory: fixture.directory,
    providerId: 'selected-main-provider',
    model: 'deepseek-flash' as const,
    inputPath,
    inputFileSha256: hash(bytes),
    inputHash: hash(serialized)
  }
}
async function owner() {
  const value = await import('./ragSemanticJudgeOwner')
  await value.installSemanticVisualJudgeBoundary({
    directory: fixture.directory,
    providerId: 'selected-main-provider',
    auditFile: join(fixture.directory, 'audit.jsonl')
  })
  return value
}
async function terminal(value: Awaited<ReturnType<typeof owner>>, id: string) {
  await vi.waitFor(() => expect(value.readSemanticJudge(id).status).not.toBe('running'))
  return value.readSemanticJudge(id)
}

it('wires each of three V5 owners to the production physical cap and reuses a completed invalidated response without a replacement request', async () => {
  const value = await owner(),
    inputs = [frozen(0), frozen(1), frozen(2)],
    ids: string[] = []
  for (const input of inputs) {
    const started = await value.startSemanticJudge(input)
    ids.push((await terminal(value, started.id)).id)
  }
  expect(fixture.requests).toHaveLength(3)
  expect(fixture.requests.every((request) => request.maxPhysicalSends === 1 && request.model === 'deepseek-flash')).toBe(true)
  expect(
    await semanticJudgeInputsStillMatch({ path: join(fixture.directory, 'missing-original.pdf'), originalHash: 'a'.repeat(64) })
  ).toMatchObject({ originalStillMatches: false })
  expect(await value.startSemanticJudge(inputs[0])).toMatchObject({
    id: ids[0],
    status: 'done',
    result: { text: 'offline saved judge response' }
  })
  expect(fixture.requests).toHaveLength(3)
  await expect(value.startSemanticJudge(frozen(3))).rejects.toThrow('SEMANTIC_JUDGE_OWNER_BUDGET_EXCEEDED')
  expect(fixture.requests).toHaveLength(3)
  await value.closeSemanticJudge()
})

it('retains a failed started V5 owner rather than allocating another physical request budget', async () => {
  const value = await owner(),
    input = frozen(0)
  fixture.fail = true
  const started = await value.startSemanticJudge(input)
  expect(await terminal(value, started.id)).toMatchObject({ status: 'error' })
  expect(await value.startSemanticJudge(input)).toMatchObject({ id: started.id, status: 'error' })
  expect(fixture.requests).toHaveLength(1)
  await value.closeSemanticJudge()
})

it('keeps the existing non-V5 owner request options unchanged', async () => {
  const value = await import('./ragSemanticJudgeOwner'),
    input = frozen(0, false),
    started = await value.startSemanticJudge(input)
  await terminal(value, started.id)
  expect(fixture.requests).toHaveLength(1)
  expect(fixture.requests[0].maxPhysicalSends).toBeUndefined()
  await value.closeSemanticJudge()
})

it('preserves the original Request signal through the installed custom protocol and aborts its single forward', async () => {
  const value = await owner(),
    { net } = await import('electron'),
    fetch = vi.mocked(net.fetch),
    input = frozen(0),
    abort = new AbortController(),
    reason = new DOMException('offline cancellation', 'AbortError')
  fixture.defer = true
  const started = await value.startSemanticJudge(input),
    options = fixture.requests[0],
    original = new Request('https://api.deepseek.com/v1/chat/completions', {
      method: 'POST',
      signal: abort.signal,
      body: JSON.stringify({
        model: options.model,
        messages: [
          { role: 'system', content: options.system },
          { role: 'user', content: options.prompt }
        ]
      })
    })
  fetch.mockImplementation(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      })
  )
  const pending = fixture.handlers.get('https')!(original)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  expect(fetch.mock.calls[0][1]?.signal).toBe(original.signal)
  abort.abort(reason)
  await expect(pending).rejects.toBe(reason)
  expect(value.readSemanticVisualJudgeBoundary().physicalSendAttempts).toBe(1)
  fixture.release()
  await terminal(value, started.id)
  expect(await value.startSemanticJudge(input)).toMatchObject({ id: started.id })
  expect(fetch).toHaveBeenCalledTimes(1)
  await value.closeSemanticJudge()
})
