import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import JSZip from 'jszip'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { parseXlsx } from '../../parsers/xlsx'
import { xlsxFixture } from '../../parsers/__tests__/fixtures'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { registerRecipe } from '../processingRecipe'
import type { HealthPatch } from '@shared/knowledgeHealth'

// No parser/model implementation is replaced. Only the unavailable desktop
// process shell/log sink is controlled; the XLSX bytes/adapter and vault are real.
const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ app: { getPath: () => environment.directory }, BrowserWindow: {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

const root = { vaultId: 't033-workbook-positive', entityType: 'source' as const, entityId: 'workbook' },
  actor = 'workbook-reviewer'
let db: Database.Database, sourcePath: string, sourceHash: string

function open() {
  db = openKnowledgeConnection(join(environment.directory, 'vault', 'jiwei.db'))
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
}
function profile(configuration: string) {
  // A different immutable registered configuration, not a claim that this test
  // runs or admits another parser implementation/version.
  const id = uuidv7(),
    capabilities = JSON.stringify({ adapter: 'jiwei-ooxml/native-v2', configuration })
  db.prepare('INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,?,?,?,?,1)').run(
    id,
    'jiwei-ooxml',
    'native-v2',
    capabilities,
    payloadHash(capabilities)
  )
  return id
}
async function revision(parserProfileId: string, parent: RevisionBundle | null = null) {
  const revisionId = uuidv7(),
    parsed = await parseXlsx(sourcePath, {
      nativeArtifact: true,
      tableStructure: true,
      sourceIRContext: { rootRef: root, snapshotHash: sourceHash, parserProfileId, revisionId }
    }),
    ir = parsed.sourceIR!,
    units = parsed.semanticUnits!,
    layout = createLogicalContentLayout(ir, units, revisionId),
    recipe = registerRecipe(db, { algorithm: 'table-structure', version: 1, parserProfileId, embeddingProfileId: null }),
    bundle: RevisionBundle = {
      revision: { vaultId: root.vaultId, id: revisionId },
      parentRevision: parent?.revision ?? null,
      sourceIR: ir,
      artifactBytes: parsed.nativeArtifact.bytes,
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
        return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
      }),
      projections: [],
      nativeMappings: []
    }
  new RepresentationStore({ connection: db, vaultId: root.vaultId }).writeRevision(bundle)
  return bundle
}
function endpoints(bundle: RevisionBundle) {
  return ['D2', 'D3'].map((address) => {
    const matches = bundle.sourceIR.nodes.filter((node) => node.cell?.address === address)
    expect(matches).toHaveLength(1)
    const node = matches[0]
    expect(node.text).toBeNull()
    expect(node.cell).toMatchObject({ formula: address === 'D2' ? 'B2*2' : 'B3*2', cachedValue: null, cacheState: 'missing' })
    expect(node.nativeRefs).toHaveLength(1)
    expect(node.nativeRefs[0].location).toMatchObject({ kind: 'sheet', region: address, precision: 'unit', validationStatus: 'verified' })
    expect(node.nativeRefs[0].textRange).toBeUndefined()
    return node.nativeRefs[0]
  })
}
async function owners() {
  const drafts = await vi.importActual<typeof import('../drafts')>('../drafts'),
    overrides = await vi.importActual<typeof import('../overrides')>('../overrides')
  return {
    drafts: new drafts.RepresentationDrafts(db, root.vaultId, actor),
    overrides: new overrides.RepresentationOverrides(db, root.vaultId, actor)
  }
}

beforeEach(async () => {
  environment.directory = mkdtempSync(join(tmpdir(), 'jiwei-t033-workbook-'))
  mkdirSync(join(environment.directory, 'vault'))
  writeFileSync(
    join(environment.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(environment.directory, 'vault'),
      vaults: [{ id: root.vaultId, path: join(environment.directory, 'vault') }]
    })
  )
  open()
  const zip = await JSZip.loadAsync(await xlsxFixture(2)),
    xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  zip.file('xl/worksheets/sheet1.xml', xml.replace('<f>B2*2</f><v>2</v>', '<f>B2*2</f>').replace('<f>B3*2</f><v>4</v>', '<f>B3*2</f>'))
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  sourceHash = payloadHash(bytes)
  const assetDirectory = join(environment.directory, 'vault', 'assets', sourceHash.slice(0, 2), sourceHash.slice(2, 4))
  mkdirSync(assetDirectory, { recursive: true })
  sourcePath = join(assetDirectory, sourceHash + '.xlsx')
  writeFileSync(sourcePath, bytes)
  db.prepare(
    "INSERT INTO assets(id,mime,ext,size,created_at) VALUES(?,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','xlsx',?,1)"
  ).run(sourceHash, bytes.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,original_name,space,accessed_at,created_at,updated_at) VALUES(?,'Formula workbook','xlsx',?,'formulas.xlsx','library',1,1,1)"
  ).run(root.entityId, sourceHash)
})
afterEach(() => {
  if (db?.open) db.close()
  rmSync(environment.directory, { recursive: true, force: true })
})

it.each(['same-profile', 'new-profile-identity'] as const)(
  'inherits a saved relation between two actual formula-only cells after reparsing the identical XLSX with %s',
  async (mode) => {
    const oldProfile = profile('original'),
      base = await revision(oldProfile),
      [from, to] = endpoints(base),
      initial = await owners(),
      patch: HealthPatch = {
        type: 'relation_edit',
        operationId: uuidv7(),
        baseRevisionId: base.revision.id,
        anchor: from,
        beforeHash: payloadHash(''),
        edit: { action: 'add', from, to, relationType: 'requires_context', reason: '核对原件的两端', basis: '人工关联意图的工程夹具' }
      },
      saved = initial.drafts.save({ ref: root, baseRevisionId: base.revision.id, expectedEditSequence: 0, patches: [patch] }),
      originalRecords = db.prepare('SELECT * FROM manual_unit_constraints WHERE draft_id=?').all(saved.draftId),
      targetProfile = mode === 'same-profile' ? oldProfile : profile('registered-profile-configuration-change'),
      target = await revision(targetProfile, base),
      [nextFrom, nextTo] = endpoints(target)
    expect(target.sourceIR.snapshotHash).toBe(base.sourceIR.snapshotHash)
    expect(target.sourceIR.artifactHash).toBe(base.sourceIR.artifactHash)
    expect(target.sourceIR.parserProfileId === base.sourceIR.parserProfileId).toBe(mode === 'same-profile')
    expect(nextFrom.unitId).not.toBe(from.unitId)
    expect(nextTo.unitId).not.toBe(to.unitId)
    const prepared = initial.overrides.prepare({
        ref: root,
        candidateRevisionId: target.revision.id,
        sourceDraft: { draftId: saved.draftId, expectedEditSequence: saved.editSequence }
      }),
      query = { ref: root, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }
    expect(prepared.state).toBe('mapped')
    expect(initial.overrides.conflicts(query).items).toMatchObject([{ state: 'mapped', reasonCode: 'UNIQUE_VERIFIED_MAPPING' }])
    const ready = initial.overrides.assertReady(query)
    expect(ready.patches).toMatchObject([
      { type: 'relation_edit', beforeHash: payloadHash(''), edit: { action: 'add', from: nextFrom, to: nextTo, basis: patch.edit.basis } }
    ])
    const adopted = initial.overrides.adoptDraft({ ...query, expectedVersion: prepared.version })
    expect(adopted.validity).toBe('valid')
    db.close()
    open()
    const reopened = await owners(),
      inherited = reopened.drafts.load({ ref: root, baseRevisionId: target.revision.id, draftId: adopted.draftId })!,
      constraints = db.transaction(() => reopened.drafts.readRebaseDraft(adopted.draftId, adopted.editSequence))().constraints,
      plan = await reopened.drafts.materialize({ draftId: adopted.draftId, expectedEditSequence: adopted.editSequence }),
      mappedFrom = plan.sourceIR.nodes.find((node) => node.cell?.address === 'D2')!.nativeRefs[0],
      mappedTo = plan.sourceIR.nodes.find((node) => node.cell?.address === 'D3')!.nativeRefs[0]
    expect(inherited.validity).toBe('valid')
    expect(constraints).toMatchObject([
      {
        author: actor,
        beforeHash: payloadHash(''),
        provenance: {
          sourceConstraintId: saved.constraintIds[0],
          sourceRevisionId: base.revision.id,
          originalConstraintId: saved.constraintIds[0],
          originalAuthor: actor,
          originalBeforeHash: payloadHash('')
        }
      }
    ])
    expect(inherited.patches[0]).toMatchObject({ type: 'relation_edit', beforeHash: payloadHash(''), edit: { from: nextFrom, to: nextTo } })
    expect(plan.units.flatMap((unit) => unit.relations)).toContainEqual(
      expect.objectContaining({ from: mappedFrom, to: mappedTo, type: 'requires_context', basis: 'human', validationState: 'confirmed' })
    )
    for (const address of ['D2', 'D3']) {
      const node = plan.sourceIR.nodes.find((node) => node.cell?.address === address)!
      expect(node.text).toBeNull()
      expect(node.nativeRefs[0].textRange).toBeUndefined()
      expect(node.cell?.cachedValue).toBeNull()
    }
    expect(db.prepare('SELECT * FROM manual_unit_constraints WHERE draft_id=?').all(saved.draftId)).toEqual(originalRecords)
    expect(payloadHash(readFileSync(sourcePath))).toBe(sourceHash)
    expect(db.prepare('SELECT * FROM active_index').all()).toEqual([])
  }
)
