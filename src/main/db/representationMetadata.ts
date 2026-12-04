import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  CanonicalTextRangeSchema,
  DomainIdSchema,
  LegacyIdSchema,
  LegacyReferenceIdSchema,
  EpochSchema,
  Sha256Schema,
  NativeEvidenceBindingSchema,
  WebEvidenceBindingSchema
} from '@shared/ragCore'
import { readDatabaseChangeStamp } from './readQuery'

const validatedSnapshots = new WeakMap<Database.Database, { snapshot: string; digest: string }>()
const ownedPinWrites = new WeakMap<Database.Database, number>()
const ownedNonRetrievalWrites = new WeakMap<Database.Database, number>()

const range = { start: EpochSchema, end: EpochSchema }
const rect = z.strictObject({
  x: z.number().finite().nonnegative(),
  y: z.number().finite().nonnegative(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
  coordinateSystem: z.enum(['normalized', 'original'])
})
const common = {
  revisionId: DomainIdSchema,
  precision: z.enum(['exact', 'unit', 'source', 'unknown']),
  validationStatus: z.enum(['verified', 'unverified', 'invalid', 'restricted'])
}
// These are internal locator summaries, not public DTOs. Extra keys cannot be silently dropped.
const location = z.discriminatedUnion('kind', [
  z.strictObject({ ...common, kind: z.literal('text'), ...range, unitId: DomainIdSchema.optional() }),
  z.strictObject({ ...common, kind: z.literal('block'), ...range, blockId: LegacyIdSchema }),
  z.strictObject({
    ...common,
    kind: z.literal('page'),
    page: EpochSchema,
    pageEnd: EpochSchema.optional(),
    rects: z.array(rect).optional()
  }),
  z.strictObject({
    ...common,
    kind: z.literal('sheet'),
    rowStart: EpochSchema,
    rowEnd: EpochSchema,
    columnStart: EpochSchema,
    columnEnd: EpochSchema
  }),
  z.strictObject({ ...common, kind: z.literal('slide'), slide: EpochSchema, bbox: rect.optional() }),
  z.strictObject({
    ...common,
    kind: z.literal('code'),
    lineStart: EpochSchema,
    lineEnd: EpochSchema,
    byteStart: EpochSchema,
    byteEnd: EpochSchema
  }),
  z.strictObject({ ...common, kind: z.literal('field'), ...range }),
  z.strictObject({
    ...common,
    kind: z.literal('media'),
    startMs: z.number().finite().nonnegative(),
    endMs: z.number().finite().nonnegative(),
    frame: EpochSchema.optional(),
    region: rect.optional()
  }),
  z.strictObject({ ...common, kind: z.literal('message') }),
  z.strictObject({ ...common, kind: z.literal('native'), blockId: LegacyIdSchema.optional() }),
  z.strictObject({ ...common, kind: z.literal('source') })
])
const span = z.strictObject({
  rootRef: z.strictObject({
    entityType: z.enum(['note', 'source', 'native']),
    entityId: LegacyIdSchema,
    vaultId: LegacyIdSchema.optional()
  }),
  sourceSnapshotHash: Sha256Schema,
  revisionId: DomainIdSchema,
  unitId: DomainIdSchema,
  view: z.enum(['original', 'machine', 'corrected', 'auxiliary']),
  location,
  textRange: CanonicalTextRangeSchema.optional()
})
const spans = z.array(span)
const relation = z.strictObject({
  id: DomainIdSchema,
  from: span,
  to: span,
  type: z.enum([
    'contains',
    'continues',
    'requires_header',
    'requires_context',
    'defines',
    'exception',
    'refers_to',
    'annotates',
    'derived_from'
  ]),
  basis: z.enum(['parser', 'human', 'model']),
  validationState: z.enum(['verified', 'confirmed', 'suggested', 'invalid']),
  version: EpochSchema
})
const legacyRef = z.strictObject({
  legacyType: z.enum(['block', 'segment', 'annotation', 'asset', 'chunk']),
  legacyId: LegacyReferenceIdSchema
})
const inventorySpans = z.array(z.union([span, legacyRef]))
const inventory = z.union([
  inventorySpans,
  z.strictObject({
    spans: inventorySpans,
    reasonCode: z
      .string()
      .regex(/^[A-Z0-9_]+$/)
      .max(128)
      .optional()
  })
])
const columns: readonly { table: string; fields: Record<string, z.ZodType> }[] = [
  { table: 'retrieval_projections', fields: { ordered_source_spans: spans, encoding_spans: spans, context_refs: spans } },
  { table: 'retrieval_chunk_revisions', fields: { ordered_span_refs: spans, relations: z.array(relation) } },
  {
    table: 'source_content_inventory',
    fields: {
      native_spans: inventory,
      represented: inventory,
      lexical_indexed: inventory,
      vector_indexed: inventory,
      excluded: inventory,
      unavailable: inventory
    }
  }
]
/** Mandatory safe-open preflight (also for current/readonly/supplied connections).
 * Raw SQL migrations only change schema; they are not an application safe-open path.
 * Refuse private or unrecognized inline locator bytes: immutable history cannot safely be
 * relocated without independently proved ownership, and no historical DTO is fabricated here.
 * No payload reads/hashes, mutation, skip flag, or per-query full scan.
 * Repeated constructors on the same unchanged connection reuse only the completed
 * structural proof. External commits, schema changes and unobserved local writes
 * require inspecting current inline bytes. An identical byte fingerprint can
 * reuse the completed schema proof.
 * Live authorization is outside this proof. Never publish an uncommitted proof.
 */
function inspectRepresentationMetadata(conn: Database.Database, validate: boolean): string {
  const fingerprint = createHash('sha256'),
    part = (value: unknown) => {
      const encoded = typeof value === 'string' ? value : (JSON.stringify(value) ?? 'undefined')
      fingerprint.update(`${typeof value}:${Buffer.byteLength(encoded)}:`).update(encoded)
    },
    rowFingerprint = (kind: string, row: Record<string, unknown>) => {
      part(kind)
      for (const [key, value] of Object.entries(row)) {
        part(key)
        part(value)
      }
    }
  for (const { table, fields } of columns) {
    const exists = !!conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
    if (!exists) continue
    for (const row of conn.prepare(`SELECT ${Object.keys(fields).join(',')} FROM ${table}`).iterate() as Iterable<Record<string, string>>) {
      rowFingerprint(table, row)
      if (!validate) continue
      for (const [column, schema] of Object.entries(fields)) {
        let value: unknown
        try {
          value = JSON.parse(row[column])
        } catch {
          throw new Error('RAG_INLINE_METADATA_UNSAFE')
        }
        if (!schema.safeParse(value).success) throw new Error('RAG_INLINE_METADATA_UNSAFE')
      }
    }
  }
  // Older schemas have no native evidence column and remain migratable. A
  // supplied/read-only connection with it must not smuggle content into this
  // immutable inline identity, even if its SQL guards were externally removed.
  if (
    (conn.prepare("PRAGMA table_info('evidence_snapshots')").all() as { name: string }[]).some((column) => column.name === 'native_binding')
  ) {
    for (const row of conn
      .prepare('SELECT root_type,revision_id,native_binding,view,spans FROM evidence_snapshots WHERE native_binding IS NOT NULL')
      .iterate() as Iterable<{ root_type: string; revision_id: string | null; native_binding: string; view: string; spans: string }>) {
      rowFingerprint('native-evidence', row)
      if (!validate) continue
      try {
        const binding = NativeEvidenceBindingSchema.parse(JSON.parse(row.native_binding))
        if (
          row.revision_id !== null ||
          row.view !== 'native_capture' ||
          row.spans !== '[]' ||
          !['note', 'source'].includes(row.root_type) ||
          (binding.provenance !== 'captured_annotation_state' &&
            (row.root_type === 'note') !== (binding.provenance === 'captured_native_state'))
        )
          throw new Error('INVALID_NATIVE_BINDING')
      } catch {
        throw new Error('RAG_INLINE_METADATA_UNSAFE')
      }
    }
  }
  if (
    (conn.prepare("PRAGMA table_info('evidence_snapshots')").all() as { name: string }[]).some((column) => column.name === 'web_binding')
  ) {
    for (const row of conn
      .prepare(
        'SELECT id,root_type,root_id,revision_id,native_binding,web_binding,view,spans FROM evidence_snapshots WHERE web_binding IS NOT NULL'
      )
      .iterate() as Iterable<{
      id: string
      root_type: string
      root_id: string
      revision_id: string | null
      native_binding: string | null
      web_binding: string
      view: string
      spans: string
    }>) {
      rowFingerprint('web-evidence', row)
      if (!validate) continue
      try {
        WebEvidenceBindingSchema.parse(JSON.parse(row.web_binding))
        if (
          !DomainIdSchema.safeParse(row.id).success ||
          row.root_type !== 'web' ||
          row.root_id !== row.id ||
          row.revision_id !== null ||
          row.native_binding !== null ||
          row.view !== 'web_capture' ||
          row.spans !== '[]'
        )
          throw new Error('INVALID_WEB_BINDING')
      } catch {
        throw new Error('RAG_INLINE_METADATA_UNSAFE')
      }
    }
  }
  return fingerprint.digest('hex')
}

export function validateRepresentationMetadata(conn: Database.Database): void {
  const snapshot = readDatabaseChangeStamp(conn),
    previous = validatedSnapshots.get(conn)
  if (snapshot !== null && previous?.snapshot === snapshot) return
  // Preserve the committed digest while checking writes inside this transaction.
  if (!conn.inTransaction) validatedSnapshots.delete(conn)
  const digest = verifyRepresentationMetadata(conn, snapshot !== null ? previous?.digest : undefined)
  if (!conn.inTransaction && snapshot !== null && readDatabaseChangeStamp(conn) === snapshot)
    validatedSnapshots.set(conn, { snapshot, digest })
}

export function verifyRepresentationMetadata(conn: Database.Database, previousDigest?: string): string {
  if (previousDigest !== undefined) {
    const inspected = inspectRepresentationMetadata(conn, false)
    if (inspected === previousDigest) return inspected
  }
  return inspectRepresentationMetadata(conn, true)
}

/** Bind a worker's full structural check to this connection's committed data. */
export function prepareRepresentationMetadataValidation(conn: Database.Database) {
  if (conn.inTransaction) return null
  const snapshot = readDatabaseChangeStamp(conn),
    previous = validatedSnapshots.get(conn),
    stamp = readRetrievalDataStamp(conn)
  if (snapshot === null || stamp === null || previous?.snapshot === snapshot) return null
  return {
    previousDigest: previous?.digest,
    retain(digest: string, retryDeadline?: number): boolean {
      const current = conn.open && !conn.inTransaction ? readDatabaseChangeStamp(conn) : null,
        after = current === null ? null : readRetrievalDataStamp(conn)
      if (current === null || after !== stamp) {
        if (canRetryRetrievalRead(stamp, after, retryDeadline)) return false
        throw new Error('KNOWLEDGE_READ_CHANGED')
      }
      validatedSnapshots.set(conn, { snapshot: current, digest: Sha256Schema.parse(digest) })
      return true
    }
  }
}

type ReaderPinWrite =
  | { type: 'acquire'; id: string; manifestId: string; physicalIndexId: string | null; ownerId: string; createdAt: number }
  | { type: 'release'; manifestId: string; ownerId: string }

/** Compare on the same connection across committed read boundaries. Callers
 * still check their pin and live authority. Account for the fixed single-row
 * statements that leave retrieval data intact. */
export function readRetrievalDataStamp(conn: Database.Database): string | null {
  const raw = readDatabaseChangeStamp(conn)
  if (raw === null) return null
  const [writes, ...versions] = JSON.parse(raw) as number[]
  return JSON.stringify([writes - representationReaderPinVersion(conn) - (ownedNonRetrievalWrites.get(conn) ?? 0), ...versions])
}

/** Only a local write can trigger a read retry. Discard the old reply and
 * reauthorize the same request against a new snapshot before using its result. */
export function canRetryRetrievalRead(before: string, after: string | null, deadline?: number): boolean {
  if (after === null || after === before || deadline === undefined || performance.now() >= deadline) return false
  const [, ...beforeVersions] = JSON.parse(before) as number[],
    [, ...afterVersions] = JSON.parse(after) as number[]
  return beforeVersions.every((version, index) => version === afterVersions[index])
}

/** Unlike the data stamp, this also advances when only reader pins change. */
export function representationReaderPinVersion(conn: Database.Database): number {
  return ownedPinWrites.get(conn) ?? 0
}

function retainRetrievalStampAfterSingleWrite(
  conn: Database.Database,
  before: string | null,
  writes: WeakMap<Database.Database, number>
): void {
  if (before === null) return
  const after = readDatabaseChangeStamp(conn)
  if (after === null) return
  const [priorWrites, ...priorVersions] = JSON.parse(before) as number[],
    [currentWrites, ...currentVersions] = JSON.parse(after) as number[]
  // Count all changes, including trigger and foreign-key effects. A second
  // change or a commit on another connection invalidates the original proof.
  if (currentWrites - priorWrites !== 1 || priorVersions.some((value, index) => value !== currentVersions[index])) return
  writes.set(conn, (writes.get(conn) ?? 0) + 1)
  const previous = validatedSnapshots.get(conn)
  if (before === previous?.snapshot) validatedSnapshots.set(conn, { snapshot: after, digest: previous.digest })
}

/** These two fixed statements only touch reader pins. The counter delta must
 * account for the entire write, including any trigger and FK changes. A proof
 * already valid before this operation also survives a rollback of the pin. */
export function writeRepresentationReaderPin(conn: Database.Database, pin: ReaderPinWrite): void {
  const before = readDatabaseChangeStamp(conn)
  const { changes } =
    pin.type === 'acquire'
      ? conn
          .prepare(
            "INSERT INTO main.index_pins(id,manifest_id,physical_index_id,owner_type,owner_id,created_at) VALUES(?,?,?,'reader',?,?)"
          )
          .run(pin.id, pin.manifestId, pin.physicalIndexId, pin.ownerId, pin.createdAt)
      : conn
          .prepare("DELETE FROM main.index_pins WHERE manifest_id=? AND owner_type='reader' AND owner_id=?")
          .run(pin.manifestId, pin.ownerId)
  if (changes === 1) retainRetrievalStampAfterSingleWrite(conn, before, ownedPinWrites)
}

/** The date schedules web cache maintenance. Actual cleanup writes still
 * change the retrieval stamp. */
export function recordWebRetrievalCleanupDate(conn: Database.Database, date: string): void {
  const before = readDatabaseChangeStamp(conn)
  const { changes } = conn
    .prepare("INSERT INTO main.meta(key,value) VALUES('retrieval.cleanup',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(date)
  if (changes === 1) retainRetrievalStampAfterSingleWrite(conn, before, ownedNonRetrievalWrites)
}

/** A successful probe advances the observation time of the same verified
 * space. Changes to compatibility or authorization still invalidate reads. */
export function recordVerifiedEmbeddingProbe(conn: Database.Database, epochId: string, observedAt: number): void {
  const before = readDatabaseChangeStamp(conn)
  const { changes } = conn
    .prepare("UPDATE main.embedding_compatibility_epochs SET last_probe_at=? WHERE id=? AND state='verified'")
    .run(observedAt, epochId)
  if (changes !== 1) throw new Error('EMBEDDING_SPACE_UNVERIFIED')
  retainRetrievalStampAfterSingleWrite(conn, before, ownedNonRetrievalWrites)
}

/** Health Center location preferences update the saved UI state. */
export function writeHealthLocationState(conn: Database.Database, owner: string, component: string, state: string): void {
  const before = readDatabaseChangeStamp(conn)
  const { changes } = conn
    .prepare(
      'INSERT INTO main.ui_states(message_id,component_id,state,updated_at) VALUES(?,?,?,?) ON CONFLICT(message_id,component_id) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at'
    )
    .run(owner, component, state, Date.now())
  if (changes === 1) retainRetrievalStampAfterSingleWrite(conn, before, ownedNonRetrievalWrites)
}

/** These fixed statements configure future parser jobs. The selected
 * manifest, its members and their permissions have separate write owners. */
export function insertParserProfile(
  conn: Database.Database,
  profile: {
    id: string
    engine: string
    packageVersion: string
    modelHash?: string
    grammarHash?: string
    capabilities: string
    hash: string
  }
): void {
  const before = readDatabaseChangeStamp(conn),
    { changes } = conn
      .prepare(
        `INSERT INTO main.parser_profiles(id,engine,package_version,model_hash,grammar_hash,runtime_capabilities,profile_hash,created_at)
         VALUES(?,?,?,?,?,?,?,?)`
      )
      .run(
        profile.id,
        profile.engine,
        profile.packageVersion,
        profile.modelHash ?? null,
        profile.grammarHash ?? null,
        profile.capabilities,
        profile.hash,
        Date.now()
      )
  if (changes === 1) retainRetrievalStampAfterSingleWrite(conn, before, ownedNonRetrievalWrites)
}

export function insertProcessingRecipe(conn: Database.Database, id: string, config: string, hash: string): void {
  const before = readDatabaseChangeStamp(conn),
    { changes } = conn
      .prepare('INSERT INTO main.processing_recipes(id,config,config_hash,created_at) VALUES(?,?,?,?)')
      .run(id, config, hash, Date.now())
  if (changes === 1) retainRetrievalStampAfterSingleWrite(conn, before, ownedNonRetrievalWrites)
}

export function writeProcessingRecipeSelection(conn: Database.Database, selector: string, recipeId: string, existing: boolean): void {
  const before = readDatabaseChangeStamp(conn),
    { changes } = existing
      ? conn.prepare('UPDATE main.processing_recipe_selection SET recipe_id=?,revision=revision+1 WHERE selector=?').run(recipeId, selector)
      : conn.prepare('INSERT INTO main.processing_recipe_selection(selector,recipe_id,revision) VALUES(?,?,1)').run(selector, recipeId)
  if (changes === 1) retainRetrievalStampAfterSingleWrite(conn, before, ownedNonRetrievalWrites)
}

/** A progress flush targets an unfinished assistant response. Evidence, usage,
 * terminal state and the message's authority-bearing context settle separately. */
export function writeStreamingAssistantProgress(
  conn: Database.Database,
  id: string,
  progress: { content: string; reasoning: string | null; steps: string | null; updatedAt: number }
): void {
  const before = readDatabaseChangeStamp(conn),
    { changes } = conn
      .prepare("UPDATE main.messages SET content=?,reasoning=?,steps=?,updated_at=? WHERE id=? AND role='assistant' AND status='streaming'")
      .run(progress.content, progress.reasoning, progress.steps, progress.updatedAt, id)
  if (changes !== 1) throw new Error('CHAT_OUTPUT_UNAVAILABLE')
  retainRetrievalStampAfterSingleWrite(conn, before, ownedNonRetrievalWrites)
}
