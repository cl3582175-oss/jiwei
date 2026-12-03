import type Database from 'better-sqlite3'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { selectedPhysicalIndex } from '../../db/vectorIndexes'
import { readBootConfig } from '../../lib/config'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { v7 as uuidv7 } from 'uuid'
import type { RetrievalReadContext, SourceRef, ScopePlan } from '@shared/ragCore'
import { createKnowledgeAccess, type VisibleRootMetadata } from '../knowledgeHealth/access'
import { withRegisteredKnowledgeRead } from '../knowledgeHealth/vault'
import { RepresentationStore, type OpenedRepresentationVault, type RevisionRead, type RevisionChunkRead } from './representationStore'
import type { RevisionChunkInput } from './representationRevisions'
import { createScopePlanner, type ScopePlanRequest } from './scopePlan'
import {
  assertEvaluationReadRequest,
  writeEvaluationChatEvidence,
  type EvaluationChatEvidenceInput,
  type EvaluationCellLease
} from '../knowledgeHealth/evaluationExecution'
import { assertEvaluationScoringReadRequest, type EvaluationScoringLease } from '../knowledgeHealth/evaluationScoring'
import { assertStrategyReadRequest, type StrategyReadLease } from '../knowledgeHealth/strategyRead'

export type DurableRequestReaderInput = Omit<ScopePlanRequest, 'manifestId'>
export type SelectedChunkGroup = { root: SourceRef; chunkIds: readonly string[] }
type DurableChunkRead = { metadata: VisibleRootMetadata; revision: RevisionChunkRead }
type SelectedRevisionChunks = RevisionChunkInput & { metadata: VisibleRootMetadata }
interface DurableReaderOptions {
  fixedManifest?: EvaluationCellLease
  fixedScoring?: EvaluationScoringLease
  fixedStrategy?: StrategyReadLease
}
export interface DurableRequestReader {
  readonly kind: 'durable_manifest'
  readonly connection: Database.Database
  readonly context: RetrievalReadContext
  readonly scope: ScopePlan
  assertCurrent(): void
  /** Checks this reader's live pin and any fixed lease. This grants no scope. */
  assertPinCurrent(): void
  eligibility(channel: 'chunk' | 'lexical' | 'vector'): { sql: string; parameters: [string] }
  readRoot(root: SourceRef): { metadata: VisibleRootMetadata; revision: RevisionRead }
  readChunks(root: SourceRef, chunkIds: readonly string[]): DurableChunkRead
  readChunkGroups(groups: readonly SelectedChunkGroup[]): DurableChunkRead[]
  selectChunkGroups(groups: readonly SelectedChunkGroup[]): SelectedRevisionChunks[]
  /** Internal continuity proof for a concrete owned note write. Revalidation
   * runs in its transaction; installation follows commit. */
  prepareNoteCreation(): { revalidate(): () => void }
  release(): void
}

const evaluationEvidenceWriters = new WeakMap<
  DurableRequestReader,
  (lease: EvaluationCellLease, input: EvaluationChatEvidenceInput) => void
>()
/** The sole owned reader transition for the concrete evaluation assistant write. */
export function commitDurableEvaluationChatEvidence(
  reader: DurableRequestReader,
  lease: EvaluationCellLease,
  input: EvaluationChatEvidenceInput
): void {
  const write = evaluationEvidenceWriters.get(reader)
  if (!write) throw new Error('EVALUATION_READER_OWNER_MISMATCH')
  write(lease, input)
}

/** Durable branch only; transient grants must use a request-lifetime snapshot owner.
 * This constructor is not a fallback for temporary/incognito evidence.
 * An actual durable request owns its scope plan and reader pin. Native IDs, permission
 * callbacks and serialized ReadContext DTOs cannot be substituted for ownership.
 * Every read keeps the selected evidence while rechecking the live access owner.
 */
export function createDurableRequestReader(
  opened: OpenedRepresentationVault,
  raw: DurableRequestReaderInput,
  options: DurableReaderOptions & { skipEmptyScope: true }
): DurableRequestReader | null
export function createDurableRequestReader(
  opened: OpenedRepresentationVault,
  raw: DurableRequestReaderInput,
  options?: DurableReaderOptions & { skipEmptyScope?: false }
): DurableRequestReader
export function createDurableRequestReader(
  opened: OpenedRepresentationVault,
  raw: DurableRequestReaderInput,
  options: DurableReaderOptions & { skipEmptyScope?: boolean } = {}
): DurableRequestReader | null {
  const input = structuredClone(raw)
  const { connection, vaultId } = opened
  const store = new RepresentationStore(opened)
  const planner = createScopePlanner(opened)
  const access = createKnowledgeAccess(connection, vaultId)
  return connection.transaction(() => {
    if ([options.fixedManifest, options.fixedScoring, options.fixedStrategy].filter(Boolean).length > 1)
      throw new Error('EVALUATION_READER_OWNER_MISMATCH')
    const scoring = options.fixedScoring ? assertEvaluationScoringReadRequest(options.fixedScoring, opened, input) : null,
      strategy = options.fixedStrategy ? assertStrategyReadRequest(options.fixedStrategy, opened, input, true) : null,
      fixed = options.fixedManifest ? assertEvaluationReadRequest(options.fixedManifest, opened, input, true) : (scoring ?? strategy)
    const active = fixed ? { manifest: { vaultId, id: fixed.manifestId } } : store.active()
    if (!active) throw new Error('RETRIEVAL_NOT_READY')
    let scope = planner.plan({ ...input, manifestId: active.manifest.id })
    // A composed session can still have native evidence if the durable scope is empty.
    if (options.skipEmptyScope && scope.roots.length === 0) return null
    if (scope.status === 'blocked') throw new Error('RETRIEVAL_SCOPE_UNAVAILABLE')
    const owner = input.conversationId
      ? (connection
          .prepare('SELECT project_id,incognito FROM conversations WHERE id=? AND deleted_at IS NULL')
          .get(input.conversationId) as { project_id: string | null; incognito: number } | undefined)
      : undefined
    let selected = store.acquireReader(active.manifest, {
      effectiveScopeRef: scope.effectiveScope.id,
      scopeHash: scope.effectiveScope.scopeHash,
      conversationId: input.conversationId,
      projectId: owner?.project_id ?? null,
      purpose: input.purpose,
      sink: input.sink,
      retentionClass: owner?.incognito ? 'ephemeral' : owner?.project_id ? 'project' : input.conversationId ? 'conversation' : 'source',
      policyEpoch: scope.policy.epoch,
      requestId: uuidv7()
    })
    let released = false
    const assertPinCurrent = (): void => {
      if (released || !connection.open) throw new Error('READER_PIN_RELEASED')
      if (options.fixedManifest) assertEvaluationReadRequest(options.fixedManifest, opened, input, true)
      if (options.fixedScoring) assertEvaluationScoringReadRequest(options.fixedScoring, opened, input)
      if (options.fixedStrategy) assertStrategyReadRequest(options.fixedStrategy, opened, input, true)
      if (
        !connection
          .prepare("SELECT 1 FROM index_pins WHERE id=? AND manifest_id=? AND owner_type='reader' AND owner_id=?")
          .get(selected.pinId, selected.context.manifestId, selected.context.requestId)
      )
        throw new Error('READER_PIN_RELEASED')
    }
    const assertCurrent = (): void => {
      assertPinCurrent()
      planner.assertCurrent(scope)
    }
    function selectRoot(root: SourceRef, chunkIds?: readonly string[], chunkRevisions?: ReadonlyMap<string, string>) {
      if (scoring && (!chunkIds || chunkIds.some((id) => !scoring.chunkIds.includes(id))))
        throw new Error('EVALUATION_SCORING_CHUNK_OUTSIDE_SELECTION')
      if (root.vaultId !== vaultId) throw new Error('CROSS_VAULT_REFERENCE')
      const member = scope.roots.find((r) => r.rootRef.entityType === root.entityType && r.rootRef.entityId === root.entityId)
      if (!member) throw new Error('ROOT_OUTSIDE_EFFECTIVE_SCOPE')
      const payloadScope = access.storedReadScope(
        {
          rootRef: root,
          conversationId: input.conversationId,
          purpose: input.purpose,
          sink: input.sink
        },
        member.revisionId
      )
      const metadata = access.visibleMetadata(root, input.conversationId)
      if (!payloadScope || !metadata) throw new Error('SOURCE_UNAUTHORIZED')
      if (chunkIds) {
        const selectedChunks =
          chunkRevisions ??
          new Map(
            scope.members.filter((item) => item.revisionId === member.revisionId).map((item) => [item.chunkRevisionId, item.revisionId])
          )
        if (chunkIds.some((id) => selectedChunks.get(id) !== member.revisionId)) throw new Error('CHUNK_OUTSIDE_EFFECTIVE_SCOPE')
      }
      return { metadata, revision: { vaultId, id: member.revisionId }, scope: payloadScope }
    }
    function readResult<T extends RevisionRead | RevisionChunkRead>(metadata: VisibleRootMetadata, revision: T) {
      if (revision.availability !== 'available' || !revision.sourceIR || revision.legacy) throw new Error('REPRESENTATION_UNAVAILABLE')
      return { metadata, revision }
    }
    function selectChunkGroups(groups: readonly SelectedChunkGroup[]): SelectedRevisionChunks[] {
      if (!connection.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
      assertCurrent()
      if (!groups.length) return []
      const wanted = new Set(groups.flatMap(({ chunkIds }) => chunkIds))
      const chunkRevisions = new Map<string, string>()
      for (const { chunkRevisionId, revisionId } of scope.members)
        if (wanted.has(chunkRevisionId)) chunkRevisions.set(chunkRevisionId, revisionId)
      return groups.map(({ root, chunkIds }) => ({ ...selectRoot(root, chunkIds, chunkRevisions), chunkIds }))
    }
    function readRoot(root: SourceRef): { metadata: VisibleRootMetadata; revision: RevisionRead }
    function readRoot(root: SourceRef, chunkIds: readonly string[]): DurableChunkRead
    function readRoot(root: SourceRef, chunkIds?: readonly string[]) {
      return connection.transaction(() => {
        assertCurrent()
        const input = selectRoot(root, chunkIds)
        const revision = chunkIds
          ? store.readRevisionChunks(selected.context, input.revision, input.scope, chunkIds)
          : store.readRevision(selected.context, input.revision, input.scope)
        return readResult(input.metadata, revision)
      })()
    }
    const prepareContinuity = () => {
      if (!connection.inTransaction) throw new Error('NOTE_CREATION_TRANSACTION_REQUIRED')
      assertCurrent()
      const evidenceProof = (context: RetrievalReadContext, planned: ScopePlan) => {
        const revisions = planned.roots.map((member) => {
          const payloadScope = access.storedReadScope(
            {
              rootRef: member.rootRef,
              conversationId: input.conversationId,
              purpose: input.purpose,
              sink: input.sink
            },
            member.revisionId
          )
          if (!payloadScope) throw new Error('STORED_INPUT_UNAUTHORIZED')
          const revision = store.readRevision(context, { vaultId, id: member.revisionId }, payloadScope)
          if (revision.availability !== 'available' || !revision.sourceIR || revision.legacy) throw new Error('REPRESENTATION_UNAVAILABLE')
          return { payloadScope, revision }
        })
        const lexical = connection
          .prepare(
            `SELECT e.*,f.rowid AS live_rowid FROM lexical_index_entries e
            LEFT JOIN rag_lexical_fts f ON f.rowid=e.fts_rowid WHERE e.id IN (SELECT value FROM json_each(?)) ORDER BY e.id`
          )
          .all(JSON.stringify(planned.members.flatMap((member) => member.lexicalEntryIds)))
        const lexicalCatalog = connection
          .prepare('SELECT * FROM lexical_index_catalog WHERE id=?')
          .get(context.lexicalBinding.lexicalIndexId)
        let vector: unknown = null
        if (context.vectorBinding.state === 'available') {
          const binding = context.vectorBinding,
            catalog = selectedPhysicalIndex(connection, binding)
          const entries = connection
            .prepare(
              `SELECT e.*,v.embedding FROM index_revision_entries e
              LEFT JOIN ${catalog.table_name} v ON v.rowid=e.vec_rowid WHERE e.id IN (SELECT value FROM json_each(?)) ORDER BY e.id`
            )
            .all(JSON.stringify(planned.members.flatMap((member) => member.vectorEntries.map((entry) => entry.entryId))))
          vector = {
            catalog,
            entries,
            profile: connection.prepare('SELECT * FROM embedding_profiles WHERE id=?').get(binding.profileId),
            epoch: connection.prepare('SELECT * FROM embedding_compatibility_epochs WHERE id=?').get(binding.compatibilityEpoch)
          }
        }
        return payloadHash(JSON.stringify({ revisions, lexical, lexicalCatalog, vector }))
      }
      const before = evidenceProof(selected.context, scope),
        previous = selected
      return {
        revalidate() {
          if (!connection.inTransaction || released || selected !== previous) throw new Error('NOTE_CREATION_READER_CHANGED')
          const nextScope = planner.reauthorizeNoteCreation(scope)
          const next = store.acquireReader(active.manifest, {
            ...selected.context,
            effectiveScopeRef: nextScope.effectiveScope.id,
            scopeHash: nextScope.effectiveScope.scopeHash,
            policyEpoch: nextScope.policy.epoch
          })
          const binding = ({ effectiveScopeRef: _ref, scopeHash: _hash, policyEpoch: _epoch, ...rest }: RetrievalReadContext) => rest
          if (
            next.pinId !== previous.pinId ||
            JSON.stringify(binding(next.context)) !== JSON.stringify(binding(previous.context)) ||
            evidenceProof(next.context, nextScope) !== before
          )
            throw new Error('NOTE_CREATION_EVIDENCE_CHANGED')
          // No owner state changes until the outer SQLite transaction commits.
          return () => {
            if (connection.inTransaction || released || selected !== previous) throw new Error('NOTE_CREATION_COMMIT_REQUIRED')
            planner.assertCurrent(nextScope)
            scope = nextScope
            selected = next
          }
        }
      }
    }
    const reader = Object.freeze({
      kind: 'durable_manifest' as const,
      connection,
      get context() {
        return selected.context
      },
      get scope() {
        return scope
      },
      assertCurrent,
      assertPinCurrent,
      eligibility(channel: 'chunk' | 'lexical' | 'vector') {
        // The planner verifies its scope inside the caller's read transaction.
        assertPinCurrent()
        return planner.eligibility(scope, channel)
      },
      readRoot,
      readChunks(root: SourceRef, chunkIds: readonly string[]) {
        return readRoot(root, chunkIds)
      },
      selectChunkGroups,
      readChunkGroups(groups: readonly SelectedChunkGroup[]) {
        return withRegisteredKnowledgeRead(connection, vaultId, () => {
          const inputs = selectChunkGroups(groups)
          if (!inputs.length) return []
          const revisions = store.readRevisionChunkGroups(selected.context, inputs)
          return revisions.map((revision, index) => {
            const { scope, metadata } = inputs[index]
            const expiresAt = JSON.parse(scope.lifecycle)[2] as number | null
            if (expiresAt !== null && expiresAt <= Date.now()) throw new Error('STORED_INPUT_UNAUTHORIZED')
            return readResult(metadata, revision)
          })
        })
      },
      prepareNoteCreation() {
        if (options.fixedManifest || options.fixedScoring || options.fixedStrategy) throw new Error('EVALUATION_KNOWLEDGE_WRITES_DISABLED')
        return prepareContinuity()
      },
      release() {
        // A release inside a failed SQLite transaction can itself be rolled
        // back. Repeat the actual owner-tuple deletion on outer cleanup.
        if (connection.open) store.releasePin(active.manifest, 'reader', selected.context.requestId)
        released = true
      }
    })
    if (options.fixedManifest)
      evaluationEvidenceWriters.set(reader, (lease, update) => {
        if (lease !== options.fixedManifest || connection.inTransaction) throw new Error('EVALUATION_READER_OWNER_MISMATCH')
        const install = connection.transaction(() => {
          const continuity = prepareContinuity()
          writeEvaluationChatEvidence(lease, update)
          return continuity.revalidate()
        })()
        install()
        assertCurrent()
      })
    return reader
  })()
}

/** Works for synchronous callers and asynchronous cancellation/errors alike. */
export async function withDurableRequestReader<T>(
  opened: { vaultId: string; connection: Database.Database },
  input: DurableRequestReaderInput,
  operation: (reader: DurableRequestReader) => Promise<T> | T
): Promise<T> {
  const reader = createDurableRequestReader(opened, input)
  try {
    return await operation(reader)
  } finally {
    reader.release()
  }
}

/** Boot's attested vault registration is the only source of the vault ID. */
export function currentRepresentationVault(): OpenedRepresentationVault {
  const connection = getSqlite(),
    path = assertKnowledgeConnection(connection)
  const matches = (readBootConfig().vaults ?? []).filter((vault) => {
    try {
      return realpathSync(join(vault.path, 'jiwei.db')) === path
    } catch {
      return false
    }
  })
  if (matches.length !== 1) throw new Error('UNTRUSTED_VAULT')
  return { connection, vaultId: matches[0].id }
}
export function openDurableRequestReader(input: DurableRequestReaderInput): DurableRequestReader {
  return createDurableRequestReader(currentRepresentationVault(), input)
}
