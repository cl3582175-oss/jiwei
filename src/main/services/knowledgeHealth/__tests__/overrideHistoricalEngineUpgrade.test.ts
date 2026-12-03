import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import JSZip from 'jszip'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { adaptNativeDocument, readNativeArtifact, type NativeDocumentArtifact } from '../../parsers/nativeDocument'
import { parsePptx } from '../../parsers/pptx'
import { deriveDocumentUnits } from '../../parsers/documentUnits'
import { pptxFixture } from '../../parsers/__tests__/fixtures'
import { historicalNativePptx } from '../../parsers/__tests__/historicalNativePptxFixture'
import { registerRecipe } from '../processingRecipe'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceIR, SourceSpanRef, SemanticUnit } from '@shared/ragCore'

// Only the unavailable desktop shell/log sink is controlled. Historical/current
// parser code, immutable original/artifacts, SQLite and override owners are real.
const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ app: { getPath: () => environment.directory }, BrowserWindow: {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

const root = { vaultId: 't033-historical-pptx', entityType: 'source' as const, entityId: 'presentation' },
  actor = 'historical-engine-reviewer',
  retainedBody = 'Retention is 13 days.😀',
  relatedBody = 'Calibration never waives approval.'
let db: Database.Database, sourcePath: string, sourceHash: string
// A release archive or shallow CI checkout does not contain the immutable
// historical source resource. An explicit run requires it and fails if missing;
// default skips are not evidence that the engine migration was exercised.
const historicalIt = it.skipIf(process.env.JIWEI_HISTORICAL_ENGINE_TEST !== '1')

function open() {
  db = openKnowledgeConnection(join(environment.directory, 'vault', 'jiwei.db'))
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
}
async function source(repeated: boolean) {
  const zip = await JSZip.loadAsync(await pptxFixture(1))
  zip.file(
    'ppt/presentation.xml',
    '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="r1"/></p:sldIdLst></p:presentation>'
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    '<Relationships><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'
  )
  const original = await zip.file('ppt/slides/slide1.xml')!.async('string'),
    xml = original
      .replace('<p:nvSpPr>', '<p:nvSpPr><p:cNvPr id="2" name="title"/>')
      .replace('<p:sp><p:txBody>', '<p:sp><p:nvSpPr><p:cNvPr id="3" name="retention"/></p:nvSpPr><p:txBody>')
      .replace('<a:t>正文 1</a:t>', `<a:t>${retainedBody}</a:t>${repeated ? `</a:r><a:r><a:t>${retainedBody}</a:t>` : ''}`)
      .replace(
        '</p:spTree>',
        `<p:sp><p:nvSpPr><p:cNvPr id="4" name="approval"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>${relatedBody}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree>`
      )
  zip.file('ppt/slides/slide1.xml', xml)
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  sourceHash = payloadHash(bytes)
  const assetDirectory = join(environment.directory, 'vault', 'assets', sourceHash.slice(0, 2), sourceHash.slice(2, 4))
  mkdirSync(assetDirectory, { recursive: true })
  sourcePath = join(assetDirectory, sourceHash + '.pptx')
  writeFileSync(sourcePath, bytes)
  db.prepare(
    "INSERT INTO assets(id,mime,ext,size,created_at) VALUES(?,'application/vnd.openxmlformats-officedocument.presentationml.presentation','pptx',?,1)"
  ).run(sourceHash, bytes.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,original_name,space,accessed_at,created_at,updated_at) VALUES(?,'Historical engine presentation','pptx',?,'historical.pptx','library',1,1,1)"
  ).run(root.entityId, sourceHash)
  return bytes
}
function profile(artifact: NativeDocumentArtifact, sourceIdentity: unknown) {
  const engine = readNativeArtifact(artifact).engine,
    id = uuidv7(),
    capabilities = JSON.stringify({ engine, sourceIdentity })
  db.prepare('INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,?,?,?,?,1)').run(
    id,
    engine.name,
    engine.version,
    capabilities,
    payloadHash(capabilities)
  )
  return id
}
async function pair(repeated: boolean) {
  const bytes = await source(repeated),
    historical = await historicalNativePptx(),
    oldArtifact = await historical.parse(sourcePath),
    oldProfile = profile(oldArtifact, historical.provenance),
    oldContext = { rootRef: root, snapshotHash: sourceHash, parserProfileId: oldProfile, revisionId: uuidv7() },
    oldIR = adaptNativeDocument(oldArtifact, oldContext),
    currentSource = [
      'src/main/services/parsers/pptx.ts',
      'src/main/services/parsers/ooxml.ts',
      'src/main/services/parsers/nativeDocument.ts',
      'src/main/services/parsers/documentUnits.ts'
    ].map((path) => ({ path, sha256: payloadHash(readFileSync(resolve(path))) })),
    currentResult = await parsePptx(sourcePath, { nativeArtifact: true, documentStructure: true }),
    targetProfile = profile(currentResult.nativeArtifact, currentSource),
    targetContext = { rootRef: root, snapshotHash: sourceHash, parserProfileId: targetProfile, revisionId: uuidv7() },
    current = { nativeArtifact: currentResult.nativeArtifact, sourceIR: adaptNativeDocument(currentResult.nativeArtifact, targetContext) },
    currentUnits = deriveDocumentUnits(current.sourceIR)
  expect(readNativeArtifact(oldArtifact).engine).toEqual({ name: 'jiwei-ooxml', version: 'native-v1' })
  expect(readNativeArtifact(current.nativeArtifact).engine).toEqual({ name: 'jiwei-document-structure', version: 'structure-v1' })
  expect(oldArtifact.version).toBe('native-document-v1')
  expect(current.nativeArtifact.version).toBe('native-document-v3')
  expect(oldArtifact.hash).not.toBe(current.nativeArtifact.hash)
  expect(oldArtifact.sourceHash).toBe(sourceHash)
  expect(current.nativeArtifact.sourceHash).toBe(sourceHash)
  expect(current.sourceIR!.nodes.length).toBeGreaterThan(oldIR.nodes.length)
  expect(historical.provenance.sourceFiles.find((item) => item.path === 'src/main/services/parsers/pptx.ts')!.sha256).not.toBe(
    currentSource[0].sha256
  )

  const store = new RepresentationStore({ connection: db, vaultId: root.vaultId }),
    write = (artifact: NativeDocumentArtifact, ir: SourceIR, units: SemanticUnit[], parent: RevisionBundle | null): RevisionBundle => {
      const revisionId = ir.nodes[0].nativeRefs[0].revisionId,
        layout = createLogicalContentLayout(ir, units, revisionId),
        recipe = registerRecipe(db, {
          algorithm: parent ? 'document-structure' : 'native-extraction',
          version: 1,
          parserProfileId: ir.parserProfileId,
          embeddingProfileId: null
        }),
        bundle: RevisionBundle = {
          revision: { vaultId: root.vaultId, id: revisionId },
          parentRevision: parent?.revision ?? null,
          sourceIR: ir,
          artifactBytes: artifact.bytes,
          scope: { rootType: 'source', rootId: root.entityId, lifecycle: JSON.stringify(['source', root.entityId, null]) },
          origin: 'machine',
          sourceEpoch: (
            db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id=?").get(root.entityId) as {
              epoch: number
            }
          ).epoch,
          recipeId: recipe.id,
          author: 'machine',
          reasonCode: 'SOURCE_INGEST',
          units: units.map((unit) => {
            const text = layout.content(layout.bodies.get(unit.unitId)!)
            return {
              unit,
              chunkId: uuidv7(),
              text,
              contentHash: payloadHash(text),
              stableOwner: { type: 'semantic_unit', id: unit.unitId }
            }
          }),
          projections: [],
          nativeMappings: []
        }
      store.writeRevision(bundle)
      return bundle
    },
    // The historical raw extractor supplied no semantic units. Keep that honest
    // absence rather than manufacturing old units with the current algorithm.
    base = write(oldArtifact, oldIR, [], null),
    target = write(current.nativeArtifact, current.sourceIR, currentUnits, base)
  return { bytes, base, target, oldArtifact, currentArtifact: current.nativeArtifact, historical: historical.provenance, currentSource }
}
function anchor(ir: SourceIR, shapeId: string, occurrence = 0): SourceSpanRef {
  const matches = ir.nodes.filter(
      (node) => node.text !== null && node.nativeRefs.some((ref) => ref.location.kind === 'slide' && ref.location.shapeId === shapeId)
    ),
    selected = matches[occurrence]
  if (!selected) throw new Error('ACTUAL_SLIDE_TEXT_ANCHOR_REQUIRED')
  return createSourceTextMap(ir).slice(selected.id, 0, [...selected.text!].length).span
}
async function owners() {
  const drafts = await vi.importActual<typeof import('../drafts')>('../drafts'),
    overrides = await vi.importActual<typeof import('../overrides')>('../overrides')
  return {
    drafts: new drafts.RepresentationDrafts(db, root.vaultId, actor),
    overrides: new overrides.RepresentationOverrides(db, root.vaultId, actor)
  }
}
function label(bundle: RevisionBundle, selected: SourceSpanRef): HealthPatch {
  return {
    type: 'aux_edit',
    operationId: uuidv7(),
    baseRevisionId: bundle.revision.id,
    anchor: selected,
    unitRef: selected,
    beforeHash: payloadHash(createSourceTextMap(bundle.sourceIR).resolve(selected).text),
    field: 'label',
    value: 'Human intent survives the actual parser migration',
    origin: 'human',
    reason: 'HUMAN_AUXILIARY_EDIT'
  }
}
function retain(name: string, parsed: Awaited<ReturnType<typeof pair>>, result: unknown) {
  if (!process.env.JIWEI_ENGINE_UPGRADE_OUTPUT) return
  const directory = resolve(process.env.JIWEI_ENGINE_UPGRADE_OUTPUT, name)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'original.pptx'), parsed.bytes, { flag: 'wx' })
  writeFileSync(join(directory, 'historical-artifact.json'), parsed.oldArtifact.bytes, { flag: 'wx' })
  writeFileSync(join(directory, 'current-artifact.json'), parsed.currentArtifact.bytes, { flag: 'wx' })
  writeFileSync(
    join(directory, 'result.json'),
    JSON.stringify(
      {
        kind: 'actual-historical-builtin-parser-migration-engineering',
        passed: true,
        qualityAccepted: false,
        humanAccepted: false,
        thirdPartyPackageUpgrade: false,
        originalHash: sourceHash,
        historical: { ...parsed.historical, artifactHash: parsed.oldArtifact.hash, engine: readNativeArtifact(parsed.oldArtifact).engine },
        current: {
          sourceFiles: parsed.currentSource,
          artifactHash: parsed.currentArtifact.hash,
          engine: readNativeArtifact(parsed.currentArtifact).engine
        },
        result
      },
      null,
      2
    ) + '\n',
    { flag: 'wx' }
  )
}

beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'jiwei-historical-engine-'))
  mkdirSync(join(environment.directory, 'vault'))
  writeFileSync(
    join(environment.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(environment.directory, 'vault'),
      vaults: [{ id: root.vaultId, path: join(environment.directory, 'vault') }]
    })
  )
  open()
})
afterEach(() => {
  if (db?.open) db.close()
  rmSync(environment.directory, { recursive: true, force: true })
})

historicalIt(
  'inherits a saved label and both relation ends from the actual historical native-v1 PPTX engine into the current structure engine',
  async () => {
    const parsed = await pair(false),
      { base, target } = parsed,
      oldBytesHash = payloadHash(parsed.oldArtifact.bytes),
      [from, to] = [anchor(base.sourceIR, '3'), anchor(base.sourceIR, '4')],
      api = await owners(),
      relation: HealthPatch = {
        type: 'relation_edit',
        operationId: uuidv7(),
        baseRevisionId: base.revision.id,
        anchor: from,
        beforeHash: payloadHash(retainedBody),
        edit: {
          action: 'add',
          from,
          to,
          relationType: 'requires_context',
          reason: '保留真实原件两端的人工作用域',
          basis: '工程夹具中的明确人工意图'
        }
      },
      saved = api.drafts.save({
        ref: root,
        baseRevisionId: base.revision.id,
        expectedEditSequence: 0,
        patches: [label(base, from), relation]
      }),
      oldConstraints = db.prepare('SELECT * FROM manual_unit_constraints WHERE draft_id=? ORDER BY id').all(saved.draftId),
      prepared = api.overrides.prepare({
        ref: root,
        candidateRevisionId: target.revision.id,
        sourceDraft: { draftId: saved.draftId, expectedEditSequence: saved.editSequence }
      }),
      query = { ref: root, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }
    expect(prepared.state).toBe('mapped')
    expect(api.overrides.conflicts(query).items).toHaveLength(2)
    expect(
      api.overrides.conflicts(query).items.every((item) => item.state === 'mapped' && item.reasonCode === 'UNIQUE_VERIFIED_MAPPING')
    ).toBe(true)
    const ready = api.overrides.assertReady(query),
      nextFrom = anchor(target.sourceIR, '3'),
      nextTo = anchor(target.sourceIR, '4')
    expect(ready.patches).toMatchObject([
      {
        type: 'aux_edit',
        baseRevisionId: target.revision.id,
        anchor: nextFrom,
        unitRef: nextFrom,
        value: 'Human intent survives the actual parser migration'
      },
      { type: 'relation_edit', baseRevisionId: target.revision.id, edit: { from: nextFrom, to: nextTo, relationType: 'requires_context' } }
    ])
    const adopted = api.overrides.adoptDraft({ ...query, expectedVersion: prepared.version })
    expect(adopted.validity).toBe('valid')
    db.close()
    open()
    const reopened = await owners(),
      inherited = reopened.drafts.load({ ref: root, baseRevisionId: target.revision.id, draftId: adopted.draftId })!,
      constraints = db.transaction(() => reopened.drafts.readRebaseDraft(adopted.draftId, adopted.editSequence))().constraints,
      plan = await reopened.drafts.materialize({ draftId: adopted.draftId, expectedEditSequence: adopted.editSequence })
    expect(inherited.validity).toBe('valid')
    expect(inherited.patches).toEqual(ready.patches)
    expect(constraints).toHaveLength(2)
    expect(
      constraints.every(
        (item) =>
          item.author === actor &&
          item.provenance?.originalAuthor === actor &&
          item.provenance?.sourceRevisionId === base.revision.id &&
          saved.constraintIds.includes(item.provenance.sourceConstraintId)
      )
    ).toBe(true)
    expect(plan.units.flatMap((unit) => unit.relations)).toContainEqual(
      expect.objectContaining({
        type: 'requires_context',
        basis: 'human',
        validationState: 'confirmed',
        from: expect.objectContaining({ location: expect.objectContaining({ kind: 'slide', shapeId: '3' }) }),
        to: expect.objectContaining({ location: expect.objectContaining({ kind: 'slide', shapeId: '4' }) })
      })
    )
    expect(db.prepare('SELECT * FROM manual_unit_constraints WHERE draft_id=? ORDER BY id').all(saved.draftId)).toEqual(oldConstraints)
    expect(payloadHash(parsed.oldArtifact.bytes)).toBe(oldBytesHash)
    expect(payloadHash(readFileSync(sourcePath))).toBe(sourceHash)
    expect(db.prepare('SELECT * FROM active_index').all()).toEqual([])
    retain('unique-inheritance', parsed, {
      sourceConstraintIds: saved.constraintIds,
      prepared,
      inherited,
      constraints,
      originalConstraintsUnchanged: true,
      activeIndexUnchanged: true
    })
  }
)

historicalIt(
  'blocks the real historical-to-current engine migration when one actual shape contains repeated text occurrences',
  async () => {
    const parsed = await pair(true),
      { base, target } = parsed,
      oldBytesHash = payloadHash(parsed.oldArtifact.bytes),
      selected = anchor(base.sourceIR, '3'),
      api = await owners(),
      saved = api.drafts.save({ ref: root, baseRevisionId: base.revision.id, expectedEditSequence: 0, patches: [label(base, selected)] }),
      originalConstraints = db.prepare('SELECT * FROM manual_unit_constraints WHERE draft_id=? ORDER BY id').all(saved.draftId),
      prepared = api.overrides.prepare({
        ref: root,
        candidateRevisionId: target.revision.id,
        sourceDraft: { draftId: saved.draftId, expectedEditSequence: saved.editSequence }
      }),
      query = { ref: root, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId },
      conflicts = api.overrides.conflicts(query).items
    expect(base.sourceIR.nodes.filter((node) => node.text === retainedBody)).toHaveLength(2)
    expect(target.sourceIR.nodes.filter((node) => node.text === retainedBody)).toHaveLength(2)
    expect(prepared.state).toBe('conflicted')
    expect(conflicts).toMatchObject([{ state: 'conflicted', reasonCode: 'ANCHOR_AMBIGUOUS' }])
    expect(() => api.overrides.assertReady(query)).toThrow('DRAFT_CONFLICT')
    const adopted = api.overrides.adoptDraft({ ...query, expectedVersion: prepared.version })
    // A conflicted workspace remains reviewable. It must preserve the unresolved
    // intent and prevent materialization instead of silently choosing one hit.
    expect(adopted).toMatchObject({ validity: 'conflicted', rebase: { state: 'conflicted', rebaseId: prepared.rebaseId } })
    db.close()
    open()
    const reopened = await owners()
    expect(reopened.overrides.conflicts(query).items).toEqual(conflicts)
    expect(reopened.drafts.load({ ref: root, baseRevisionId: target.revision.id, draftId: adopted.draftId })?.validity).toBe('conflicted')
    await expect(reopened.drafts.materialize({ draftId: adopted.draftId, expectedEditSequence: adopted.editSequence })).rejects.toThrow(
      'DRAFT_CONFLICT'
    )
    expect(reopened.drafts.load({ ref: root, baseRevisionId: base.revision.id, draftId: saved.draftId })?.validity).toBe('valid')
    expect(db.prepare('SELECT * FROM manual_unit_constraints WHERE draft_id=? ORDER BY id').all(saved.draftId)).toEqual(originalConstraints)
    expect(payloadHash(parsed.oldArtifact.bytes)).toBe(oldBytesHash)
    expect(payloadHash(readFileSync(sourcePath))).toBe(sourceHash)
    expect(db.prepare('SELECT * FROM active_index').all()).toEqual([])
    retain('ambiguous-rejection', parsed, {
      sourceConstraintIds: saved.constraintIds,
      prepared,
      conflicts,
      originalConstraintsUnchanged: true,
      activeIndexUnchanged: true
    })
  }
)
