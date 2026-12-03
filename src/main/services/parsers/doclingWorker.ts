import { spawn, execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { performance } from 'node:perf_hooks'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { SourceIRResult, SemanticUnitResult } from '../../../shared/ragCore'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { readParserRecipeSelection, assertParserJobInput, parserGuardProjects } from '../knowledgeHealth/jobInput'
import type { DocumentProjectionSelector } from '../knowledgeHealth/processingRecipe'
import { captureOriginalAssetBytes } from '../knowledgeHealth/sourceInput'
import type { JobContext } from '../jobs'
import {
  type DocumentRuntimeLease,
  DocumentRuntimeStore,
  DOCUMENT_PROFILE,
  DOCUMENT_PIPELINE_HASH,
  NATIVE_DOCUMENT_PROFILE,
  hashFile
} from './documentRuntime'
import { nativeHash, type NativeDocumentArtifact } from './nativeDocument'

import {
  DOCUMENT_PROTOCOL,
  DocumentRequestSchema,
  DocumentTerminalSchema,
  DocumentBindingSchema,
  createDocumentPhaseTracker,
  type DocumentOperation,
  type DocumentBinding
} from './documentProtocol'
const protocol = DOCUMENT_PROTOCOL
const exec = promisify(execFile)
const errorCode = (error: unknown): string =>
  error instanceof Error && /^(DOCLING_|NATIVE_)[A-Z0-9_]+$/.test(error.message)
    ? 'DOCUMENT_' + error.message
    : error instanceof Error &&
        /^(?:DOCUMENT_|RESOURCE_|SOURCE_|STALE_INPUT|PERMISSION_CHANGED|PARSER_|RECIPE_)[A-Z0-9_]*$/.test(error.message)
      ? error.message
      : 'DOCUMENT_PARSE_FAILED'
const terminalSchema = DocumentTerminalSchema
async function scratchSize(directory: string): Promise<number> {
  let size = 0
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('DOCUMENT_SCRATCH_INVALID')
    const path = join(directory, entry.name)
    size += entry.isDirectory() ? await scratchSize(path) : (await lstat(path)).size
    if (size > DOCUMENT_PROFILE.limits.scratchBytes) throw new Error('DOCUMENT_SCRATCH_LIMIT')
  }
  return size
}
/** Real queue-owned transient producer. The caller must never serialize its bodies
 * into jobs.result; persistence/activation is a separate guarded consumer (T035). */
export async function parseDocumentJob(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  component: { store: DocumentRuntimeStore; nativeStore: DocumentRuntimeStore; resourcesDir: string }
) {
  return parseDocumentInput(opened, ctx, component, 'document-v1')
}

export async function parseDocumentProjectionInput(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  component: { store: DocumentRuntimeStore; nativeStore: DocumentRuntimeStore; resourcesDir: string },
  selector: DocumentProjectionSelector = 'document-projection-v1'
) {
  return parseDocumentInput(opened, ctx, component, selector)
}

async function parseDocumentInput(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  component: { store: DocumentRuntimeStore; nativeStore: DocumentRuntimeStore; resourcesDir: string },
  selector: 'document-v1' | DocumentProjectionSelector
) {
  const guard = ctx.inputGuard,
    execution = ctx.executionLease
  if (!guard || !execution || !guard.proof.parserHash || !guard.proof.persistenceScope) throw new Error('DOCUMENT_JOB_AUTHORITY_REQUIRED')
  const assertCurrent = (): void => {
    ctx.signal?.throwIfAborted()
    assertParserJobInput(guard, opened.connection, opened.vaultId, execution)
  }
  assertCurrent()
  const projecting = selector !== 'document-v1'
  const recipe = readParserRecipeSelection(guard, opened.connection, opened.vaultId, execution, selector).recipe
  if (
    JSON.stringify(recipe) !== JSON.stringify(guard.proof.recipe) ||
    recipe.config.algorithm !== 'document-structure' ||
    !(projecting
      ? recipe.config.version === 3 || (recipe.config.version === 4 && recipe.config.prosePolicies?.length)
      : recipe.config.version === 2) ||
    (projecting ? recipe.config.embeddingProfileId !== (guard.proof.embedding?.id ?? null) : recipe.config.embeddingProfileId !== null)
  )
    throw new Error('RECIPE_UNAVAILABLE')
  const profile = opened.connection
    .prepare('SELECT engine,package_version,profile_hash,model_hash,runtime_capabilities FROM parser_profiles WHERE id=?')
    .get(recipe.config.parserProfileId) as
    { engine: string; package_version: string; profile_hash: string; model_hash: string; runtime_capabilities: string } | undefined
  if (
    !profile ||
    profile.engine !== 'jiwei-document-pipeline' ||
    profile.package_version !== '2' ||
    profile.profile_hash !== DOCUMENT_PIPELINE_HASH ||
    profile.model_hash !== DOCUMENT_PIPELINE_HASH ||
    profile.runtime_capabilities !==
      JSON.stringify({ components: [DOCUMENT_PROFILE.id, NATIVE_DOCUMENT_PROFILE.id], scope: 'local-host-component' })
  )
    throw new Error('PARSER_PROFILE_UNAVAILABLE')
  const deadline = Date.now() + DOCUMENT_PROFILE.limits.wallMs
  const captured = await captureOriginalAssetBytes(opened, guard.proof.original, ctx.signal, DOCUMENT_PROFILE.limits.inputBytes)
  assertCurrent()
  const format = ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'bmp', 'webp'].includes(captured.ext)
    ? 'image'
    : captured.ext === 'markdown'
      ? 'md'
      : captured.ext === 'htm'
        ? 'html'
        : captured.ext
  if (!['pdf', 'docx', 'pptx', 'image', 'md', 'html', 'epub', 'doc'].includes(format)) throw new Error('DOCUMENT_FORMAT_UNAVAILABLE')
  if (selector === 'pdf-projection-v1' && format !== 'pdf') throw new Error('DOCUMENT_FORMAT_UNAVAILABLE')
  const binding = DocumentBindingSchema.parse({
    revisionId: uuidv7(),
    rootRef: guard.proof.original.root,
    snapshotHash: guard.proof.original.snapshotHash,
    sourceEpoch: guard.proof.original.sourceEpoch,
    policyEpoch: guard.proof.policyEpoch,
    parserProfileId: recipe.config.parserProfileId!,
    recipeId: recipe.id,
    embeddingProfileId: null
  })
  const lease = await (['pdf', 'image'].includes(format) ? component.store : component.nativeStore).acquire(ctx.signal).catch((error) => {
    const code = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'RESOURCE_MISSING' : errorCode(error)
    throw Object.assign(new Error(code), { permanent: !['RESOURCE_BUSY', 'DOCUMENT_WORKER_BUSY'].includes(code) })
  })
  try {
    const totals = { cpuSeconds: 0, scratchBytes: 0 },
      diagnostics: Awaited<ReturnType<typeof runDocumentStage>>['diagnostics'][] = []
    const invoke = async (operation: DocumentOperation, inputs: { upstream?: Uint8Array; nativeArtifact?: Uint8Array } = {}) => {
      const output = await runDocumentStage(
        opened,
        ctx,
        component,
        operation,
        format as NativeDocumentArtifact['format'],
        captured.bytes,
        binding,
        assertCurrent,
        deadline,
        inputs,
        {
          cpuSeconds: DOCUMENT_PROFILE.limits.cpuSeconds - totals.cpuSeconds,
          scratchBytes: DOCUMENT_PROFILE.limits.scratchBytes - totals.scratchBytes
        },
        lease,
        undefined,
        projecting ? selector : undefined
      )
      totals.cpuSeconds += output.diagnostics.cpuSeconds
      totals.scratchBytes += output.diagnostics.scratchBytes
      diagnostics.push(output.diagnostics)
      return output
    }
    let final: Awaited<ReturnType<typeof runDocumentStage>>
    if (['pdf', 'image', 'docx', 'pptx'].includes(format)) {
      const native = ['docx', 'pptx'].includes(format) ? await invoke('native-evidence') : undefined
      const upstream = await invoke('docling')
      final = await invoke('docling-semantic', { upstream: upstream.bytes, ...(native ? { nativeArtifact: native.bytes } : {}) })
    } else final = await invoke('native-semantic')
    if (!final.bodies) throw new Error('DOCUMENT_BODIES_REQUIRED')
    assertCurrent()
    ctx.progress(projecting ? 0.25 : 1)
    const artifact: NativeDocumentArtifact = {
      version: 'native-document-v3',
      format: format as NativeDocumentArtifact['format'],
      sourceHash: binding.snapshotHash,
      hash: final.artifactHash,
      bytes: final.bytes
    }
    return {
      artifact,
      ...final.bodies,
      diagnostics: { profileHash: DOCUMENT_PIPELINE_HASH, sourceHash: binding.snapshotHash, totals, stages: diagnostics }
    }
  } finally {
    await lease.release()
  }
}

/** Shared main-only supervisor. Every caller must carry an actual live parser job owner. */
export async function runDocumentStage(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  component: { store: DocumentRuntimeStore; nativeStore: DocumentRuntimeStore; resourcesDir: string },
  operation: DocumentOperation,
  format: NativeDocumentArtifact['format'],
  source: Uint8Array,
  binding: DocumentBinding,
  assertCurrent: () => void,
  deadline: number,
  inputs: { upstream?: Uint8Array; nativeArtifact?: Uint8Array },
  budget: { cpuSeconds: number; scratchBytes: number },
  lease: DocumentRuntimeLease,
  codeOptions: Pick<z.infer<typeof DocumentRequestSchema>, 'sourceExtension' | 'language' | 'syntaxUnavailableReason'> = {},
  documentSelector: DocumentProjectionSelector = 'document-projection-v1'
) {
  const requestId = randomUUID(),
    phases = createDocumentPhaseTracker(requestId, operation)
  const code = operation === 'syntax' || operation === 'code-semantic'
  const engine = operation === 'docling' || operation === 'syntax' ? 'docling' : 'native'
  const auxiliaryBytes = Object.values(inputs).reduce((sum, bytes) => sum + (bytes?.length ?? 0), 0)
  const store = engine === 'docling' ? component.store : component.nativeStore,
    profile = store.profile
  const startedAt = Date.now()
  const failureDiagnostics: Record<string, unknown> = { engine, operation }
  let work: string | undefined
  let phase: 'ADMISSION' | 'PREPARE' | 'SPAWN' | 'VERIFY' = 'ADMISSION'
  let cpuLimitKind: 'watchdog' | 'os_signal' | 'terminal_validation' | 'remaining_budget' | null = null
  let maxCpu: number | null = null,
    maxRss: number | null = null
  let childStartedAt: number | null = null,
    elapsedMs: number | null = null
  let exitCode: number | null = null,
    exitSignal: NodeJS.Signals | null = null
  let componentProfileHash: string | null = null
  const measured = (cpu: number | null, rss: number | null) => {
    if (cpu !== null) maxCpu = Math.max(maxCpu ?? 0, cpu)
    if (rss !== null) maxRss = Math.max(maxRss ?? 0, rss)
  }
  const observe = (state: 'completed' | 'failed') => {
    try {
      // Do not detach this method: the queue binds its actual context identity.
      ctx.observeAttempt?.({
        producer: 'document-worker',
        state,
        operation,
        parentPhase: phase,
        lastObservedChildPhase: phases.lastObservedChildPhase,
        phaseSamples: phases.samples,
        cpuLimitKind,
        cpuSeconds: maxCpu,
        elapsedMs,
        maxRSSBytes: maxRss,
        exitCode,
        exitSignal,
        componentProfileHash
      })
    } catch {
      // A diagnostic failure cannot replace the original producer outcome.
    }
  }
  try {
    if (!ctx.inputGuard || !ctx.executionLease) throw new Error('DOCUMENT_JOB_AUTHORITY_REQUIRED')
    assertParserJobInput(ctx.inputGuard, opened.connection, opened.vaultId, ctx.executionLease)
    const proof = ctx.inputGuard.proof
    const projecting = proof.embedding !== null || parserGuardProjects(ctx.inputGuard)
    const selectedRecipe = readParserRecipeSelection(
      ctx.inputGuard,
      opened.connection,
      opened.vaultId,
      ctx.executionLease,
      code ? (projecting ? 'code-projection-v1' : 'code-v1') : projecting ? documentSelector : 'document-v1'
    ).recipe
    if (
      JSON.stringify(selectedRecipe) !== JSON.stringify(proof.recipe) ||
      binding.snapshotHash !== proof.original.snapshotHash ||
      JSON.stringify(binding.rootRef) !== JSON.stringify(proof.original.root) ||
      binding.sourceEpoch !== proof.original.sourceEpoch ||
      binding.policyEpoch !== proof.policyEpoch ||
      binding.recipeId !== selectedRecipe.id ||
      binding.parserProfileId !== selectedRecipe.config.parserProfileId ||
      selectedRecipe.config.algorithm !== (code ? 'code-structure' : 'document-structure') ||
      !(code
        ? selectedRecipe.config.version === (projecting ? 2 : 1)
        : projecting
          ? selectedRecipe.config.version === 3 || (selectedRecipe.config.version === 4 && selectedRecipe.config.prosePolicies?.length)
          : selectedRecipe.config.version === 2) ||
      selectedRecipe.config.embeddingProfileId !== (proof.embedding?.id ?? null)
    )
      throw new Error('DOCUMENT_JOB_AUTHORITY_REQUIRED')
    if (budget.cpuSeconds <= 0) {
      cpuLimitKind = 'remaining_budget'
      throw new Error('DOCUMENT_CPU_LIMIT')
    }
    if (auxiliaryBytes >= budget.scratchBytes) throw new Error('DOCUMENT_SCRATCH_LIMIT')
    const remainingScratch = budget.scratchBytes - auxiliaryBytes
    if (Date.now() >= deadline) throw new Error('DOCUMENT_TIMEOUT')
    await lease.selectEngine(engine)
    componentProfileHash = lease.profileHash
    Object.assign(failureDiagnostics, {
      profileHash: lease.profileHash,
      inventoryHash: lease.inventoryHash,
      sourceHash: binding.snapshotHash,
      scriptHash: engine === 'docling' ? DOCUMENT_PROFILE.workerHash : NATIVE_DOCUMENT_PROFILE.inventoryHash
    })
    phase = 'PREPARE'
    assertCurrent()
    if (
      (engine === 'docling' && (await hashFile(join(component.resourcesDir, 'worker.py'), ctx.signal)) !== DOCUMENT_PROFILE.workerHash) ||
      (await hashFile(join(component.resourcesDir, 'controlled-worker.sb'), ctx.signal)) !== profile.sandboxHash
    )
      throw new Error('RESOURCE_SCRIPT_MISMATCH')
    await mkdir(join(store.root, 'jobs'), { recursive: true, mode: 0o700 })
    work = await mkdtemp(join(store.root, 'jobs', 'document-'))
    const input = join(work, 'input'),
      scratch = join(work, 'scratch')
    await mkdir(input, { mode: 0o700 })
    await mkdir(scratch, { mode: 0o700 })
    await writeFile(join(work, 'deny-canary'), 'sandbox-read-denial', { mode: 0o600, flag: 'wx' })
    await writeFile(join(input, 'source'), source, { mode: 0o400, flag: 'wx' })
    await writeFile(join(input, 'sandbox.sb'), await readFile(join(component.resourcesDir, 'controlled-worker.sb')), {
      mode: 0o400,
      flag: 'wx'
    })
    if ((await hashFile(join(input, 'sandbox.sb'))) !== profile.sandboxHash) throw new Error('RESOURCE_SCRIPT_MISMATCH')
    if (engine === 'docling')
      await writeFile(join(input, 'worker.py'), await readFile(join(component.resourcesDir, 'worker.py')), { mode: 0o400, flag: 'wx' })
    if (
      (await hashFile(join(input, 'source'))) !== binding.snapshotHash ||
      (engine === 'docling' && (await hashFile(join(input, 'worker.py'))) !== DOCUMENT_PROFILE.workerHash)
    )
      throw new Error('SOURCE_INTEGRITY')
    for (const [name, bytes] of Object.entries(inputs))
      if (bytes) {
        if (bytes.length > (name === 'upstream' ? DOCUMENT_PROFILE.limits.artifactBytes : NATIVE_DOCUMENT_PROFILE.limits.artifactBytes))
          throw new Error('DOCUMENT_ARTIFACT_LIMIT')
        await writeFile(join(input, name === 'upstream' ? 'upstream.json' : 'office-native.json'), bytes, { mode: 0o400, flag: 'wx' })
      }
    await chmod(input, 0o500)
    const request = DocumentRequestSchema.parse({
      protocol,
      requestId,
      sourceHash: binding.snapshotHash,
      binding,
      profileHash: lease.profileHash,
      inventoryHash: lease.inventoryHash,
      format,
      sourceBytes: source.length,
      parentPid: process.pid,
      operation,
      ...codeOptions,
      inputs: Object.fromEntries(
        Object.entries(inputs).map(([name, bytes]) => [name, { bytes: bytes!.length, sha256: nativeHash(bytes!) }])
      ),
      budget: { cpuSeconds: budget.cpuSeconds, scratchBytes: remainingScratch }
    })
    assertCurrent()
    if (Date.now() >= deadline) throw new Error('DOCUMENT_TIMEOUT')
    const executable = join(lease.bundle, engine === 'docling' ? 'runtime/bin/python3.12' : NATIVE_DOCUMENT_PROFILE.executable)
    const argv = [
      '-D',
      'EXECUTABLE=' + executable,
      '-D',
      'BUNDLE=' + lease.bundle,
      '-D',
      'INPUT=' + input,
      '-D',
      'SCRATCH=' + scratch,
      '-f',
      join(input, 'sandbox.sb'),
      executable,
      ...(engine === 'docling' ? ['-I', '-S', '-B', join(input, 'worker.py')] : [join(lease.bundle, NATIVE_DOCUMENT_PROFILE.entry)])
    ]
    phase = 'SPAWN'
    const spawningAt = performance.now()
    const child = spawn('/usr/bin/sandbox-exec', argv, {
      cwd: scratch,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...(engine === 'native' ? { ELECTRON_RUN_AS_NODE: '1', UV_THREADPOOL_SIZE: '2' } : {}),
        PATH: '/usr/bin:/bin',
        TMPDIR: scratch,
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONNOUSERSITE: '1',
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
        HF_HUB_DISABLE_TELEMETRY: '1',
        HF_HOME: join(scratch, 'hf'),
        XDG_CACHE_HOME: join(scratch, 'cache'),
        OMP_NUM_THREADS: '2',
        OPENBLAS_NUM_THREADS: '2',
        TOKENIZERS_PARALLELISM: 'false'
      }
    })
    if (child.pid) childStartedAt = spawningAt
    let denials: string[] = [],
      failure: string | undefined,
      hello = false,
      result: z.infer<typeof terminalSchema> | undefined,
      stdout = '',
      stdoutBytes = 0,
      stderrBytes = 0,
      peakScratch = 0,
      watching = false,
      closed = false
    let watchTask: Promise<void> | null = null
    child.once('close', (code, signal) => {
      closed = true
      if (childStartedAt !== null) {
        elapsedMs = Math.max(0, performance.now() - childStartedAt)
        exitCode = code
        exitSignal = signal
      }
    })
    const stderrHash = createHash('sha256')
    const fail = (code: string): void => {
      failure ??= code
      if (!closed && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
    }
    const abort = (): void => fail('DOCUMENT_CANCELED')
    const timeout = setTimeout(() => fail('DOCUMENT_TIMEOUT'), Math.max(1, deadline - Date.now()))
    const watchdog = setInterval(() => {
      if (watching || closed) return
      watching = true
      watchTask = (async () => {
        assertCurrent()
        peakScratch = Math.max(peakScratch, await scratchSize(scratch))
        if (peakScratch > remainingScratch) throw new Error('DOCUMENT_SCRATCH_LIMIT')
        if (child.pid) {
          const { stdout: rss } = await exec('/bin/ps', ['-o', 'rss=', '-o', 'time=', '-p', String(child.pid)], {
            timeout: 1000,
            maxBuffer: 1024
          })
          // A completed child cannot lend its PID to a delayed ps response.
          if (closed) return
          const [rssText, cpuText] = rss.trim().split(/\s+/),
            bytes = Number(rssText) * 1024,
            cpu = cpuText
              ?.split(':')
              .map(Number)
              .reduce((sum, value) => sum * 60 + value, 0)
          if (cpu === undefined || !Number.isFinite(cpu) || cpu < 0) throw new Error('DOCUMENT_CPU_UNKNOWN')
          if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('DOCUMENT_RSS_UNKNOWN')
          measured(cpu, bytes)
          if (maxCpu! > budget.cpuSeconds) {
            cpuLimitKind = 'watchdog'
            throw new Error('DOCUMENT_CPU_LIMIT')
          }
          if (bytes > profile.limits.rssBytes) throw new Error('DOCUMENT_RSS_LIMIT')
        }
      })()
        .catch((error) => {
          if (!closed) fail(errorCode(error))
        })
        .finally(() => {
          watching = false
        })
    }, 1000)
    try {
      if (child.pid) lease.bindChild(child.pid)
      ctx.signal?.addEventListener('abort', abort, { once: true })
      if (ctx.signal?.aborted) abort()
      child.stdout.on('data', (data: Buffer) => {
        stdoutBytes += data.length
        if (stdoutBytes > profile.limits.protocolBytes) {
          fail('DOCUMENT_PROTOCOL_LIMIT')
          return
        }
        stdout += data.toString('utf8')
        for (;;) {
          const end = stdout.indexOf('\n')
          if (end < 0) break
          const line = stdout.slice(0, end)
          stdout = stdout.slice(end + 1)
          try {
            if (closed || failure) throw new Error('invalid')
            const message = JSON.parse(line)
            if (message.type === 'hello') {
              const valid = z
                .strictObject({
                  type: z.literal('hello'),
                  protocol: z.literal(protocol),
                  requestId: z.literal(request.requestId),
                  profileHash: z.literal(lease.profileHash),
                  inventoryHash: z.literal(lease.inventoryHash),
                  operation: z.literal(operation),
                  ...(engine === 'docling' ? { python: z.literal('3.12.13') } : { runtime: z.literal('electron-44.7.0') }),
                  denials: z.array(z.string())
                })
                .parse(message)
              if (
                hello ||
                result ||
                JSON.stringify(valid.denials) !==
                  JSON.stringify([
                    'input_write',
                    'runtime_write',
                    engine === 'docling' ? 'model_write' : 'dependency_write',
                    'ungranted_read',
                    'outbound',
                    'loopback'
                  ])
              )
                throw new Error('invalid')
              denials = valid.denials
              phases.hello()
              hello = true
            } else if (message.type === 'phase') {
              if (closed || failure || !hello || result) throw new Error('invalid')
              phases.observe(message)
              const last = phases.samples.at(-1)!
              measured(last.cpuSeconds, last.maxRSSBytes)
            } else if (message.type === 'progress') {
              z.strictObject({ type: z.literal('progress'), requestId: z.literal(request.requestId), stage: z.literal('parse') }).parse(
                message
              )
              if (!hello || result) throw new Error('invalid')
              ctx.progress(0.35)
            } else if (message.type === 'result') {
              if (!hello || result) throw new Error('invalid')
              const parsed = terminalSchema.parse(message)
              if (
                parsed.requestId !== request.requestId ||
                parsed.sourceHash !== request.sourceHash ||
                parsed.profileHash !== lease.profileHash ||
                parsed.inventoryHash !== lease.inventoryHash ||
                parsed.operation !== operation ||
                JSON.stringify(parsed.binding) !== JSON.stringify(binding)
              )
                throw new Error('invalid')
              phases.terminal()
              result = parsed
              measured(result.cpuSeconds, result.maxRSSBytes)
            } else if (message.type === 'error') {
              z.strictObject({
                type: z.literal('error'),
                protocol: z.literal(protocol),
                code: z.enum([
                  'PROTOCOL_INVALID',
                  'INPUT_LIMIT',
                  'PARENT_MISMATCH',
                  'RUNTIME_MISMATCH',
                  'SOURCE_HASH_MISMATCH',
                  'ISOLATION_FAILED',
                  'DOCUMENT_PARSE_FAILED',
                  'ARTIFACT_LIMIT',
                  'CPU_LIMIT',
                  'SCRATCH_LIMIT',
                  'DOCUMENT_CODE_ENCODING_UNAVAILABLE',
                  'DOCUMENT_GRAMMAR_UNAVAILABLE',
                  'DOCUMENT_CST_NODE_LIMIT',
                  'DOCUMENT_WORKER_FAILED'
                ]),
                stage: z.enum(['BOOTSTRAP', 'IMPORT', 'CONFIGURE', 'CONVERT', 'SERIALIZE']),
                artifactBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
                expandedArtifactBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
                errorType: z.enum([
                  'ImportError',
                  'ModuleNotFoundError',
                  'PermissionError',
                  'ValueError',
                  'RuntimeError',
                  'OSError',
                  'TypeError',
                  'KeyError',
                  'AttributeError',
                  'OtherError'
                ])
              }).parse(message)
              if (result) throw new Error('invalid')
              phases.close()
              if (message.artifactBytes !== undefined) {
                if (message.code !== 'ARTIFACT_LIMIT' || message.stage !== 'SERIALIZE') throw new Error('invalid')
                failureDiagnostics.artifactBytes = message.artifactBytes
              }
              if (message.expandedArtifactBytes !== undefined) {
                if (message.code !== 'ARTIFACT_LIMIT' || message.stage !== 'SERIALIZE') throw new Error('invalid')
                failureDiagnostics.expandedArtifactBytes = message.expandedArtifactBytes
              }
              if (message.code === 'CPU_LIMIT') cpuLimitKind = 'terminal_validation'
              fail('DOCUMENT_' + message.code + '_' + message.stage + '_' + message.errorType.toUpperCase())
            } else throw new Error('invalid')
          } catch {
            fail('DOCUMENT_PROTOCOL_INVALID')
          }
        }
      })
      child.stderr.on('data', (data: Buffer) => {
        stderrBytes += data.length
        stderrHash.update(data)
        if (stderrBytes > profile.limits.stderrBytes) fail('DOCUMENT_STDERR_LIMIT')
      })
      child.stdin.on('error', () => fail('DOCUMENT_PROTOCOL_CLOSED'))
      child.stdin.end(JSON.stringify(request) + '\n')
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (code, signal) => {
          closed = true
          resolve({ code, signal })
        })
      })
      Object.assign(failureDiagnostics, {
        exitCode: exit.code,
        signal: exit.signal,
        elapsedMs: Date.now() - startedAt,
        maxRSSBytes: maxRss,
        cpuSeconds: maxCpu,
        stderrBytes,
        stderrHash: stderrHash.copy().digest('hex'),
        denials
      })
      if (failure) throw new Error(failure)
      if (exit.signal === 'SIGXCPU') {
        cpuLimitKind = 'os_signal'
        throw new Error('DOCUMENT_CPU_LIMIT')
      }
      if (exit.code !== 0 || exit.signal || stdout.trim() || !hello || !result) throw new Error('DOCUMENT_WORKER_CRASH')
      if ((await hashFile(join(input, 'sandbox.sb'))) !== profile.sandboxHash) throw new Error('RESOURCE_SCRIPT_MISMATCH')
      phase = 'VERIFY'
      if (Date.now() >= deadline) throw new Error('DOCUMENT_TIMEOUT')
      assertCurrent()
      await lease.assertCurrent()
      if (
        (await hashFile(join(input, 'source'))) !== binding.snapshotHash ||
        (engine === 'docling' && (await hashFile(join(input, 'worker.py'))) !== DOCUMENT_PROFILE.workerHash)
      )
        throw new Error('SOURCE_INTEGRITY')
      peakScratch = Math.max(peakScratch, await scratchSize(scratch))
      if (peakScratch > remainingScratch) throw new Error('DOCUMENT_SCRATCH_LIMIT')
      const cpuSeconds = maxCpu!,
        maxRSSBytes = maxRss!
      if (cpuSeconds > budget.cpuSeconds) {
        cpuLimitKind = 'terminal_validation'
        throw new Error('DOCUMENT_CPU_LIMIT')
      }
      if (maxRSSBytes > profile.limits.rssBytes) throw new Error('DOCUMENT_RSS_LIMIT')
      const readOutput = async (
        name: 'artifact.json' | 'source-ir.json' | 'semantic-units.json',
        descriptor: { bytes: number; sha256: string }
      ) => {
        const path = join(scratch, name),
          before = await lstat(path, { bigint: true })
        if (
          !before.isFile() ||
          before.isSymbolicLink() ||
          before.size !== BigInt(descriptor.bytes) ||
          (await hashFile(path, ctx.signal)) !== descriptor.sha256
        )
          throw new Error('DOCUMENT_ARTIFACT_INVALID')
        const bytes = await readFile(path),
          after = await lstat(path, { bigint: true })
        if (
          bytes.length !== descriptor.bytes ||
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.mtimeNs !== after.mtimeNs ||
          before.ctimeNs !== after.ctimeNs ||
          nativeHash(bytes) !== descriptor.sha256
        )
          throw new Error('DOCUMENT_ARTIFACT_HASH_MISMATCH')
        return bytes
      }
      if (result.artifactBytes > profile.limits.artifactBytes) throw new Error('DOCUMENT_ARTIFACT_LIMIT')
      const bytes = await readOutput('artifact.json', { bytes: result.artifactBytes, sha256: result.artifactHash })
      const expectsBodies = ['native-semantic', 'docling-semantic', 'code-semantic'].includes(operation)
      if (Boolean(result.bodies) !== expectsBodies) throw new Error('DOCUMENT_PROTOCOL_INVALID')
      let bodies: { sourceIR: SourceIRResult; semanticUnits: SemanticUnitResult } | undefined
      if (result.bodies) {
        const [irBytes, unitBytes] = await Promise.all([
          readOutput('source-ir.json', result.bodies.sourceIR),
          readOutput('semantic-units.json', result.bodies.semanticUnits)
        ])
        // Full shared-schema validation ran in the independently pinned controlled
        // child. Main verifies its actual code/profile, wire and byte receipts and
        // source identities; it does not decode the large raw native artifact again.
        const sourceIR = JSON.parse(
            new TextDecoder('utf8', { fatal: true }).decode(decodeDocumentBody(irBytes, result.bodies.sourceIR))
          ) as SourceIRResult,
          semanticUnits = JSON.parse(
            new TextDecoder('utf8', { fatal: true }).decode(decodeDocumentBody(unitBytes, result.bodies.semanticUnits))
          ) as SemanticUnitResult
        for (const value of [sourceIR, semanticUnits])
          if (
            value.status !== 'partial' ||
            value.reasonCode !==
              (operation === 'code-semantic' ? 'CODE_SOURCE_COVERAGE_UNVERIFIED' : 'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED') ||
            Object.entries(binding).some(([key, expected]) => JSON.stringify(value[key as keyof typeof value]) !== JSON.stringify(expected))
          )
            throw new Error('DOCUMENT_BODY_BINDING_MISMATCH')
        if (
          !sourceIR.data ||
          !semanticUnits.data ||
          sourceIR.data.artifactHash !== result.artifactHash ||
          sourceIR.data.nodes.length !== result.bodies.nodes ||
          semanticUnits.data.length !== result.bodies.units
        )
          throw new Error('DOCUMENT_BODY_BINDING_MISMATCH')
        bodies = { sourceIR, semanticUnits }
      }
      assertCurrent()
      if (Date.now() >= deadline) throw new Error('DOCUMENT_TIMEOUT')
      observe('completed')
      return {
        bytes,
        artifactHash: result.artifactHash,
        bodies,
        diagnostics: {
          engine,
          operation,
          denials,
          exitCode: exit.code,
          signal: exit.signal,
          stderrBytes,
          stderrHash: stderrHash.digest('hex'),
          maxRSSBytes,
          cpuSeconds,
          scratchBytes: auxiliaryBytes + peakScratch,
          profileHash: lease.profileHash,
          inventoryHash: lease.inventoryHash,
          sourceHash: binding.snapshotHash,
          upstreamArtifactHash: result.artifactHash,
          protocol
        }
      }
    } finally {
      clearTimeout(timeout)
      clearInterval(watchdog)
      ctx.signal?.removeEventListener('abort', abort)
      if (!closed && child.pid) {
        fail('DOCUMENT_INTERRUPTED')
        await new Promise<void>((resolve) =>
          child.once('close', () => {
            closed = true
            resolve()
          })
        )
      }
      await watchTask
      phases.close()
    }
  } catch (error) {
    // The child has closed and any in-flight sampler has settled. Never copy
    // arbitrary Error diagnostics into this strict, main-owned observation.
    observe('failed')
    Object.assign(failureDiagnostics, { cpuSeconds: maxCpu, maxRSSBytes: maxRss, elapsedMs })
    const safeType =
      error instanceof Error && ['Error', 'TypeError', 'RangeError', 'ZodError'].includes(error.name) ? error.name.toUpperCase() : 'ERROR'
    const code = errorCode(error) === 'DOCUMENT_PARSE_FAILED' ? 'DOCUMENT_PARENT_' + phase + '_' + safeType : errorCode(error)
    throw Object.assign(new Error(code), {
      documentDiagnostics: failureDiagnostics,
      permanent: code !== 'DOCUMENT_WORKER_BUSY' && code !== 'RESOURCE_BUSY',
      temporary: code === 'DOCUMENT_WORKER_BUSY' || code === 'RESOURCE_BUSY'
    })
  } finally {
    if (work) {
      await chmod(join(work, 'input'), 0o700).catch(() => {})
      await rm(work, { recursive: true, force: true })
    }
  }
}
import { decodeDocumentBody } from './documentBodyWire'
