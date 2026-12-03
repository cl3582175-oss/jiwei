import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { createSourceTextMap } from '../../src/main/lib/sourceSpans'
import { parseXlsx } from '../../src/main/services/parsers/xlsx'
import { RepresentationStore, type RevisionBundle } from '../../src/main/services/ai/representationStore'
import { RepresentationDrafts } from '../../src/main/services/knowledgeHealth/drafts'
import { RepresentationOverrides } from '../../src/main/services/knowledgeHealth/overrides'
import { createParsingDraft } from '../../src/renderer/src/features/knowledgeHealth/parsingDraft'
import { parsingAnchor } from '../../src/renderer/src/features/knowledgeHealth/parsingModel'
import { knowledgeHealthZh } from '../../src/renderer/src/features/knowledgeHealth/messages'
import { createSettingsTransition } from '../../src/renderer/src/lib/settingsTransition'
import type { HealthPatch } from '../../src/shared/knowledgeHealth'

// Only the unavailable Electron shell is replaced. The XLSX package, native
// parser, renderer, draft owner, authorization and migrated SQLite are real.
const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ app: { getPath: () => environment.directory }, BrowserWindow: {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

const vaultId = 'native-context-vault',
  actor = 'native-context-user',
  ref = { vaultId, entityType: 'source' as const, entityId: 'native-context-workbook' },
  body = '请连带核对公式😀',
  m = knowledgeHealthZh.parsingEditor
let connection: Database.Database, root: Root, container: HTMLElement, client: QueryClient

function open() {
  connection = openKnowledgeConnection(join(environment.directory, 'vault', 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
}

async function workbook(formula = 'SUM(B2,1)', parent?: RevisionBundle) {
  const zip = new JSZip(),
    spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    relationships = 'http://schemas.openxmlformats.org/package/2006/relationships'
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'
  )
  zip.file(
    '_rels/.rels',
    `<Relationships xmlns="${relationships}"><Relationship Id="book" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  )
  zip.file(
    'xl/workbook.xml',
    `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets><sheet name="公式核验" sheetId="1" r:id="sheet"/></sheets></workbook>`
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<Relationships xmlns="${relationships}"><Relationship Id="sheet" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<worksheet xmlns="${spreadsheet}"><dimension ref="A1:D8"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${body}</t></is></c></row><row r="8"><c r="D8"><f>${formula}</f></c></row></sheetData></worksheet>`
  )
  // Freeze package timestamps so only original content changes its hash.
  zip.forEach((_path, entry) => {
    entry.date = new Date('2026-01-01T00:00:00Z')
  })
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
    hash = payloadHash(bytes),
    path = join(environment.directory, hash + '.xlsx'),
    parserProfileId = uuidv7(),
    revisionId = uuidv7()
  writeFileSync(path, bytes, { flag: 'wx' })
  connection.prepare('INSERT OR IGNORE INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(hash, 'xlsx', bytes.length)
  if (parent) connection.prepare('UPDATE sources SET asset_id=?,updated_at=updated_at+1 WHERE id=?').run(hash, ref.entityId)
  else
    connection
      .prepare(
        "INSERT INTO sources(id,title,kind,space,asset_id,accessed_at,created_at,updated_at) VALUES(?,'Formula context','document','library',?,1,1,1)"
      )
      .run(ref.entityId, hash)
  connection
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-xlsx','native-v2','{}',?,1)"
    )
    .run(parserProfileId, payloadHash('native-v2'))
  const parsed = await parseXlsx(path, {
      nativeArtifact: true,
      tableStructure: true,
      sourceIRContext: { rootRef: ref, snapshotHash: hash, parserProfileId, revisionId }
    }),
    ir = parsed.sourceIR!,
    map = createSourceTextMap(ir),
    epoch = connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id=?").get(ref.entityId) as {
      epoch: number
    },
    bundle: RevisionBundle = {
      revision: { vaultId, id: revisionId },
      parentRevision: parent?.revision ?? null,
      sourceIR: ir,
      artifactBytes: parsed.nativeArtifact.bytes,
      scope: { rootType: 'source', rootId: ref.entityId, lifecycle: JSON.stringify(['source', ref.entityId, null]) },
      origin: 'machine',
      sourceEpoch: epoch.epoch,
      recipeId: uuidv7(),
      author: 'machine',
      reasonCode: 'SOURCE_INGEST',
      units: parsed.semanticUnits!.map((unit) => {
        const text = unit.orderedSpans
          .map((span) => (ir.nodes.find((node) => node.id === span.unitId)!.text === null ? '' : map.resolve(span).text))
          .join('')
        return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
      }),
      projections: [],
      nativeMappings: []
    }
  new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
  return { bundle, path, hash }
}

function draftApi() {
  const owner = () => new RepresentationDrafts(connection, vaultId, actor)
  return {
    loadDraft: async (...args: Parameters<RepresentationDrafts['load']>) => ({ ok: true as const, data: owner().load(...args) }),
    saveDraft: async (...args: Parameters<RepresentationDrafts['save']>) => ({ ok: true as const, data: owner().save(...args) }),
    editDraft: async (...args: Parameters<RepresentationDrafts['edit']>) => ({ ok: true as const, data: owner().edit(...args) }),
    discardDraft: async (...args: Parameters<RepresentationDrafts['discard']>) => ({ ok: true as const, data: owner().discard(...args) }),
    previewChange: async (...args: Parameters<RepresentationDrafts['previewChange']>) => ({
      ok: true as const,
      data: await owner().previewChange(...args)
    }),
    confirmChange: async (...args: Parameters<RepresentationDrafts['confirmChange']>) => ({
      ok: true as const,
      data: await owner().confirmChange(...args)
    })
  }
}

beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'jiwei-native-context-'))
  mkdirSync(join(environment.directory, 'vault'))
  writeFileSync(
    join(environment.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(environment.directory, 'vault'),
      vaults: [{ id: vaultId, name: 'Context test', path: join(environment.directory, 'vault') }]
    })
  )
  open()
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
  vi.stubGlobal('HTMLFormElement', dom.window.HTMLFormElement)
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  container = document.getElementById('root')!
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
})
afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  vi.unstubAllGlobals()
  if (connection?.open) connection.close()
  rmSync(environment.directory, { recursive: true, force: true })
})

it('selects an actual textless formula cell as related context and retains the native relation across SQLite reopen', async () => {
  const { bundle, path, hash } = await workbook(),
    ir = bundle.sourceIR,
    source = ir.nodes.find((node) => node.cell?.address === 'A1')!,
    target = ir.nodes.find((node) => node.cell?.address === 'D8')!,
    unit = bundle.units.find(
      (value) => value.unit.projectionRole !== 'navigation' && value.unit.orderedSpans.some((span) => span.unitId === source.id)
    )!.unit,
    owner = createParsingDraft(ref, bundle.revision.id, null, draftApi()),
    form = owner.readChunkFieldInput(unit.unitId)
  expect(target).toMatchObject({ text: null, cell: { formula: 'SUM(B2,1)', cachedValue: null, display: null, cacheState: 'missing' } })
  expect(target.nativeRefs[0].textRange).toBeUndefined()
  expect(unit.projectionRole).not.toBe('navigation')
  owner.updateChunkFieldInput(unit.unitId, { ...form, basis: '人工核对 A1 必须连带阅读 D8 原始公式；不计算缓存值' })
  const { ChunkEditor } = await import('../../src/renderer/src/features/knowledgeHealth/ChunkEditor')
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, {
        client,
        children: createElement(ChunkEditor, {
          ir,
          units: bundle.units.map((value) => value.unit),
          unitTexts: bundle.units.map((value) => ({ unitId: value.unit.unitId, text: value.text })),
          projections: [],
          unit,
          onSelect() {},
          owner,
          patches: [],
          disabled: false,
          m
        })
      })
    )
  })
  await act(async () => {
    const details = [...container.querySelectorAll('details')].find((node) => node.firstElementChild?.textContent?.includes(m.context))!
    details.open = true
    details.dispatchEvent(new window.Event('toggle'))
  })
  await act(async () => {
    await vi.waitFor(() => expect(container.querySelector<HTMLSelectElement>('#health-relation-target')?.disabled).toBe(false))
  })
  const select = container.querySelector<HTMLSelectElement>('#health-relation-target')!,
    option = select.querySelector<HTMLOptionElement>(`option[value="${target.id}"]`)
  expect(option, 'A verified native formula cell must remain selectable without a cached body').not.toBeNull()
  expect(option!.textContent).toContain('D8')
  expect(option!.textContent).toContain('SUM(B2,1)')
  expect(option!.textContent).toContain('缺少缓存值')
  await act(async () => {
    option!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  expect(owner.dirty()).toBe(false) // Merely choosing a target remains unapplied local form input.
  await act(async () => {
    ;[...container.querySelectorAll('button')].find((button) => button.textContent === m.relationAdd)!.click()
    await vi.waitFor(() => expect(owner.getSnapshot().patches).toHaveLength(1))
  })
  const patch = owner.getSnapshot().patches[0]
  expect(patch).toMatchObject({
    type: 'relation_edit',
    baseRevisionId: bundle.revision.id,
    beforeHash: payloadHash(body),
    edit: {
      action: 'add',
      from: {
        rootRef: ref,
        sourceSnapshotHash: hash,
        revisionId: bundle.revision.id,
        unitId: source.id,
        location: source.nativeRefs[0].location
      },
      to: target.nativeRefs[0],
      relationType: 'requires_context'
    }
  })
  if (patch.type !== 'relation_edit') throw new Error('relation patch required')
  expect(patch.edit.to.textRange).toBeUndefined()
  expect(ir.nodes.find((node) => node.id === target.id)?.text).toBeNull()
  const transition = createSettingsTransition()
  transition.register('native-context-draft', {
    kind: 'manual-draft',
    dirty: owner.dirty,
    needsLeaveDecision: owner.needsLeaveDecision,
    flush: owner.save,
    discard: owner.discard
  })
  let returned = false
  expect(
    await transition.request('close-health', () => {
      returned = true
    })
  ).toBe(false)
  expect(returned).toBe(false)
  expect(await transition.retainManualDraft()).toBe(true)
  expect(returned).toBe(true)
  const saved = owner.getSnapshot().draft!
  await act(async () => root.render(null))
  owner.invalidate()
  connection.close()
  open()
  const durable = new RepresentationDrafts(connection, vaultId, actor),
    loaded = durable.load({ ref, baseRevisionId: bundle.revision.id, draftId: saved.draftId })!,
    restored = createParsingDraft(ref, bundle.revision.id, loaded, draftApi()),
    materialized = await durable.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(restored.getSnapshot().patches).toEqual([patch])
  expect(materialized.units.flatMap((value) => value.relations)).toContainEqual({
    id: patch.operationId,
    from: {
      ...patch.edit.from,
      revisionId: materialized.revisionId,
      view: 'corrected',
      location: { ...patch.edit.from.location, revisionId: materialized.revisionId }
    },
    to: {
      ...target.nativeRefs[0],
      revisionId: materialized.revisionId,
      view: 'corrected',
      location: { ...target.nativeRefs[0].location, revisionId: materialized.revisionId }
    },
    type: 'requires_context',
    basis: 'human',
    validationState: 'confirmed',
    version: 1
  })
  expect(materialized.sourceIR.nodes.find((node) => node.id === target.id)?.cell).toMatchObject({
    formula: 'SUM(B2,1)',
    cachedValue: null,
    display: null,
    cacheState: 'missing'
  })
  expect(payloadHash(readFileSync(path))).toBe(hash)
  expect(connection.prepare('SELECT count(*) n FROM active_index').get()).toEqual({ n: 0 })
})

it.each(['from', 'to'] as const)(
  'does not inherit a %s formula endpoint after its original changes while both cached bodies remain null',
  async (formulaEndpoint) => {
    const { bundle: original, path, hash } = await workbook(),
      formula = original.sourceIR.nodes.find((node) => node.cell?.address === 'D8')!,
      text = original.sourceIR.nodes.find((node) => node.cell?.address === 'A1')!,
      from = await parsingAnchor(original.sourceIR, formulaEndpoint === 'from' ? formula : text),
      to = await parsingAnchor(original.sourceIR, formulaEndpoint === 'to' ? formula : text),
      patch: HealthPatch = {
        type: 'relation_edit',
        operationId: uuidv7(),
        baseRevisionId: original.revision.id,
        anchor: from.span,
        beforeHash: from.beforeHash,
        edit: {
          action: 'add',
          from: from.span,
          to: to.span,
          relationType: 'requires_context',
          reason: 'HUMAN_CONTEXT_REVIEW',
          basis: '核对真实公式关系'
        }
      },
      drafts = new RepresentationDrafts(connection, vaultId, actor),
      saved = drafts.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [patch] })
    if (formulaEndpoint === 'from') expect(patch.beforeHash).toBe(payloadHash(''))
    const { bundle: changed } = await workbook('SUM(B2,2)', original),
      overrides = new RepresentationOverrides(connection, vaultId, actor),
      prepared = overrides.prepare({
        ref,
        candidateRevisionId: changed.revision.id,
        sourceDraft: { draftId: saved.draftId, expectedEditSequence: 1 }
      }),
      conflicts = overrides.conflicts({ ref, candidateRevisionId: changed.revision.id, rebaseId: prepared.rebaseId })
    expect(changed.sourceIR.nodes.find((node) => node.cell?.address === 'D8')).toMatchObject({
      text: null,
      cell: { formula: 'SUM(B2,2)', cachedValue: null, display: null }
    })
    expect(prepared.state).toBe('conflicted')
    expect(conflicts.items).toMatchObject([{ state: 'conflicted', reasonCode: 'NON_TEXT_CONTENT_PROOF_UNAVAILABLE' }])
    expect(() => overrides.assertReady({ ref, candidateRevisionId: changed.revision.id, rebaseId: prepared.rebaseId })).toThrow(
      'DRAFT_CONFLICT'
    )
    expect(drafts.load({ ref, baseRevisionId: original.revision.id, draftId: saved.draftId })?.patches).toEqual([patch])
    expect(payloadHash(readFileSync(path))).toBe(hash)
    expect(connection.prepare('SELECT count(*) n FROM active_index').get()).toEqual({ n: 0 })
  }
)
