import { v7 as uuidv7 } from 'uuid'
import { payloadHash } from '../../db/derivedPayloads'
import { insertParserProfile } from '../../db/representationMetadata'
import type { JobContext } from '../jobs'
import { readParserRecipeSelection, assertParserJobInput } from '../knowledgeHealth/jobInput'
import { captureOriginalAssetBytes } from '../knowledgeHealth/sourceInput'
import { configureInstalledProjectionRecipe, projectParsedSourceJob } from '../ai/projectionJob'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { documentTextArtifact } from './documentText'
import { buildDocumentResults } from './documentPipeline'

/** Plain text is its own original format. No legacy segments, markdown rename,
 * or synthetic source snapshot enters this parser or its SourceIR. */
export function configureInstalledTextProjection(opened: OpenedRepresentationVault) {
  return configureInstalledProjectionRecipe(opened, {
    selector: 'text-projection-v1',
    algorithm: 'document-structure',
    version: 3,
    prepareParser: async () => {
      const capabilities = JSON.stringify({ protocol: 'jiwei-original-text-v1', encoding: 'verified-native-text' }),
        hash = payloadHash(capabilities),
        db = opened.connection,
        existing = db.prepare('SELECT id FROM parser_profiles WHERE profile_hash=?').get(hash) as { id: string } | undefined,
        id = existing?.id ?? uuidv7()
      if (!existing) insertParserProfile(db, { id, engine: 'jiwei-original-text', packageVersion: '1', capabilities, hash })
      return id
    }
  })
}

export async function projectTextJob(opened: OpenedRepresentationVault, ctx: JobContext) {
  const guard = ctx.inputGuard,
    execution = ctx.executionLease
  if (!guard || !execution) throw new Error('PROJECTION_JOB_AUTHORITY_REQUIRED')
  const check = () => {
    ctx.signal?.throwIfAborted()
    assertParserJobInput(guard, opened.connection, opened.vaultId, execution)
  }
  check()
  const recipe = readParserRecipeSelection(guard, opened.connection, opened.vaultId, execution, 'text-projection-v1').recipe,
    parser = opened.connection
      .prepare('SELECT engine,runtime_capabilities FROM parser_profiles WHERE id=?')
      .get(recipe.config.parserProfileId) as { engine: string; runtime_capabilities: string } | undefined,
    capabilities = parser && JSON.parse(parser.runtime_capabilities)
  if (
    !parser ||
    parser.engine !== 'jiwei-original-text' ||
    capabilities?.protocol !== 'jiwei-original-text-v1' ||
    capabilities.encoding !== 'verified-native-text' ||
    JSON.stringify(guard.proof.recipe) !== JSON.stringify(recipe)
  )
    throw new Error('PARSER_PROFILE_UNAVAILABLE')
  const original = await captureOriginalAssetBytes(opened, guard.proof.original, ctx.signal, 16 * 1024 * 1024)
  check()
  if (original.ext !== 'txt') throw new Error('DOCUMENT_FORMAT_UNAVAILABLE')
  const artifact = documentTextArtifact(original.bytes, 'txt'),
    revisionId = uuidv7(),
    parsed = buildDocumentResults(artifact, {
      rootRef: guard.proof.original.root,
      snapshotHash: guard.proof.original.snapshotHash,
      revisionId,
      parserProfileId: recipe.config.parserProfileId!,
      recipeId: recipe.id,
      sourceEpoch: guard.proof.original.sourceEpoch,
      policyEpoch: guard.proof.policyEpoch,
      embeddingProfileId: null
    })
  check()
  const projected = await projectParsedSourceJob(opened, ctx, {
    sourceIR: parsed.sourceIR.data!,
    semanticUnits: parsed.semanticUnits.data!,
    revisionId,
    recipeSelector: 'text-projection-v1',
    sourceFamily: null
  })
  check()
  return { artifact, sourceIR: parsed.sourceIR.data!, ...projected }
}
