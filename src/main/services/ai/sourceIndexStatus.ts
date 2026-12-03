import type Database from 'better-sqlite3'
import { getSqlite } from '../../db'
import { selectedPhysicalIndex } from '../../db/vectorIndexes'
import { isReady } from './embedding'
import { readVerifiedEmbeddingSpace } from './embeddingProfile'
import { hasServingCloudSpace } from './cloudEmbedding'
import { isInstalled as isLocalEmbeddingInstalled } from './localEmbedding'
import { canReadSource } from '../attachmentsAccess'
import { getSettings } from '../settings'
import type { SourceIndexStatus } from '@shared/readiness'
import { currentRepresentationVault, createDurableRequestReader } from './requestReader'
import { createScopePlanner } from './scopePlan'
import { RepresentationStore } from './representationStore'
import { nativeFieldEncodingStatus, selectedNativeFieldEncoding } from './projectionCoverage'

/** Count authorized serving chunks with complete coverage of their planned vectors. */
export function indexStats(): { indexed: number; total: number } {
  const opened = currentRepresentationVault(),
    db = opened.connection
  return db.transaction(() => {
    const store = new RepresentationStore(opened),
      active = store.active()
    if (!active) return { indexed: 0, total: 0 }
    const { vectorBinding } = store.getManifest(active.manifest)
    const { members } = createScopePlanner(opened).plan({
      manifestId: active.manifest.id,
      requestedHardScope: null,
      conversationId: null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    })
    if (vectorBinding.state !== 'available') return { indexed: 0, total: members.length }
    // Enabled lexical units can include headings or anchors for which the
    // parser planned no vector. Use the selected revisions' actual projection plan.
    const planned = db
      .prepare(
        `SELECT p.id,p.chunk_revision_id FROM json_each(?) m
      JOIN retrieval_projections p ON p.chunk_revision_id=m.value
      LEFT JOIN vector_revision_plans plan ON plan.physical_index_id=? AND plan.revision_id=p.revision_id
      WHERE p.embedding_profile_id=? AND p.projection_index_id IS plan.projection_index_id`
      )
      .all(JSON.stringify(members.map((member) => member.chunkRevisionId)), vectorBinding.physicalIndexId, vectorBinding.profileId) as {
      id: string
      chunk_revision_id: string
    }[]
    const total = new Set(planned.map((projection) => projection.chunk_revision_id)).size
    if (!total) return { indexed: 0, total }
    let physical: ReturnType<typeof selectedPhysicalIndex>
    try {
      readVerifiedEmbeddingSpace(db, vectorBinding.profileId, vectorBinding.compatibilityEpoch)
      physical = selectedPhysicalIndex(db, vectorBinding)
    } catch {
      return { indexed: 0, total }
    }
    const exists = db.prepare(`SELECT 1 FROM ${physical.table_name} WHERE rowid=?`)
    const present = new Set(
      members.flatMap((member) => member.vectorEntries.filter(({ rowid }) => exists.get(rowid)).map(({ projectionId }) => projectionId))
    )
    const incomplete = new Set(
      planned.filter((projection) => !present.has(projection.id)).map((projection) => projection.chunk_revision_id)
    )
    return { indexed: total - incomplete.size, total }
  })()
}

/** Readable segments are also used when opening a source directly. */
export function sourceReadableSegmentCount(sourceId: string): number {
  const rows = getSqlite().prepare('SELECT text FROM source_segments WHERE source_id=?').all(sourceId) as { text: string }[]
  return rows.filter(({ text }) => text.trim()).length
}

export function sourceIngestJob(sourceId: string): { id: string; status: string; progress: number } | undefined {
  return getSqlite()
    .prepare(
      `SELECT id,status,progress FROM jobs WHERE kind='ingest.project'
       AND json_extract(payload,'$.type')='source' AND json_extract(payload,'$.id')=?
       AND json_extract(payload,'$.mode') IS NULL
       ORDER BY updated_at DESC,created_at DESC LIMIT 1`
    )
    .get(sourceId) as { id: string; status: string; progress: number } | undefined
}

export function sourceIngestPending(status?: string): boolean {
  return status === 'queued' || status === 'running' || status === 'paused'
}

function activeSourceManifest(sourceId: string): string | undefined {
  const selected = getSqlite()
    .prepare(
      `SELECT a.manifest_id FROM active_index a JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id
       WHERE a.key='retrieval' AND e.root_type='source' AND e.root_id=?`
    )
    .get(sourceId) as { manifest_id: string } | undefined
  return selected?.manifest_id
}

function selectedSourceMembers(sourceId: string, conversationId: string | null) {
  const manifestId = activeSourceManifest(sourceId)
  if (!manifestId) return []
  const opened = currentRepresentationVault(),
    rootRef = { vaultId: opened.vaultId, entityType: 'source' as const, entityId: sourceId },
    plan = createScopePlanner(opened).plan({
      manifestId,
      requestedHardScope: [rootRef],
      conversationId,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    })
  return plan.status === 'blocked'
    ? []
    : plan.members.filter((member) => member.rootRef.entityType === 'source' && member.rootRef.entityId === sourceId)
}

/** Current authorized immutable content, independently of legacy segment caches.
 * This is readiness to read selected content, never proof it has been sent/read. */
export function sourceHasSelectedContent(sourceId: string, conversationId: string | null = null): boolean {
  if (!canReadSource(sourceId, conversationId)) return false
  const member = selectedSourceMembers(sourceId, conversationId)[0]
  // The reader also requires its SourceIR. Payload removal clears this FK even
  // when the immutable text chunks themselves are still available.
  return (
    !!member &&
    !!getSqlite().prepare('SELECT 1 FROM parser_artifacts WHERE revision_id=? AND source_ir_payload_id IS NOT NULL').get(member.revisionId)
  )
}

/** Field completeness is separate from serving lexical/body results. */
export function sourceNativeFieldEncoding(
  sourceId: string,
  conversationId: string | null = null
): SourceIndexStatus['nativeFieldEncoding'] {
  if (!canReadSource(sourceId, conversationId) || !activeSourceManifest(sourceId)) return undefined
  const opened = currentRepresentationVault(),
    rootRef = { vaultId: opened.vaultId, entityType: 'source' as const, entityId: sourceId }
  let reader: ReturnType<typeof createDurableRequestReader> | undefined
  try {
    reader = createDurableRequestReader(opened, {
      requestedHardScope: [rootRef],
      conversationId,
      purpose: 'metadata',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    })
    const revision = reader.readRoot(rootRef).revision
    reader.assertCurrent()
    if (revision.projectionIndexId && revision.sourceIR && reader.context.vectorBinding.state === 'available') {
      const physical = selectedPhysicalIndex(opened.connection, reader.context.vectorBinding),
        row = opened.connection.prepare(`SELECT 1 FROM ${physical.table_name} WHERE rowid=?`),
        present = new Set(
          reader.scope.members.flatMap(({ vectorEntries }) =>
            vectorEntries.filter(({ rowid }) => row.get(rowid)).map(({ projectionId }) => projectionId)
          )
        )
      return selectedNativeFieldEncoding(
        revision.sourceIR,
        revision.units.map(({ unit }) => unit),
        revision.projections.filter(({ projectionId }) => present.has(projectionId))
      )
    }
    const inventory = revision.sourceIR?.contentInventory
    return inventory
      ? nativeFieldEncodingStatus(inventory)
      : { state: 'unknown', uncovered: null, reasonCodes: ['NATIVE_CELL_FIELD_PROOF_UNAVAILABLE'] }
  } catch {
    return { state: 'unknown', uncovered: null, reasonCodes: ['NATIVE_CELL_FIELD_PROOF_UNAVAILABLE'] }
  } finally {
    reader?.release()
  }
}

function selectedLocalEpoch(db: Database.Database) {
  return db
    .prepare(
      `SELECT e.id,e.state,e.lease_expires_at FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id
       JOIN embedding_profiles p ON p.id=m.embedding_profile_id
       JOIN embedding_compatibility_epochs e ON e.id=m.compatibility_epoch AND e.profile_id=p.id
       WHERE a.key='retrieval' AND json_extract(m.vector_binding,'$.state')='available'
         AND json_extract(p.profile,'$.model.mode')='local'`
    )
    .get() as { id: string; state: string; lease_expires_at: number | null } | undefined
}

export async function sourceIndexStatus(sourceId: string, conversationId: string | null = null): Promise<SourceIndexStatus> {
  const hidden: SourceIndexStatus = { segments: 0, indexable: 0, embedded: 0, semantic: false, serving: 'unavailable' },
    connection = getSqlite()
  if (!canReadSource(sourceId, conversationId)) return hidden
  const requested = getSettings(connection).ai.embedding.mode
  const retainedLocal = requested === 'off' ? undefined : selectedLocalEpoch(connection)
  const engineReady =
    requested === 'local'
      ? await isReady().catch(() => false)
      : retainedLocal
        ? await isLocalEmbeddingInstalled().catch(() => false)
        : requested === 'cloud' && hasServingCloudSpace(connection)
  if (getSqlite() !== connection || !connection.open) throw new Error('INDEX_STATUS_VAULT_CHANGED')
  if (!canReadSource(sourceId, conversationId)) return hidden
  return connection.transaction(() => {
    const members = selectedSourceMembers(sourceId, conversationId)
    const counts = {
      segments: sourceReadableSegmentCount(sourceId),
      indexable: members.filter((member) => member.lexicalEntryIds.length > 0).length,
      embedded: members.filter((member) => member.vectorEntries.length > 0).length
    }
    const localNow = requested === 'off' ? undefined : selectedLocalEpoch(connection)
    const semantic =
      engineReady &&
      counts.embedded > 0 &&
      (requested === 'cloud' || !!localNow) &&
      requested === getSettings(connection).ai.embedding.mode &&
      localNow?.id === retainedLocal?.id &&
      (!localNow || (localNow.state === 'verified' && (localNow.lease_expires_at === null || localNow.lease_expires_at > Date.now())))
    if (semantic || counts.indexable > 0) {
      const nativeFieldEncoding = sourceNativeFieldEncoding(sourceId, conversationId)
      return { ...counts, semantic, serving: 'ready' as const, ...(nativeFieldEncoding ? { nativeFieldEncoding } : {}) }
    }
    return {
      ...counts,
      semantic,
      serving: sourceIngestPending(sourceIngestJob(sourceId)?.status) ? ('building' as const) : ('unavailable' as const)
    }
  })()
}
