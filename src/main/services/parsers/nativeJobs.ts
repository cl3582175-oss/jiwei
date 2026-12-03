import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { insertParserProfile } from '../../db/representationMetadata'
import { SourceIRSchema, SemanticUnitSchema, type ProseSourceFamily } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { captureJobWorkerBuild, enqueue, registerJobKind, redactedJobFailure, runInWorker, type JobContext } from '../jobs'
import {
  readParserRecipeSelection,
  assertParserJobInput,
  readNativeParserInput,
  readMediaParserResources
} from '../knowledgeHealth/jobInput'
import { readOriginalAssetPath, captureOriginalAssetBytes } from '../knowledgeHealth/sourceInput'
import { registerRecipe, selectRecipe, guardRecipeSelection } from '../knowledgeHealth/processingRecipe'
import { NativeIRContextSchema, readNativeArtifact, type NativeDocumentArtifact } from './nativeDocument'
import { getSettings } from '../settings'
import { withInstalledEmbeddingSession } from '../ai/localEmbedding'
import { localEmbeddingProfile, freezeEmbeddingSpace, assertEmbeddingSpace } from '../ai/embeddingProfile'
import { projectParsedSourceJob, ingestEmbeddingAvailable } from '../ai/projectionJob'
import { cloudIngestSpace } from '../ai/cloudEmbedding'
import { calibrateProsePolicy } from '../knowledgeHealth/proseCalibration'
import { ProseConfigurationSchema as proseConfigurationSchema, type ProseConfiguration } from '../knowledgeHealth/proseConfiguration'

export type NativeParseFamily = 'note' | 'recognition' | 'media' | 'subtitles'
const projectionKinds = {
  note: 'native-note-project',
  recognition: 'recognition-project',
  media: 'media-project',
  subtitles: 'subtitles-project'
} as const
const families = {
  note: { selector: 'native-v1', projectionSelector: 'native-projection-v1', algorithm: 'native-structure', kind: 'native-note-parse' },
  recognition: {
    selector: 'recognition-v1',
    projectionSelector: 'recognition-projection-v1',
    algorithm: 'recognition-structure',
    kind: 'recognition-units'
  },
  media: { selector: 'media-v1', projectionSelector: 'media-projection-v1', algorithm: 'media-structure', kind: 'media-units' },
  subtitles: {
    selector: 'subtitles-v1',
    projectionSelector: 'subtitles-projection-v1',
    algorithm: 'subtitle-structure',
    kind: 'subtitle-units'
  }
} as const
const proseFamily = (family: NativeParseFamily): ProseSourceFamily | null =>
  family === 'note' ? 'native_note' : family === 'recognition' ? 'recognition' : null
const capabilitiesSchema = z
  .strictObject({
    protocol: z.literal('jiwei-native-pipeline-v1'),
    family: z.enum(['note', 'recognition', 'media', 'subtitles']),
    workerBuildHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    speech: z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/), runtimeHash: z.string().regex(/^[a-f0-9]{64}$/) }).optional()
  })
  .refine((value) => (value.family === 'media') === (value.speech !== undefined))
const workerCapabilitiesSchema = z.strictObject({
  protocol: z.literal('jiwei-native-units-v3'),
  families: z.tuple([z.literal('note'), z.literal('recognition'), z.literal('media'), z.literal('subtitles')])
})

/** Explicit application-component configuration. Source processing never calls
 * this or installs/downloads resources. A real loaded worker must answer first. */
export async function configureInstalledNativeParser(opened: OpenedRepresentationVault, family: NativeParseFamily): Promise<string> {
  const id = await configureNativeProfile(opened, family),
    db = opened.connection
  const recipe = registerRecipe(db, { algorithm: families[family].algorithm, version: 1, parserProfileId: id, embeddingProfileId: null })
  selectRecipe(db, families[family].selector, recipe.id)
  return id
}

async function configureNativeProfile(opened: OpenedRepresentationVault, family: NativeParseFamily): Promise<string> {
  z.enum(['note', 'recognition', 'media', 'subtitles']).parse(family)
  const speech = family === 'media' ? await (await import('../asr')).captureInstalledAsr() : null
  const build = captureJobWorkerBuild()
  workerCapabilitiesSchema.parse(await runInWorker('nativeUnitCapabilities', {}, undefined, undefined, build.hash))
  build.assertCurrent()
  speech?.assertCurrentSync()
  const capabilities = JSON.stringify({
      protocol: 'jiwei-native-pipeline-v1',
      family,
      ...(speech ? { speech: { hash: speech.proof.hash, runtimeHash: speech.proof.runtimeHash } } : {})
    }),
    profileHash = payloadHash(capabilities),
    db = opened.connection,
    existing = db.prepare('SELECT id FROM parser_profiles WHERE profile_hash=?').get(profileHash) as { id: string } | undefined,
    id = existing?.id ?? uuidv7()
  if (!existing)
    insertParserProfile(db, {
      id,
      engine: 'jiwei-native-pipeline',
      packageVersion: '1',
      modelHash: speech?.proof.hash,
      capabilities,
      hash: profileHash
    })
  return id
}

/** Explicit configuration only; optional calibration reads existing authorized
 * frozen labels with the installed model. No resource is installed. Separate
 * selectors preserve the existing parse-only recipes and jobs. */
export async function configureInstalledNativeProjection(
  opened: OpenedRepresentationVault,
  family: NativeParseFamily,
  input?: ProseConfiguration
) {
  z.enum(['note', 'recognition', 'media', 'subtitles']).parse(family)
  const options = input === undefined ? undefined : proseConfigurationSchema.parse(input),
    sourceFamily = proseFamily(family)
  if (options && !sourceFamily) throw new Error('PROSE_SOURCE_FAMILY_NOT_ELIGIBLE')
  const db = opened.connection,
    selected = JSON.stringify(getSettings(db).ai),
    selection = guardRecipeSelection(db, families[family].projectionSelector)
  const assertCurrent = () => {
    if (JSON.stringify(getSettings(db).ai) !== selected) throw new Error('EMBEDDING_CONFIGURATION_CHANGED')
    selection.assertCurrent()
  }
  assertCurrent()
  const withVectors = await ingestEmbeddingAvailable(db)
  assertCurrent()
  const parserProfileId = await configureNativeProfile(opened, family)
  assertCurrent()
  const build = captureJobWorkerBuild(),
    parser = db.prepare('SELECT * FROM parser_profiles WHERE id=?').get(parserProfileId),
    parserHash = payloadHash(JSON.stringify(parser))
  const checkParser = () => {
    assertCurrent()
    build.assertCurrent()
    selection.assertCurrent()
    if (payloadHash(JSON.stringify(db.prepare('SELECT * FROM parser_profiles WHERE id=?').get(parserProfileId))) !== parserHash)
      throw new Error('PARSER_PROFILE_UNAVAILABLE')
    capabilitiesSchema.parse(JSON.parse((parser as { runtime_capabilities: string }).runtime_capabilities))
  }
  checkParser()
  const cloudSpace = cloudIngestSpace(db)
  if (cloudSpace && options) throw new Error('PROSE_CALIBRATION_REQUIRES_LOCAL_EMBEDDING')
  if (!withVectors)
    return db.transaction(() => {
      checkParser()
      if (cloudSpace) assertEmbeddingSpace(db, cloudSpace)
      const recipe = registerRecipe(db, {
        algorithm: families[family].algorithm,
        version: 2,
        parserProfileId,
        embeddingProfileId: cloudSpace?.profile.id ?? null
      })
      selection.select(recipe.id)
      return {
        parserProfileId,
        recipeId: recipe.id,
        profileId: cloudSpace?.profile.id ?? null,
        compatibilityEpoch: cloudSpace?.epochId ?? null,
        proseBoundary: { state: 'not_configured' as const }
      }
    })()
  return withInstalledEmbeddingSession(
    async (session) => {
      session.assertCurrent()
      const space = freezeEmbeddingSpace(db, localEmbeddingProfile(session))
      const check = () => {
        checkParser()
        session.assertCurrent()
        assertEmbeddingSpace(db, space)
      }
      check()
      const calibration = options
        ? await calibrateProsePolicy(
            opened,
            { ...options, sourceFamily: sourceFamily!, profile: space.profile, profileHash: payloadHash(JSON.stringify(space.profile)) },
            { ...session, assertCurrent: check }
          )
        : null
      check()
      if (calibration?.state === 'ready') calibration.assertCurrent()
      return db.transaction(() => {
        check()
        if (calibration?.state === 'ready') calibration.assertCurrent()
        const recipe = registerRecipe(db, {
          algorithm: families[family].algorithm,
          version: calibration?.state === 'ready' ? 3 : 2,
          parserProfileId,
          embeddingProfileId: space.profile.id,
          ...(calibration?.state === 'ready' ? { prosePolicy: calibration.policy } : {})
        })
        check()
        if (calibration?.state === 'ready') calibration.assertCurrent()
        selection.select(recipe.id)
        check()
        if (calibration?.state === 'ready') calibration.assertCurrent()
        return {
          parserProfileId,
          recipeId: recipe.id,
          profileId: space.profile.id,
          compatibilityEpoch: space.epochId,
          proseBoundary:
            calibration?.state === 'ready' ? { state: 'ready' as const } : (calibration ?? { state: 'not_configured' as const })
        }
      })()
    },
    { assertCurrent: checkParser }
  )
}

const resultSchema = z.strictObject({
  nativeArtifact: z.strictObject({
    version: z.enum(['native-input-v2', 'native-input-v3']),
    format: z.enum(['native', 'media']),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength <= 64 * 1024 * 1024)
  }),
  sourceIR: SourceIRSchema,
  semanticUnits: z.array(SemanticUnitSchema).max(100000),
  resourceProfileHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
})

/** Queue-owned production candidate. Bodies remain transient until the separate
 * v3 persistence/activation gate; jobs.result is always metadata only. */
export async function parseNativeJob(opened: OpenedRepresentationVault, ctx: JobContext) {
  return parseNativeInput(opened, ctx, false)
}

async function parseNativeInput(opened: OpenedRepresentationVault, ctx: JobContext, projecting: boolean) {
  const guard = ctx.inputGuard,
    execution = ctx.executionLease
  if (!guard || !execution || !guard.proof.parserHash || !guard.proof.persistenceScope || !guard.proof.observation)
    throw new Error('NATIVE_JOB_AUTHORITY_REQUIRED')
  const assertCurrent = () => {
    ctx.signal?.throwIfAborted()
    assertParserJobInput(guard, opened.connection, opened.vaultId, execution)
  }
  assertCurrent()
  const snapshot = readNativeParserInput(guard, opened.connection, opened.vaultId, execution)
  const recipe = readParserRecipeSelection(
    guard,
    opened.connection,
    opened.vaultId,
    execution,
    projecting ? families[snapshot.kind].projectionSelector : families[snapshot.kind].selector
  ).recipe
  if (
    JSON.stringify(recipe) !== JSON.stringify(guard.proof.recipe) ||
    recipe.config.algorithm !== families[snapshot.kind].algorithm ||
    (projecting
      ? !(
          recipe.config.version === 2 ||
          (recipe.config.version === 3 &&
            recipe.config.prosePolicy &&
            recipe.config.prosePolicy.sourceFamily === proseFamily(snapshot.kind))
        )
      : recipe.config.version !== 1) ||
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
    profile.engine !== 'jiwei-native-pipeline' ||
    profile.package_version !== '1' ||
    profile.grammar_hash !== null ||
    profile.profile_hash !== payloadHash(profile.runtime_capabilities)
  )
    throw new Error('PARSER_PROFILE_UNAVAILABLE')
  const capabilities = capabilitiesSchema.parse(JSON.parse(profile.runtime_capabilities))
  if (capabilities.family !== snapshot.kind || profile.model_hash !== (capabilities.speech?.hash ?? null))
    throw new Error('PARSER_PROFILE_UNAVAILABLE')
  const speech = snapshot.kind === 'media' ? readMediaParserResources(guard, opened.connection, opened.vaultId, execution) : null
  if (snapshot.kind === 'media' && JSON.stringify(speech!.proof) !== JSON.stringify(capabilities.speech))
    throw new Error('PARSER_PROFILE_UNAVAILABLE')
  const build = captureJobWorkerBuild()
  const context = NativeIRContextSchema.parse({
    rootRef: guard.proof.original.root,
    snapshotHash: guard.proof.original.snapshotHash,
    revisionId: uuidv7(),
    parserProfileId: recipe.config.parserProfileId
  })
  let raw: unknown
  if (snapshot.kind === 'media') {
    const original = readOriginalAssetPath(opened, guard.proof.original)
    raw = await ctx.worker(
      'transcribe',
      {
        file: original.path,
        ...speech!.paths,
        nativeArtifact: true,
        mediaStructure: true,
        sourceIRContext: context,
        resourceProfileHash: speech!.proof.hash
      },
      ctx.signal,
      build.hash
    )
  } else if (snapshot.kind === 'subtitles') {
    const original = await captureOriginalAssetBytes(opened, guard.proof.original, ctx.signal, 8 * 1024 * 1024),
      extension = original.ext.toLowerCase()
    if (extension !== 'srt' && extension !== 'vtt') throw new Error('NATIVE_SUBTITLE_FORMAT_UNAVAILABLE')
    assertCurrent()
    raw = await ctx.worker('subtitleUnits', { source: original.bytes, extension, sourceIRContext: context }, ctx.signal, build.hash)
  } else
    raw =
      snapshot.kind === 'recognition'
        ? await (await import('../recognize')).parseRecognitionStructure(opened, ctx, context, build.hash)
        : await ctx.worker('nativeUnits', { snapshot, sourceIRContext: context }, ctx.signal, build.hash)
  const result = resultSchema.parse(raw),
    artifact: NativeDocumentArtifact = result.nativeArtifact,
    ir = result.sourceIR
  readNativeArtifact(artifact)
  if (
    artifact.sourceHash !== context.snapshotHash ||
    artifact.version !== (snapshot.kind === 'recognition' ? 'native-input-v3' : 'native-input-v2') ||
    ir.snapshotHash !== context.snapshotHash ||
    ir.artifactHash !== artifact.hash ||
    ir.parserProfileId !== context.parserProfileId ||
    JSON.stringify(ir.rootRef) !== JSON.stringify(context.rootRef) ||
    artifact.format !== (snapshot.kind === 'media' || snapshot.kind === 'subtitles' ? 'media' : 'native') ||
    ir.formatFamily !== artifact.format ||
    (speech ? result.resourceProfileHash !== speech.proof.hash : result.resourceProfileHash !== undefined)
  )
    throw new Error('NATIVE_RESULT_BINDING_INVALID')
  const nodes = new Map(ir.nodes.map((node) => [node.id, node]))
  if (
    nodes.size !== ir.nodes.length ||
    new Set(result.semanticUnits.map((unit) => unit.unitId)).size !== result.semanticUnits.length ||
    result.semanticUnits.length !== ir.nodes.length ||
    result.semanticUnits.some((unit) => unit.revisionId !== context.revisionId)
  )
    throw new Error('NATIVE_RESULT_BINDING_INVALID')
  for (const span of [...ir.nodes.flatMap((node) => node.nativeRefs), ...result.semanticUnits.flatMap((unit) => unit.orderedSpans)]) {
    if (
      span.revisionId !== context.revisionId ||
      span.sourceSnapshotHash !== context.snapshotHash ||
      JSON.stringify(span.rootRef) !== JSON.stringify(context.rootRef) ||
      !span.unitId ||
      !nodes.has(span.unitId)
    )
      throw new Error('NATIVE_RESULT_BINDING_INVALID')
  }
  if (
    Buffer.byteLength(JSON.stringify(ir)) > 64 * 1024 * 1024 ||
    Buffer.byteLength(JSON.stringify(result.semanticUnits)) > 64 * 1024 * 1024
  )
    throw new Error('NATIVE_RESULT_RESOURCE_LIMIT')
  build.assertCurrent()
  assertCurrent()
  ctx.progress(projecting ? 0.25 : 1)
  assertCurrent()
  return {
    ...result,
    assertParserCurrent: build.assertCurrent,
    diagnostics: {
      profileHash: profile.profile_hash,
      workerBuildHash: build.hash,
      observationHash: guard.proof.observation.hash,
      recipeId: recipe.id,
      family: snapshot.kind
    }
  }
}

/** Real queue producer: parsing, count and encode share frozen recipe/profile
 * and live source authority. Only T035 may persist/activate these transient
 * projections; no cache or source-body job result is written here. */
export async function projectNativeJob(opened: OpenedRepresentationVault, ctx: JobContext) {
  ctx.processing?.('parse', 'running')
  const parsed = await parseNativeInput(opened, ctx, true)
  ctx.processing?.('parse', 'partial', undefined, 'NATIVE_SOURCE_COVERAGE_UNVERIFIED')
  const projections = await projectParsedSourceJob(opened, ctx, {
    sourceIR: parsed.sourceIR,
    semanticUnits: parsed.semanticUnits,
    revisionId: parsed.semanticUnits[0].revisionId,
    recipeSelector: families[parsed.diagnostics.family].projectionSelector,
    sourceFamily: proseFamily(parsed.diagnostics.family),
    assertParserCurrent: parsed.assertParserCurrent
  })
  parsed.assertParserCurrent()
  return { ...parsed, ...projections }
}

export function enqueueNativeNoteParse(noteId: string): string {
  return enqueue(families.note.kind, { id: noteId }, { dedupeKey: `native-note-parse:${noteId}` })
}
export function enqueueRecognitionParse(sourceId: string): string {
  return enqueue(families.recognition.kind, { id: sourceId }, { dedupeKey: `recognition-units:${sourceId}` })
}
export function enqueueMediaParse(sourceId: string): string {
  return enqueue(families.media.kind, { id: sourceId }, { dedupeKey: `media-units:${sourceId}` })
}
export function enqueueSubtitleParse(sourceId: string): string {
  return enqueue(families.subtitles.kind, { id: sourceId }, { dedupeKey: `subtitle-units:${sourceId}` })
}
export function enqueueNativeProjection(family: NativeParseFamily, id: string): string {
  z.enum(['note', 'recognition', 'media', 'subtitles']).parse(family)
  z.string().min(1).max(64).parse(id)
  return enqueue(projectionKinds[family], { id }, { dedupeKey: `${projectionKinds[family]}:${id}` })
}

export function registerNativeProjectionJobs(): void {
  for (const family of ['note', 'recognition', 'media', 'subtitles'] as const) {
    registerJobKind<{ id: string }>(projectionKinds[family], {
      lane: 'background',
      processingOwner: ({ id }) => ({ entityType: family === 'note' ? 'note' : 'source', entityId: id }),
      input: ({ id }, vaultId) => ({
        kind: 'parser',
        root: { vaultId, entityType: family === 'note' ? 'note' : 'source', entityId: id },
        recipeSelector: families[family].projectionSelector
      }),
      title: () => '构建来源检索投影',
      async run(_input, ctx) {
        ctx.processing?.('projection', 'running')
        try {
          const result = await projectNativeJob({ connection: getSqlite(), vaultId: ctx.inputGuard!.proof.original.root.vaultId }, ctx)
          ctx.processing?.('projection', 'partial', result.vectors.length, 'NATIVE_SOURCE_COVERAGE_UNVERIFIED')
          return {
            status: 'partial',
            reasonCode: 'NATIVE_SOURCE_COVERAGE_UNVERIFIED',
            sourceHash: result.sourceIR.snapshotHash,
            artifactHash: result.nativeArtifact.hash,
            parserProfileId: result.sourceIR.parserProfileId,
            recipeId: result.diagnostics.recipeId,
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
            /^(?:NATIVE_|MEDIA_|WORKER_|SOURCE_|PARSER_|RECIPE_|STALE_INPUT|EMBEDDING_|PROJECTION_|LOCAL_|PROSE_)[A-Z0-9_]*$/.test(
              error.message
            )
              ? error.message
              : 'NATIVE_PROJECTION_FAILED'
          throw Object.assign(redactedJobFailure(error, code), { permanent: true })
        }
      }
    })
  }
}
export function registerNativeParseJobs(): void {
  for (const family of ['note', 'recognition', 'media', 'subtitles'] as const) {
    const definition = families[family]
    registerJobKind<{ id: string }>(definition.kind, {
      lane: 'background',
      processingOwner: ({ id }) => ({ entityType: family === 'note' ? 'note' : 'source', entityId: id }),
      input: ({ id }, vaultId) => ({
        kind: 'parser',
        root: { vaultId, entityType: family === 'note' ? 'note' : 'source', entityId: id },
        recipeSelector: definition.selector
      }),
      title: () =>
        family === 'note' ? '解析笔记结构' : family === 'media' ? '解析媒体话语' : family === 'subtitles' ? '解析字幕结构' : '解析识别结果',
      async run(_input, ctx) {
        try {
          const stage = family === 'media' ? 'asr' : 'parse'
          ctx.processing?.(stage, 'running')
          const result = await parseNativeJob({ connection: getSqlite(), vaultId: ctx.inputGuard!.proof.original.root.vaultId }, ctx)
          ctx.processing?.(stage, 'partial', undefined, 'NATIVE_SOURCE_COVERAGE_UNVERIFIED')
          return {
            status: 'partial',
            reasonCode: 'NATIVE_SOURCE_COVERAGE_UNVERIFIED',
            sourceHash: result.sourceIR.snapshotHash,
            artifactHash: result.nativeArtifact.hash,
            parserProfileId: result.sourceIR.parserProfileId,
            recipeId: result.diagnostics.recipeId,
            nodes: result.sourceIR.nodes.length,
            units: result.semanticUnits.length,
            profileHash: result.diagnostics.profileHash,
            observationHash: result.diagnostics.observationHash
          }
        } catch (error) {
          const code =
            error instanceof Error && /^(?:NATIVE_|MEDIA_|WORKER_|SOURCE_|PARSER_|RECIPE_|STALE_INPUT)[A-Z0-9_]*$/.test(error.message)
              ? error.message
              : 'NATIVE_PARSE_FAILED'
          throw Object.assign(redactedJobFailure(error, code), { permanent: true })
        }
      }
    })
  }
}
