/** Engineering editing-chain input only. The original and raster are real;
 * the cached OCR strings below are controlled input, never a model result,
 * gold label, ordinary-ingest attestation or semantic-quality evidence. */
import { app, nativeImage } from 'electron'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { openDatabase, closeDatabase } from '../../src/main/db'
import { payloadHash, registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { createKnowledgeAccess, authorizedPayloadScope } from '../../src/main/services/knowledgeHealth/access'
import { captureOriginal } from '../../src/main/services/knowledgeHealth/sourceInput'
import { captureNativeObservations } from '../../src/main/services/knowledgeHealth/nativeObservationInput'
import { configureInstalledNativeProjection } from '../../src/main/services/parsers/nativeJobs'
import { createRecognitionArtifact, buildNativeUnits } from '../../src/main/services/parsers/nativeUnits'
import { createLogicalContentLayout } from '../../src/main/lib/logicalContent'
import { RepresentationStore } from '../../src/main/services/ai/representationStore'
import { captureJobWorkerBuild, runInWorker, stopJobsAndWait } from '../../src/main/services/jobs'
import { stopAndWait } from '../../src/main/services/ai/localEmbedding'
import { RecognitionInputFrameSchema } from '../../src/shared/recognitionFrame'
export { prepareSemanticEmbeddingResources } from './ragSemanticEvidence'
export { inspectCandidate } from './knowledgeHealthCandidate'

export const OCR_REGION_ENGINEERING_BASIS = 'engineering-cached-ocr-input; real-original-render; no-ocr-execution; not-semantic-quality'
function opened(directory: string) {
  const root = realpathSync(directory)
  if (root !== realpathSync(app.getPath('userData'))) throw new Error('OCR_REGION_ISOLATED_APP_REQUIRED')
  const config = JSON.parse(readFileSync(join(root, 'jiwei-config.json'), 'utf8')),
    data = realpathSync(config.dataDir),
    vault = config.vaults.find((value: { path: string }) => value.path === config.dataDir)
  if (!data.startsWith(root + sep) || !vault?.id) throw new Error('OCR_REGION_ISOLATED_VAULT_REQUIRED')
  return { dbPath: join(data, 'jiwei.db'), vaultId: vault.id as string }
}
export async function prepareOcrRegionInput(
  directory: string,
  sourceId: string,
  originalPath: string,
  kind: 'image' | 'pdf',
  reuseExistingCache = false
) {
  const location = opened(directory),
    connection = openKnowledgeConnection(location.dbPath),
    rootRef = { vaultId: location.vaultId, entityType: 'source' as const, entityId: sourceId },
    vault = { connection, vaultId: location.vaultId },
    bytes = readFileSync(originalPath)
  try {
    connection.pragma('foreign_keys=ON')
    registerPayloadFunctions(connection)
    const original = await captureOriginal(vault, rootRef),
      grant = createKnowledgeAccess(connection, location.vaultId).authorize({ rootRef, purpose: 'persistence', sink: { type: 'local' } }),
      scope = authorizedPayloadScope(grant)
    if (!scope || grant.sourceClass !== 'knowledge' || original.proof.snapshotHash !== payloadHash(bytes))
      throw new Error('OCR_REGION_ORIGINAL_BINDING_MISMATCH')
    const capturedRaster = join(directory, 'captured-original-page-1.jpg'),
      text = 'OCR_REGION_ENGINEERING_INPUT: controlled cached text; no OCR model was run.',
      blocks = JSON.stringify([
        { label: 'paragraph', text: 'Controlled grounded text; geometry remains unverified.', box: [10, 20, 850, 900] }
      ]),
      existing = reuseExistingCache
        ? (connection
            .prepare(
              "SELECT status,engine,text,blocks,input_frame,updated_at FROM source_pages WHERE source_id=? AND page=1 AND need='scan'"
            )
            .get(sourceId) as
            { status: string; engine: string; text: string; blocks: string; input_frame: string; updated_at: number } | undefined)
        : undefined
    let jpeg: Uint8Array
    if (reuseExistingCache) {
      if (
        !existing ||
        existing.status !== 'done' ||
        existing.engine !== 'engineering:ocr-region-no-ocr-execution' ||
        existing.text !== text ||
        existing.blocks !== blocks
      )
        throw new Error('OCR_REGION_SEEDED_CACHE_CHANGED')
      jpeg = readFileSync(capturedRaster)
    } else if (kind === 'pdf') {
      const build = captureJobWorkerBuild()
      jpeg = await runInWorker<Uint8Array>(
        'renderPdfPage',
        { path: originalPath, page: 1, maxSide: 2048 },
        undefined,
        undefined,
        build.hash
      )
      build.assertCurrent()
    } else {
      let image = nativeImage.createFromBuffer(bytes)
      if (image.isEmpty()) throw new Error('OCR_REGION_ORIGINAL_IMAGE_UNREADABLE')
      const { width, height } = image.getSize(),
        scale = Math.min(1, 2048 / Math.max(width, height))
      if (scale < 1) image = image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' })
      jpeg = image.toJPEG(88)
    }
    original.assertCurrent()
    if (!reuseExistingCache) writeFileSync(capturedRaster, jpeg, { flag: 'wx', mode: 0o600 })
    const raster = nativeImage.createFromBuffer(Buffer.from(jpeg)),
      size = raster.getSize(),
      frame = RecognitionInputFrameSchema.parse({
        version: 1,
        sourceHash: original.proof.snapshotHash,
        page: 1,
        renderer: kind === 'pdf' ? 'pdfjs-page-v1' : 'electron-native-image-v1',
        raster: { sha256: payloadHash(jpeg), width: size.width, height: size.height }
      })
    if (reuseExistingCache) {
      if (JSON.stringify(RecognitionInputFrameSchema.parse(JSON.parse(existing!.input_frame))) !== JSON.stringify(frame))
        throw new Error('OCR_REGION_SEEDED_FRAME_CHANGED')
    } else {
      connection.prepare('DELETE FROM source_pages WHERE source_id=?').run(sourceId)
      connection
        .prepare(
          `INSERT INTO source_pages(source_id,page,need,status,engine,text,blocks,input_frame,error,updated_at)
      VALUES(?,1,'scan','done','engineering:ocr-region-no-ocr-execution',?,?,?,NULL,?)`
        )
        .run(sourceId, text, blocks, JSON.stringify(frame), Date.now())
    }
    await openDatabase() // The bundled helper's settings owner opens this same isolated vault.
    const configured = await configureInstalledNativeProjection(vault, 'recognition'),
      observation = captureNativeObservations(vault, original.proof, 'recognition-projection-v1')
    if (observation.snapshot.kind !== 'recognition') throw new Error('OCR_REGION_WRONG_OBSERVATION_FAMILY')
    const store = new RepresentationStore(vault),
      legacyRevisionId = uuidv7(),
      revisionId = uuidv7(),
      persist = (revision: string, trusted: boolean) => {
        const observations = observation.snapshot.kind === 'recognition' ? observation.snapshot.observations : null
        if (!observations) throw new Error('OCR_REGION_MISSING_OBSERVATIONS')
        const artifact = createRecognitionArtifact(
            sourceId,
            bytes,
            trusted
              ? observations
              : {
                  ...observations,
                  pages: observations.pages.map((page) => ({ ...page, inputFrame: null }))
                }
          ),
          parsed = buildNativeUnits(artifact, {
            rootRef,
            snapshotHash: frame.sourceHash,
            parserProfileId: configured.parserProfileId,
            revisionId: revision
          }),
          layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revision)
        original.assertCurrent()
        observation.assertCurrent()
        store.writeRevision(
          {
            revision: { vaultId: location.vaultId, id: revision },
            parentRevision: null,
            sourceIR: parsed.sourceIR,
            artifactBytes: artifact.bytes,
            scope,
            origin: 'machine',
            sourceEpoch: original.proof.sourceEpoch,
            recipeId: configured.recipeId,
            author: 'engineering-fixture-no-ocr-execution',
            reasonCode: trusted ? 'ENGINEERING_OCR_REGION_UI_INPUT' : 'ENGINEERING_LEGACY_OCR_WITHOUT_FRAME',
            units: parsed.semanticUnits.map((unit) => {
              const body = layout.content(layout.bodies.get(unit.unitId)!)
              return {
                unit,
                text: body,
                contentHash: payloadHash(body),
                chunkId: uuidv7(),
                stableOwner: { type: 'semantic_unit', id: unit.unitId }
              }
            }),
            projections: [],
            nativeMappings: []
          },
          trusted ? observation.proof : undefined
        )
        return parsed.sourceIR.nodes.find((node) => node.text === text)!
      },
      legacy = persist(legacyRevisionId, false),
      node = persist(revisionId, true)
    if (
      existing &&
      JSON.stringify(
        connection
          .prepare("SELECT status,engine,text,blocks,input_frame,updated_at FROM source_pages WHERE source_id=? AND page=1 AND need='scan'")
          .get(sourceId)
      ) !== JSON.stringify(existing)
    )
      throw new Error('OCR_REGION_REUSE_REWROTE_CACHE')
    return {
      ...location,
      ref: rootRef,
      revisionId,
      legacyRevisionId,
      nodeId: node.id,
      legacyNodeId: legacy.id,
      frame,
      capturedRaster,
      text,
      basis: OCR_REGION_ENGINEERING_BASIS,
      baseline: inspectOcrRegionIntegrity(directory, sourceId, [legacyRevisionId, revisionId])
    }
  } finally {
    try {
      await stopJobsAndWait()
    } finally {
      try {
        await stopAndWait()
      } finally {
        try {
          closeDatabase()
        } finally {
          connection.close()
        }
      }
    }
  }
}

/** Read-only machine/source/active snapshot; edits must remain in draft and
 * corrected revisions. Counts are not quality or activation approval. */
export function inspectOcrRegionIntegrity(directory: string, sourceId: string, revisionIds: string[]) {
  const location = opened(directory),
    db = openKnowledgeConnection(location.dbPath, { readonly: true })
  try {
    const changes = () => db.prepare('SELECT total_changes() n').get(),
      before = changes(),
      state = {
        source: db.prepare('SELECT id,asset_id,kind,ai_excluded,space FROM sources WHERE id=?').get(sourceId),
        pages: db
          .prepare('SELECT page,need,status,engine,text,blocks,input_frame,error FROM source_pages WHERE source_id=? ORDER BY page,need')
          .all(sourceId),
        machine: revisionIds.map((id) =>
          db
            .prepare(
              `SELECT r.id,r.content_hash,r.origin,a.artifact_hash,a.snapshot_hash,a.provenance
          FROM representation_revisions r JOIN parser_artifacts a ON a.revision_id=r.id WHERE r.id=?`
            )
            .get(id)
        ),
        active: db.prepare('SELECT * FROM active_index ORDER BY key').all(),
        publications: db.prepare('SELECT count(*) n FROM index_publications').get()
      },
      after = changes()
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('OCR_REGION_INSPECTOR_WROTE')
    return { ...state, readonly: db.readonly, changes: { before, after } }
  } finally {
    db.close()
  }
}
