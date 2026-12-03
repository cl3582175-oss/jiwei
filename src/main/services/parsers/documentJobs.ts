import { v7 as uuidv7 } from 'uuid'
import { insertParserProfile } from '../../db/representationMetadata'
import { getSqlite } from '../../db'
import { enqueue, registerJobKind, redactedJobFailure } from '../jobs'
import { sourceJobTitle } from '../sourceJobTitle'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { registerRecipe, selectRecipe, type DocumentProjectionSelector } from '../knowledgeHealth/processingRecipe'
import { DOCUMENT_PROFILE, NATIVE_DOCUMENT_PROFILE, DOCUMENT_PIPELINE_HASH } from './documentRuntime'
import { documentComponent } from './documentComponent'
import { configureInstalledProjectionRecipe, projectParsedSourceJob } from '../ai/projectionJob'
import { payloadHash } from '../../db/derivedPayloads'
import type { JobContext } from '../jobs'
import {
  DocumentProseConfigurationsSchema,
  documentProseFamily,
  type DocumentProseConfiguration
} from '../knowledgeHealth/proseConfiguration'

export { documentComponent } from './documentComponent'

/** Explicit installed-component configuration, never called from source parsing. */
export async function configureInstalledDocumentParser(opened: OpenedRepresentationVault): Promise<string> {
  const component = documentComponent()
  // Sequential verification shares one lifecycle/concurrency owner across engines.
  for (const store of [component.store, component.nativeStore]) {
    const lease = await store.acquire()
    await lease.release()
  }
  {
    const db = opened.connection
    const existing = db.prepare('SELECT id FROM parser_profiles WHERE profile_hash=?').get(DOCUMENT_PIPELINE_HASH) as
      { id: string } | undefined
    const id = existing?.id ?? uuidv7()
    if (!existing)
      insertParserProfile(db, {
        id,
        engine: 'jiwei-document-pipeline',
        packageVersion: '2',
        modelHash: DOCUMENT_PIPELINE_HASH,
        capabilities: JSON.stringify({ components: [DOCUMENT_PROFILE.id, NATIVE_DOCUMENT_PROFILE.id], scope: 'local-host-component' }),
        hash: DOCUMENT_PIPELINE_HASH
      })
    const recipe = registerRecipe(db, { algorithm: 'document-structure', version: 2, parserProfileId: id, embeddingProfileId: null })
    selectRecipe(db, 'document-v1', recipe.id)
    return id
  }
}
export function enqueueDocumentParse(sourceId: string): void {
  enqueue('document-parse', { sourceId }, { dedupeKey: `document-parse:${sourceId}` })
}

export async function configureInstalledDocumentProjection(
  opened: OpenedRepresentationVault,
  input?: readonly DocumentProseConfiguration[],
  selector: DocumentProjectionSelector = 'document-projection-v1'
) {
  const proseConfigurations = DocumentProseConfigurationsSchema.parse(input === undefined ? [] : input)
  return configureInstalledProjectionRecipe(opened, {
    prepareParser: () => configureInstalledDocumentParser(opened),
    selector,
    algorithm: 'document-structure',
    version: 3,
    proseConfigurations
  })
}

export async function projectDocumentJob(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  component: ReturnType<typeof documentComponent>,
  selector: DocumentProjectionSelector = 'document-projection-v1'
) {
  const { parseDocumentProjectionInput } = await import('./doclingWorker')
  const parsed = await parseDocumentProjectionInput(opened, ctx, component, selector)
  if (!parsed.sourceIR.data || !parsed.semanticUnits.data) throw new Error('DOCUMENT_BODIES_REQUIRED')
  const sourceFamily = documentProseFamily(parsed.artifact.format),
    projected = await projectParsedSourceJob(opened, ctx, {
      sourceIR: parsed.sourceIR.data,
      semanticUnits: parsed.semanticUnits.data,
      revisionId: parsed.sourceIR.revisionId,
      recipeSelector: selector,
      sourceFamily
    })
  return { ...parsed, ...projected }
}

export function enqueueDocumentProjection(sourceId: string): string {
  return enqueue('document-project', { sourceId }, { dedupeKey: `document-project:${sourceId}` })
}

export function registerDocumentProjectionJob(): void {
  registerJobKind<{ sourceId: string }>('document-project', {
    lane: 'background',
    processingOwner: ({ sourceId }) => ({ entityType: 'source', entityId: sourceId }),
    input: ({ sourceId }, vaultId) => ({
      kind: 'parser',
      root: { vaultId, entityType: 'source', entityId: sourceId },
      recipeSelector: 'document-projection-v1'
    }),
    title: ({ sourceId }) => `构建文档检索投影：${sourceJobTitle(sourceId)}`,
    async run(_input, ctx) {
      try {
        ctx.processing?.('projection', 'running')
        const result = await projectDocumentJob(
          { connection: getSqlite(), vaultId: ctx.inputGuard!.proof.original.root.vaultId },
          ctx,
          documentComponent()
        )
        ctx.processing?.('projection', 'partial', result.vectors.length, 'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED')
        return {
          status: 'partial',
          reasonCode: 'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED',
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
            : 'DOCUMENT_PROJECTION_FAILED'
        throw Object.assign(redactedJobFailure(error, code), { permanent: !['DOCUMENT_WORKER_BUSY', 'RESOURCE_BUSY'].includes(code) })
      }
    }
  })
}
export function registerDocumentParseJob(): void {
  registerJobKind<{ sourceId: string }>('document-parse', {
    lane: 'background',
    processingOwner: ({ sourceId }) => ({ entityType: 'source', entityId: sourceId }),
    input: ({ sourceId }, vaultId) => ({
      kind: 'parser',
      root: { vaultId, entityType: 'source', entityId: sourceId },
      recipeSelector: 'document-v1'
    }),
    title: ({ sourceId }) => `解析文档结构：${sourceJobTitle(sourceId)}`,
    async run(_payload, ctx) {
      if (!ctx.inputGuard) throw new Error('DOCUMENT_JOB_AUTHORITY_REQUIRED')
      try {
        ctx.processing?.('parse', 'running')
        const { parseDocumentJob } = await import('./doclingWorker')
        const output = await parseDocumentJob(
          { connection: getSqlite(), vaultId: ctx.inputGuard.proof.original.root.vaultId },
          ctx,
          documentComponent()
        )
        // Execution has ended, while original-source coverage remains unproved.
        // This is a terminal observation, not persisted representation readiness.
        ctx.processing?.('parse', 'partial', undefined, 'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED')
        // jobs.ts persists this value: body/artifact/unit data intentionally never crosses this boundary.
        return {
          status: output.sourceIR.status,
          reasonCode: 'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED',
          sourceHash: output.sourceIR.snapshotHash,
          artifactHash: output.artifact.hash,
          parserProfileId: output.sourceIR.parserProfileId,
          recipeId: output.sourceIR.recipeId,
          nodes: output.sourceIR.data?.nodes.length ?? 0,
          units: output.semanticUnits.data?.length ?? 0,
          profileHash: output.diagnostics.profileHash
        }
      } catch (error) {
        const code =
          error instanceof Error && /^(?:DOCUMENT_|RESOURCE_|SOURCE_|PARSER_|RECIPE_|STALE_INPUT)[A-Z0-9_]*$/.test(error.message)
            ? error.message
            : 'DOCUMENT_PARSE_FAILED'
        const safe = redactedJobFailure(error, code)
        Object.assign(safe, { permanent: !['DOCUMENT_WORKER_BUSY', 'RESOURCE_BUSY'].includes(code) })
        throw safe
      }
    }
  })
}
