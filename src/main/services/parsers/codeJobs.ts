import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { v7 as uuidv7 } from 'uuid'
import { insertParserProfile } from '../../db/representationMetadata'
import { CODE_EXTS } from '../../../shared/attachments'
import { getSqlite } from '../../db'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { enqueue, registerJobKind, redactedJobFailure, type JobContext } from '../jobs'
import { sourceJobTitle } from '../sourceJobTitle'
import { readParserRecipeSelection, assertParserJobInput } from '../knowledgeHealth/jobInput'
import { captureOriginalAssetBytes } from '../knowledgeHealth/sourceInput'
import { registerRecipe, selectRecipe } from '../knowledgeHealth/processingRecipe'
import { documentComponent } from './documentJobs'
import { DOCUMENT_PROFILE, NATIVE_DOCUMENT_PROFILE, hashFile } from './documentRuntime'
import { DocumentBindingSchema, type DocumentOperation, type DocumentRequestSchema } from './documentProtocol'
import type { z } from 'zod'
import { CODE_CORE_VERSION, CODE_GRAMMARS, CODE_LANGUAGE_BY_EXTENSION } from './codeGrammar'
import { runDocumentStage } from './doclingWorker'
import type { NativeDocumentArtifact } from './nativeDocument'
import { configureInstalledProjectionRecipe, projectParsedSourceJob } from '../ai/projectionJob'
import { payloadHash } from '../../db/derivedPayloads'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const CODE_GRAMMAR_HASH = hash({ core: CODE_CORE_VERSION, grammars: CODE_GRAMMARS, inventory: DOCUMENT_PROFILE.inventoryHash })
export const CODE_PIPELINE_HASH = hash({
  algorithm: 'code-structure',
  version: 1,
  python: DOCUMENT_PROFILE,
  native: NATIVE_DOCUMENT_PROFILE,
  grammar: CODE_GRAMMAR_HASH
})
const capabilities = JSON.stringify({
  components: [DOCUMENT_PROFILE.id, NATIVE_DOCUMENT_PROFILE.id],
  scope: 'local-host-component',
  grammarHash: CODE_GRAMMAR_HASH
})

/** Explicit installed-resource configuration only; never a source-triggered install/download. */
export async function configureInstalledCodeParser(opened: OpenedRepresentationVault): Promise<string> {
  const component = documentComponent()
  for (const store of [component.store, component.nativeStore]) {
    const lease = await store.acquire()
    await lease.release()
  }
  if (
    (await hashFile(join(component.resourcesDir, 'worker.py'))) !== DOCUMENT_PROFILE.workerHash ||
    (await hashFile(join(component.resourcesDir, 'controlled-worker.sb'))) !== DOCUMENT_PROFILE.sandboxHash
  )
    throw new Error('RESOURCE_SCRIPT_MISMATCH')
  const db = opened.connection,
    row = db.prepare('SELECT id FROM parser_profiles WHERE profile_hash=?').get(CODE_PIPELINE_HASH) as { id: string } | undefined
  const id = row?.id ?? uuidv7()
  if (!row)
    insertParserProfile(db, {
      id,
      engine: 'jiwei-code-pipeline',
      packageVersion: '1',
      grammarHash: CODE_GRAMMAR_HASH,
      capabilities,
      hash: CODE_PIPELINE_HASH
    })
  const recipe = registerRecipe(db, { algorithm: 'code-structure', version: 1, parserProfileId: id, embeddingProfileId: null })
  selectRecipe(db, 'code-v1', recipe.id)
  return id
}

/** Real queue-owned source producer. Bodies are transient and are not job results. */
export async function parseCodeJob(opened: OpenedRepresentationVault, ctx: JobContext, component: ReturnType<typeof documentComponent>) {
  return parseCodeInput(opened, ctx, component, false)
}

async function parseCodeInput(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  component: ReturnType<typeof documentComponent>,
  projecting: boolean
) {
  const producerStartedAt = performance.now()
  const guard = ctx.inputGuard,
    execution = ctx.executionLease
  if (!guard || !execution || !guard.proof.parserHash || !guard.proof.persistenceScope) throw new Error('DOCUMENT_JOB_AUTHORITY_REQUIRED')
  const assertCurrent = (): void => {
    ctx.signal?.throwIfAborted()
    assertParserJobInput(guard, opened.connection, opened.vaultId, execution)
  }
  assertCurrent()
  const recipe = readParserRecipeSelection(
    guard,
    opened.connection,
    opened.vaultId,
    execution,
    projecting ? 'code-projection-v1' : 'code-v1'
  ).recipe
  if (
    JSON.stringify(recipe) !== JSON.stringify(guard.proof.recipe) ||
    recipe.config.algorithm !== 'code-structure' ||
    recipe.config.version !== (projecting ? 2 : 1) ||
    (projecting ? recipe.config.embeddingProfileId !== (guard.proof.embedding?.id ?? null) : recipe.config.embeddingProfileId !== null)
  )
    throw new Error('RECIPE_UNAVAILABLE')
  const profile = opened.connection
    .prepare('SELECT engine,package_version,profile_hash,model_hash,grammar_hash,runtime_capabilities FROM parser_profiles WHERE id=?')
    .get(recipe.config.parserProfileId) as
    | {
        engine: string
        package_version: string
        profile_hash: string
        model_hash: string | null
        grammar_hash: string | null
        runtime_capabilities: string
      }
    | undefined
  if (
    !profile ||
    profile.engine !== 'jiwei-code-pipeline' ||
    profile.package_version !== '1' ||
    profile.profile_hash !== CODE_PIPELINE_HASH ||
    profile.model_hash !== null ||
    profile.grammar_hash !== CODE_GRAMMAR_HASH ||
    profile.runtime_capabilities !== capabilities
  )
    throw new Error('PARSER_PROFILE_UNAVAILABLE')
  const deadline = Date.now() + DOCUMENT_PROFILE.limits.wallMs
  const captured = await captureOriginalAssetBytes(opened, guard.proof.original, ctx.signal, 8 * 1024 * 1024)
  assertCurrent()
  const extension = captured.ext.toLowerCase()
  if (!CODE_EXTS.includes(extension)) throw new Error('DOCUMENT_FORMAT_UNAVAILABLE')
  const format =
    extension === 'yml' ? 'yaml' : ['json', 'xml', 'yaml'].includes(extension) ? (extension as 'json' | 'xml' | 'yaml') : 'code'
  const language = format === 'code' ? CODE_LANGUAGE_BY_EXTENSION[extension] : undefined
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
  let exactUtf8 = false
  if (language && captured.bytes.length) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(captured.bytes)
      exactUtf8 = true
    } catch {
      /* Native adapter retains undecidable original-byte mapping. */
    }
  }
  const useSyntax = !!language && captured.bytes.length > 0 && exactUtf8
  const options: Pick<z.infer<typeof DocumentRequestSchema>, 'sourceExtension' | 'language' | 'syntaxUnavailableReason'> = {
    sourceExtension: extension,
    ...(language ? { language } : {}),
    ...(language && !useSyntax
      ? { syntaxUnavailableReason: captured.bytes.length === 0 ? 'EMPTY_INPUT' : 'SOURCE_ENCODING_UNAVAILABLE' }
      : {})
  }
  const resourceStartedAt = performance.now()
  const lease = await (useSyntax ? component.store : component.nativeStore).acquire(ctx.signal).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('RESOURCE_MISSING')
    throw error
  })
  const resourceMs = performance.now() - resourceStartedAt
  try {
    const totals = { cpuSeconds: 0, scratchBytes: 0 },
      diagnostics: Awaited<ReturnType<typeof runDocumentStage>>['diagnostics'][] = []
    const invoke = async (operation: DocumentOperation, inputs: { upstream?: Uint8Array } = {}) => {
      const output = await runDocumentStage(
        opened,
        ctx,
        component,
        operation,
        format,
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
        options
      )
      totals.cpuSeconds += output.diagnostics.cpuSeconds
      totals.scratchBytes += output.diagnostics.scratchBytes
      diagnostics.push(output.diagnostics)
      return output
    }
    const syntax = useSyntax ? await invoke('syntax') : undefined
    const final = await invoke('code-semantic', syntax ? { upstream: syntax.bytes } : {})
    if (!final.bodies) throw new Error('DOCUMENT_BODIES_REQUIRED')
    assertCurrent()
    ctx.progress(projecting ? 0.25 : 1)
    const artifact: NativeDocumentArtifact = {
      version: 'native-input-v2',
      format,
      sourceHash: binding.snapshotHash,
      hash: final.artifactHash,
      bytes: final.bytes
    }
    return {
      artifact,
      ...final.bodies,
      diagnostics: {
        profileHash: CODE_PIPELINE_HASH,
        sourceHash: binding.snapshotHash,
        wallMs: performance.now() - producerStartedAt,
        resourceMs,
        totals,
        stages: diagnostics
      }
    }
  } finally {
    await lease.release()
  }
}

export async function configureInstalledCodeProjection(opened: OpenedRepresentationVault) {
  return configureInstalledProjectionRecipe(opened, {
    prepareParser: () => configureInstalledCodeParser(opened),
    selector: 'code-projection-v1',
    algorithm: 'code-structure',
    version: 2
  })
}

export async function projectCodeJob(opened: OpenedRepresentationVault, ctx: JobContext, component: ReturnType<typeof documentComponent>) {
  const parsed = await parseCodeInput(opened, ctx, component, true)
  if (!parsed.sourceIR.data || !parsed.semanticUnits.data) throw new Error('DOCUMENT_BODIES_REQUIRED')
  const projected = await projectParsedSourceJob(opened, ctx, {
    sourceIR: parsed.sourceIR.data,
    semanticUnits: parsed.semanticUnits.data,
    revisionId: parsed.sourceIR.revisionId,
    recipeSelector: 'code-projection-v1',
    sourceFamily: null
  })
  return { ...parsed, ...projected }
}

export function enqueueCodeProjection(sourceId: string): string {
  return enqueue('code-project', { sourceId }, { dedupeKey: `code-project:${sourceId}` })
}

export function registerCodeProjectionJob(): void {
  registerJobKind<{ sourceId: string }>('code-project', {
    lane: 'background',
    processingOwner: ({ sourceId }) => ({ entityType: 'source', entityId: sourceId }),
    input: ({ sourceId }, vaultId) => ({
      kind: 'parser',
      root: { vaultId, entityType: 'source', entityId: sourceId },
      recipeSelector: 'code-projection-v1'
    }),
    title: ({ sourceId }) => `构建代码与字段检索投影：${sourceJobTitle(sourceId)}`,
    async run(_input, ctx) {
      try {
        ctx.processing?.('projection', 'running')
        const result = await projectCodeJob(
          { connection: getSqlite(), vaultId: ctx.inputGuard!.proof.original.root.vaultId },
          ctx,
          documentComponent()
        )
        ctx.processing?.('projection', 'partial', result.vectors.length, 'CODE_SOURCE_COVERAGE_UNVERIFIED')
        return {
          status: 'partial',
          reasonCode: 'CODE_SOURCE_COVERAGE_UNVERIFIED',
          sourceHash: result.sourceIR.snapshotHash,
          artifactHash: result.artifact.hash,
          parserProfileId: result.sourceIR.parserProfileId,
          recipeId: result.sourceIR.recipeId,
          profileId: result.profileId,
          compatibilityEpoch: result.compatibilityEpoch,
          projectionStatus: result.projectionPlan.result.status,
          logicalBoundaryState: result.logicalBoundaryState,
          logicalBoundaryReasonCode: result.logicalBoundaryReasonCode,
          projections: result.projectionPlan.result.data?.length ?? 0,
          vectors: result.vectors.length,
          vectorUncovered: result.projectionPlan.coverage.uncovered.length,
          actualInputsHash: payloadHash(JSON.stringify(result.projectionPlan.inputs.map((item) => item.input.actualInputHash)))
        }
      } catch (error) {
        const code =
          error instanceof Error &&
          /^(?:DOCUMENT_|RESOURCE_|SOURCE_|PARSER_|RECIPE_|STALE_INPUT|PERMISSION_CHANGED|EMBEDDING_|PROJECTION_|LOCAL_|PROSE_)[A-Z0-9_]*$/.test(
            error.message
          )
            ? error.message
            : 'DOCUMENT_CODE_PROJECTION_FAILED'
        throw Object.assign(redactedJobFailure(error, code), { permanent: !['DOCUMENT_WORKER_BUSY', 'RESOURCE_BUSY'].includes(code) })
      }
    }
  })
}

export function enqueueCodeParse(sourceId: string): void {
  enqueue('code-parse', { sourceId }, { dedupeKey: `code-parse:${sourceId}` })
}
export function registerCodeParseJob(): void {
  registerJobKind<{ sourceId: string }>('code-parse', {
    lane: 'background',
    processingOwner: ({ sourceId }) => ({ entityType: 'source', entityId: sourceId }),
    input: ({ sourceId }, vaultId) => ({
      kind: 'parser',
      root: { vaultId, entityType: 'source', entityId: sourceId },
      recipeSelector: 'code-v1'
    }),
    title: ({ sourceId }) => `解析代码与字段：${sourceJobTitle(sourceId)}`,
    async run(_payload, ctx) {
      if (!ctx.inputGuard) throw new Error('DOCUMENT_JOB_AUTHORITY_REQUIRED')
      try {
        ctx.processing?.('parse', 'running')
        const result = await parseCodeJob(
          { connection: getSqlite(), vaultId: ctx.inputGuard.proof.original.root.vaultId },
          ctx,
          documentComponent()
        )
        ctx.processing?.('parse', 'partial', undefined, 'CODE_SOURCE_COVERAGE_UNVERIFIED')
        return {
          status: result.sourceIR.status,
          reasonCode: 'CODE_SOURCE_COVERAGE_UNVERIFIED',
          sourceHash: result.sourceIR.snapshotHash,
          artifactHash: result.artifact.hash,
          parserProfileId: result.sourceIR.parserProfileId,
          recipeId: result.sourceIR.recipeId,
          nodes: result.sourceIR.data?.nodes.length ?? 0,
          units: result.semanticUnits.data?.length ?? 0,
          profileHash: result.diagnostics.profileHash
        }
      } catch (error) {
        const code =
          error instanceof Error &&
          /^(?:DOCUMENT_|RESOURCE_|SOURCE_|PARSER_|RECIPE_|STALE_INPUT|PERMISSION_CHANGED)[A-Z0-9_]*$/.test(error.message)
            ? error.message
            : 'DOCUMENT_CODE_PARSE_FAILED'
        const safe = redactedJobFailure(error, code)
        Object.assign(safe, { permanent: !['DOCUMENT_WORKER_BUSY', 'RESOURCE_BUSY'].includes(code) })
        throw safe
      }
    }
  })
}
