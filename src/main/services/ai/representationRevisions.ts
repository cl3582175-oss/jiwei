import { previewRevisionScope, type PreviewRevisionAuthority } from '../knowledgeHealth/previewRevisionAuthority'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import {
  SourceIRSchema,
  SemanticUnitSchema,
  RetrievalProjectionSchema,
  RetrievalReadContextSchema,
  FrozenLexicalBindingSchema,
  type FrozenVectorBinding,
  type VectorUnavailable,
  EmbeddingProfileSchema,
  DomainIdSchema,
  Sha256Schema,
  sameSource,
  semanticUnitSourceSpans,
  type SourceIR,
  type SourceSpanRef,
  type SemanticUnit,
  type RetrievalProjection,
  type RetrievalReadContext,
  type SourceRef
} from '@shared/ragCore'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload, type RootPayloadScope } from '../../db/derivedPayloads'
import { freeze, qualifySpan, qualifyIR, qualifyUnit, qualifyProjection, structuralSpan } from './representationEncoding'
import { projectionWithinOwner } from './representationLocations'
import { createSourceTextMap } from '../../lib/sourceSpans'
import { createNativeCellFieldIndex, nativeCellRefKey, validateEncodedNativeFields } from '../../lib/nativeCellFields'
import { createNativeFieldAuthority } from './nativeFieldAuthority'
import { createLogicalContentLayout } from '../../lib/logicalContent'
import { reconstructNativeProjectionInput } from './projectionSerialization'
import { assertNativeFieldCoverage, assertNativeFieldCoverageMembership } from './projectionCoverage'
import type { VaultRef, StoredManifest } from './representationStore'
import { storedManifestMembership } from '../../db/ragStorageIntegrity'
import { NativeObservationProofSchema, type NativeObservationProof } from '../knowledgeHealth/nativeObservationProof'

export type RevisionChunkInput = { revision: VaultRef; scope: RootPayloadScope; chunkIds: readonly string[] }

/** Optional one-entry decode memo owned by the lookup worker. */
export interface SourceIRReadMemo {
  entry?: { key: string; ir: SourceIR }
}

export interface RevisionBundle {
  revision: VaultRef
  parentRevision: VaultRef | null
  sourceIR: SourceIR
  artifactBytes: Uint8Array
  scope: RootPayloadScope
  origin: 'machine' | 'human'
  sourceEpoch: number
  recipeId: string
  author: string
  reasonCode: string
  units: {
    unit: SemanticUnit
    chunkId: string
    text: string
    contentHash: string
    stableOwner: { type: 'block' | 'segment' | 'semantic_unit'; id: string }
  }[]
  projections: { projection: RetrievalProjection; actualInput: Uint8Array; representationContextHash: string }[]
  nativeMappings: { nodeId: string; type: 'block' | 'segment'; id: string }[]
}
export interface RevisionRead {
  revision: VaultRef
  sourceIR: SourceIR | null
  artifactBytes: Buffer | null
  units: { unit: SemanticUnit; chunkId: string; text: string | null; contentHash: string; ordinal?: number }[]
  projections: RetrievalProjection[]
  projectionIndexId?: string
  availability: string
  legacy: boolean
}
export type RevisionChunkRead = Omit<RevisionRead, 'artifactBytes' | 'projections'> & { totalUnitCount: number }
function assertProjectionSupportGroup(projection: RetrievalProjection, unitIds: ReadonlySet<string>, groups: Map<string, string>): void {
  const group = projection.supportGroup
  if (!group) return // Historical projections have no invented group membership.
  const members = JSON.stringify(group.semanticUnitIds),
    previous = groups.get(group.id)
  if (
    !group.semanticUnitIds.every((id) => unitIds.has(id)) ||
    !group.semanticUnitIds.includes(projection.semanticUnitId) ||
    (previous !== undefined && previous !== members)
  )
    throw new Error('PROJECTION_SUPPORT_GROUP_INVALID')
  groups.set(group.id, members)
}
type ManifestRow = {
  id: string
  member_hash: string
  base_manifest_id: string | null
  lexical_binding: string
  vector_binding: string
  embedding_profile_id: string | null
  compatibility_epoch: string | null
  purpose: 'ingest' | 'health_correction'
  state: string
}

/** Shared storage path for owned revision reads and writes. */
export class RepresentationRevisions {
  constructor(
    protected readonly conn: Database.Database,
    readonly vaultId: string,
    private readonly sourceIRMemo?: SourceIRReadMemo
  ) {}
  protected local(ref: VaultRef): string {
    if (ref.vaultId !== this.vaultId) throw new Error('CROSS_VAULT_REFERENCE')
    return DomainIdSchema.parse(ref.id)
  }
  getManifest(ref: VaultRef): StoredManifest {
    const id = this.local(ref)
    const row = this.conn.prepare('SELECT * FROM index_manifests WHERE id=?').get(id) as ManifestRow | undefined
    if (!row) throw new Error('MANIFEST_MISSING')
    const membership = storedManifestMembership(this.conn, id)
    if (payloadHash(membership) !== row.member_hash) throw new Error('MANIFEST_MEMBERSHIP_MISMATCH')
    const members = JSON.parse(membership) as { roots: StoredManifest['roots']; projections: string[]; lexical: string[] }
    return freeze({
      ref: { vaultId: this.vaultId, id },
      memberHash: row.member_hash,
      baseManifestId: row.base_manifest_id,
      lexicalBinding: FrozenLexicalBindingSchema.parse(JSON.parse(row.lexical_binding)),
      vectorBinding: JSON.parse(row.vector_binding) as FrozenVectorBinding | VectorUnavailable,
      embeddingProfileId: row.embedding_profile_id,
      compatibilityEpoch: row.compatibility_epoch,
      purpose: row.purpose,
      state: row.state,
      roots: members.roots,
      projectionEntries: members.projections,
      lexicalEntries: members.lexical
    })
  }
  protected insertProjection(
    p: RetrievalProjection,
    chunkId: string,
    representationContextHash: string,
    scope: RootPayloadScope,
    now: number,
    projectionIndexId: string | null
  ): void {
    const metadata = JSON.stringify({ serializationVersion: 'projection-json-v1', projection: qualifyProjection(p, '') })
    this.conn
      .prepare(
        `INSERT INTO retrieval_projections(id,chunk_revision_id,revision_id,ordered_source_spans,encoding_spans,context_refs,
       embedding_profile_id,serialization_version,actual_input_hash,representation_context_hash,token_measurement,coverage,
       index_state,created_at,payload_scope_key,metadata_payload_id,metadata_hash,availability,projection_index_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'available',?)`
      )
      .run(
        p.projectionId,
        chunkId,
        p.revisionId,
        JSON.stringify(p.orderedSourceSpans.map(structuralSpan)),
        JSON.stringify(p.orderedSourceSpans.map(structuralSpan)),
        JSON.stringify(p.contextRefs.map(structuralSpan)),
        p.profileId,
        p.serializationVersion,
        p.actualInputHash,
        representationContextHash,
        JSON.stringify(
          p.tokenMeasurement.state === 'exact'
            ? { state: 'exact', tokens: p.tokenMeasurement.tokens }
            : p.tokenMeasurement.state === 'estimated'
              ? { state: 'estimated', upperBound: p.tokenMeasurement.upperBound }
              : { state: 'unknown' }
        ),
        JSON.stringify({ state: p.coverageState }),
        p.indexState,
        now,
        payloadScopeKey(scope),
        putDerivedPayload(this.conn, scope, Buffer.from(metadata), now),
        payloadHash(metadata),
        projectionIndexId
      )
  }
  /** Parser output is data. Neither snapshot storage nor pins grant retrieval permission. */
  writeRevision(input: RevisionBundle, nativeObservation?: NativeObservationProof): VaultRef {
    const revisionId = this.local(input.revision)
    if (input.parentRevision) this.local(input.parentRevision)
    const ir = SourceIRSchema.parse(input.sourceIR)
    if (
      input.origin === 'machine' &&
      ir.nodes.some((node) => node.cell?.textOverride !== undefined || node.cell?.headerOverride !== undefined)
    )
      throw new Error('CORRECTION_REQUIRES_HUMAN_REVISION')
    if (
      ir.rootRef.vaultId !== this.vaultId ||
      !['note', 'source'].includes(ir.rootRef.entityType) ||
      input.scope.rootType !== ir.rootRef.entityType ||
      input.scope.rootId !== ir.rootRef.entityId
    )
      throw new Error('REVISION_ROOT_MISMATCH')
    if (payloadHash(input.artifactBytes) !== ir.artifactHash) throw new Error('ARTIFACT_HASH_MISMATCH')
    if (!/^[A-Z0-9_]+$/.test(input.reasonCode) || !Number.isSafeInteger(input.sourceEpoch) || input.sourceEpoch < 0)
      throw new Error('REVISION_METADATA_INVALID')
    const nodes = new Set(ir.nodes.map((n) => n.id))
    const units = input.units.map((u) => ({ ...u, unit: SemanticUnitSchema.parse(u.unit) }))
    const nativeFieldIndex = createNativeCellFieldIndex(
      ir,
      units.map((item) => item.unit)
    )
    const typedNativeRefs = new Set(
      units.flatMap((item) => (item.unit.nativeCellFields ?? []).map((field) => nativeCellRefKey(field.nativeRef)))
    )
    const checkNativeFields = createNativeFieldAuthority(
      ir,
      units.map((item) => item.unit)
    )
    const unitIds = new Set(units.map((u) => u.unit.unitId))
    if (unitIds.size !== units.length || new Set(units.map((u) => u.chunkId)).size !== units.length)
      throw new Error('DUPLICATE_SEMANTIC_UNIT')
    let textMap: ReturnType<typeof createSourceTextMap> | undefined
    const checkSpan = (span: SourceSpanRef): void => {
      if (
        !sameSource(span.rootRef, ir.rootRef) ||
        span.revisionId !== revisionId ||
        span.sourceSnapshotHash !== ir.snapshotHash ||
        !nodes.has(span.unitId)
      )
        throw new Error('SPAN_IDENTITY_MISMATCH')
      if ((input.origin === 'machine' && span.view === 'corrected') || (input.origin === 'human' && span.view === 'machine'))
        throw new Error('REVISION_VIEW_MISMATCH')
      if (span.textRange) (textMap ??= createSourceTextMap(ir)).resolve(span)
    }
    for (const node of ir.nodes) node.nativeRefs.forEach(checkSpan)
    ir.sourceMaps.forEach((m) => checkSpan(m.nativeSpan))
    ir.issues.flatMap((i) => i.spans).forEach(checkSpan)
    const inv = ir.contentInventory
    if (inv.expected.state === 'known') inv.expected.value.forEach(checkSpan)
    for (const part of [inv.represented, inv.lexicalIndexed, inv.vectorIndexed, inv.explicitlyExcluded, inv.unavailable, inv.unknown])
      part.spans.forEach(checkSpan)
    inv.vectorFieldCoverage?.fields.forEach((field) => checkSpan(field.nativeRef))
    for (const item of units) {
      DomainIdSchema.parse(item.chunkId)
      if (item.unit.revisionId !== revisionId || payloadHash(item.text) !== item.contentHash)
        throw new Error('UNIT_BODY_OR_REVISION_MISMATCH')
      semanticUnitSourceSpans(item.unit).forEach(checkSpan)
      if (input.origin === 'machine' && (item.unit.basis === 'human' || item.unit.manualConstraintRefs.length))
        throw new Error('CORRECTION_REQUIRES_HUMAN_REVISION')
      if (item.unit.parent !== null && !unitIds.has(item.unit.parent)) throw new Error('UNIT_PARENT_MISSING')
      if (item.unit.children.some((id) => !unitIds.has(id))) throw new Error('UNIT_CHILD_MISSING')
      const seen = new Set([item.unit.unitId])
      let parent = item.unit.parent
      while (parent !== null) {
        if (seen.has(parent)) throw new Error('UNIT_PARENT_CYCLE')
        seen.add(parent)
        parent = units.find((u) => u.unit.unitId === parent)!.unit.parent
      }
      for (const child of item.unit.children)
        if (units.find((u) => u.unit.unitId === child)!.unit.parent !== item.unit.unitId) throw new Error('UNIT_TREE_MISMATCH')
      if (item.unit.parent !== null && !units.find((u) => u.unit.unitId === item.unit.parent)!.unit.children.includes(item.unit.unitId))
        throw new Error('UNIT_TREE_MISMATCH')
    }
    const projections = input.projections.map((p) => ({ ...p, projection: RetrievalProjectionSchema.parse(p.projection) }))
    let fieldLayout: ReturnType<typeof createLogicalContentLayout> | undefined
    const supportGroups = new Map<string, string>()
    assertNativeFieldCoverage(
      ir,
      units.map((item) => item.unit),
      projections.map((item) => item.projection)
    )
    for (const { projection: p, actualInput, representationContextHash } of projections) {
      if (p.revisionId !== revisionId || !unitIds.has(p.semanticUnitId) || payloadHash(actualInput) !== p.actualInputHash)
        throw new Error('PROJECTION_INPUT_MISMATCH')
      assertProjectionSupportGroup(p, unitIds, supportGroups)
      const owner = units.find((u) => u.unit.unitId === p.semanticUnitId)!.unit
      if (!projectionWithinOwner(owner.orderedSpans, p.orderedSourceSpans)) throw new Error('PROJECTION_OUTSIDE_SEMANTIC_UNIT')
      Sha256Schema.parse(representationContextHash)
      validateEncodedNativeFields(nativeFieldIndex, p, Buffer.from(actualInput).toString())
      checkNativeFields(p)
      if (
        p.encodedNativeFields?.length ||
        p.nativeFieldContent ||
        p.contextRefs.some((ref) => typedNativeRefs.has(nativeCellRefKey(ref)))
      ) {
        const saved = this.conn.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(p.profileId) as
            { profile: string; profile_hash: string } | undefined,
          rootTitle = this.conn
            .prepare(`SELECT title FROM ${ir.rootRef.entityType === 'note' ? 'notes' : 'sources'} WHERE id=?`)
            .get(ir.rootRef.entityId) as { title: string } | undefined
        if (!saved || payloadHash(saved.profile) !== saved.profile_hash || !rootTitle)
          throw new Error('PROJECTION_NATIVE_FIELD_INPUT_MISMATCH')
        fieldLayout ??= createLogicalContentLayout(
          ir,
          units.map((item) => item.unit),
          revisionId
        )
        const serialized = reconstructNativeProjectionInput(
          fieldLayout,
          p,
          EmbeddingProfileSchema.parse(JSON.parse(saved.profile)),
          rootTitle.title
        )
        if (
          serialized.actualInputHash !== p.actualInputHash ||
          serialized.text !== Buffer.from(actualInput).toString() ||
          serialized.representationContextHash !== representationContextHash
        )
          throw new Error('PROJECTION_NATIVE_FIELD_INPUT_MISMATCH')
      }
      ;[...p.orderedSourceSpans, ...p.contextRefs].forEach(checkSpan)
    }
    const scope = input.scope,
      scopeKey = payloadScopeKey(scope)
    const serializedIR = JSON.stringify(qualifyIR(ir, ''))
    return this.conn
      .transaction(() => {
        const now = Date.now()
        const rootTable = scope.rootType === 'note' ? 'notes' : 'sources'
        if (!this.conn.prepare(`SELECT 1 FROM ${rootTable} WHERE id=?`).get(scope.rootId)) throw new Error('ROOT_MISSING')
        const payload = (bytes: Uint8Array | string): string =>
          putDerivedPayload(this.conn, scope, typeof bytes === 'string' ? Buffer.from(bytes) : bytes, now)
        const contentHash = payloadHash(
          JSON.stringify({
            sourceIRHash: payloadHash(serializedIR),
            units: units.map((u) => ({
              unit: qualifyUnit(u.unit, ''),
              chunkId: u.chunkId,
              contentHash: u.contentHash,
              stableOwner: u.stableOwner
            })),
            projections: projections.map((p) => qualifyProjection(p.projection, '')),
            nativeMappings: input.nativeMappings
          })
        )
        this.conn
          .prepare(
            `INSERT INTO representation_revisions(id,payload_scope_key,root_type,root_id,original_content_hash,parent_revision_id,origin,parser_profile_id,recipe_id,source_epoch,content_inventory_hash,content_hash,author,reason,created_at,updated_at,availability) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'available')`
          )
          .run(
            revisionId,
            scopeKey,
            scope.rootType,
            scope.rootId,
            ir.snapshotHash,
            input.parentRevision?.id ?? null,
            input.origin,
            ir.parserProfileId,
            input.recipeId,
            input.sourceEpoch,
            payloadHash(JSON.stringify(ir.contentInventory)),
            contentHash,
            input.author,
            input.reasonCode,
            now,
            now
          )
        this.conn
          .prepare(
            `INSERT INTO parser_artifacts(id,payload_scope_key,revision_id,parser_profile_id,snapshot_hash,artifact_hash,format_family,capabilities,provenance,source_maps_payload_id,body_payload_id,source_ir_payload_id,source_ir_hash,source_ir_serialization_version,availability,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'source-ir-json-v1','available',?)`
          )
          .run(
            uuidv7(),
            scopeKey,
            revisionId,
            ir.parserProfileId,
            ir.snapshotHash,
            ir.artifactHash,
            ir.formatFamily,
            JSON.stringify(Object.fromEntries(Object.entries(ir.capabilities).map(([key, value]) => [key, { status: value.status }]))),
            JSON.stringify({
              origin: input.origin,
              ...(nativeObservation ? { nativeObservation: NativeObservationProofSchema.parse(nativeObservation) } : {})
            }),
            payload(JSON.stringify(qualifyIR(ir, '').sourceMaps)),
            payload(input.artifactBytes),
            payload(serializedIR),
            payloadHash(serializedIR),
            now
          )
        // Parent first satisfies the schema's native unit tree guard without rewriting identities.
        const ordered = [...ir.nodes].sort((a, b) => {
          const depth = (id: string): number => {
            let n = ir.nodes.find((n) => n.id === id)!,
              d = 0
            while (n.parentId) {
              d++
              n = ir.nodes.find((p) => p.id === n.parentId)!
            }
            return d
          }
          return depth(a.id) - depth(b.id)
        })
        for (const node of ordered) {
          const { text, ...structure } = { ...node, nativeRefs: node.nativeRefs.map((s) => qualifySpan(s, '')) }
          this.conn
            .prepare(
              `INSERT INTO representation_units(id,payload_scope_key,revision_id,unit_id,logical_unit_id,parent_unit_id,kind,ordinal,body_payload_id,content_hash,location_payload_id,legacy_identity,availability,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'available',?)`
            )
            .run(
              uuidv7(),
              scopeKey,
              revisionId,
              node.id,
              node.id,
              node.parentId,
              node.kind,
              node.order,
              text === null ? null : payload(text),
              payloadHash(text ?? ''),
              payload(JSON.stringify(structure)),
              JSON.stringify({
                nativeMappings: input.nativeMappings.filter((m) => m.nodeId === node.id).map(({ type, id }) => ({ type, id }))
              }),
              now
            )
        }
        const pending = [...units]
        while (pending.length) {
          const index = pending.findIndex((u) => u.unit.parent === null || !pending.some((p) => p.unit.unitId === u.unit.parent))
          const item = pending.splice(index, 1)[0],
            u = item.unit
          if (item.stableOwner.type !== 'semantic_unit') this.validateNativeOwner(item.stableOwner.type, item.stableOwner.id, scope)
          else if (item.stableOwner.id !== u.unitId) throw new Error('SEMANTIC_OWNER_MISMATCH')
          this.conn
            .prepare(
              `INSERT INTO retrieval_chunk_revisions(id,payload_scope_key,revision_id,logical_unit_id,stable_owner_type,stable_owner_id,kind,ordinal,ordered_span_refs,body_payload_id,aux_payload_id,parent_chunk_id,relations,manual_constraint_refs,enabled,content_hash,availability,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'available',?)`
            )
            .run(
              item.chunkId,
              scopeKey,
              revisionId,
              u.unitId,
              item.stableOwner.type,
              item.stableOwner.id,
              u.kind,
              units.indexOf(item),
              JSON.stringify(u.orderedSpans.map(structuralSpan)),
              payload(item.text),
              payload(JSON.stringify({ serializationVersion: 'semantic-unit-v1', unit: qualifyUnit(u, '') })),
              u.parent === null ? null : units.find((x) => x.unit.unitId === u.parent)!.chunkId,
              JSON.stringify(u.relations.map((r) => ({ ...r, from: structuralSpan(r.from), to: structuralSpan(r.to) }))),
              JSON.stringify(u.manualConstraintRefs),
              u.enabled ? 1 : 0,
              item.contentHash,
              now
            )
        }
        for (const mapping of input.nativeMappings) {
          if (!nodes.has(mapping.nodeId)) throw new Error('NATIVE_MAPPING_NODE_MISSING')
          this.validateNativeOwner(mapping.type, mapping.id, scope)
          const mappedNode = ir.nodes.find((n) => n.id === mapping.nodeId)!
          if (mapping.type === 'block' && !mappedNode.nativeRefs.some((s) => 'blockId' in s.location && s.location.blockId === mapping.id))
            throw new Error('NATIVE_MAPPING_SPAN_MISMATCH')
        }
        for (const { projection, representationContextHash } of projections)
          this.insertProjection(
            projection,
            units.find((u) => u.unit.unitId === projection.semanticUnitId)!.chunkId,
            representationContextHash,
            scope,
            now,
            null
          )
        const inventory = qualifyIR(ir, '').contentInventory
        this.conn
          .prepare(
            `INSERT INTO source_content_inventory(id,revision_id,native_spans,measurement_unit,denominator,denominator_state,represented,lexical_indexed,vector_indexed,excluded,unavailable,reason_code,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(
            uuidv7(),
            revisionId,
            JSON.stringify(inventory.expected.state === 'known' ? inventory.expected.value.map(structuralSpan) : []),
            inventory.unit,
            null,
            inventory.expected.state,
            JSON.stringify(inventory.represented.spans.map(structuralSpan)),
            JSON.stringify(inventory.lexicalIndexed.spans.map(structuralSpan)),
            JSON.stringify(inventory.vectorIndexed.spans.map(structuralSpan)),
            JSON.stringify(inventory.explicitlyExcluded.spans.map(structuralSpan)),
            JSON.stringify(inventory.unavailable.spans.map(structuralSpan)),
            'SEE_SOURCE_IR_INVENTORY',
            now
          )
        return freeze({ vaultId: this.vaultId, id: revisionId })
      })
      .immediate()
  }
  private validateNativeOwner(type: 'block' | 'segment', id: string, scope: RootPayloadScope): void {
    if (
      type === 'block'
        ? scope.rootType !== 'note' || !this.conn.prepare('SELECT 1 FROM blocks WHERE id=? AND note_id=?').get(id, scope.rootId)
        : scope.rootType !== 'source' ||
          !this.conn.prepare('SELECT 1 FROM source_segments WHERE id=? AND source_id=?').get(id, scope.rootId)
    )
      throw new Error('NATIVE_OWNER_MISMATCH')
  }
  private readerManifest(context: RetrievalReadContext): StoredManifest {
    RetrievalReadContextSchema.parse(context)
    if (context.vaultId !== this.vaultId) throw new Error('CROSS_VAULT_REFERENCE')
    const manifest = this.getManifest({ vaultId: this.vaultId, id: context.manifestId })
    if (
      JSON.stringify(context.lexicalBinding) !== JSON.stringify(manifest.lexicalBinding) ||
      JSON.stringify(context.vectorBinding) !== JSON.stringify(manifest.vectorBinding) ||
      context.effectiveEmbeddingProfileId !== manifest.embeddingProfileId ||
      context.compatibilityEpoch !== manifest.compatibilityEpoch
    )
      throw new Error('READ_CONTEXT_BINDING_MISMATCH')
    if (
      !this.conn
        .prepare("SELECT 1 FROM index_pins WHERE manifest_id=? AND owner_type='reader' AND owner_id=?")
        .get(context.manifestId, context.requestId)
    )
      throw new Error('READER_PIN_RELEASED')
    return manifest
  }
  readRevision(context: RetrievalReadContext, revision: VaultRef, scope: RootPayloadScope): RevisionRead {
    const id = this.local(revision),
      manifest = this.readerManifest(context)
    if (!manifest.roots.some((r) => r.revisionId === id && r.rootType === scope.rootType && r.rootId === scope.rootId))
      throw new Error('REVISION_OUTSIDE_MANIFEST')
    const plan =
      manifest.vectorBinding.state === 'available'
        ? (this.conn
            .prepare('SELECT projection_index_id FROM vector_revision_plans WHERE physical_index_id=? AND revision_id=?')
            .get(manifest.vectorBinding.physicalIndexId, id) as { projection_index_id: string } | undefined)
        : undefined
    const value = this.readRevisionPayload(revision, scope, undefined, plan?.projection_index_id)
    return plan ? { ...value, projectionIndexId: plan.projection_index_id } : value
  }
  /** Decode selected evidence with the same owner, hash, identity and span
   * checks, including its projection metadata. Parser bytes are not disclosed. */
  readRevisionChunks(
    context: RetrievalReadContext,
    revision: VaultRef,
    scope: RootPayloadScope,
    chunkIds: readonly string[]
  ): RevisionChunkRead {
    return this.readManifestChunks(this.readerManifest(context), { revision, scope, chunkIds })
  }
  /** The sealed membership and the real pin are checked once in the caller's
   * snapshot. Each group still uses the same verified payload decoder. */
  readRevisionChunkGroups(context: RetrievalReadContext, groups: readonly RevisionChunkInput[]): RevisionChunkRead[] {
    if (!this.conn.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
    const manifest = this.readerManifest(context)
    return groups.map((group) => this.readManifestChunks(manifest, group))
  }
  private readManifestChunks(manifest: StoredManifest, { revision, scope, chunkIds }: RevisionChunkInput): RevisionChunkRead {
    const id = this.local(revision)
    if (!manifest.roots.some((root) => root.revisionId === id && root.rootType === scope.rootType && root.rootId === scope.rootId))
      throw new Error('REVISION_OUTSIDE_MANIFEST')
    if (!chunkIds.length || new Set(chunkIds).size !== chunkIds.length) throw new Error('INVALID_CHUNK_SELECTION')
    chunkIds.forEach((chunkId) => DomainIdSchema.parse(chunkId))
    const { artifactBytes: _artifact, projections: _projections, ...selected } = this.readRevisionPayload(revision, scope, chunkIds)
    if (selected.units.length !== chunkIds.length) throw new Error('SELECTED_CHUNKS_UNAVAILABLE')
    const total = this.conn.prepare('SELECT count(*) AS count FROM retrieval_chunk_revisions WHERE revision_id=?').get(id) as {
      count: number
    }
    return { ...selected, totalUnitCount: total.count }
  }
  /** Same lossless decoder, authorized inside a real encompassing SQLite snapshot; never writes pins. */
  readSnapshotRevision(revision: VaultRef, authority: PreviewRevisionAuthority): RevisionRead {
    const id = this.local(revision)
    if (!this.conn.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
    const scope = previewRevisionScope(authority, this.conn, this.vaultId, id)
    const result = this.readRevisionPayload(revision, scope)
    previewRevisionScope(authority, this.conn, this.vaultId, id)
    return result
  }
  /** Same snapshot owner and lossless decoder, restricted to actual selected
   * chunks. A subset does not certify whole-source reading or availability. */
  readSnapshotRevisionChunks(revision: VaultRef, authority: PreviewRevisionAuthority, chunkIds: readonly string[]): RevisionChunkRead {
    const id = this.local(revision)
    if (!this.conn.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
    if (!chunkIds.length || new Set(chunkIds).size !== chunkIds.length) throw new Error('INVALID_CHUNK_SELECTION')
    chunkIds.forEach((chunkId) => DomainIdSchema.parse(chunkId))
    const scope = previewRevisionScope(authority, this.conn, this.vaultId, id),
      { artifactBytes: _artifact, projections: _projections, ...selected } = this.readRevisionPayload(revision, scope, chunkIds)
    previewRevisionScope(authority, this.conn, this.vaultId, id)
    if (selected.units.length !== chunkIds.length) throw new Error('SELECTED_CHUNKS_UNAVAILABLE')
    const total = this.conn.prepare('SELECT count(*) count FROM retrieval_chunk_revisions WHERE revision_id=?').get(id) as { count: number }
    return { ...selected, totalUnitCount: total.count }
  }
  private decodeSourceIR(bytes: Buffer, hash: string, revisionId: string, scope: RootPayloadScope): SourceIR {
    // Memoize expensive decoding after the caller has reread and hashed the
    // scoped bytes. Large text maps and authorization are separate reads.
    const memo = bytes.byteLength >= 64 * 1024 && bytes.byteLength <= 24 * 1024 * 1024 ? this.sourceIRMemo : undefined
    const key = memo ? JSON.stringify([this.vaultId, revisionId, payloadScopeKey(scope), hash]) : ''
    const previous = memo?.entry
    if (previous?.key === key) return previous.ir
    const stored = JSON.parse(bytes.toString()) as SourceIR
    if (JSON.stringify(qualifyIR(stored, '')) !== JSON.stringify(stored)) throw new Error('NONLOCAL_STORED_REFERENCE')
    const ir = SourceIRSchema.parse(qualifyIR(stored, this.vaultId))
    if (memo) memo.entry = { key, ir: freeze(ir) }
    return ir
  }
  protected readRevisionPayload(
    revision: VaultRef,
    scope: RootPayloadScope,
    chunkIds?: readonly string[],
    projectionIndexId: string | null = null
  ): RevisionRead {
    const id = this.local(revision)
    return this.conn.transaction(() => {
      const row = this.conn
        .prepare(
          'SELECT root_type,root_id,origin,availability,payload_scope_key,original_content_hash,parser_profile_id FROM representation_revisions WHERE id=?'
        )
        .get(id) as {
        root_type: string
        root_id: string
        origin: string
        original_content_hash: string | null
        parser_profile_id: string | null
        availability: string
        payload_scope_key: string | null
      }
      if (!row || row.root_type !== scope.rootType || row.root_id !== scope.rootId) throw new Error('REVISION_ROOT_MISMATCH')
      if (row.payload_scope_key !== null && row.payload_scope_key !== payloadScopeKey(scope)) throw new Error('PAYLOAD_SCOPE_MISMATCH')
      const artifact = this.conn
        .prepare(
          'SELECT body_payload_id,source_ir_payload_id,source_ir_hash,source_ir_serialization_version FROM parser_artifacts WHERE revision_id=?'
        )
        .get(id) as
        | {
            body_payload_id: string | null
            source_ir_payload_id: string | null
            source_ir_hash: string | null
            source_ir_serialization_version: string | null
          }
        | undefined
      const bytes = (payloadId: string | null | undefined): Buffer | null =>
        payloadId ? readDerivedPayload(this.conn, payloadId, scope) : null
      const irBytes = bytes(artifact?.source_ir_payload_id)
      if (
        irBytes &&
        (payloadHash(irBytes) !== artifact!.source_ir_hash || artifact!.source_ir_serialization_version !== 'source-ir-json-v1')
      )
        throw new Error('SOURCE_IR_HASH_OR_VERSION_MISMATCH')
      const sourceIR = irBytes ? this.decodeSourceIR(irBytes, artifact!.source_ir_hash!, id, scope) : null
      if (
        sourceIR &&
        (sourceIR.snapshotHash !== row.original_content_hash ||
          sourceIR.parserProfileId !== row.parser_profile_id ||
          sourceIR.nodes.some((n) => n.nativeRefs.some((s) => s.revisionId !== id)))
      )
        throw new Error('SOURCE_IR_REVISION_MISMATCH')
      if (sourceIR && (sourceIR.rootRef.entityId !== scope.rootId || sourceIR.rootRef.entityType !== scope.rootType))
        throw new Error('SOURCE_IR_ROOT_MISMATCH')
      let textMap: ReturnType<typeof createSourceTextMap> | undefined
      const checkTextSpan = (span: SourceSpanRef): void => {
        if (!span.textRange) return
        if (!sourceIR) throw new Error('SOURCE_TEXT_MAP_UNAVAILABLE')
        ;(textMap ??= createSourceTextMap(sourceIR)).resolve(span)
      }
      if (sourceIR) {
        for (const node of sourceIR.nodes) node.nativeRefs.forEach(checkTextSpan)
        sourceIR.sourceMaps.forEach((map) => checkTextSpan(map.nativeSpan))
        sourceIR.issues.forEach((issue) => issue.spans.forEach(checkTextSpan))
        const inventory = sourceIR.contentInventory
        if (inventory.expected.state === 'known') inventory.expected.value.forEach(checkTextSpan)
        for (const part of [
          inventory.represented,
          inventory.lexicalIndexed,
          inventory.vectorIndexed,
          inventory.explicitlyExcluded,
          inventory.unavailable,
          inventory.unknown
        ])
          part.spans.forEach(checkTextSpan)
        inventory.vectorFieldCoverage?.fields.forEach((field) => {
          if (field.nativeRef.revisionId !== id || !sourceIR.nodes.some((node) => node.id === field.nativeRef.unitId && node.cell))
            throw new Error('SPAN_IDENTITY_MISMATCH')
          checkTextSpan(field.nativeRef)
        })
        assertNativeFieldCoverageMembership(sourceIR)
      }
      const chunks = this.conn
        .prepare(
          `SELECT id,logical_unit_id,ordinal,body_payload_id,aux_payload_id,content_hash FROM retrieval_chunk_revisions WHERE revision_id=?
          ${chunkIds ? 'AND id IN (SELECT value FROM json_each(?))' : ''} ORDER BY ordinal,id`
        )
        .all(id, ...(chunkIds ? [JSON.stringify(chunkIds)] : [])) as {
        id: string
        logical_unit_id: string
        ordinal: number
        body_payload_id: string | null
        aux_payload_id: string | null
        content_hash: string
      }[]
      const units: RevisionRead['units'] = []
      for (const chunk of chunks) {
        const aux = bytes(chunk.aux_payload_id),
          body = bytes(chunk.body_payload_id)
        if (body && payloadHash(body) !== chunk.content_hash) throw new Error('UNIT_BODY_HASH_MISMATCH')
        if (!aux) continue // Legacy/missing metadata cannot manufacture a historical SemanticUnit.
        const value = JSON.parse(aux.toString()) as { serializationVersion: string; unit: SemanticUnit }
        if (value.serializationVersion !== 'semantic-unit-v1') throw new Error('SEMANTIC_UNIT_VERSION_UNSUPPORTED')
        if (
          JSON.stringify(qualifyUnit(value.unit, '')) !== JSON.stringify(value.unit) ||
          value.unit.unitId !== chunk.logical_unit_id ||
          value.unit.revisionId !== id
        )
          throw new Error('SEMANTIC_UNIT_IDENTITY_MISMATCH')
        const unit = SemanticUnitSchema.parse(qualifyUnit(value.unit, this.vaultId))
        if (
          unit.nativeRefs.some(
            (s) =>
              s.rootRef.entityId !== scope.rootId ||
              s.rootRef.entityType !== scope.rootType ||
              s.sourceSnapshotHash !== row.original_content_hash
          )
        )
          throw new Error('SEMANTIC_UNIT_IDENTITY_MISMATCH')
        semanticUnitSourceSpans(unit).forEach(checkTextSpan)
        units.push({
          unit,
          chunkId: chunk.id,
          text: body?.toString() ?? null,
          contentHash: chunk.content_hash,
          ...(chunkIds ? { ordinal: chunk.ordinal } : {})
        })
      }
      const rows = this.conn
        .prepare(
          `SELECT p.id,p.metadata_payload_id,p.metadata_hash,p.embedding_profile_id,p.actual_input_hash,c.logical_unit_id
              FROM retrieval_projections p JOIN retrieval_chunk_revisions c ON c.id=p.chunk_revision_id
              WHERE p.revision_id=? AND p.projection_index_id IS ?
              ${chunkIds ? 'AND c.id IN (SELECT value FROM json_each(?))' : ''} ORDER BY p.id`
        )
        .all(id, projectionIndexId, ...(chunkIds ? [JSON.stringify(chunkIds)] : [])) as {
        id: string
        metadata_payload_id: string | null
        metadata_hash: string | null
        embedding_profile_id: string
        actual_input_hash: string
        logical_unit_id: string
      }[]
      const nativeFieldIndex = sourceIR
          ? createNativeCellFieldIndex(
              sourceIR,
              units.map((item) => item.unit)
            )
          : new Map(),
        projections: RetrievalProjection[] = []
      let checkNativeFields: ReturnType<typeof createNativeFieldAuthority> | undefined
      const readAuthorityUnit = (unitId: string): SemanticUnit | undefined => {
        const stored = this.conn
            .prepare('SELECT aux_payload_id FROM retrieval_chunk_revisions WHERE revision_id=? AND logical_unit_id=?')
            .get(id, unitId) as { aux_payload_id: string | null } | undefined,
          body = bytes(stored?.aux_payload_id)
        if (!body) return undefined
        const metadata = JSON.parse(body.toString())
        if (
          metadata.serializationVersion !== 'semantic-unit-v1' ||
          metadata.unit?.unitId !== unitId ||
          metadata.unit.revisionId !== id ||
          JSON.stringify(qualifyUnit(metadata.unit, '')) !== JSON.stringify(metadata.unit)
        )
          throw new Error('SEMANTIC_UNIT_IDENTITY_MISMATCH')
        const unit = SemanticUnitSchema.parse(qualifyUnit(metadata.unit, this.vaultId))
        semanticUnitSourceSpans(unit).forEach(checkTextSpan)
        return unit
      }
      const supportGroups = new Map<string, string>(),
        unitIds = new Set(
          chunkIds && rows.length
            ? (
                this.conn.prepare('SELECT logical_unit_id FROM retrieval_chunk_revisions WHERE revision_id=?').all(id) as {
                  logical_unit_id: string
                }[]
              ).map((item) => item.logical_unit_id)
            : units.map((item) => item.unit.unitId)
        )
      for (const p of rows) {
        const metadata = bytes(p.metadata_payload_id)
        if (!metadata) continue // Historical projections without captured DTOs stay unavailable.
        if (payloadHash(metadata) !== p.metadata_hash) throw new Error('PROJECTION_METADATA_HASH_MISMATCH')
        const value = JSON.parse(metadata.toString()) as { serializationVersion: string; projection: RetrievalProjection }
        if (value.serializationVersion !== 'projection-json-v1') throw new Error('PROJECTION_METADATA_VERSION_UNSUPPORTED')
        const dto = value.projection
        if (
          JSON.stringify(qualifyProjection(dto, '')) !== JSON.stringify(dto) ||
          dto.projectionId !== p.id ||
          dto.revisionId !== id ||
          dto.semanticUnitId !== p.logical_unit_id ||
          dto.profileId !== p.embedding_profile_id ||
          dto.actualInputHash !== p.actual_input_hash
        )
          throw new Error('PROJECTION_IDENTITY_MISMATCH')
        const projection = RetrievalProjectionSchema.parse(qualifyProjection(dto, this.vaultId))
        if (
          projectionIndexId === null &&
          sourceIR?.contentInventory.vectorFieldCoverage &&
          projection.profileId !== sourceIR.contentInventory.vectorFieldCoverage.profileId
        )
          throw new Error('NATIVE_FIELD_COVERAGE_MISMATCH')
        validateEncodedNativeFields(nativeFieldIndex, projection)
        if (sourceIR && projection.encodedNativeFields?.length) {
          if (!checkNativeFields) {
            const disabled = chunkIds
              ? (
                  this.conn.prepare('SELECT logical_unit_id FROM retrieval_chunk_revisions WHERE revision_id=? AND enabled=0').all(id) as {
                    logical_unit_id: string
                  }[]
                ).flatMap((row) => readAuthorityUnit(row.logical_unit_id) ?? [])
              : []
            checkNativeFields = createNativeFieldAuthority(sourceIR, [...units.map((item) => item.unit), ...disabled], readAuthorityUnit)
          }
          checkNativeFields(projection)
        }
        assertProjectionSupportGroup(projection, unitIds, supportGroups)
        if (
          projection.orderedSourceSpans.some(
            (s) =>
              s.rootRef.entityId !== scope.rootId ||
              s.rootRef.entityType !== scope.rootType ||
              s.sourceSnapshotHash !== row.original_content_hash
          )
        )
          throw new Error('PROJECTION_IDENTITY_MISMATCH')
        ;[...projection.orderedSourceSpans, ...projection.contextRefs].forEach(checkTextSpan)
        projections.push(projection)
      }
      return {
        revision: { vaultId: this.vaultId, id },
        sourceIR,
        artifactBytes: chunkIds
          ? null
          : (() => {
              const body = bytes(artifact?.body_payload_id)
              if (body && sourceIR && payloadHash(body) !== sourceIR.artifactHash) throw new Error('ARTIFACT_HASH_MISMATCH')
              return body
            })(),
        units,
        projections,
        availability: sourceIR ? row.availability : 'unavailable',
        legacy: row.origin === 'legacy'
      }
    })()
  }
  readCompatibilityChunk(
    context: RetrievalReadContext,
    ref: { vaultId: string; chunkRevisionId?: string; legacyChunkId?: string },
    scope: RootPayloadScope
  ): {
    chunkRevisionId: string
    revisionId: string
    text: string | null
    contentHash: string
    provenance: 'captured_revision' | 'legacy_current_only'
    historicalOriginalAvailable: false
  } {
    if (ref.vaultId !== this.vaultId || (ref.chunkRevisionId === undefined) === (ref.legacyChunkId === undefined))
      throw new Error('COMPATIBILITY_REFERENCE_INVALID')
    const manifest = this.readerManifest(context)
    const member = manifest.roots.find((r) => r.rootType === scope.rootType && r.rootId === scope.rootId)
    if (!member) throw new Error('ROOT_OUTSIDE_MANIFEST')
    this.readRevision(context, { vaultId: this.vaultId, id: member.revisionId }, scope)
    const row = this.conn
      .prepare(
        `SELECT c.id,c.revision_id,c.content_hash,c.body_payload_id,r.origin FROM retrieval_chunk_revisions c JOIN representation_revisions r ON r.id=c.revision_id WHERE c.revision_id=? AND ${ref.chunkRevisionId !== undefined ? 'c.id=?' : "EXISTS(SELECT 1 FROM legacy_representation_mappings m WHERE m.revision_id=c.revision_id AND m.chunk_revision_id=c.id AND m.legacy_type='chunk' AND m.legacy_id=?)"}`
      )
      .get(member.revisionId, ref.chunkRevisionId ?? ref.legacyChunkId) as
      { id: string; revision_id: string; content_hash: string; body_payload_id: string | null; origin: string } | undefined
    if (!row) throw new Error('CHUNK_OUTSIDE_MANIFEST')
    const body = row.body_payload_id ? readDerivedPayload(this.conn, row.body_payload_id, scope) : null
    if (body && payloadHash(body) !== row.content_hash) throw new Error('UNIT_BODY_HASH_MISMATCH')
    return {
      chunkRevisionId: row.id,
      revisionId: row.revision_id,
      text: body?.toString() ?? null,
      contentHash: row.content_hash,
      provenance: row.origin === 'legacy' ? 'legacy_current_only' : 'captured_revision',
      historicalOriginalAvailable: false
    }
  }
  /** Native IDs are artifact-independent; a Docling pointer is never accepted here. */
  nativeMapping(
    context: RetrievalReadContext,
    root: SourceRef,
    type: 'block' | 'segment',
    nativeId: string
  ): { revisionId: string; unitId: string | null; chunkRevisionId: string | null }[] {
    if (root.vaultId !== this.vaultId || context.vaultId !== this.vaultId) throw new Error('CROSS_VAULT_REFERENCE')
    const manifest = this.readerManifest(context)
    const member = manifest.roots.find((r) => r.rootType === root.entityType && r.rootId === root.entityId)
    if (!member) throw new Error('ROOT_OUTSIDE_MANIFEST')
    return (
      this.conn
        .prepare(
          `SELECT revision_id,unit_id,NULL chunk_revision_id,ordinal FROM representation_units WHERE revision_id=? AND EXISTS(SELECT 1 FROM json_each(legacy_identity,'$.nativeMappings') m WHERE json_extract(m.value,'$.type')=? AND json_extract(m.value,'$.id')=?) UNION SELECT m.revision_id,m.unit_id,m.chunk_revision_id,coalesce(u.ordinal,c.ordinal,0) ordinal FROM legacy_representation_mappings m JOIN representation_revisions r ON r.id=m.revision_id AND r.origin='legacy' LEFT JOIN representation_units u ON u.revision_id=m.revision_id AND u.unit_id=m.unit_id LEFT JOIN retrieval_chunk_revisions c ON c.id=m.chunk_revision_id WHERE m.revision_id=? AND m.legacy_type=? AND m.legacy_id=? ORDER BY ordinal,unit_id,chunk_revision_id`
        )
        .all(member.revisionId, type, nativeId, member.revisionId, type, nativeId) as {
        revision_id: string
        unit_id: string | null
        chunk_revision_id: string | null
      }[]
    ).map((r) => ({ revisionId: r.revision_id, unitId: r.unit_id, chunkRevisionId: r.chunk_revision_id }))
  }
}
