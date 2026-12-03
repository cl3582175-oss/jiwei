import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import type { DuplicateUnitRef, DuplicateReviewState } from '@shared/knowledgeDuplicates'
const env = vi.hoisted(() => ({
  dir: '',
  connection: null as Database.Database | null,
  closing: new Set<(connection: Database.Database) => void>(),
  network: vi.fn(() => {
    throw new Error('UNEXPECTED_NETWORK')
  })
}))
vi.mock('electron', () => ({
  app: { getPath: () => env.dir, getAppPath: () => process.cwd(), getLocale: () => 'en', on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  dialog: {},
  net: { fetch: env.network }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  onDatabaseClosing: (callback: (connection: Database.Database) => void) => {
    env.closing.add(callback)
    return () => env.closing.delete(callback)
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions, putDerivedPayload, payloadScopeKey, payloadHash } from '../../../db/derivedPayloads'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { DuplicateGroupsService, enforceDuplicateGovernanceLifetime } from '../duplicates'
import { installKnowledgeLifecycle } from '../lifecycle'
import { emit } from '../../../events'
import { RepresentationStore } from '../../ai/representationStore'
import { authorizePreviewRevision } from '../previewPolicy'
import { saveManualDraftsIn, readManualDraftsIn } from '../manualDrafts'
import { jsonToYState } from '../../../lib/yjson'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { createKnowledgeAccess, authorizedPayloadScope } from '../access'
const vaultId = 'duplicate-vault'
let db: Database.Database, service: DuplicateGroupsService, selections: DuplicateUnitRef[]
beforeEach(() => {
  env.network.mockClear()
  env.dir = mkdtempSync(join(tmpdir(), 'jiwei-duplicates-'))
  mkdirSync(join(env.dir, 'vault'))
  writeFileSync(
    join(env.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(env.dir, 'vault'), vaults: [{ id: vaultId, path: join(env.dir, 'vault') }] })
  )
  db = openKnowledgeConnection(join(env.dir, 'vault', 'jiwei.db'))
  env.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  const text = 'A reliable local knowledge source preserves every member and every source revision in the review.'
  const roots = ['a', 'b', 'c', 'd'].map((entityId) => ({ vaultId, entityType: 'source' as const, entityId }))
  roots.forEach((root) =>
    db
      .prepare("INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES(?,?,'file','library',1,1,1)")
      .run(root.entityId, 'Actual ' + root.entityId)
  )
  const { bundles } = publishSelectedCorpus(
    db,
    vaultId,
    roots.map((root, i) => ({
      root,
      units: [
        {
          nativeId: 'unit-' + i,
          text: i < 2 ? text : i === 2 ? text + '!' : 'Completely unrelated gardening instructions.',
          location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' }
        }
      ]
    }))
  )
  selections = bundles.map((bundle, i) => ({ ref: roots[i], revisionId: bundle.revision.id, chunkId: bundle.units[0].chunkId }))
  service = new DuplicateGroupsService({ connection: db, vaultId }, 'human-reviewer')
})
afterEach(() => {
  expect(env.network).not.toHaveBeenCalled()
  for (const close of [...env.closing]) close(db)
  env.closing.clear()
  if (db?.open) db.close()
  env.connection = null
  rmSync(env.dir, { recursive: true, force: true })
})
async function create(members = selections.slice(0, 2)) {
  const preview = await service.preview({ action: 'create_groups', members })
  expect(preview.state).toBe('ready')
  if (preview.state !== 'ready') throw new Error('NO_PREVIEW')
  expect(db.prepare('SELECT count(*) n FROM similarity_group_bindings').get()).toEqual({ n: 0 })
  const input = { previewToken: preview.previewToken, idempotencyKey: uuidv7() }
  const receipt = service.confirm(input)
  expect(service.confirm(input)).toEqual(receipt)
  return { preview, receipt, groupId: receipt.changes[0].groupId }
}
function review(groupId: string): DuplicateReviewState {
  const members = service.members({ groupId }).members
  return {
    decision: 'duplicate',
    labels: members.map((m, i) => ({
      ...m.label,
      role: i === 0 ? 'template' : 'copy',
      version: { state: 'known', text: 'v1', origin: 'human' },
      condition: { state: 'known', text: 'Only this agreement', origin: 'human' }
    })),
    preferredMemberId: members[0].memberId,
    note: 'Reviewed for this condition only.',
    keepAllReferences: true
  }
}

it('resolves review members and historical preferred sources from the currently authorized units', async () => {
  const { groupId } = await create(),
    [first, preferred] = service.members({ groupId }).members,
    state = { ...review(groupId), preferredMemberId: preferred.memberId },
    location = { sourceTitle: 'Renamed preferred source', ordinal: preferred.unit.ordinal }
  db.prepare('UPDATE sources SET title=? WHERE id=?').run(location.sourceTitle, preferred.unit.selection.ref.entityId)
  const preview = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: state })
  if (preview.state !== 'ready') throw new Error('Expected a review preview')
  expect(preview).toMatchObject({
    reviewMembers: [
      { memberId: first.memberId, sourceTitle: first.unit.sourceTitle, ordinal: first.unit.ordinal },
      { memberId: preferred.memberId, ...location }
    ]
  })
  const receipt = service.confirm({ previewToken: preview.previewToken, idempotencyKey: uuidv7() }),
    eventId = receipt.changes[0].eventId!
  expect(service.history({ groupId, pageSize: 1 }).events).toMatchObject([{ id: eventId, preferredUnit: location, review: state }])
  const undo = await service.preview({ action: 'undo_review', groupId, expectedVersion: 1, eventId })
  expect(undo).toMatchObject({ reviewMembers: [{ memberId: first.memberId }, { memberId: preferred.memberId, ...location }] })
})
it('lists a real Cornell body beside non-text navigation units without treating navigation as comparable content', async () => {
  const noteId = 'cornell-source',
    root = { vaultId, entityType: 'note' as const, entityId: noteId },
    text = 'A real Cornell body remains readable beside its empty cue and structural containers.',
    state = jsonToYState({
      type: 'doc',
      content: [
        {
          type: 'cornellRow',
          attrs: { id: 'native-row' },
          content: [
            { type: 'cornellCue', content: [{ type: 'paragraph', attrs: { id: 'native-cue' }, content: [] }] },
            { type: 'cornellBody', content: [{ type: 'paragraph', attrs: { id: 'native-body' }, content: [{ type: 'text', text }] }] }
          ]
        },
        {
          type: 'cornellSummary',
          attrs: { id: 'native-summary' },
          content: [{ type: 'paragraph', attrs: { id: 'native-summary-text' }, content: [] }]
        }
      ]
    })
  db.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,'Actual Cornell note',1,1,1,1)").run(noteId)
  db.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(noteId, Buffer.from(state))
  const artifact = createNativeNoteArtifact(noteId, state),
    revisionId = uuidv7(),
    parserProfileId = uuidv7(),
    parsed = buildNativeUnits(artifact, { rootRef: root, snapshotHash: payloadHash(state), parserProfileId, revisionId }),
    layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId),
    scope = authorizedPayloadScope(
      createKnowledgeAccess(db, vaultId).authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } })
    )!
  db.prepare(
    "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v2','{}',?,1)"
  ).run(parserProfileId, payloadHash('native-v2'))
  new RepresentationStore({ connection: db, vaultId }).writeRevision({
    revision: { vaultId, id: revisionId },
    parentRevision: null,
    sourceIR: parsed.sourceIR,
    artifactBytes: artifact.bytes,
    scope,
    origin: 'machine',
    sourceEpoch: (db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id=?").get(noteId) as { epoch: number })
      .epoch,
    recipeId: uuidv7(),
    author: 'machine',
    reasonCode: 'NATIVE_TEST',
    units: parsed.semanticUnits.map((unit) => {
      const body = layout.content(layout.bodies.get(unit.unitId)!)
      return {
        unit,
        chunkId: uuidv7(),
        text: body,
        contentHash: payloadHash(body),
        stableOwner: { type: 'semantic_unit' as const, id: unit.unitId }
      }
    }),
    projections: [],
    nativeMappings: []
  })
  const writes = db.prepare('SELECT total_changes() n').get(),
    page = service.units({ ref: root, revisionId }),
    body = page.items.find((unit) => unit.preview.includes(text)),
    empty = page.items.find((unit) => unit.textLength === 0)
  expect(body?.textLength).toBe(text.length)
  expect(empty?.preview).toBe('')
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(writes)
  await expect(service.preview({ action: 'create_groups', members: [empty!.selection, selections[0]] })).rejects.toThrow(
    'SELECTED_CHUNKS_UNAVAILABLE'
  )
})
it('previews exact selected-unit copies, confirms once, preserves source/version/native citations', async () => {
  const { preview, groupId } = await create()
  expect(preview.groups[0].kind).toBe('exact')
  expect(preview.groups[0].algorithm).toMatchObject({
    method: 'exact-bytes-v1',
    grouping: 'identical_unit_bytes',
    pairwiseScore: null,
    semanticSupport: 'unverified'
  })
  const members = service.members({ groupId })
  expect(members.members).toHaveLength(2)
  expect(
    members.members.every(
      (m) => m.nativeRefCount > 0 && m.unit.selection.revisionId && m.unit.comparisonExtent === 'selected_unit_text_only'
    )
  ).toBe(true)
  expect(db.prepare('SELECT count(*) n FROM sources WHERE deleted_at IS NULL').get()).toEqual({ n: 4 })
})
it('durably retains the complete duplicate annotation independently from session keys, and purges on actual revocation', async () => {
  const { groupId } = await create(),
    entry = {
      kind: 'duplicate' as const,
      value: {
        schemaVersion: 'duplicate-draft-v1' as const,
        vaultId,
        ownerKey: 'old-renderer',
        selections: selections.slice(0, 2),
        reviews: [{ groupId, expectedVersion: 0, review: review(groupId) }],
        dirty: true
      }
    },
    opened = { connection: db, vaultId }
  const receipt = await saveManualDraftsIn(opened, 'human-reviewer', { vaultId, entries: [entry] })
  expect(receipt).toMatchObject({ vaultId, saved: [{ key: 'duplicate' }] })
  const changes = db.prepare('SELECT total_changes() n').get()
  expect(await readManualDraftsIn(opened, 'human-reviewer', { vaultId })).toMatchObject({ vaultId, entries: [entry], unavailableCount: 0 })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
  expect(await readManualDraftsIn(opened, 'another-reviewer', { vaultId })).toMatchObject({ entries: [] })
  const count = db.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%manual_form_draft:%'").get()
  expect(await saveManualDraftsIn(opened, 'human-reviewer', { vaultId, entries: [entry] })).toEqual(receipt)
  expect(db.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%manual_form_draft:%'").get()).toEqual(count)
  const stop = installKnowledgeLifecycle(db, vaultId)
  try {
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
    emit('sources:changed', { id: 'a' })
    expect(db.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%manual_form_draft:%'").get()).toEqual({ n: 0 })
    db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='a'").run()
    emit('sources:changed', { id: 'a' })
    expect(await readManualDraftsIn(opened, 'human-reviewer', { vaultId })).toMatchObject({ entries: [], unavailableCount: 1 })
  } finally {
    stop()
  }
})
it('reopens a protected duplicate draft and preserves its stale human version for the real review CAS', async () => {
  const { groupId } = await create(),
    entry = {
      kind: 'duplicate' as const,
      value: {
        schemaVersion: 'duplicate-draft-v1' as const,
        vaultId,
        ownerKey: 'original-renderer',
        selections: selections.slice(0, 2),
        reviews: [{ groupId, expectedVersion: 0, review: review(groupId) }],
        dirty: true
      }
    }
  await saveManualDraftsIn({ connection: db, vaultId }, 'human-reviewer', { vaultId, entries: [entry] })
  const pending = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: review(groupId) })
  if (pending.state !== 'ready') throw new Error('NO_PREVIEW')
  service.confirm({ previewToken: pending.previewToken, idempotencyKey: uuidv7() })
  const filename = db.name,
    oldConnection = db
  db.close()
  db = openKnowledgeConnection(filename)
  env.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  service = new DuplicateGroupsService({ connection: db, vaultId }, 'human-reviewer')
  await expect(readManualDraftsIn({ connection: oldConnection, vaultId }, 'human-reviewer', { vaultId })).rejects.toThrow()
  expect(await readManualDraftsIn({ connection: db, vaultId }, 'human-reviewer', { vaultId })).toMatchObject({ entries: [entry] })
  await expect(
    service.preview({
      action: 'review_group',
      groupId,
      expectedVersion: entry.value.reviews[0].expectedVersion,
      review: entry.value.reviews[0].review
    })
  ).rejects.toThrow('DRAFT_CONFLICT')
})
it.each([true, false])('erases protected manual bytes when an actual parent payload is deleted with FK %s', async (foreignKeys) => {
  const entry = {
      kind: 'duplicate' as const,
      value: {
        schemaVersion: 'duplicate-draft-v1' as const,
        vaultId,
        ownerKey: 'renderer',
        selections: selections.slice(0, 2),
        reviews: [],
        dirty: true
      }
    },
    opened = { connection: db, vaultId }
  await saveManualDraftsIn(opened, 'human-reviewer', { vaultId, entries: [entry] })
  const parent = db
    .prepare(
      `SELECT p.* FROM derived_payloads p JOIN manual_form_draft_parents d ON d.parent_payload_id=p.id
    ORDER BY p.id LIMIT 1`
    )
    .get() as { id: string; scope_key: string; content_hash: string; bytes: Buffer; created_at: number }
  db.pragma(`foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`)
  db.prepare('DELETE FROM derived_payloads WHERE id=?').run(parent.id)
  expect(db.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%manual_form_draft:%'").get()).toEqual({ n: 0 })
  db.prepare('INSERT INTO derived_payloads(id,scope_key,content_hash,bytes,created_at) VALUES(?,?,?,?,?)').run(
    parent.id,
    parent.scope_key,
    parent.content_hash,
    parent.bytes,
    parent.created_at
  )
  expect(await readManualDraftsIn(opened, 'human-reviewer', { vaultId })).toMatchObject({ entries: [], unavailableCount: 1 })
  db.pragma('foreign_keys=ON')
  expect(db.pragma('foreign_key_check')).toEqual([])
})
it('keeps the last saved manual snapshot when one submitted entry has no actual authority and rejects direct ownership grafts', async () => {
  const entry = {
      kind: 'duplicate' as const,
      value: {
        schemaVersion: 'duplicate-draft-v1' as const,
        vaultId,
        ownerKey: 'renderer',
        selections: selections.slice(0, 2),
        reviews: [],
        dirty: true
      }
    },
    opened = { connection: db, vaultId }
  await saveManualDraftsIn(opened, 'human-reviewer', { vaultId, entries: [entry] })
  const before = db.prepare("SELECT id,payload_id,payload_scope_key FROM manual_form_drafts WHERE actor='human-reviewer'").get() as {
    id: string
    payload_id: string
    payload_scope_key: string
  }
  await expect(
    saveManualDraftsIn(opened, 'human-reviewer', {
      vaultId,
      entries: [{ ...entry, value: { ...entry.value, selections: [{ ...selections[0], chunkId: uuidv7() }] } }]
    })
  ).rejects.toThrow()
  expect(db.prepare("SELECT id,payload_id,payload_scope_key FROM manual_form_drafts WHERE actor='human-reviewer'").get()).toEqual(before)
  expect(() =>
    db
      .prepare(
        "UPDATE manual_form_drafts SET payload_scope_key=json_array('artifact','manual_form_draft:'||id,'other-lifetime') WHERE id=?"
      )
      .run(before.id)
  ).toThrow()
  expect(() => db.prepare("UPDATE manual_form_drafts SET actor='another-reviewer' WHERE id=?").run(before.id)).toThrow()
  expect(await readManualDraftsIn(opened, 'human-reviewer', { vaultId })).toMatchObject({ entries: [entry] })
  await saveManualDraftsIn(opened, 'human-reviewer', { vaultId, entries: [] })
  expect(db.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%manual_form_draft:%'").get()).toEqual({ n: 0 })
})
it('records textual near groups without inventing pairwise or semantic scores and no-match makes no token', async () => {
  const near = await service.preview({ action: 'create_groups', members: [selections[1], selections[2]] })
  expect(near.state === 'ready' && near.groups[0].algorithm).toMatchObject({
    threshold: 0.8,
    grouping: 'connected_text_resemblance',
    pairwiseScore: null
  })
  const none = await service.preview({ action: 'create_groups', members: [selections[0], selections[3]] })
  expect(none).toMatchObject({ state: 'no_matches', previewToken: null, requiresConfirmation: false })
})
it('appends human conditions and preferred source; undo appends a reversal and CAS rejects old previews', async () => {
  const { groupId } = await create(),
    state = review(groupId)
  const preview = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: state })
  expect(preview.state).toBe('ready')
  if (preview.state !== 'ready') throw new Error('NO_PREVIEW')
  const saved = service.confirm({ previewToken: preview.previewToken, idempotencyKey: uuidv7() })
  expect(service.members({ groupId }).members[0].label.version).toMatchObject({ state: 'known', text: 'v1' })
  expect(service.groups({}).items[0]).toMatchObject({ version: 1, decision: 'duplicate', preferredMemberId: state.preferredMemberId })
  await expect(service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: state })).rejects.toThrow('DRAFT_CONFLICT')
  const undo = await service.preview({ action: 'undo_review', groupId, expectedVersion: 1, eventId: saved.changes[0].eventId })
  if (undo.state !== 'ready') throw new Error('NO_PREVIEW')
  service.confirm({ previewToken: undo.previewToken, idempotencyKey: uuidv7() })
  expect(service.groups({}).items[0]).toMatchObject({ version: 2, decision: 'unreviewed', preferredMemberId: null })
  expect(service.history({ groupId }).events.map((e) => e.kind)).toEqual(['undo', 'review'])
  expect(db.prepare('SELECT count(*) n FROM similarity_group_members WHERE group_id=?').get(groupId)).toEqual({ n: 2 })
})
it('rejects cross-owner/version selection, duplicate input, invalid preferred member and actor reads', async () => {
  await expect(
    service.preview({ action: 'create_groups', members: [selections[0], { ...selections[1], ref: selections[0].ref }] })
  ).rejects.toThrow()
  await expect(service.preview({ action: 'create_groups', members: [selections[0], selections[0]] })).rejects.toThrow()
  const { groupId } = await create()
  const state = review(groupId)
  await expect(
    service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: { ...state, preferredMemberId: uuidv7() } })
  ).rejects.toThrow()
  expect(() => new DuplicateGroupsService({ connection: db, vaultId }, 'another').members({ groupId })).toThrow(
    'DUPLICATE_GROUP_UNAVAILABLE'
  )
})
it('revocation blocks reads and confirm, lifecycle erases fingerprints, notes and previews without deleting originals', async () => {
  const { groupId } = await create(),
    pending = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: review(groupId) })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
  expect(service.groups({}).items[0]).toMatchObject({ state: 'unavailable', kind: null, memberCount: null })
  if (pending.state !== 'ready') throw new Error('NO_PREVIEW')
  expect(() => service.confirm({ previewToken: pending.previewToken, idempotencyKey: uuidv7() })).toThrow()
  enforceDuplicateGovernanceLifetime(db, vaultId)
  expect(db.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%similarity_group:%'").get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT definition_payload_id,availability FROM similarity_group_bindings WHERE id=?').get(groupId)).toEqual({
    definition_payload_id: null,
    availability: 'unavailable'
  })
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='a'").run()
  expect(service.groups({}).items[0].state).toBe('unavailable')
  expect(db.prepare('SELECT count(*) n FROM sources WHERE deleted_at IS NULL').get()).toEqual({ n: 4 })
})
it('erases duplicate bytes through the actual installed source-change subscriber before any subsequent review read', async () => {
  const { groupId } = await create(),
    stop = installKnowledgeLifecycle(db, vaultId)
  try {
    const pending = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: review(groupId) })
    if (pending.state !== 'ready') throw new Error('NO_PREVIEW')
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
    emit('sources:changed', { id: 'a' })
    expect(db.prepare('SELECT definition_payload_id,availability FROM similarity_group_bindings WHERE id=?').get(groupId)).toEqual({
      definition_payload_id: null,
      availability: 'unavailable'
    })
    expect(db.prepare('SELECT impact_payload_id FROM change_previews WHERE id=?').get(pending.previewToken)).toEqual({
      impact_payload_id: null
    })
    db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='a'").run()
    emit('sources:changed', { id: 'a' })
    expect(service.groups({}).items[0].state).toBe('unavailable')
    expect(db.prepare('SELECT count(*) n FROM sources WHERE deleted_at IS NULL').get()).toEqual({ n: 4 })
  } finally {
    stop()
  }
})
it('paginates member/history/source text with actor and current-version bound cursors', async () => {
  const { groupId } = await create(),
    first = service.members({ groupId, pageSize: 1 })
  expect(first.members).toHaveLength(1)
  expect(first.page.nextCursor).toBeTruthy()
  const second = service.members({ groupId, pageSize: 1, cursor: first.page.nextCursor! })
  expect(second.members[0].memberId).not.toBe(first.members[0].memberId)
  expect(second.page.nextCursor).toBeNull()
  expect(() => service.history({ groupId, cursor: first.page.nextCursor! })).toThrow('STALE_INPUT')
  const changed = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: review(groupId) })
  if (changed.state !== 'ready') throw new Error('NO_PREVIEW')
  service.confirm({ previewToken: changed.previewToken, idempotencyKey: uuidv7() })
  expect(() => service.members({ groupId, pageSize: 1, cursor: first.page.nextCursor! })).toThrow('STALE_INPUT')
  const units = service.units({ ref: selections[0].ref, revisionId: selections[0].revisionId })
  expect(units.items[0].selection).toEqual(selections[0])
  expect(service.unitText({ selection: selections[0] }).text).toContain('reliable local')
})

it('keeps a stored group after unrelated policy drift while rejecting stale confirmation', async () => {
  const { groupId } = await create(),
    pending = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: review(groupId) })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='d'").run()
  enforceDuplicateGovernanceLifetime(db, vaultId)
  expect(service.groups({}).items[0].state).toBe('available')
  if (pending.state !== 'ready') throw new Error('NO_PREVIEW')
  expect(() => service.confirm({ previewToken: pending.previewToken, idempotencyKey: uuidv7() })).toThrow('STALE_PREVIEW')
})
it('SQL refuses mutation, deletion, member injection and payload revival after lifetime cleanup', async () => {
  const { groupId } = await create()
  const row = db.prepare('SELECT * FROM similarity_group_members WHERE group_id=? LIMIT 1').get(groupId) as {
    id: string
    root_type: string
    root_id: string
    revision_id: string
    chunk_id: string
    unit_id: string
  }
  expect(() => db.prepare("UPDATE similarity_groups SET human_decision='duplicate' WHERE id=?").run(groupId)).toThrow(
    'SIMILARITY_IMMUTABLE'
  )
  expect(() => db.prepare('DELETE FROM similarity_group_members WHERE id=?').run(row.id)).toThrow('SIMILARITY_IMMUTABLE')
  expect(() => db.prepare("UPDATE similarity_group_members SET root_id='d' WHERE id=?").run(row.id)).toThrow('SIMILARITY_IMMUTABLE')
  expect(() =>
    db
      .prepare(
        'INSERT INTO similarity_group_members(id,group_id,root_type,root_id,revision_id,chunk_id,unit_id,created_at) VALUES(?,?,?,?,?,?,?,1)'
      )
      .run(uuidv7(), groupId, row.root_type, row.root_id, row.revision_id, row.chunk_id, row.unit_id)
  ).toThrow('SIMILARITY_MEMBER_INVALID')
  expect(() =>
    db
      .prepare(
        'UPDATE similarity_group_bindings SET payload_scope_key=\'["artifact","similarity_group:wrong","similarity-group-v1"]\' WHERE id=?'
      )
      .run(groupId)
  ).toThrow(/SIMILARITY_IMMUTABLE|PAYLOAD_LIFECYCLE_IMMUTABLE|PAYLOAD_OWNER_OR_HASH_MISMATCH/)
  expect(db.prepare('SELECT payload_scope_key FROM similarity_group_bindings WHERE id=?').get(groupId)).toEqual({
    payload_scope_key: JSON.stringify(['artifact', 'similarity_group:' + groupId, 'similarity-group-v1'])
  })
  const payload = db
    .prepare(
      'SELECT b.definition_payload_id,p.bytes FROM similarity_group_bindings b JOIN derived_payloads p ON p.id=b.definition_payload_id WHERE b.id=?'
    )
    .get(groupId) as {
    definition_payload_id: string
    bytes: Buffer
  }
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
  enforceDuplicateGovernanceLifetime(db, vaultId)
  expect(db.prepare('SELECT id FROM derived_payloads WHERE id=?').get(payload.definition_payload_id)).toBeUndefined()
  // A dangling old payload ID fails the owner guard first. Replay the original
  // bytes under the exact valid owner so this attempt reaches immutability.
  const replayId = putDerivedPayload(
    db,
    { ownerType: 'artifact', ownerId: `similarity_group:${groupId}`, lifecycle: 'similarity-group-v1' },
    payload.bytes
  )
  expect(db.prepare('SELECT scope_key,rag_sha256(bytes)=content_hash valid_hash FROM derived_payloads WHERE id=?').get(replayId)).toEqual({
    scope_key: JSON.stringify(['artifact', `similarity_group:${groupId}`, 'similarity-group-v1']),
    valid_hash: 1
  })
  expect(() =>
    db
      .prepare("UPDATE similarity_group_bindings SET availability='available',definition_payload_id=? WHERE id=?")
      .run(payload.definition_payload_id, groupId)
  ).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
  expect(() =>
    db.prepare("UPDATE similarity_group_bindings SET availability='available',definition_payload_id=? WHERE id=?").run(replayId, groupId)
  ).toThrow('SIMILARITY_IMMUTABLE')
  expect(
    db.prepare('SELECT availability,definition_payload_id,payload_scope_key FROM similarity_group_bindings WHERE id=?').get(groupId)
  ).toEqual({
    availability: 'unavailable',
    definition_payload_id: null,
    payload_scope_key: JSON.stringify(['artifact', 'similarity_group:' + groupId, 'similarity-group-v1'])
  })
  expect(db.prepare('SELECT id FROM derived_payloads WHERE id=?').get(payload.definition_payload_id)).toBeUndefined()
  expect(() => db.prepare("DELETE FROM governance_actions WHERE record_type='similarity_confirmation'").run()).toThrow(
    'SIMILARITY_IMMUTABLE'
  )
})
it('SQL binds review bytes to the consumed preview, actor, exact after state and CAS version', async () => {
  const { groupId } = await create(),
    pending = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: review(groupId) })
  if (pending.state !== 'ready') throw new Error('NO_PREVIEW')
  const stored = db
    .prepare('SELECT d.bytes FROM change_previews p JOIN derived_payloads d ON d.id=p.impact_payload_id WHERE p.id=?')
    .get(pending.previewToken) as { bytes: Buffer }
  const frozen = JSON.parse(stored.bytes.toString()),
    now = Date.now(),
    scope = { ownerType: 'artifact' as const, ownerId: `similarity_group:${groupId}` as const, lifecycle: 'similarity-group-v1' }
  const attempt = (changed: object, consume: boolean) =>
    db.transaction(() => {
      if (consume) db.prepare('UPDATE change_previews SET consumed_at=? WHERE id=?').run(now, pending.previewToken)
      const value = {
        schemaVersion: 'similarity-review-event-v1',
        id: frozen.eventId,
        groupId,
        actor: 'human-reviewer',
        version: 1,
        kind: 'review',
        undoOf: null,
        createdAt: now,
        before: pending.before,
        review: pending.after,
        ...changed
      }
      const id = putDerivedPayload(db, scope, Buffer.from(JSON.stringify(value)), now)
      db.prepare(
        "INSERT INTO similarity_review_events(id,group_id,version,kind,actor,undo_of,preview_id,payload_scope_key,state_payload_id,availability,created_at) VALUES(?,?,?,?,?,?,?,?,?,'available',?)"
      ).run(value.id, groupId, value.version, value.kind, value.actor, value.undoOf, pending.previewToken, payloadScopeKey(scope), id, now)
    })()
  expect(() => attempt({}, false)).toThrow('SIMILARITY_EVENT_INVALID')
  expect(() => attempt({ review: { ...pending.after, note: 'injected unconfirmed body' } }, true)).toThrow('SIMILARITY_EVENT_INVALID')
  expect(() => attempt({ actor: 'other' }, true)).toThrow('SIMILARITY_EVENT_INVALID')
  expect(() => attempt({ version: 2 }, true)).toThrow('SIMILARITY_EVENT_INVALID')
  service.confirm({ previewToken: pending.previewToken, idempotencyKey: uuidv7() })
  expect(() => db.prepare('UPDATE similarity_review_events SET undo_of=id WHERE group_id=?').run(groupId)).toThrow('SIMILARITY_IMMUTABLE')
  expect(() => db.prepare('DELETE FROM similarity_review_events WHERE group_id=?').run(groupId)).toThrow('SIMILARITY_IMMUTABLE')
})
it('expires previews, rejects cross-actor confirmation and idempotency collisions', async () => {
  const { groupId } = await create(),
    p = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: review(groupId) })
  if (p.state !== 'ready') throw new Error('NO_PREVIEW')
  expect(() =>
    new DuplicateGroupsService({ connection: db, vaultId }, 'other').confirm({ previewToken: p.previewToken, idempotencyKey: uuidv7() })
  ).toThrow('STALE_PREVIEW')
  const idempotencyKey = uuidv7()
  service.confirm({ previewToken: p.previewToken, idempotencyKey })
  expect(() => service.confirm({ previewToken: p.previewToken, idempotencyKey: uuidv7() })).toThrow('IDEMPOTENCY_CONFLICT')
  const next = await service.preview({ action: 'review_group', groupId, expectedVersion: 1, review: review(groupId) })
  if (next.state !== 'ready') throw new Error('NO_PREVIEW')
  expect(() => service.confirm({ previewToken: next.previewToken, idempotencyKey })).toThrow('IDEMPOTENCY_CONFLICT')
  const spy = vi.spyOn(Date, 'now').mockReturnValue(next.expiresAt + 1)
  expect(() => service.confirm({ previewToken: next.previewToken, idempotencyKey: uuidv7() })).toThrow()
  spy.mockRestore()
  expect(db.prepare('SELECT impact_payload_id FROM change_previews WHERE id=?').get(next.previewToken)).toEqual({ impact_payload_id: null })
})
it('loads only selected chunks of a historical version and pages long text without truncation or surrogate splitting', async () => {
  const ref = selections[0].ref,
    long = '😀' + 'A'.repeat(16380) + '😀' + 'B'.repeat(20000)
  const { bundles } = publishSelectedCorpus(db, vaultId, [
    {
      root: ref,
      units: [
        { nativeId: 'long', text: long, location: { kind: 'page', page: 2, precision: 'unit', validationStatus: 'verified' } },
        { nativeId: 'second', text: 'other unit', location: { kind: 'page', page: 3, precision: 'unit', validationStatus: 'verified' } }
      ]
    }
  ])
  const selection = { ref, revisionId: bundles[0].revision.id, chunkId: bundles[0].units[0].chunkId }
  const old = service.unitText({ selection: selections[0] })
  expect(old.text).toContain('reliable local')
  const first = service.units({ ref, revisionId: selection.revisionId, pageSize: 1 })
  expect(first.items[0]).toMatchObject({ textLength: long.length, previewComplete: false })
  const second = service.units({ ref, revisionId: selection.revisionId, pageSize: 1, cursor: first.page.nextCursor! })
  expect(second.items[0].preview).toBe('other unit')
  let cursor: string | undefined,
    all = '',
    offset = 0
  do {
    const current = service.unitText({ selection, ...(cursor ? { cursor } : {}) })
    expect(current.range).toMatchObject({ start: offset, total: long.length })
    expect(current.text.length).toBeLessThanOrEqual(16384)
    expect(current.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
    all += current.text
    offset = current.range.end
    cursor = current.nextCursor ?? undefined
  } while (cursor)
  expect(all).toBe(long)
})

it('upgrades an actual 0073 database without replacing legacy groups or changing old decisions', () => {
  const dir = join(env.dir, 'pre74'),
    meta = join(dir, 'meta')
  mkdirSync(meta, { recursive: true })
  const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
  writeFileSync(
    join(meta, '_journal.json'),
    JSON.stringify({ ...journal, entries: journal.entries.filter((e: { idx: number }) => e.idx <= 73) })
  )
  for (const e of journal.entries.filter((e: { idx: number }) => e.idx <= 73))
    symlinkSync(join(process.cwd(), 'resources/migrations', e.tag + '.sql'), join(dir, e.tag + '.sql'))
  const upgrade = openKnowledgeConnection(join(env.dir, 'upgrade.db'))
  try {
    upgrade.loadExtension(getLoadablePath())
    registerPayloadFunctions(upgrade)
    migrate(drizzle(upgrade), { migrationsFolder: dir })
    expect(upgrade.prepare("SELECT 1 FROM sqlite_master WHERE name='similarity_group_bindings'").get()).toBeUndefined()
    const id = uuidv7()
    upgrade
      .prepare(
        "INSERT INTO similarity_groups(id,member_refs,type,similarity,time_condition,human_decision,created_at) VALUES(?,'[]','near',NULL,'{}','legacy human choice',1)"
      )
      .run(id)
    migrate(drizzle(upgrade), { migrationsFolder: 'resources/migrations' })
    expect(upgrade.prepare('SELECT human_decision FROM similarity_groups WHERE id=?').get(id)).toEqual({
      human_decision: 'legacy human choice'
    })
    upgrade.prepare("UPDATE similarity_groups SET human_decision='legacy newer choice' WHERE id=?").run(id)
    expect(upgrade.prepare('SELECT human_decision FROM similarity_groups WHERE id=?').get(id)).toEqual({
      human_decision: 'legacy newer choice'
    })
    expect(upgrade.pragma('foreign_key_check')).toEqual([])
  } finally {
    upgrade.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('the shared selected-chunk snapshot reader refuses forged/out-of-transaction authority and missing chunk identities', () => {
  const store = new RepresentationStore({ connection: db, vaultId }),
    selection = selections[0],
    revision = { vaultId, id: selection.revisionId }
  const proof = authorizePreviewRevision(db, vaultId, selection.ref, selection.revisionId)
  expect(() => store.readSnapshotRevisionChunks(revision, proof, [selection.chunkId])).toThrow('READ_SNAPSHOT_REQUIRED')
  db.transaction(() => {
    expect(() => store.readSnapshotRevisionChunks(revision, { revisionId: selection.revisionId }, [selection.chunkId])).toThrow(
      'RESTRICTED'
    )
    expect(() => store.readSnapshotRevisionChunks(revision, proof, [uuidv7()])).toThrow('SELECTED_CHUNKS_UNAVAILABLE')
    const read = store.readSnapshotRevisionChunks(revision, proof, [selection.chunkId])
    expect(read.units).toHaveLength(1)
    expect(read.units[0].chunkId).toBe(selection.chunkId)
    expect(read.units[0].text).toContain('reliable local')
    expect(read.totalUnitCount).toBe(1)
  })()
})
