import { v7 as uuidv7 } from 'uuid'
import { insertParserProfile } from '../../db/representationMetadata'
import { payloadHash } from '../../db/derivedPayloads'
import { captureJobWorkerBuild, type JobContext } from '../jobs'
import { readParserRecipeSelection, assertParserJobInput } from '../knowledgeHealth/jobInput'
import type { DocumentProjectionSelector } from '../knowledgeHealth/processingRecipe'
import { captureOriginalAssetBytes, readOriginalAssetPath } from '../knowledgeHealth/sourceInput'
import { configureInstalledProjectionRecipe, projectParsedSourceJob } from '../ai/projectionJob'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { documentTextArtifact } from './documentText'
import { buildDocumentResults } from './documentPipeline'
import { buildCodeResults } from './codeUnits'
import { nativeHash, readNativeArtifact, type NativeDocumentArtifact } from './nativeDocument'
import { documentProseFamily } from '../knowledgeHealth/proseConfiguration'
import { documentComponent } from './documentComponent'

/** Built-in document parsing runs the app's own worker parsers (pdf.js layout,
 * OOXML, HTML/EPUB, Markdown) with document structure. It needs no external
 * component, so every ordinary install can index documents. The optional
 * Docling component remains a PDF/layout enhancement when it is installed. */
export const BUILTIN_DOCUMENT_ENGINE = 'jiwei-builtin-document'
const WORKER_TASKS: Record<string, string> = {
  pdf: 'parsePdf',
  docx: 'parseDocx',
  doc: 'parseDoc',
  pptx: 'parsePptx',
  html: 'parseHtml',
  htm: 'parseHtml',
  epub: 'parseEpub'
}
const MAX_DOCUMENT_BYTES = 256 * 1024 * 1024

/** The optional Docling bundles are used only when both are actually installed. */
export async function doclingComponentInstalled(): Promise<boolean> {
  try {
    const component = documentComponent()
    const [docling, native] = await Promise.all([component.store.probeInstalled(), component.nativeStore.probeInstalled()])
    return docling.state === 'available' && native.state === 'available'
  } catch {
    return false
  }
}

export function configureInstalledBuiltinDocumentProjection(
  opened: OpenedRepresentationVault,
  selector: DocumentProjectionSelector = 'document-projection-v1'
) {
  const build = captureJobWorkerBuild()
  return configureInstalledProjectionRecipe(opened, {
    selector,
    algorithm: 'document-structure',
    version: 3,
    assertParserCurrent: build.assertCurrent,
    prepareParser: async () => {
      build.assertCurrent()
      const capabilities = JSON.stringify({
          protocol: 'jiwei-builtin-document-v1',
          ...(selector === 'pdf-projection-v1' ? { format: 'pdf' } : {})
        }),
        hash = payloadHash(capabilities),
        db = opened.connection,
        existing = db.prepare('SELECT id FROM parser_profiles WHERE profile_hash=?').get(hash) as { id: string } | undefined,
        id = existing?.id ?? uuidv7()
      if (!existing) insertParserProfile(db, { id, engine: BUILTIN_DOCUMENT_ENGINE, packageVersion: '1', capabilities, hash })
      return id
    }
  })
}

/** Whether the selected document recipe uses the built-in parser. */
export function selectedDocumentParserEngine(
  opened: OpenedRepresentationVault,
  selector: DocumentProjectionSelector = 'document-projection-v1'
): string | null {
  const row = opened.connection
    .prepare(
      `SELECT p.engine FROM processing_recipe_selection s JOIN processing_recipes r ON r.id=s.recipe_id
       JOIN parser_profiles p ON p.id=json_extract(r.config,'$.parserProfileId') WHERE s.selector=?`
    )
    .get(selector) as { engine: string } | undefined
  return row?.engine ?? null
}

export async function projectBuiltinDocumentJob(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  selector: DocumentProjectionSelector = 'document-projection-v1'
) {
  const guard = ctx.inputGuard,
    execution = ctx.executionLease,
    build = captureJobWorkerBuild()
  if (!guard || !execution) throw new Error('PROJECTION_JOB_AUTHORITY_REQUIRED')
  const check = () => {
    ctx.signal?.throwIfAborted()
    assertParserJobInput(guard, opened.connection, opened.vaultId, execution)
    build.assertCurrent()
  }
  check()
  const recipe = readParserRecipeSelection(guard, opened.connection, opened.vaultId, execution, selector).recipe,
    parser = opened.connection
      .prepare('SELECT engine,runtime_capabilities FROM parser_profiles WHERE id=?')
      .get(recipe.config.parserProfileId) as { engine: string; runtime_capabilities: string } | undefined,
    capabilities = parser && JSON.parse(parser.runtime_capabilities)
  if (
    !parser ||
    parser.engine !== BUILTIN_DOCUMENT_ENGINE ||
    capabilities?.protocol !== 'jiwei-builtin-document-v1' ||
    (selector === 'pdf-projection-v1' && capabilities.format !== 'pdf') ||
    JSON.stringify(guard.proof.recipe) !== JSON.stringify(recipe)
  )
    throw new Error('PARSER_PROFILE_UNAVAILABLE')
  const original = await captureOriginalAssetBytes(opened, guard.proof.original, ctx.signal, MAX_DOCUMENT_BYTES)
  check()
  const ext = original.ext.toLowerCase()
  if (selector === 'pdf-projection-v1' && ext !== 'pdf') throw new Error('DOCUMENT_FORMAT_UNAVAILABLE')
  let artifact: NativeDocumentArtifact
  if (ext === 'md' || ext === 'markdown') artifact = documentTextArtifact(original.bytes, 'md')
  else {
    const task = WORKER_TASKS[ext]
    if (!task) throw new Error('DOCUMENT_FORMAT_UNAVAILABLE')
    const path = readOriginalAssetPath(opened, guard.proof.original).path
    const result = await ctx.worker<{ nativeArtifact: NativeDocumentArtifact }>(
      task,
      { path, nativeArtifact: true, documentStructure: true },
      ctx.signal,
      build.hash
    )
    check()
    artifact = result.nativeArtifact
    // The worker read the file by path: bind its artifact to the bytes the
    // queue guard captured, so a concurrent file change cannot be indexed.
    if (artifact.sourceHash !== nativeHash(original.bytes)) throw new Error('STALE_INPUT')
  }
  readNativeArtifact(artifact)
  const revisionId = uuidv7(),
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
  if (!parsed.sourceIR.data || !parsed.semanticUnits.data) throw new Error('DOCUMENT_BODIES_REQUIRED')
  check()
  const projected = await projectParsedSourceJob(opened, ctx, {
    sourceIR: parsed.sourceIR.data,
    semanticUnits: parsed.semanticUnits.data,
    revisionId,
    recipeSelector: selector,
    sourceFamily: documentProseFamily(artifact.format),
    assertParserCurrent: build.assertCurrent
  })
  check()
  return { artifact, sourceIR: parsed.sourceIR.data, ...projected }
}

/** Built-in code/structured-text parsing (line/record units without the
 * optional tree-sitter grammar bundle). */
export const BUILTIN_CODE_ENGINE = 'jiwei-builtin-code'

export function configureInstalledBuiltinCodeProjection(opened: OpenedRepresentationVault) {
  const build = captureJobWorkerBuild()
  return configureInstalledProjectionRecipe(opened, {
    selector: 'code-projection-v1',
    algorithm: 'code-structure',
    version: 2,
    assertParserCurrent: build.assertCurrent,
    prepareParser: async () => {
      build.assertCurrent()
      const capabilities = JSON.stringify({ protocol: 'jiwei-builtin-code-v1' }),
        hash = payloadHash(capabilities),
        db = opened.connection,
        existing = db.prepare('SELECT id FROM parser_profiles WHERE profile_hash=?').get(hash) as { id: string } | undefined,
        id = existing?.id ?? uuidv7()
      if (!existing) insertParserProfile(db, { id, engine: BUILTIN_CODE_ENGINE, packageVersion: '1', capabilities, hash })
      return id
    }
  })
}

export function selectedCodeParserEngine(opened: OpenedRepresentationVault): string | null {
  const row = opened.connection
    .prepare(
      `SELECT p.engine FROM processing_recipe_selection s JOIN processing_recipes r ON r.id=s.recipe_id
       JOIN parser_profiles p ON p.id=json_extract(r.config,'$.parserProfileId') WHERE s.selector='code-projection-v1'`
    )
    .get() as { engine: string } | undefined
  return row?.engine ?? null
}

export async function projectBuiltinCodeJob(opened: OpenedRepresentationVault, ctx: JobContext) {
  const guard = ctx.inputGuard,
    execution = ctx.executionLease,
    build = captureJobWorkerBuild()
  if (!guard || !execution) throw new Error('PROJECTION_JOB_AUTHORITY_REQUIRED')
  const check = () => {
    ctx.signal?.throwIfAborted()
    assertParserJobInput(guard, opened.connection, opened.vaultId, execution)
    build.assertCurrent()
  }
  check()
  const recipe = readParserRecipeSelection(guard, opened.connection, opened.vaultId, execution, 'code-projection-v1').recipe,
    parser = opened.connection
      .prepare('SELECT engine,runtime_capabilities FROM parser_profiles WHERE id=?')
      .get(recipe.config.parserProfileId) as { engine: string; runtime_capabilities: string } | undefined
  if (
    !parser ||
    parser.engine !== BUILTIN_CODE_ENGINE ||
    JSON.parse(parser.runtime_capabilities).protocol !== 'jiwei-builtin-code-v1' ||
    JSON.stringify(guard.proof.recipe) !== JSON.stringify(recipe)
  )
    throw new Error('PARSER_PROFILE_UNAVAILABLE')
  const original = await captureOriginalAssetBytes(opened, guard.proof.original, ctx.signal, 8 * 1024 * 1024)
  check()
  const path = readOriginalAssetPath(opened, guard.proof.original).path,
    result = await ctx.worker<{ nativeArtifact: NativeDocumentArtifact }>(
      'parseCode',
      { path, ext: original.ext.toLowerCase(), nativeArtifact: true },
      ctx.signal,
      build.hash
    )
  check()
  const artifact = result.nativeArtifact
  if (artifact.sourceHash !== nativeHash(original.bytes)) throw new Error('STALE_INPUT')
  readNativeArtifact(artifact)
  const revisionId = uuidv7(),
    parsed = buildCodeResults(artifact, {
      rootRef: guard.proof.original.root,
      snapshotHash: guard.proof.original.snapshotHash,
      revisionId,
      parserProfileId: recipe.config.parserProfileId!,
      recipeId: recipe.id,
      sourceEpoch: guard.proof.original.sourceEpoch,
      policyEpoch: guard.proof.policyEpoch,
      embeddingProfileId: null
    })
  if (!parsed.sourceIR.data || !parsed.semanticUnits.data) throw new Error('DOCUMENT_BODIES_REQUIRED')
  check()
  const projected = await projectParsedSourceJob(opened, ctx, {
    sourceIR: parsed.sourceIR.data,
    semanticUnits: parsed.semanticUnits.data,
    revisionId,
    recipeSelector: 'code-projection-v1',
    sourceFamily: null,
    assertParserCurrent: build.assertCurrent
  })
  check()
  return { artifact, sourceIR: parsed.sourceIR.data, ...projected }
}
