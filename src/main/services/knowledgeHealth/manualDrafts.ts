import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { v7 as uuidv7 } from 'uuid'
import {
  MANUAL_DRAFT_LIMITS,
  ManualDraftEntrySchema,
  ManualDraftSelectorSchema,
  ReadManualDraftsInputSchema,
  SaveManualDraftsInputSchema,
  ManualDraftReceiptSchema,
  ManualDraftsViewSchema,
  manualDraftKey,
  manualDraftSelector,
  type ManualDraftEntry,
  type ManualDraftSelector
} from '@shared/knowledgeManualDrafts'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { getSqlite } from '../../db'
import { assertRegisteredKnowledgeConnection } from './vault'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import { captureClaimManualDraftAuthority } from './claims'
import { captureDuplicateManualDraftAuthority } from './duplicates'
import { captureManualFormAuthority, ManualFormLifetimeSchema, assertManualFormLifetime } from './manualFormAuthority'
import { ManualFormSelectorSchema } from '@shared/knowledgeManualForms'

const bodySchema = z.strictObject({
  schemaVersion: z.literal('manual-form-body-v1'),
  vaultId: z.string(),
  actor: z.string(),
  entry: ManualDraftEntrySchema
})
const hash = (value: unknown) => payloadHash(JSON.stringify(value))
const scope = (id: string): PayloadScope => ({ ownerType: 'artifact', ownerId: `manual_form_draft:${id}`, lifecycle: 'manual-form-v1' })
type DraftRow = {
  id: string
  actor: string
  kind: string
  draft_key: string
  selector_json: string
  binding_hash: string
  content_hash: string
  payload_scope_key: string
  payload_id: string | null
  availability: string
}
function namespace(opened: OpenedRepresentationVault, actor: string) {
  if (!actor || actor.length > 128) throw new Error('ACTOR_REQUIRED')
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
}
function authority(
  opened: OpenedRepresentationVault,
  actor: string,
  selector: Exclude<ManualDraftSelector, { kind: 'form' }>,
  entry?: ManualDraftEntry
) {
  return opened.connection.transaction(() => {
    const captured =
      selector.kind === 'claim'
        ? captureClaimManualDraftAuthority(opened, actor, selector, entry?.kind === 'claim' ? entry.value : undefined)
        : captureDuplicateManualDraftAuthority(opened, actor, selector, entry?.kind === 'duplicate' ? entry.value : undefined)
    const parentIds = [...new Set(captured.parentIds)].sort()
    if (parentIds.length > 2048) throw new Error('RESOURCE_LIMIT')
    return { parentIds, bindingHash: hash([selector, captured.signature, parentIds]) }
  })()
}
function rows(opened: OpenedRepresentationVault, actor: string) {
  return opened.connection.prepare('SELECT * FROM manual_form_drafts WHERE actor=? ORDER BY draft_key').all(actor) as DraftRow[]
}
function restored(opened: OpenedRepresentationVault, actor: string, row: DraftRow): ManualDraftEntry {
  if (
    row.actor !== actor ||
    row.availability !== 'available' ||
    !row.payload_id ||
    row.payload_scope_key !== payloadScopeKey(scope(row.id))
  )
    throw new Error('MANUAL_DRAFT_UNAVAILABLE')
  // Authorize metadata before reading the independently erasable manual text.
  const selector = ManualDraftSelectorSchema.parse(JSON.parse(row.selector_json)),
    current = selector.kind === 'form' ? null : authority(opened, actor, selector),
    parents = opened.connection
      .prepare('SELECT parent_payload_id FROM manual_form_draft_parents WHERE draft_id=? ORDER BY parent_payload_id')
      .all(row.id) as { parent_payload_id: string }[]
  if (
    !current ||
    current.bindingHash !== row.binding_hash ||
    !isDeepStrictEqual(
      parents.map((p) => p.parent_payload_id),
      current.parentIds
    )
  )
    throw new Error('MANUAL_DRAFT_AUTHORITY_CHANGED')
  const metadata = opened.connection.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=?').get(row.payload_id) as
    { n: number } | undefined
  if (!metadata || metadata.n > MANUAL_DRAFT_LIMITS.entryBytes + 1024) throw new Error('RESOURCE_LIMIT')
  const bytes = readDerivedPayload(opened.connection, row.payload_id, scope(row.id))
  if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('MANUAL_DRAFT_UNAVAILABLE')
  const body = bodySchema.parse(JSON.parse(bytes.toString()))
  if (
    body.actor !== actor ||
    body.vaultId !== opened.vaultId ||
    body.entry.kind !== row.kind ||
    manualDraftKey(body.entry) !== row.draft_key ||
    !isDeepStrictEqual(manualDraftSelector(body.entry), selector)
  )
    throw new Error('MANUAL_DRAFT_OWNER_CHANGED')
  if (selector.kind === 'form' || authority(opened, actor, selector, body.entry).bindingHash !== row.binding_hash)
    throw new Error('MANUAL_DRAFT_AUTHORITY_CHANGED')
  return body.entry
}

const storedFormSelectorSchema = z.strictObject({
  kind: z.literal('form'),
  selector: ManualFormSelectorSchema,
  lifetime: ManualFormLifetimeSchema
})
type Prepared = {
  entry: ManualDraftEntry
  selector: ManualDraftSelector
  storageSelector: unknown
  parentIds: string[]
  bindingHash: string
  assertCurrent(): void
}
async function prepare(opened: OpenedRepresentationVault, actor: string, entry: ManualDraftEntry): Promise<Prepared> {
  const selector = manualDraftSelector(entry)
  if (selector.kind === 'form' && entry.kind === 'form') {
    const captured = await captureManualFormAuthority(opened, actor, selector.selector, entry.value.data),
      parentIds = [...new Set(captured.parentIds)].sort()
    if (parentIds.length > 2048) throw new Error('RESOURCE_LIMIT')
    captured.assertCurrent()
    return {
      entry,
      selector,
      storageSelector: { ...selector, lifetime: captured.lifetime },
      parentIds,
      bindingHash: hash([selector, captured.signature, parentIds]),
      assertCurrent: captured.assertCurrent
    }
  }
  if (selector.kind === 'form') throw new Error('INVALID_INPUT')
  const captured = authority(opened, actor, selector, entry)
  return {
    ...captured,
    entry,
    selector,
    storageSelector: selector,
    assertCurrent() {
      namespace(opened, actor)
      if (authority(opened, actor, selector, entry).bindingHash !== captured.bindingHash) throw new Error('MANUAL_DRAFT_AUTHORITY_CHANGED')
    }
  }
}
function assertStoredRowCurrent(opened: OpenedRepresentationVault, row: DraftRow): void {
  const live = opened.connection.prepare('SELECT * FROM manual_form_drafts WHERE id=?').get(row.id)
  if (!isDeepStrictEqual(live, row)) throw new Error('MANUAL_DRAFT_CHANGED')
}
async function restoredForm(
  opened: OpenedRepresentationVault,
  actor: string,
  row: DraftRow
): Promise<{ entry: ManualDraftEntry; assertCurrent(): void }> {
  if (
    row.kind !== 'form' ||
    row.actor !== actor ||
    row.availability !== 'available' ||
    !row.payload_id ||
    row.payload_scope_key !== payloadScopeKey(scope(row.id))
  )
    throw new Error('MANUAL_DRAFT_UNAVAILABLE')
  const stored = storedFormSelectorSchema.parse(JSON.parse(row.selector_json))
  // The Main-produced, body-free lifetime is re-authorized before opening text.
  assertManualFormLifetime(opened, actor, stored.selector, stored.lifetime)
  const baseline = await captureManualFormAuthority(opened, actor, stored.selector)
  baseline.assertCurrent()
  assertManualFormLifetime(opened, actor, stored.selector, stored.lifetime)
  assertStoredRowCurrent(opened, row)
  const metadata = opened.connection.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=?').get(row.payload_id) as
    { n: number } | undefined
  if (!metadata || metadata.n > MANUAL_DRAFT_LIMITS.entryBytes + 1024) throw new Error('RESOURCE_LIMIT')
  const bytes = readDerivedPayload(opened.connection, row.payload_id, scope(row.id))
  if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('MANUAL_DRAFT_UNAVAILABLE')
  const body = bodySchema.parse(JSON.parse(bytes.toString())),
    entry = body.entry
  if (
    body.actor !== actor ||
    body.vaultId !== opened.vaultId ||
    entry.kind !== 'form' ||
    manualDraftKey(entry) !== row.draft_key ||
    !isDeepStrictEqual(entry.value.selector, stored.selector)
  )
    throw new Error('MANUAL_DRAFT_OWNER_CHANGED')
  const captured = await prepare(opened, actor, entry),
    parents = opened.connection
      .prepare('SELECT parent_payload_id FROM manual_form_draft_parents WHERE draft_id=? ORDER BY parent_payload_id')
      .all(row.id) as { parent_payload_id: string }[]
  if (
    captured.bindingHash !== row.binding_hash ||
    !isDeepStrictEqual(captured.storageSelector, stored) ||
    !isDeepStrictEqual(
      captured.parentIds,
      parents.map((p) => p.parent_payload_id)
    )
  )
    throw new Error('MANUAL_DRAFT_AUTHORITY_CHANGED')
  return {
    entry,
    assertCurrent() {
      namespace(opened, actor)
      captured.assertCurrent()
      assertStoredRowCurrent(opened, row)
    }
  }
}

/** Replace only this actor's complete retained snapshot, atomically. No model,
 * preview, publication, grant or pending execution is created by retaining. */
export async function saveManualDraftsIn(opened: OpenedRepresentationVault, actor: string, raw: unknown) {
  const input = SaveManualDraftsInputSchema.parse(raw)
  namespace(opened, actor)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  if (opened.connection.inTransaction) throw new Error('INVALID_INPUT')
  const before = hash(rows(opened, actor)),
    prepared: Prepared[] = []
  for (const entry of input.entries) prepared.push(await prepare(opened, actor, entry))
  for (const entry of prepared) entry.assertCurrent()
  return opened.connection.transaction(() => {
    const db = opened.connection,
      old = rows(opened, actor),
      saved: { id: string; key: string; contentHash: string }[] = [],
      keys = new Set(input.entries.map(manualDraftKey))
    if (before !== hash(old)) throw new Error('MANUAL_DRAFT_SNAPSHOT_CHANGED')
    for (const binding of prepared) {
      binding.assertCurrent()
      const entry = binding.entry,
        bytes = Buffer.from(JSON.stringify({ schemaVersion: 'manual-form-body-v1', vaultId: opened.vaultId, actor, entry })),
        contentHash = payloadHash(bytes),
        key = manualDraftKey(entry),
        previous = old.find((r) => r.draft_key === key)
      if (
        previous?.availability === 'available' &&
        previous.content_hash === contentHash &&
        previous.binding_hash === binding.bindingHash
      ) {
        if (
          !previous.payload_id ||
          previous.payload_scope_key !== payloadScopeKey(scope(previous.id)) ||
          !readDerivedPayload(db, previous.payload_id, scope(previous.id))?.equals(bytes)
        )
          throw new Error('MANUAL_DRAFT_UNAVAILABLE')
        saved.push({ id: previous.id, key, contentHash })
        continue
      }
      if (previous) db.prepare('DELETE FROM manual_form_drafts WHERE id=? AND actor=?').run(previous.id, actor)
      const id = uuidv7(),
        payload = putDerivedPayload(db, scope(id), bytes),
        now = Date.now()
      db.prepare(
        `INSERT INTO manual_form_drafts(id,actor,kind,draft_key,selector_json,binding_hash,content_hash,payload_scope_key,payload_id,availability,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,'available',?,?)`
      ).run(
        id,
        actor,
        entry.kind,
        key,
        JSON.stringify(binding.storageSelector),
        binding.bindingHash,
        contentHash,
        payloadScopeKey(scope(id)),
        payload,
        now,
        now
      )
      for (const parentId of binding.parentIds) {
        const parent = db.prepare('SELECT scope_key FROM derived_payloads WHERE id=?').get(parentId) as { scope_key: string } | undefined
        if (!parent) throw new Error('MANUAL_DRAFT_PARENT_UNAVAILABLE')
        db.prepare('INSERT INTO manual_form_draft_parents(draft_id,parent_payload_id,payload_scope_key) VALUES(?,?,?)').run(
          id,
          parentId,
          parent.scope_key
        )
      }
      saved.push({ id, key, contentHash })
    }
    for (const row of old)
      if (!keys.has(row.draft_key)) db.prepare('DELETE FROM manual_form_drafts WHERE id=? AND actor=?').run(row.id, actor)
    namespace(opened, actor)
    for (const entry of prepared) entry.assertCurrent()
    return ManualDraftReceiptSchema.parse({ vaultId: opened.vaultId, snapshotHash: hash(input.entries), saved })
  })()
}
/** Reads never purge or create a token. Lifetime maintenance owns erasure. */
export async function readManualDraftsIn(opened: OpenedRepresentationVault, actor: string, raw: unknown) {
  const input = ReadManualDraftsInputSchema.parse(raw)
  namespace(opened, actor)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  if (opened.connection.inTransaction) throw new Error('INVALID_INPUT')
  const found: { entry: ManualDraftEntry; assertCurrent(): void }[] = []
  let unavailableCount = 0
  for (const row of rows(opened, actor)) {
    if (found.length >= MANUAL_DRAFT_LIMITS.entries) throw new Error('RESOURCE_LIMIT')
    try {
      if (row.kind === 'form') found.push(await restoredForm(opened, actor, row))
      else {
        const entry = restored(opened, actor, row)
        found.push({
          entry,
          assertCurrent() {
            namespace(opened, actor)
            assertStoredRowCurrent(opened, row)
            restored(opened, actor, row)
          }
        })
      }
    } catch {
      unavailableCount++
    }
  }
  namespace(opened, actor)
  const entries: ManualDraftEntry[] = []
  for (const item of found) {
    try {
      item.assertCurrent()
      entries.push(item.entry)
    } catch {
      unavailableCount++
    }
  }
  return ManualDraftsViewSchema.parse({ vaultId: opened.vaultId, entries, unavailableCount })
}
/** The actual cold-open / permission / retention owner calls this; pins and
 * an old renderer receipt never preserve text whose source lifetime ended. */
export function enforceManualDraftLifetime(opened: OpenedRepresentationVault) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  const db = opened.connection,
    candidates = db.prepare("SELECT * FROM manual_form_drafts WHERE availability='available'").all() as DraftRow[]
  for (const row of candidates) {
    try {
      if (row.kind === 'form') {
        const stored = storedFormSelectorSchema.parse(JSON.parse(row.selector_json))
        assertManualFormLifetime(opened, row.actor, stored.selector, stored.lifetime)
      } else restored(opened, row.actor, row)
    } catch (error) {
      if (
        error instanceof Error &&
        [
          'RESOURCE_LIMIT',
          'WRONG_VAULT',
          'UNTRUSTED_VAULT',
          'PERMISSION_CHANGED',
          'STALE_INPUT',
          'SOURCE_UNAVAILABLE',
          'SOURCE_INTEGRITY'
        ].includes(error.message)
      )
        continue
      db.prepare("UPDATE manual_form_drafts SET availability='unavailable',updated_at=? WHERE id=?").run(Date.now(), row.id)
      db.prepare('DELETE FROM derived_payloads WHERE scope_key=?').run(row.payload_scope_key)
      db.prepare('UPDATE manual_form_drafts SET payload_id=NULL WHERE id=?').run(row.id)
    }
  }
}
