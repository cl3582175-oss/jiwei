import { app, net, session } from 'electron'
import { appendFileSync, realpathSync, readFileSync, statSync } from 'node:fs'
import { relative, isAbsolute, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { openDatabase, closeDatabase, dataDir, getSqlite } from '../../src/main/db'
import { createModelRequest } from '../../src/main/services/ai/request'
import { getProviderRow } from '../../src/main/services/ai/providers'
import { endpointIdentity } from '../../src/main/services/knowledgeHealth/access'
import { assertSemanticNativeJudgeRuntime } from './ragNativeJudgeRuntime'
import { isSemanticVisualJudgePackageV5, VISUAL_JUDGE_PROTOCOL } from './ragVisualOriginalJudge'
import { createSemanticVisualJudgeBoundary, SEMANTIC_JUDGE_SYSTEM, VISUAL_JUDGE_MAX_PHYSICAL_SENDS } from './ragSemanticVisualJudgeBoundary'
import type { Q8ResumeNetworkFence } from './q8UiResumeEvidence'

type Result = Awaited<ReturnType<ReturnType<typeof createModelRequest>['generate']>>
type Job = {
  id: string
  status: 'running' | 'done' | 'error'
  inputHash: string
  promptHash: string
  result?: Result
  error?: string
  maxPhysicalSends?: 1
}
let active: { job: Job; controller: AbortController; settled: Promise<void> } | undefined
const completed = new Map<string, Job>(),
  visualInputs = new Map<string, { job: Job; providerId: string; inputFileSha256: string }>(),
  hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
let visualBoundary: { providerId: string; endpoint: string; gate: ReturnType<typeof createSemanticVisualJudgeBoundary> } | undefined
function isolated(directory: string) {
  const root = realpathSync(directory)
  if (root !== realpathSync(app.getPath('userData'))) throw new Error('SEMANTIC_JUDGE_ISOLATION_REQUIRED')
  const offset = relative(root, realpathSync(dataDir()))
  if (!offset || isAbsolute(offset) || offset.startsWith('..')) throw new Error('SEMANTIC_JUDGE_ISOLATION_REQUIRED')
  return root
}

/** The dedicated V5 launcher starts with the reviewed Q8 deny-all bootstrap.
 * Only Main's selected provider identity may replace it with the exact owner
 * route. No credential is returned, copied or included in the audit. */
export async function installSemanticVisualJudgeBoundary(input: { directory: string; providerId: string; auditFile: string }) {
  const root = isolated(input.directory),
    auditFile = realpathSync(input.auditFile),
    state = globalThis as unknown as { __q8ResumeNetworkAuditFile?: string; __q8ResumeNetworkFence?: Q8ResumeNetworkFence }
  if (
    visualBoundary ||
    !auditFile.startsWith(root + sep) ||
    !state.__q8ResumeNetworkAuditFile ||
    realpathSync(state.__q8ResumeNetworkAuditFile) !== auditFile ||
    !state.__q8ResumeNetworkFence ||
    state.__q8ResumeNetworkFence.blockedRequests.length
  )
    throw new Error('SEMANTIC_JUDGE_EARLY_BOUNDARY_REQUIRED')
  await openDatabase()
  const provider = getProviderRow(input.providerId)
  if (!provider.enabled || provider.kind !== 'deepseek' || !(JSON.parse(provider.models) as string[]).includes('deepseek-flash'))
    throw new Error('SEMANTIC_JUDGE_PROVIDER_UNAVAILABLE')
  const gate = createSemanticVisualJudgeBoundary(provider.baseUrl, (row) =>
    appendFileSync(auditFile, JSON.stringify(row) + '\n', { mode: 0o600 })
  )
  visualBoundary = { providerId: input.providerId, endpoint: endpointIdentity(provider.baseUrl), gate }
  // One synchronous swap retains the pre-Main optional IPC interception.
  for (const scheme of ['http', 'https']) session.defaultSession.protocol.unhandle(scheme)
  for (const scheme of ['http', 'https'])
    session.defaultSession.protocol.handle(scheme, (request) =>
      gate.handle(request, (original, body) =>
        net.fetch(original.url, {
          method: original.method,
          headers: original.headers,
          body,
          signal: original.signal,
          redirect: 'error',
          bypassCustomProtocolHandlers: true
        })
      )
    )
  return { providerId: input.providerId, origin: gate.origin, endpointHash: gate.endpointHash, ...gate.snapshot() }
}
export function readSemanticVisualJudgeBoundary() {
  if (!visualBoundary) throw new Error('SEMANTIC_JUDGE_EARLY_BOUNDARY_REQUIRED')
  return visualBoundary.gate.snapshot()
}

/** E2E-only, like the Q0 request owner. Credentials, budgets, metering, context
 * planning, timeouts and cancellation stay in the production request layer.
 * A frozen independent input authorizes this evaluation; no product IPC, chat
 * memory, skills, tools or source-reading API is added. */
export async function startSemanticJudge(input: {
  directory: string
  providerId: string
  model: 'deepseek-flash'
  inputPath: string
  inputFileSha256: string
  inputHash: string
}) {
  const root = isolated(input.directory),
    path = realpathSync(input.inputPath)
  if (!path.startsWith(root + sep) || input.model !== 'deepseek-flash') throw new Error('SEMANTIC_JUDGE_INPUT_CHANGED')
  if (active) throw new Error('SEMANTIC_JUDGE_OWNER_BUSY')
  if (statSync(path).size > 1024 * 1024) throw new Error('SEMANTIC_JUDGE_INPUT_CHANGED')
  const bytes = readFileSync(path)
  if (hash(bytes) !== input.inputFileSha256) throw new Error('SEMANTIC_JUDGE_INPUT_CHANGED')
  const frozen = JSON.parse(bytes.toString('utf8')) as { package: { protocol: string }; prompt: string }
  const serialized = JSON.stringify(frozen.package)
  if (
    !['q3-original-text-judge-v2', 'q3-independent-office-judge-v3', 'q3-independent-native-judge-v4', VISUAL_JUDGE_PROTOCOL].includes(
      frozen.package.protocol
    ) ||
    (frozen.package.protocol === VISUAL_JUDGE_PROTOCOL && !isSemanticVisualJudgePackageV5(frozen.package)) ||
    hash(serialized) !== input.inputHash ||
    typeof frozen.prompt !== 'string' ||
    !frozen.prompt.endsWith(serialized) ||
    frozen.prompt.length > 80_000
  )
    throw new Error('SEMANTIC_JUDGE_INPUT_CHANGED')
  const visual = frozen.package.protocol === VISUAL_JUDGE_PROTOCOL,
    previous = visual ? visualInputs.get(input.inputHash) : undefined
  if (previous) {
    if (previous.providerId !== input.providerId || previous.inputFileSha256 !== input.inputFileSha256)
      throw new Error('SEMANTIC_JUDGE_INPUT_CHANGED')
    return { ...previous.job }
  }
  await openDatabase()
  const provider = getProviderRow(input.providerId)
  if (!provider.enabled || provider.kind !== 'deepseek' || !(JSON.parse(provider.models) as string[]).includes(input.model))
    throw new Error('SEMANTIC_JUDGE_PROVIDER_UNAVAILABLE')
  const native = frozen.package.protocol === 'q3-independent-native-judge-v4',
    initialEndpoint = native || visual ? endpointIdentity(provider.baseUrl) : null,
    assertNativeRuntime = () => {
      if (initialEndpoint === null) return
      const current = getProviderRow(input.providerId)
      if (
        !current.enabled ||
        current.kind !== 'deepseek' ||
        endpointIdentity(current.baseUrl) !== initialEndpoint ||
        !(JSON.parse(current.models) as string[]).includes(input.model)
      )
        throw new Error('SEMANTIC_JUDGE_PROVIDER_CHANGED')
      if (native) assertSemanticNativeJudgeRuntime(getSqlite(), input.providerId, initialEndpoint, frozen.package)
    }
  assertNativeRuntime()
  const controller = new AbortController(),
    job: Job = {
      id: randomUUID(),
      status: 'running',
      inputHash: input.inputHash,
      promptHash: hash(frozen.prompt)
    }
  if (visual) {
    if (visualBoundary?.providerId !== input.providerId || visualBoundary.endpoint !== initialEndpoint)
      throw new Error('SEMANTIC_JUDGE_EARLY_BOUNDARY_REQUIRED')
    visualBoundary.gate.activate(job)
    job.maxPhysicalSends = VISUAL_JUDGE_MAX_PHYSICAL_SENDS
  }
  let request: ReturnType<typeof createModelRequest>
  try {
    request = createModelRequest({
      providerId: input.providerId,
      model: input.model,
      effort: 'off',
      system: SEMANTIC_JUDGE_SYSTEM,
      prompt: frozen.prompt,
      signal: controller.signal,
      sensitive: true,
      purpose: 'rag-semantic-independent-judge',
      ...(visual ? { maxPhysicalSends: VISUAL_JUDGE_MAX_PHYSICAL_SENDS } : {}),
      guard: () => {
        isolated(input.directory)
        controller.signal.throwIfAborted()
        if (hash(readFileSync(path)) !== input.inputFileSha256) throw new Error('SEMANTIC_JUDGE_INPUT_CHANGED')
        assertNativeRuntime()
        if (visual) visualBoundary!.gate.assertCurrent(job.id)
      }
    })
  } catch (error) {
    if (visual) visualBoundary!.gate.finish(job.id, 'error')
    throw error
  }
  if (visual) visualInputs.set(input.inputHash, { job, providerId: input.providerId, inputFileSha256: input.inputFileSha256 })
  const settled = request
    .generate('text')
    .then((result) => {
      if (result.toolCalls.length) throw new Error('SEMANTIC_JUDGE_UNEXPECTED_TOOLS')
      job.result = result
      job.status = 'done'
    })
    .catch(() => {
      job.status = 'error'
      job.error = 'SEMANTIC_JUDGE_REQUEST_FAILED'
    })
    .finally(() => {
      completed.set(job.id, { ...job })
      if (visual) visualBoundary!.gate.finish(job.id, job.status === 'done' ? 'done' : 'error')
      if (active?.job.id === job.id) active = undefined
    })
  active = { job, controller, settled }
  return { ...job }
}
export function readSemanticJudge(id: string): Job {
  const job = active?.job.id === id ? active.job : completed.get(id)
  if (!job) throw new Error('SEMANTIC_JUDGE_OWNER_MISSING')
  return { ...job }
}
export async function closeSemanticJudge() {
  if (active) {
    active.controller.abort()
    await active.settled
  }
  closeDatabase()
}
