import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { v7 as uuidv7 } from 'uuid'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { storedAssetPath } from '../../assetPaths'
import { buildNativeUnits, createRecognitionArtifact } from '../../parsers/nativeUnits'
import { createDoclingArtifact, documentSourceIR } from '../../parsers/sourceIR'
import { deriveDocumentUnits } from '../../parsers/documentUnits'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceIR } from '@shared/ragCore'

const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ app: { getPath: () => environment.directory }, BrowserWindow: {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

const vaultId = 'ocr-region-vault',
  ref = { vaultId, entityType: 'source' as const, entityId: 'image' },
  bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=', 'base64'),
  frame = {
    version: 1 as const,
    sourceHash: payloadHash(bytes),
    page: 1,
    renderer: 'electron-native-image-v1' as const,
    raster: { sha256: 'a'.repeat(64), width: 1, height: 1 }
  },
  text = 'OCR original text 😀',
  rects = [{ x: 0.15, y: 0.2, width: 0.6, height: 0.4, coordinateSystem: 'normalized' as const }]
let connection: Database.Database, original: RevisionBundle, sourcePath: string
async function owner() {
  const { RepresentationDrafts } = await import('../drafts')
  return new RepresentationDrafts(connection, vaultId, 'region-reviewer')
}
function parsed(inputFrame = frame, engine = 'local:existing-observation') {
  const revisionId = uuidv7(),
    artifact = createRecognitionArtifact('image', bytes, {
      pages: [
        {
          page: 1,
          need: 'scan',
          status: 'done',
          engine,
          text,
          blocks: JSON.stringify([{ label: 'text', text: 'A grounded OCR paragraph', box: [10, 20, 600, 300] }]),
          inputFrame: JSON.stringify(inputFrame),
          updatedAt: 1
        }
      ]
    }),
    built = buildNativeUnits(artifact, {
      rootRef: ref,
      snapshotHash: frame.sourceHash,
      parserProfileId: original?.sourceIR.parserProfileId ?? uuidv7(),
      revisionId
    }),
    map = createSourceTextMap(built.sourceIR)
  return { revisionId, artifact, built, map }
}
function node(ir: SourceIR = original.sourceIR) {
  return ir.nodes.find((value) => value.text === text)!
}
function patch(): HealthPatch {
  const value = node(),
    native = value.nativeRefs.find((span) => span.location.kind === 'native')!,
    range = createSourceTextMap(original.sourceIR).slice(value.id, 0, [...text].length).span.textRange!,
    anchor = { ...native, textRange: range },
    pageRef = value.nativeRefs.find((span) => span.location.kind === 'page' && span.location.validationStatus === 'verified')!
  return {
    type: 'ocr_region',
    operationId: uuidv7(),
    baseRevisionId: original.revision.id,
    anchor,
    beforeHash: payloadHash(text),
    unitRef: anchor,
    pageRef,
    frame: value.ocrPageFrame ?? frame,
    beforeRects: value.ocrRegionOverride?.rects ?? null,
    rects,
    reason: 'HUMAN_REGION_CORRECTION'
  } as unknown as HealthPatch
}
function save(patches = [patch()]) {
  return {
    ref,
    baseRevisionId: original.revision.id,
    expectedEditSequence: 0,
    patches
  }
}
function retained(plan: Awaited<ReturnType<Awaited<ReturnType<typeof owner>>['materialize']>>) {
  const layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId),
    result: RevisionBundle = {
      ...original,
      revision: { vaultId, id: plan.revisionId },
      parentRevision: original.revision,
      sourceIR: plan.sourceIR,
      origin: 'human',
      author: 'region-reviewer',
      reasonCode: 'HUMAN_CORRECTION',
      units: plan.units.map((unit) => {
        const content = layout.content(layout.bodies.get(unit.unitId)!)
        return {
          unit,
          text: content,
          contentHash: payloadHash(content),
          chunkId: uuidv7(),
          stableOwner: { type: 'semantic_unit', id: unit.unitId }
        }
      })
    }
  new RepresentationStore({ connection, vaultId }).writeRevision(result)
  return result
}
beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'jiwei-ocr-region-'))
  const data = join(environment.directory, 'vault')
  mkdirSync(data)
  connection = openKnowledgeConnection(join(data, 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(environment.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: data, vaults: [{ id: vaultId, name: 'Regions', path: data }] })
  )
  sourcePath = storedAssetPath(join(data, 'assets'), frame.sourceHash, 'png')
  mkdirSync(join(sourcePath, '..'), { recursive: true })
  writeFileSync(sourcePath, bytes)
  connection.prepare('INSERT INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(frame.sourceHash, 'png', bytes.length)
  connection
    .prepare(
      "INSERT INTO sources(id,title,kind,space,asset_id,original_name,accessed_at,created_at,updated_at) VALUES('image','OCR image','image','library',?,'image.png',1,1,1)"
    )
    .run(frame.sourceHash)
  const { revisionId, artifact, built, map } = parsed()
  connection
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v3','{}',?,1)"
    )
    .run(built.sourceIR.parserProfileId, payloadHash('native-v3'))
  original = {
    revision: { vaultId, id: revisionId },
    parentRevision: null,
    sourceIR: built.sourceIR,
    artifactBytes: artifact.bytes,
    scope: { rootType: 'source', rootId: 'image', lifecycle: JSON.stringify(['source', 'image', null]) },
    origin: 'machine',
    sourceEpoch: (
      connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='image'").get() as { epoch: number }
    ).epoch,
    recipeId: uuidv7(),
    author: 'machine',
    reasonCode: 'SOURCE_INGEST',
    projections: [],
    nativeMappings: [],
    units: built.semanticUnits.map((unit) => {
      const content = unit.orderedSpans
        .map((span) => (built.sourceIR.nodes.find((entry) => entry.id === span.unitId)!.text ? map.resolve(span).text : ''))
        .join('')
      return {
        unit,
        text: content,
        contentHash: payloadHash(content),
        chunkId: uuidv7(),
        stableOwner: { type: 'semantic_unit', id: unit.unitId }
      }
    })
  }
  new RepresentationStore({ connection, vaultId }).writeRevision(original)
})
afterEach(() => {
  if (connection?.open) connection.close()
  original = undefined as unknown as RevisionBundle
  rmSync(environment.directory, { recursive: true, force: true })
})

it('retains a trusted original page frame while leaving inaccurate model geometry unverified', () => {
  expect(node().ocrPageFrame).toEqual(frame)
  const ground = original.sourceIR.nodes.find((value) => value.text === 'A grounded OCR paragraph')!
  expect(ground.ocrPageFrame).toEqual(frame)
  expect(
    ground.nativeRefs
      .filter((span) => span.location.kind === 'page' && span.location.rects?.length)
      .every((span) => span.location.validationStatus === 'unverified')
  ).toBe(true)
  expect(healthInputs.saveDraft.safeParse(save()).success).toBe(true)
})

it('uses the same durable region path for a Docling original-page RGB receipt without relabeling its hash', async () => {
  const revisionId = uuidv7(),
    parserProfileId = uuidv7(),
    document = {
      schema_name: 'DoclingDocument',
      version: '1',
      body: { self_ref: '#/body', children: [{ cref: '#/texts/0' }] },
      furniture: { self_ref: '#/furniture' },
      groups: [],
      tables: [],
      pictures: [],
      texts: [
        {
          self_ref: '#/texts/0',
          parent: { cref: '#/body' },
          label: 'paragraph',
          text,
          prov: [{ page_no: 1, charspan: [0, [...text].length], bbox: { l: 0, t: 0, r: 1, b: 1, coord_origin: 'TOPLEFT' } }]
        }
      ],
      pages: { '1': { page_no: 1, size: { width: 1, height: 1 } } }
    },
    artifact = createDoclingArtifact(
      'image',
      bytes,
      Buffer.from(
        JSON.stringify({
          format: 'docling-native-v2',
          documentJson: JSON.stringify(document),
          inputPageCount: 1,
          pagesJson: [JSON.stringify({ page_no: 1, size: { width: 1, height: 1 }, parsed_page: { textline_cells: [] } })],
          inputPageFrames: {
            version: 1,
            sourceHash: frame.sourceHash,
            pageCount: 1,
            pages: [
              { page: 1, status: 'captured', size: { width: 1, height: 1 }, raster: { width: 1, height: 1, rgbSha256: 'c'.repeat(64) } }
            ]
          }
        })
      )
    ),
    ir = documentSourceIR(artifact, { rootRef: ref, snapshotHash: frame.sourceHash, revisionId, parserProfileId }),
    units = deriveDocumentUnits(ir),
    map = createSourceTextMap(ir)
  connection
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'docling','2.142.1/protocol-v2','{}',?,1)"
    )
    .run(parserProfileId, payloadHash('docling'))
  original = {
    ...original,
    revision: { vaultId, id: revisionId },
    parentRevision: original.revision,
    sourceIR: ir,
    artifactBytes: artifact.bytes,
    units: units.map((unit) => {
      const content = unit.orderedSpans
        .map((span) => (ir.nodes.find((entry) => entry.id === span.unitId)!.text ? map.resolve(span).text : ''))
        .join('')
      return {
        unit,
        text: content,
        contentHash: payloadHash(content),
        chunkId: uuidv7(),
        stableOwner: { type: 'semantic_unit', id: unit.unitId }
      }
    })
  }
  new RepresentationStore({ connection, vaultId }).writeRevision(original)
  const drafts = await owner(),
    saved = drafts.save(save()),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(node(plan.sourceIR).ocrRegionOverride).toMatchObject({
    origin: 'human',
    rects,
    frame: {
      renderer: 'docling-input-page-v1',
      sourceFormat: 'image',
      raster: { rgbSha256: 'c'.repeat(64), width: 1, height: 1 }
    }
  })
  expect(readFileSync(sourcePath)).toEqual(bytes)
})

it('saves, restores and undoes human region intent, then materializes a durable corrected overlay without changing machine refs', async () => {
  let drafts = await owner()
  const submitted = patch(),
    machine = structuredClone(original),
    saved = drafts.save(save([submitted]))
  expect(saved.validity).toBe('valid')
  connection.close()
  connection = openKnowledgeConnection(join(environment.directory, 'vault', 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  drafts = await owner()
  const reopened = drafts.load({ ref, baseRevisionId: original.revision.id, draftId: saved.draftId })!
  expect(reopened.patches).toEqual([submitted])
  const undone = drafts.edit({ draftId: saved.draftId, expectedEditSequence: saved.editSequence, action: 'undo' })
  expect(drafts.load({ ref, baseRevisionId: original.revision.id, draftId: saved.draftId })?.patches).toEqual([])
  const redone = drafts.edit({ draftId: saved.draftId, expectedEditSequence: undone.editSequence, action: 'redo' })
  expect(drafts.load({ ref, baseRevisionId: original.revision.id, draftId: saved.draftId })?.patches).toEqual([submitted])
  const preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: redone.editSequence })
  expect(preview.patches).toEqual([submitted])
  expect(preview.impact.sourceRefs).toEqual([ref])
  expect(preview.projectionChanges.state).toBe('unavailable') // No recipe/model is configured or started.
  const plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: redone.editSequence }),
    corrected = node(plan.sourceIR)
  expect(corrected.ocrRegionOverride).toMatchObject({
    origin: 'human',
    rects,
    frame,
    authorRef: 'region-reviewer',
    revisionId: plan.revisionId,
    constraintRef: redone.constraintIds[0]
  })
  expect(corrected.text).toBe(text)
  expect(
    corrected.nativeRefs.map((span, index) => ({
      ...span,
      view: node(machine.sourceIR).nativeRefs[index].view,
      revisionId: machine.revision.id,
      location: { ...span.location, revisionId: machine.revision.id }
    }))
  ).toEqual(node(machine.sourceIR).nativeRefs)
  expect(plan.changedUnitIds.length).toBeGreaterThan(0)
  expect(original.sourceIR).toEqual(machine.sourceIR)
  expect(payloadHash(original.artifactBytes!)).toBe(payloadHash(machine.artifactBytes!))
  const candidate = retained(plan),
    store = new RepresentationStore({ connection, vaultId }),
    loaded = connection.transaction(() => drafts.readRebaseRevision(candidate.revision.id))()
  expect(node(loaded.revision.sourceIR!).ocrRegionOverride).toEqual(corrected.ocrRegionOverride)
  expect(store.active()).toBeNull()
  expect(readFileSync(sourcePath)).toEqual(bytes)
})

it('clears only the current human overlay in a later revision and retains the original human revision', async () => {
  const drafts = await owner(),
    saved = drafts.save(save()),
    firstPlan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }),
    first = retained(firstPlan),
    firstOverlay = node(first.sourceIR).ocrRegionOverride!
  original = first
  const clearing = { ...patch(), rects: null } as HealthPatch,
    next = drafts.save(save([clearing])),
    cleared = await drafts.materialize({ draftId: next.draftId, expectedEditSequence: next.editSequence })
  expect(node(cleared.sourceIR).ocrRegionOverride).toBeUndefined()
  expect(cleared.units.flatMap((unit) => unit.manualConstraintRefs)).not.toContain(firstOverlay.constraintRef)
  expect(node(first.sourceIR).ocrRegionOverride).toEqual(firstOverlay)
  const source = connection.transaction(() => drafts.readRebaseDraft(next.draftId, next.editSequence))(),
    { replaySavedPatch } = await import('../overridePatches'),
    reparsed = parsed(),
    inherited = replaySavedPatch(original.sourceIR, reparsed.built.sourceIR, source.constraints)
  expect(inherited).toMatchObject({ state: 'mapped', patch: { type: 'ocr_region', beforeRects: null, rects: null } })
  expect(readFileSync(sourcePath)).toEqual(bytes)
})

it('rejects forged frames, stale preimages and duplicate region edits through the real draft owner', async () => {
  const drafts = await owner(),
    valid = patch() as unknown as Record<string, unknown>,
    invalid = [
      { ...valid, frame: { ...frame, raster: { ...frame.raster, sha256: 'b'.repeat(64) } } },
      { ...valid, beforeHash: 'b'.repeat(64) },
      { ...valid, beforeRects: rects },
      { ...valid, rects: [{ ...rects[0], width: 0 }] },
      { ...valid, rects: [{ ...rects[0], x: 0.9 }] },
      { ...valid, pageRef: { ...(valid.pageRef as object), unitId: original.sourceIR.nodes[0].id } }
    ]
  for (const item of invalid) expect(() => drafts.save(save([item as unknown as HealthPatch]))).toThrow()
  expect(() => drafts.save(save([valid as unknown as HealthPatch, { ...valid, operationId: uuidv7() } as unknown as HealthPatch]))).toThrow(
    'DRAFT_CONFLICT'
  )
  expect(connection.prepare('SELECT count(*) n FROM representation_drafts').get()).toEqual({ n: 0 })
})

it('rechecks real persistence grants before region reads, writes, history or materialization', async () => {
  const drafts = await owner(),
    saved = drafts.save(save())
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='image'").run()
  expect(() => drafts.load({ ref, baseRevisionId: original.revision.id, draftId: saved.draftId })).toThrow('RESTRICTED')
  expect(() => drafts.save({ ...save(), draftId: saved.draftId, expectedEditSequence: saved.editSequence })).toThrow('RESTRICTED')
  expect(() => drafts.edit({ draftId: saved.draftId, expectedEditSequence: saved.editSequence, action: 'undo' })).toThrow('RESTRICTED')
  await expect(drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })).rejects.toThrow('RESTRICTED')
  expect(connection.prepare('SELECT count(*) n FROM representation_revisions').get()).toEqual({ n: 1 })
})

it('keeps region inheritance inside the exact original page frame and rejects cross-frame explicit remapping', async () => {
  const drafts = await owner(),
    submitted = patch(),
    saved = drafts.save(save([submitted])),
    captured = connection.transaction(() => drafts.readRebaseDraft(saved.draftId, saved.editSequence))(),
    { replaySavedPatch } = await import('../overridePatches'),
    { remapOverridePatch, overrideRemapAnchors } = await import('../overrideRemap'),
    { built } = parsed(),
    replay = replaySavedPatch(original.sourceIR, built.sourceIR, captured.constraints)
  expect(replay.state).toBe('mapped')
  if (replay.state !== 'mapped') throw new Error(replay.reasonCode)
  expect(replay.patch).toMatchObject({ type: 'ocr_region', rects, frame })
  const changed = parsed({ ...frame, raster: { ...frame.raster, sha256: 'b'.repeat(64) } }),
    failed = replaySavedPatch(original.sourceIR, changed.built.sourceIR, captured.constraints)
  expect(failed).toMatchObject({ state: 'conflicted', reasonCode: 'OCR_REGION_FRAME_CHANGED' })
  const requested = overrideRemapAnchors(captured.constraints),
    newNode = node(changed.built.sourceIR),
    targets = requested.map((span) => {
      const candidate = newNode.nativeRefs.find(
        (ref) => ref.location.kind === span.location.kind && ref.location.validationStatus === 'verified'
      )!
      return {
        ...candidate,
        ...(span.textRange
          ? { textRange: createSourceTextMap(changed.built.sourceIR).slice(newNode.id, 0, [...text].length).span.textRange }
          : {})
      }
    })
  expect(() =>
    remapOverridePatch(captured.constraints, targets, {
      ref,
      revision: {
        sourceIR: changed.built.sourceIR,
        units: changed.built.semanticUnits.map((unit) => ({ unit })),
        revision: { id: changed.revisionId }
      }
    } as Parameters<typeof remapOverridePatch>[2])
  ).toThrow('OCR_REGION_FRAME_CHANGED')
})
