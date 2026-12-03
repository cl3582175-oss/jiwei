import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { representationBundle } from '../../ai/__tests__/representationFixture'
import { publishSelectedFixture, publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { RepresentationStore } from '../../ai/representationStore'
import { userId } from '../../device'
import { lineage, history, previewGovernance, confirmGovernance } from '../governanceService'
import { DuplicateGroupsService } from '../duplicates'
import { governanceView } from '../governanceView'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({ directory: '', connection: null as Database.Database | null }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => drizzle(fixture.connection!),
  dataDir: () => join(fixture.directory, 'vault')
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'zh-CN',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
const vaultId = 'governance-adapter',
  actor = 'real-device-user',
  text = 'BODY_SENTINEL',
  ref = { vaultId, entityType: 'source' as const, entityId: 'source' }
let db: Database.Database, selected: ReturnType<typeof publishSelectedFixture>
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-governance-adapter-'))
  mkdirSync(join(fixture.directory, 'vault'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'vault'),
      vaults: [{ id: vaultId, name: 'Governance adapter fixture', path: join(fixture.directory, 'vault') }]
    })
  )
  db = openKnowledgeConnection(join(fixture.directory, 'vault', 'jiwei.db'))
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id',?)").run(actor)
  expect(userId()).toBe(actor)
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES(?,'TITLE_SENTINEL','file','library',1,1,1)"
  ).run(ref.entityId)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment',?,0,'paragraph','{}',?,?,1,1)"
  ).run(ref.entityId, text, payloadHash(text))
  selected = publishSelectedFixture(db, vaultId, ref, 'segment', text)
})
afterEach(() => {
  if (db?.open) db.close()
  fixture.connection = null
  rmSync(fixture.directory, { recursive: true, force: true })
})
function humanRevision(author: string) {
  const next = representationBundle(db, vaultId, { root: ref, nativeId: 'segment' }),
    span = next.sourceIR.nodes[0].nativeRefs[0]
  next.parentRevision = selected.bundle.revision
  next.scope = selected.bundle.scope
  next.origin = 'human'
  next.author = author
  span.view = 'corrected'
  span.location = { kind: 'native', recordId: 'segment', precision: 'unit', revisionId: next.revision.id, validationStatus: 'verified' }
  next.units[0].stableOwner = { type: 'segment', id: 'segment' }
  next.nativeMappings[0].type = 'segment'
  new RepresentationStore({ connection: db, vaultId }).writeRevision(next)
  return next.revision.id
}

it('uses the real current user with attested SQLite facts and exposes neither another actor revision nor source bodies', async () => {
  const own = humanRevision(actor),
    foreign = humanRevision('other-human'),
    before = db.prepare('SELECT total_changes() n').get()
  const edges = await lineage({ ref }),
    revisions = await history({ ref })
  expect(edges.ok).toBe(true)
  expect(revisions.ok).toBe(true)
  expect(JSON.stringify([edges, revisions])).toContain(own)
  expect(JSON.stringify([edges, revisions])).not.toMatch(new RegExp(`${foreign}|TITLE_SENTINEL|BODY_SENTINEL`))
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('bounds malformed requests, unregistered vaults and revoked roots at the public operation boundary', async () => {
  for (const operation of [lineage, history]) {
    expect(await operation({ ref, includeHidden: true } as never)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    // Foreign reads resolve only through the registered whitelist. An absent
    // entry is unavailable, rather than a request to the current-vault reader.
    expect(await operation({ ref: { ...ref, vaultId: 'other-vault' } })).toMatchObject({ ok: false, error: { code: 'VAULT_UNAVAILABLE' } })
  }
  db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(ref.entityId)
  for (const operation of [lineage, history])
    expect(await operation({ ref })).toMatchObject({
      ok: true,
      data: { subject: { visibility: 'restricted' }, items: [], nextCursor: null, total: { state: 'unknown', value: null } }
    })
})

it('reads the exact actual manifest through the device actor without substituting bodies or changing storage', async () => {
  const api = await import('../governanceService')
  expect(api.governanceDetail).toBeTypeOf('function')
  const target = { type: 'manifest' as const, vaultId, manifestId: selected.manifest.ref.id },
    before = db.prepare('SELECT total_changes() n').get()
  const response = await api.governanceDetail({ ref, target, pageSize: 50 })
  expect(response).toMatchObject({
    ok: true,
    data: { state: 'available', subject: { target }, detail: { type: 'manifest', purpose: 'ingest', state: 'active' } }
  })
  expect(JSON.stringify(response)).toContain(selected.bundle.revision.id)
  expect(JSON.stringify(response)).not.toMatch(/TITLE_SENTINEL|BODY_SENTINEL/)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})
it('keeps exact target reads within the local namespace and preserves a restricted tombstone after revocation', async () => {
  const api = await import('../governanceService')
  expect(api.governanceDetail).toBeTypeOf('function')
  const target = { type: 'manifest' as const, vaultId, manifestId: selected.manifest.ref.id }
  expect(await api.governanceDetail({ ref, target, includeHidden: true } as never)).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  expect(await api.governanceDetail({ ref, target: { ...target, vaultId: 'foreign' } })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(ref.entityId)
  expect(await api.governanceDetail({ ref, target })).toMatchObject({
    ok: true,
    data: { state: 'restricted', detail: null, items: [], nextCursor: null, total: { state: 'unknown', value: null } }
  })
})

async function duplicateGroup() {
  const roots = ['duplicate-a', 'duplicate-b'].map((entityId) => ({ ...ref, entityId }))
  for (const root of roots)
    db.prepare(
      "INSERT OR IGNORE INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES(?,?,'file','library',1,1,1)"
    ).run(root.entityId, root.entityId)
  const { bundles } = publishSelectedCorpus(
      db,
      vaultId,
      roots.map((root, i) => ({
        root,
        units: [
          {
            nativeId: `duplicate-unit-${i}`,
            text: 'Actual duplicate selected unit with retained original references.',
            location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' }
          }
        ]
      }))
    ),
    service = new DuplicateGroupsService({ connection: db, vaultId }, actor),
    created = await service.preview({
      action: 'create_groups',
      members: bundles.map((bundle, i) => ({ ref: roots[i], revisionId: bundle.revision.id, chunkId: bundle.units[0].chunkId }))
    })
  if (created.state !== 'ready') throw new Error('NO_DUPLICATE_PREVIEW')
  const receipt = service.confirm({ previewToken: created.previewToken, idempotencyKey: uuidv7() })
  return { roots, service, groupId: receipt.changes[0].groupId }
}

it('routes generic similarity marks through the actual full review, preserving labels and confirming its real version once', async () => {
  const { roots, service, groupId } = await duplicateGroup(),
    members = service.members({ groupId }).members,
    review = {
      decision: 'duplicate' as const,
      labels: members.map((member, i) => ({
        ...member.label,
        role: i === 0 ? ('template' as const) : ('copy' as const),
        condition: { state: 'known' as const, text: 'Actual reviewed condition', origin: 'human' as const }
      })),
      preferredMemberId: members[0].memberId,
      note: 'Earlier review',
      keepAllReferences: true as const
    },
    original = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review })
  if (original.state !== 'ready') throw new Error('NO_DUPLICATE_PREVIEW')
  service.confirm({ previewToken: original.previewToken, idempotencyKey: uuidv7() })
  const action = {
      type: 'similarity_mark' as const,
      vaultId,
      groupId,
      decision: 'similar' as const,
      expectedVersion: 1,
      reason: 'Human condition differs'
    },
    preview = await previewGovernance(action)
  expect(preview).toMatchObject({
    ok: true,
    data: { action, impact: { sourceRefs: roots, citationCount: { state: 'unknown', value: null } } }
  })
  if (!preview.ok) throw new Error(preview.error.code)
  expect(service.history({ groupId }).events[0].review).toEqual(review)
  const confirmation = { previewToken: preview.data.previewToken, idempotencyKey: uuidv7() },
    result = await confirmGovernance(confirmation)
  expect(result).toMatchObject({ ok: true, data: { changedIds: [groupId], sequence: 2 } })
  expect(await confirmGovernance(confirmation)).toEqual(result)
  expect(service.history({ groupId }).events[0].review).toEqual({ ...review, decision: 'similar', note: action.reason })
  if (!result.ok) throw new Error(result.error.code)
  expect(db.prepare('SELECT id FROM similarity_governance_confirmations WHERE preview_id=?').get(confirmation.previewToken)).toEqual({
    id: result.data.auditId
  })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600001)
  try {
    expect(await confirmGovernance(confirmation)).toEqual(result)
    expect(
      db.prepare('SELECT action_payload_id,availability FROM governance_preview_bindings WHERE preview_id=?').get(confirmation.previewToken)
    ).toEqual({ action_payload_id: null, availability: 'unavailable' })
  } finally {
    clock.mockRestore()
  }
})

it('resolves preferred sources only for an exact, uniquely identified actual group and refuses a raced or ambiguous review', async () => {
  const { roots, service, groupId } = await duplicateGroup(),
    action = { type: 'preferred_source' as const, vaultId, refs: roots, preferred: roots[1], reason: 'Human selected the original' },
    preview = await previewGovernance(action)
  expect(preview).toMatchObject({ ok: true, data: { action } })
  if (!preview.ok) throw new Error(preview.error.code)
  const before = service.members({ groupId }),
    currentReview = {
      decision: 'distinct' as const,
      labels: before.members.map((member) => member.label),
      preferredMemberId: null,
      note: 'Concurrent real review',
      keepAllReferences: true as const
    },
    competing = await service.preview({ action: 'review_group', groupId, expectedVersion: 0, review: currentReview })
  if (competing.state !== 'ready') throw new Error('NO_DUPLICATE_PREVIEW')
  service.confirm({ previewToken: competing.previewToken, idempotencyKey: uuidv7() })
  expect(await confirmGovernance({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'DRAFT_CONFLICT' }
  })
  const fresh = await previewGovernance(action)
  if (!fresh.ok) throw new Error(fresh.error.code)
  expect(await confirmGovernance({ previewToken: fresh.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
    ok: true,
    data: { sequence: 2 }
  })
  const after = service.members({ groupId })
  expect(after.members.find((member) => member.preferred)?.unit.selection.ref).toEqual(roots[1])
  expect(service.history({ groupId }).events[0].review).toEqual({
    ...currentReview,
    preferredMemberId: after.members.find((member) => member.preferred)!.memberId,
    note: action.reason
  })
  expect(await previewGovernance({ ...action, refs: [roots[0], roots[0]] })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  expect(await previewGovernance({ ...action, preferred: { ...roots[1], entityId: 'outside-group' } })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  const other = await duplicateGroup()
  expect(other.groupId).not.toBe(groupId)
  expect(await previewGovernance(action)).toMatchObject({ ok: false, error: { code: 'DRAFT_CONFLICT' } })
})

it('reads real duplicate governance windows with exact source filters, unknown scores, read-only totals and stale cursor rejection', async () => {
  const first = await duplicateGroup(),
    second = await duplicateGroup(),
    input = { scope: { type: 'current' as const }, filters: { search: 'duplicate-a' }, kind: 'duplicates' as const, pageSize: 1 },
    before = db.prepare('SELECT total_changes() n').get(),
    page = await governanceView(input)
  expect(page).toMatchObject({
    ok: true,
    data: {
      state: 'complete',
      synchronization: 'current',
      items: {
        items: [
          { type: 'duplicates', id: first.groupId, version: 0, similarity: { state: 'unknown', value: null }, decision: 'unreviewed' }
        ],
        total: { state: 'unknown', value: null }
      }
    }
  })
  if (!page.ok) throw new Error(page.error.code)
  expect(page.data.items.nextCursor).toBeTruthy()
  const cursor = page.data.items.nextCursor!,
    next = await governanceView({ ...input, cursor })
  expect(next).toMatchObject({ ok: true, data: { items: { items: [{ id: second.groupId }], nextCursor: null } } })
  expect(await governanceView({ ...input, filters: { search: 'TITLE_SENTINEL' }, cursor })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  const changed = await previewGovernance({
    type: 'similarity_mark',
    vaultId,
    groupId: first.groupId,
    expectedVersion: 0,
    decision: 'similar',
    reason: 'Human changed the actual review'
  })
  if (!changed.ok) throw new Error(changed.error.code)
  await confirmGovernance({ previewToken: changed.data.previewToken, idempotencyKey: uuidv7() })
  expect(await governanceView({ ...input, cursor })).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='duplicate-a'").run()
  const hidden = await governanceView(input)
  expect(hidden).toMatchObject({ ok: true, data: { state: 'partial', items: { items: [], total: { state: 'unknown', value: null } } } })
  if (!hidden.ok) throw new Error(hidden.error.code)
  expect(hidden.data.items.nextCursor).toBeTruthy()
})

it('bounds actual lineage nodes and never substitutes source titles, bodies or graph links for provenance', async () => {
  const before = db.prepare('SELECT total_changes() n').get(),
    view = await governanceView({ scope: { type: 'current' }, filters: {}, kind: 'graph_layers', nodeLimit: 1 })
  expect(view).toMatchObject({
    ok: true,
    data: { state: 'partial', reasonCode: 'GRAPH_NODE_LIMIT', items: { items: [{ type: 'graph_layers', refs: [ref], edges: [] }] } }
  })
  expect(JSON.stringify(view)).not.toMatch(/TITLE_SENTINEL|BODY_SENTINEL/)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(await governanceView({ scope: { type: 'current' }, filters: {}, kind: 'graph_layers', nodeLimit: 301 })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
})
