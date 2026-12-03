import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { insertParserProfile } from '../../db/representationMetadata'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SourceIRSchema, SemanticUnitSchema, semanticUnitSourceSpans } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { configureInstalledProjectionRecipe, projectParsedSourceJob } from '../ai/projectionJob'
import { captureJobWorkerBuild, runInWorker, registerJobKind, enqueue, redactedJobFailure, type JobContext } from '../jobs'
import { readParserRecipeSelection, assertParserJobInput } from '../knowledgeHealth/jobInput'
import { captureOriginalAssetBytes } from '../knowledgeHealth/sourceInput'
import { NativeIRContextSchema, readNativeArtifact } from './nativeDocument'
import { sourceJobTitle } from '../sourceJobTitle'

const workerCapabilities = z.strictObject({
  protocol: z.literal('jiwei-table-units-v1'),
  formats: z.tuple([z.literal('xlsx'), z.literal('csv')])
})
const capabilitiesSchema = z.strictObject({
  protocol: z.literal('jiwei-table-pipeline-v1'),
  formats: workerCapabilities.shape.formats,
  workerBuildHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
})

/** Explicit installed utility/model configuration. It performs no source work
 * or installation and cannot substitute for a queue-issued source lease. */
export async function configureInstalledTableProjection(opened: OpenedRepresentationVault) {
  const build = captureJobWorkerBuild()
  return configureInstalledProjectionRecipe(opened, {
    selector: 'table-projection-v1',
    algorithm: 'table-structure',
    version: 1,
    assertParserCurrent: build.assertCurrent,
    prepareParser: async () => {
      build.assertCurrent()
      const supported = workerCapabilities.parse(await runInWorker('tableUnitCapabilities', {}, undefined, undefined, build.hash))
      build.assertCurrent()
      const capabilities = JSON.stringify(capabilitiesSchema.parse({ protocol: 'jiwei-table-pipeline-v1', formats: supported.formats })),
        profileHash = payloadHash(capabilities),
        db = opened.connection,
        existing = db.prepare('SELECT id FROM parser_profiles WHERE profile_hash=?').get(profileHash) as { id: string } | undefined,
        id = existing?.id ?? uuidv7()
      if (!existing) insertParserProfile(db, { id, engine: 'jiwei-table-pipeline', packageVersion: '1', capabilities, hash: profileHash })
      return id
    }
  })
}

const resultSchema = z.strictObject({
  nativeArtifact: z.strictObject({
    version: z.literal('native-input-v2'),
    format: z.enum(['xlsx', 'csv']),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength <= 64 * 1024 * 1024)
  }),
  sourceIR: SourceIRSchema,
  semanticUnits: z.array(SemanticUnitSchema).max(100000)
})

/** Real queue-owned original snapshot and table-specific parser stage. A caller
 * cannot turn a path, a parsed object or a recipe into source/model permission. */
export async function projectTableJob(opened: OpenedRepresentationVault, ctx: JobContext) {
  const guard = ctx.inputGuard,
    execution = ctx.executionLease
  if (!guard || !execution || !guard.proof.parserHash || !guard.proof.persistenceScope) throw new Error('TABLE_JOB_AUTHORITY_REQUIRED')
  const assertCurrent = () => {
    ctx.signal?.throwIfAborted()
    assertParserJobInput(guard, opened.connection, opened.vaultId, execution)
  }
  assertCurrent()
  const recipe = readParserRecipeSelection(guard, opened.connection, opened.vaultId, execution, 'table-projection-v1').recipe
  if (
    JSON.stringify(recipe) !== JSON.stringify(guard.proof.recipe) ||
    recipe.config.algorithm !== 'table-structure' ||
    recipe.config.version !== 1 ||
    recipe.config.prosePolicy ||
    recipe.config.prosePolicies ||
    recipe.config.embeddingProfileId !== (guard.proof.embedding?.id ?? null)
  )
    throw new Error('RECIPE_UNAVAILABLE')
  const profile = opened.connection.prepare('SELECT * FROM parser_profiles WHERE id=?').get(recipe.config.parserProfileId) as
    | {
        engine: string
        package_version: string
        model_hash: string | null
        grammar_hash: string | null
        runtime_capabilities: string
        profile_hash: string
      }
    | undefined
  if (
    !profile ||
    profile.engine !== 'jiwei-table-pipeline' ||
    profile.package_version !== '1' ||
    profile.model_hash !== null ||
    profile.grammar_hash !== null ||
    payloadHash(profile.runtime_capabilities) !== profile.profile_hash
  )
    throw new Error('PARSER_PROFILE_UNAVAILABLE')
  capabilitiesSchema.parse(JSON.parse(profile.runtime_capabilities))
  const build = captureJobWorkerBuild()
  const check = () => {
    assertCurrent()
    build.assertCurrent()
  }
  check()
  const captured = await captureOriginalAssetBytes(opened, guard.proof.original, ctx.signal),
    format = captured.ext.toLowerCase()
  check()
  if (format !== 'xlsx' && format !== 'csv') throw new Error('TABLE_FORMAT_UNAVAILABLE')
  const context = NativeIRContextSchema.parse({
      rootRef: guard.proof.original.root,
      snapshotHash: guard.proof.original.snapshotHash,
      revisionId: uuidv7(),
      parserProfileId: recipe.config.parserProfileId
    }),
    directory = await mkdtemp(join(tmpdir(), 'jiwei-table-snapshot-'))
  let raw: unknown
  try {
    check()
    const path = join(directory, `original.${format}`)
    await writeFile(path, captured.bytes, { mode: 0o400, flag: 'wx' })
    check()
    raw = await ctx.worker(
      format === 'xlsx' ? 'parseXlsx' : 'parseCsv',
      {
        path,
        name: `original.${format}`,
        nativeArtifact: true,
        tableStructure: true,
        sourceIRContext: context
      },
      ctx.signal,
      build.hash
    )
    check()
  } finally {
    // runInWorker waits for the real task terminal reply/worker exit, including
    // cancellation, so no parser still owns this snapshot when it is removed.
    await rm(directory, { recursive: true, force: true, maxRetries: 2 })
  }
  check()
  const candidate = raw as { sourceIR?: { nodes?: { text?: string | null }[] }; semanticUnits?: unknown[] } | undefined
  if (
    (Array.isArray(candidate?.sourceIR?.nodes) &&
      (candidate.sourceIR.nodes.length > 100000 ||
        candidate.sourceIR.nodes.reduce((n, node) => n + (typeof node.text === 'string' ? node.text.length : 0), 0) > 16 * 1024 * 1024)) ||
    (Array.isArray(candidate?.semanticUnits) && candidate.semanticUnits.length > 100000)
  )
    throw new Error('TABLE_RESULT_RESOURCE_LIMIT')
  const parsed = resultSchema.parse(raw),
    ir = parsed.sourceIR
  readNativeArtifact(parsed.nativeArtifact)
  if (
    parsed.nativeArtifact.sourceHash !== context.snapshotHash ||
    parsed.nativeArtifact.format !== format ||
    ir.snapshotHash !== context.snapshotHash ||
    ir.artifactHash !== parsed.nativeArtifact.hash ||
    ir.formatFamily !== 'table' ||
    ir.parserProfileId !== context.parserProfileId ||
    JSON.stringify(ir.rootRef) !== JSON.stringify(context.rootRef)
  )
    throw new Error('TABLE_RESULT_BINDING_INVALID')
  const nodes = new Set(ir.nodes.map((n) => n.id))
  if (
    nodes.size !== ir.nodes.length ||
    new Set(parsed.semanticUnits.map((u) => u.unitId)).size !== parsed.semanticUnits.length ||
    parsed.semanticUnits.some((u) => u.revisionId !== context.revisionId)
  )
    throw new Error('TABLE_RESULT_BINDING_INVALID')
  for (const span of [...ir.nodes.flatMap((n) => n.nativeRefs), ...parsed.semanticUnits.flatMap(semanticUnitSourceSpans)])
    if (
      !nodes.has(span.unitId) ||
      span.revisionId !== context.revisionId ||
      span.sourceSnapshotHash !== context.snapshotHash ||
      JSON.stringify(span.rootRef) !== JSON.stringify(context.rootRef)
    )
      throw new Error('TABLE_RESULT_BINDING_INVALID')
  if (
    Buffer.byteLength(JSON.stringify(ir)) > 64 * 1024 * 1024 ||
    Buffer.byteLength(JSON.stringify(parsed.semanticUnits)) > 64 * 1024 * 1024
  )
    throw new Error('TABLE_RESULT_RESOURCE_LIMIT')
  check()
  ctx.processing?.('parse', 'partial', undefined, 'TABLE_SOURCE_COVERAGE_UNVERIFIED')
  ctx.progress(0.25)
  const projections = await projectParsedSourceJob(opened, ctx, {
    sourceIR: ir,
    semanticUnits: parsed.semanticUnits,
    revisionId: context.revisionId,
    recipeSelector: 'table-projection-v1',
    sourceFamily: null,
    assertParserCurrent: build.assertCurrent
  })
  check()
  return { ...parsed, ...projections, recipeId: recipe.id }
}

export function enqueueTableProjection(sourceId: string): string {
  return enqueue('table-project', { sourceId }, { dedupeKey: `table-project:${sourceId}` })
}
export function registerTableProjectionJob(): void {
  registerJobKind<{ sourceId: string }>('table-project', {
    lane: 'background',
    processingOwner: ({ sourceId }) => ({ entityType: 'source', entityId: sourceId }),
    input: ({ sourceId }, vaultId) => ({
      kind: 'parser',
      root: { vaultId, entityType: 'source', entityId: sourceId },
      recipeSelector: 'table-projection-v1'
    }),
    title: ({ sourceId }) => `构建表格检索投影：${sourceJobTitle(sourceId)}`,
    async run(_input, ctx) {
      try {
        ctx.processing?.('parse', 'running')
        const result = await projectTableJob({ connection: getSqlite(), vaultId: ctx.inputGuard!.proof.original.root.vaultId }, ctx)
        ctx.processing?.('projection', 'partial', result.vectors.length, 'TABLE_SOURCE_COVERAGE_UNVERIFIED')
        return {
          status: 'partial',
          reasonCode: 'TABLE_SOURCE_COVERAGE_UNVERIFIED',
          sourceHash: result.sourceIR.snapshotHash,
          artifactHash: result.nativeArtifact.hash,
          parserProfileId: result.sourceIR.parserProfileId,
          recipeId: result.recipeId,
          profileId: result.profileId,
          compatibilityEpoch: result.compatibilityEpoch,
          projectionStatus: result.projectionPlan.result.status,
          projections: result.projectionPlan.result.data?.length ?? 0,
          vectors: result.vectors.length,
          vectorUncovered: result.projectionPlan.coverage.uncovered.length,
          actualInputsHash: payloadHash(JSON.stringify(result.projectionPlan.inputs.map((item) => item.input.actualInputHash)))
        }
      } catch (error) {
        const code =
          error instanceof Error &&
          /^(?:TABLE_|NATIVE_|SOURCE_|PARSER_|RECIPE_|STALE_INPUT|WORKER_|EMBEDDING_|PROJECTION_|LOCAL_)[A-Z0-9_]*$/.test(error.message)
            ? error.message
            : 'TABLE_PROJECTION_FAILED'
        throw Object.assign(redactedJobFailure(error, code), { permanent: true })
      }
    }
  })
}
