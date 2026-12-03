import type Database from 'better-sqlite3'
import journal from '../../../../resources/migrations/meta/_journal.json'
import { readPreviewSnapshot } from './previewRead'
import { verifyPreviewAsset, readPreviewAssetChunk, assertPreviewAsset } from './previewAsset'
import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { validateRepresentationMetadata } from '../../db/representationMetadata'
import { createRegisteredReadAccess } from './registeredReadAccess'
import {
  readRegisteredGovernance,
  readRegisteredGovernanceGraph,
  readRegisteredDuplicate,
  readRegisteredGap
} from './registeredGovernanceReads'
import { registeredReadPath, assertRegisteredRead } from './vaultRegistryRead'
import { readRegisteredClaim, readRegisteredAnswerEvidence } from './registeredEvidenceReads'
import { readRegisteredEvaluation, isRegisteredEvaluationOperation } from './registeredEvaluationRead'
import type { RegisteredReadVault } from './registeredReadSnapshot'
import type { RegisteredDomainOperation, RegisteredDomainRequest, RegisteredDomainResult } from './registeredDomainProtocol'
import { selectedHealthRowsIn, sourceRowIn, stateStampIn } from './readModels'
import { sourceIssuesIn } from './issueRead'
import type { HealthReadContext } from './readContext'
import type { VaultReadRequest, VaultReadReply } from './vaultReadProtocol'
import type { HealthSourceDetail, HealthErrorCode } from '@shared/knowledgeHealth'
import { healthInputs } from '@shared/knowledgeHealthSchemas'

const required: Record<string, string[]> = {
  notes: ['id', 'title', 'ai_excluded', 'deleted_at', 'created_at', 'updated_at'],
  sources: ['id', 'title', 'kind', 'space', 'ai_excluded', 'deleted_at', 'created_at', 'updated_at', 'original_name', 'url'],
  note_docs: ['note_id', 'state'],
  note_updates: ['note_id', 'seq', 'update'],
  proposals: ['note_id', 'ops'],
  released_attachments: ['source_id'],
  access_policy_revision: ['singleton', 'epoch'],
  source_input_epochs: ['root_type', 'root_id', 'epoch'],
  health_checks: ['id', 'root_type', 'root_id', 'checked_at', 'result_state', 'detector_version'],
  health_observations: ['id', 'check_id', 'metric', 'value', 'reason_code'],
  health_issues: [
    'id',
    'check_id',
    'root_type',
    'root_id',
    'category',
    'severity',
    'reason_code',
    'detector_origin',
    'review_status',
    'resolution',
    'version',
    'identity_key',
    'location_payload_id',
    'deleted_at'
  ],
  health_issue_occurrences: ['id', 'check_id', 'issue_id'],
  processing_stage_events: [
    'id',
    'root_type',
    'root_id',
    'job_id',
    'attempt',
    'stage',
    'status',
    'started_at',
    'ended_at',
    'created_at',
    'count',
    'reason_code'
  ],
  active_index: ['key', 'manifest_id', 'sequence'],
  index_manifest_entries: ['manifest_id', 'root_type', 'root_id', 'revision_id']
}
function validateReadSchema(db: Database.Database): void {
  try {
    const migrations = db.prepare('SELECT created_at FROM __drizzle_migrations ORDER BY id').all() as { created_at: number }[]
    if (migrations.length !== journal.entries.length || migrations.some((m, i) => m.created_at !== journal.entries[i].when))
      throw new Error()
    for (const [table, columns] of Object.entries(required)) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) throw new Error()
      const actual = new Set((db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name))
      if (columns.some((c) => !actual.has(c))) throw new Error()
    }
    validateRepresentationMetadata(db)
  } catch {
    throw new Error('SCHEMA_INCOMPATIBLE')
  }
}
function openRegisteredReadOwner(request: VaultReadRequest): RegisteredReadVault {
  const path = registeredReadPath(request.configFile, request.vaultId, request.registryDigest),
    connection = openKnowledgeConnection(path, { readonly: true })
  try {
    connection.pragma('query_only=ON')
    connection.pragma('trusted_schema=OFF')
    validateReadSchema(connection)
    const assert = () => {
      if (!connection.open || !connection.readonly) throw new Error('READ_ONLY_SCOPE')
      assertRegisteredRead(connection, request.configFile, request.vaultId, request.registryDigest)
    }
    return {
      connection,
      vaultId: request.vaultId,
      assert,
      access: createRegisteredReadAccess(connection, request.configFile, request.vaultId, request.registryDigest)
    }
  } catch (cause) {
    connection.close()
    throw cause
  }
}
const registeredDomainReaders = new Map<
  RegisteredDomainOperation,
  (vault: RegisteredReadVault, request: RegisteredDomainRequest) => { domain: RegisteredDomainResult; stamp: string }
>([
  ['answerEvidence', readRegisteredAnswerEvidence],
  ['readClaimReview', readRegisteredClaim],
  ['readClaimReviewHistory', readRegisteredClaim],
  ['readClaimModelJobs', readRegisteredClaim],
  ['readKnowledgeGaps', readRegisteredGap],
  ['readDuplicateUnits', readRegisteredDuplicate],
  ['readDuplicateUnitText', readRegisteredDuplicate],
  ['readDuplicateGroups', readRegisteredDuplicate],
  ['readDuplicateGroupMembers', readRegisteredDuplicate],
  ['readDuplicateReviewHistory', readRegisteredDuplicate]
])

function registeredReadFailure(error: unknown): VaultReadReply {
  const safe = new Set([
    'SCHEMA_INCOMPATIBLE',
    'PERMISSION_CHANGED',
    'STALE_INPUT',
    'RESTRICTED',
    'READ_ONLY_SCOPE',
    'NOT_FOUND',
    'NO_PAYLOAD',
    'INVALID_INPUT',
    'RESOURCE_LIMIT',
    'UNSUPPORTED'
  ])
  return {
    ok: false,
    reasonCode: error instanceof Error && safe.has(error.message) ? (error.message as HealthErrorCode) : 'VAULT_UNAVAILABLE'
  }
}
/** A one-shot isolated read. No app/global DB/registry setter/live session owner is reachable. */
export function readRegisteredVault(request: VaultReadRequest): VaultReadReply {
  let db: Database.Database | undefined
  try {
    const opened = openRegisteredReadOwner(request)
    db = opened.connection
    const { connection, assert, access } = opened
    if (request.domain) {
      if (isRegisteredEvaluationOperation(request.domain.operation)) throw new Error('UNSUPPORTED')
      const reader = registeredDomainReaders.get(request.domain.operation)
      if (!reader) throw new Error('INVALID_INPUT')
      const data = reader(opened, request.domain)
      if (request.verifyStamp && request.verifyStamp !== data.stamp) throw new Error('STALE_INPUT')
      return { ok: true, data: { vaultId: request.vaultId, rows: [], issues: [], ...data } }
    }
    if (request.governanceGraph) {
      const data = readRegisteredGovernanceGraph(opened, request.governanceGraph)
      if (request.verifyStamp && request.verifyStamp !== data.stamp) throw new Error('STALE_INPUT')
      return { ok: true, data: { vaultId: request.vaultId, rows: [], issues: [], ...data } }
    }
    if (request.governance) {
      const data = readRegisteredGovernance(opened, request.governance)
      if (request.verifyStamp && request.verifyStamp !== data.stamp) throw new Error('STALE_INPUT')
      return { ok: true, data: { vaultId: request.vaultId, rows: [], issues: [], ...data } }
    }
    if (request.preview) {
      const read = (includeOriginalStructure = false) =>
        readPreviewSnapshot(connection, request.vaultId, request.preview!.input, undefined, { includeOriginalStructure })
      const preview = read(!request.preview.expected && !request.preview.verifyOnly)
      if (request.preview.expected && JSON.stringify(preview.binding) !== JSON.stringify(request.preview.expected))
        throw new Error('STALE_INPUT')
      let asset = request.preview.asset
      if (asset) assertPreviewAsset(connection, preview.binding, asset)
      let bytes: Uint8Array | undefined
      if (request.preview.range) {
        if (!asset) throw new Error('INVALID_INPUT')
        bytes = readPreviewAssetChunk(connection, preview.binding, asset, request.preview.range.start, request.preview.range.end)
      } else if (!request.preview.verifyOnly && !asset && preview.binding.assetId && preview.view.view === 'original') {
        try {
          asset = verifyPreviewAsset(connection, preview.binding)
        } catch (error) {
          if (error instanceof Error && error.message === 'STALE_INPUT') throw error
        }
      }
      const fresh = read()
      if (JSON.stringify(fresh.binding) !== JSON.stringify(preview.binding)) throw new Error('STALE_INPUT')
      assert()
      return {
        ok: true,
        data: {
          vaultId: request.vaultId,
          rows: [],
          issues: [],
          stamp: preview.binding.stateHash,
          ...(!request.preview.verifyOnly ? { preview } : {}),
          ...(asset ? { asset } : {}),
          ...(bytes ? { bytes } : {})
        }
      }
    }
    const context: HealthReadContext = { connection, vaultId: request.vaultId, access }
    const filters = healthInputs.summary.parse({ scope: { type: 'vault', vaultId: request.vaultId }, filters: request.filters }).filters
    const data = connection.transaction(() => {
      const rows = request.verifyStamp ? [] : selectedHealthRowsIn(context, filters)
      const issues = rows
        .flatMap((row) => sourceIssuesIn(context, row.ref))
        .filter((issue) => !filters.unresolvedOnly || issue.resolution !== 'resolved')
      let detail: HealthSourceDetail | undefined
      if (request.detail && !request.verifyStamp) {
        const ref = { vaultId: request.vaultId, ...request.detail }
        const { createdAt: _createdAt, origin: _origin, ...row } = sourceRowIn(context, ref)
        const epoch = connection
          .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
          .get(ref.entityType, ref.entityId) as { epoch: number } | undefined
        if (!epoch || !Number.isSafeInteger(epoch.epoch) || epoch.epoch < 0) throw new Error('STALE_INPUT')
        const active = connection
          .prepare(
            "SELECT e.revision_id FROM active_index a JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id WHERE a.key='retrieval' AND e.root_type=? AND e.root_id=?"
          )
          .get(ref.entityType, ref.entityId) as { revision_id: string } | undefined
        const reasonCode = 'READ_ONLY_EVIDENCE_UNAVAILABLE'
        detail = {
          ...row,
          inventory: [],
          coverageMeasurements: ['original', 'parsed', 'chunk', 'lexical_index', 'vector_index'].map((metric) => ({
            metric: metric as HealthSourceDetail['coverageMeasurements'][number]['metric'],
            unit: 'unit',
            value: { state: 'unknown', value: null, reasonCode },
            denominator: { state: 'unknown', value: null, reasonCode },
            provenance: {
              revisionId: active?.revision_id ?? null,
              manifestId: null,
              sourceSnapshotHash: null,
              currentSource: 'unknown',
              basis: reasonCode
            }
          })),
          projectionTokenMeasurements: [],
          nativeRisks: sourceIssuesIn(context, ref),
          activeRevisionId: active?.revision_id ?? null,
          sourceEpoch: epoch.epoch,
          evidenceAvailability: { state: 'unavailable', value: null, reasonCode },
          actions: ['check', 'reprocess', 'correct', 'open_original'].map((action) => ({
            action: action as HealthSourceDetail['actions'][number]['action'],
            enabled: false,
            reasonCode: 'READ_ONLY_SCOPE'
          }))
        }
      }
      return { vaultId: request.vaultId, rows, issues, stamp: stateStampIn(context), ...(detail ? { detail } : {}) }
    })()
    // End the snapshot before checking current policy/data; a read transaction must not mask revocation.
    const fresh = connection.transaction(() => stateStampIn(context))()
    if (fresh !== data.stamp || (request.verifyStamp && request.verifyStamp !== data.stamp)) throw new Error('STALE_INPUT')
    assert()
    return { ok: true, data }
  } catch (error) {
    return registeredReadFailure(error)
  } finally {
    db?.close()
  }
}

/** The worker's sole dispatcher. Synchronous callers retain their existing
 * contract; asynchronous original verification owns the same open/ACL logic. */
export async function readRegisteredVaultAsync(request: VaultReadRequest): Promise<VaultReadReply> {
  if (!request.domain || !isRegisteredEvaluationOperation(request.domain.operation)) return readRegisteredVault(request)
  let connection: Database.Database | undefined
  try {
    const opened = openRegisteredReadOwner(request)
    connection = opened.connection
    const data = await readRegisteredEvaluation(opened, request.domain)
    if (request.verifyStamp && request.verifyStamp !== data.stamp) throw new Error('STALE_INPUT')
    return { ok: true, data: { vaultId: request.vaultId, rows: [], issues: [], ...data } }
  } catch (cause) {
    return registeredReadFailure(cause)
  } finally {
    connection?.close()
  }
}
