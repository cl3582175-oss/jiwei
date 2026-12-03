import { consumeChangePreview, storeChangeConfirmation } from './previewConfirm'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  CollectKnowledgeGapsInputSchema,
  ReadKnowledgeGapsInputSchema,
  KnowledgeGapStatusSchema,
  type KnowledgeGapObservation,
  type CollectKnowledgeGapsResult,
  type KnowledgeGapsView,
  type KnowledgeGapGovernancePreview
} from '@shared/knowledgeGaps'
import type { GovernanceResult, HealthErrorCode, HealthResult } from '@shared/knowledgeHealth'
import { GovernanceRequestSchema, healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { getSqlite } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { readCurrentUserId, userId } from '../device'
import { readChatTrace } from './traces'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess } from './access'
import { healthContext, healthOperation } from './healthContext'
import { activeHealthRegistryId, registeredDomain } from './vaultReader'
import { notifyHealthCommit } from './notifications'

import {
  MAX_TRACE_SIGNALS,
  MAX_RESPONSE_BYTES,
  COVERAGE,
  unknown,
  measured,
  gapScope,
  GapReadLimit,
  GapProjectionUnknown,
  KnowledgeGapReadEngine,
  readGapParent,
  liveGapCandidate,
  gapRow,
  type Budget,
  type Parent,
  type GapRow,
  type GapReadVault
} from './gapReadEngine'
export { deriveKnowledgeGapTraceSignals } from './gapReadEngine'
export type { KnowledgeGapTraceSignals } from './gapReadEngine'
const statusPreviewScope = (id: string): PayloadScope => ({
  ownerType: 'artifact',
  ownerId: `change_preview:${id}`,
  lifecycle: 'knowledge-gap-status-preview-v1'
})
const connections = new WeakMap<Database.Database, string>()
function current(opened: OpenedRepresentationVault, actor: string): void {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  if (actor !== userId()) throw new Error('RESTRICTED')
}
function policy(opened: OpenedRepresentationVault) {
  let connectionId = connections.get(opened.connection)
  if (!connectionId) {
    connectionId = uuidv7()
    connections.set(opened.connection, connectionId)
  }
  return { epoch: createKnowledgeAccess(opened.connection, opened.vaultId).policyStamp().epoch, connectionId }
}
function readVault(opened: OpenedRepresentationVault): GapReadVault {
  return {
    ...opened,
    readRuntime: {
      assertNamespace: () => assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId),
      policy: () => policy(opened),
      readTrace: (runId) => readChatTrace(opened.connection, opened.vaultId, runId)
    }
  }
}
function parent(opened: OpenedRepresentationVault, actor: string, runId: string, budget: Budget): Parent | null {
  return readGapParent(readVault(opened), actor, runId, budget)
}
function liveCandidate(opened: OpenedRepresentationVault, actor: string, row: GapRow, budget: Budget) {
  return liveGapCandidate(readVault(opened), actor, row, budget)
}

/** Called by the existing lifecycle owner, never by a list read. SQL erasure
 * triggers already detach immediately, including with foreign_keys disabled. */
export function enforceKnowledgeGapLifetime(opened: OpenedRepresentationVault, now = Date.now()): void {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  const db = opened.connection
  db.transaction(() => {
    for (const row of db
      .prepare("SELECT * FROM knowledge_gap_candidates WHERE actor IS NOT NULL AND availability='available'")
      .all() as GapRow[]) {
      try {
        liveCandidate(opened, row.actor!, row, { bytes: 0 })
      } catch {
        db.prepare("UPDATE knowledge_gap_candidates SET availability='unavailable' WHERE id=?").run(row.id)
      }
    }
    for (const p of db
      .prepare(
        "SELECT p.id,p.expires_at,p.impact_payload_id,p.availability,g.availability gap_availability FROM change_previews p JOIN knowledge_gap_status_preview_bindings b ON b.id=p.id JOIN knowledge_gap_candidates g ON g.id=b.gap_id WHERE p.action='gap_status'"
      )
      .all() as {
      id: string
      expires_at: number
      impact_payload_id: string | null
      availability: string
      gap_availability: string
    }[]) {
      if (p.expires_at > now && p.impact_payload_id && p.availability === 'available' && p.gap_availability === 'available') continue
      purgeDerivedScope(db, statusPreviewScope(p.id))
      db.prepare("UPDATE change_previews SET availability='unavailable' WHERE id=?").run(p.id)
    }
  })()
}

/** Explicit local collection is the only producer. One transaction rechecks
 * retained parent owners and persists no question, field or body hash copy. */
export function collectKnowledgeGapsIn(opened: OpenedRepresentationVault, actor: string, raw: unknown): CollectKnowledgeGapsResult {
  const input = CollectKnowledgeGapsInputSchema.parse(raw)
  current(opened, actor)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  const db = opened.connection
  const result = db.transaction(() => {
    enforceKnowledgeGapLifetime(opened)
    const budget: Budget = { bytes: 0 },
      groups = new Map<string, { source: Parent; signals: KnowledgeGapObservation[] }[]>(),
      existingIds = new Set<string>()
    const traces: CollectKnowledgeGapsResult['traces'] = []
    let total = 0
    for (const runId of input.runIds) {
      let source: Parent | null
      try {
        source = parent(opened, actor, runId, budget)
      } catch (error) {
        if (!(error instanceof GapProjectionUnknown)) throw error
        traces.push({ runId, state: 'unknown', signalCount: unknown(error.message), reasonCode: error.message })
        continue
      }
      if (!source) {
        traces.push({ runId, state: 'unavailable', signalCount: unknown('GAP_TRACE_UNAVAILABLE'), reasonCode: 'GAP_TRACE_UNAVAILABLE' })
        continue
      }
      const signals = source.projected.signals
      if (!signals.length) {
        traces.push({ runId, state: 'no_candidate_observation', signalCount: measured(0, 'UNUSED'), reasonCode: null })
        continue
      }
      total += signals.length
      if (total > MAX_TRACE_SIGNALS) throw new GapReadLimit()
      const newSignals = signals.filter((signal) => {
        const existing = db
          .prepare(
            "SELECT b.gap_id FROM knowledge_gap_source_bindings b JOIN knowledge_gap_candidates g ON g.id=b.gap_id WHERE b.actor=? AND b.trace_id=? AND b.retrieval_run_id=? AND b.event_sequence=? AND b.facet_ref=? AND b.basis=? AND b.availability='available' AND g.availability='available'"
          )
          .get(actor, signal.runId, signal.retrievalRunId, signal.eventSequence, signal.facetId ?? '', signal.basis) as
          { gap_id: string } | undefined
        if (existing) {
          existingIds.add(existing.gap_id)
          return false
        }
        return true
      })
      if (newSignals.length)
        groups.set(source.projected.aggregationKey, [
          ...(groups.get(source.projected.aggregationKey) ?? []),
          { source, signals: newSignals }
        ])
      traces.push({ runId, state: 'collected', signalCount: measured(signals.length, 'UNUSED'), reasonCode: null })
    }
    const createdIds: string[] = [],
      now = Date.now()
    for (const group of groups.values()) {
      if (
        Buffer.byteLength(
          JSON.stringify({ question: group[0].source.record.query, observations: group.flatMap((value) => value.signals) })
        ) >
        MAX_RESPONSE_BYTES - 4096
      )
        throw new GapReadLimit()
      const id = uuidv7(),
        refs = group.map((g) => g.source.row.id).sort()
      db.prepare(
        "INSERT INTO knowledge_gap_candidates(id,payload_scope_key,authorized_query_refs,topic_payload_id,evidence_coverage,actor,version,review_status,availability,created_at) VALUES(?,?,?,NULL,?,?,0,'unreviewed','available',?)"
      ).run(id, payloadScopeKey(gapScope(id)), JSON.stringify(refs), COVERAGE, actor, now)
      for (const { source, signals } of group)
        for (const signal of signals)
          db.prepare(
            `INSERT INTO knowledge_gap_source_bindings
      (id,gap_id,actor,trace_id,query_plan_id,retrieval_run_id,event_sequence,facet_ref,basis,payload_scope_key,query_payload_id,trace_payload_id,candidate_count,selected_count,returned_count,retrieval_availability,retrieval_reason_codes,availability,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'available',?)`
          ).run(
            uuidv7(),
            id,
            actor,
            signal.runId,
            signal.queryPlanId,
            signal.retrievalRunId,
            signal.eventSequence,
            signal.facetId ?? '',
            signal.basis,
            source.row.payload_scope_key,
            source.row.query_payload_id,
            source.row.trace_payload_id,
            signal.candidateCount.value,
            signal.selectedCount.value,
            signal.returnedCount.value,
            signal.retrievalAvailability,
            JSON.stringify(signal.retrievalReasonCodes),
            now
          )
      createdIds.push(id)
    }
    return {
      vaultId: opened.vaultId,
      scope: 'explicit_trace_batch' as const,
      aggregation: 'exact_question_and_context_within_this_batch' as const,
      createdIds,
      existingIds: [...existingIds],
      traces,
      modelCalls: 0 as const,
      retrievalCalls: 0 as const
    }
  })()
  if (result.createdIds.length) {
    try {
      notifyHealthCommit('governance', opened.vaultId, result.createdIds)
    } catch {
      /* The collection is already committed. */
    }
  }
  return result
}

export function readKnowledgeGapsIn(opened: OpenedRepresentationVault, actor: string, raw: unknown): KnowledgeGapsView {
  current(opened, actor)
  return new KnowledgeGapReadEngine(readVault(opened), actor).read(raw)
}
export function readKnowledgeGapGovernanceIn(opened: OpenedRepresentationVault, actor: string, id: string) {
  current(opened, actor)
  return new KnowledgeGapReadEngine(readVault(opened), actor).governance(id)
}

const gapActionSchema = GovernanceRequestSchema.options.find(
  (option): option is (typeof GovernanceRequestSchema.options)[3] => option.shape.type.value === 'gap_status'
)!
const frozenStatusSchema = z.strictObject({
  schemaVersion: z.literal('knowledge-gap-status-preview-v1'),
  actor: z.string().min(1).max(128),
  vaultId: z.string(),
  action: gapActionSchema,
  policy: z.strictObject({ epoch: z.number().int().nonnegative(), connectionId: z.string().uuid() }),
  bindingIds: z.array(z.string().uuid()).min(1).max(MAX_TRACE_SIGNALS),
  fromStatus: KnowledgeGapStatusSchema,
  previewToken: z.string().uuid(),
  expiresAt: z.number().int().nonnegative()
})
export function previewGapGovernanceIn(opened: OpenedRepresentationVault, actor: string, raw: unknown): KnowledgeGapGovernancePreview {
  const action = gapActionSchema.parse(raw)
  current(opened, actor)
  if (action.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  const db = opened.connection
  return db.transaction(() => {
    const row = gapRow(db, action.gapId, actor)
    if (row.version !== action.expectedVersion) throw new Error('STALE_PREVIEW')
    const live = liveCandidate(opened, actor, row, { bytes: 0 }),
      stamp = policy(opened),
      token = uuidv7(),
      now = Date.now(),
      expiresAt = now + 600000,
      frozen = frozenStatusSchema.parse({
        schemaVersion: 'knowledge-gap-status-preview-v1',
        actor,
        vaultId: opened.vaultId,
        action,
        policy: stamp,
        bindingIds: live.bindings.map((b) => b.id).sort(),
        fromStatus: row.review_status,
        previewToken: token,
        expiresAt
      }),
      bytes = Buffer.from(JSON.stringify(frozen)),
      permissionHash = payloadHash(JSON.stringify(stamp)),
      configurationHash = payloadHash(JSON.stringify([row.id, row.version, action.status])),
      stored = putDerivedPayload(db, statusPreviewScope(token), bytes, now)
    db.prepare(
      "INSERT INTO change_previews(id,payload_scope_key,action,base_manifest_id,content_hash,permission_hash,config_hash,impact_payload_id,expires_at,availability,created_at) VALUES(?,?,'gap_status',?,?,?,?,?,?,'available',?)"
    ).run(
      token,
      payloadScopeKey(statusPreviewScope(token)),
      live.parents[0].record.payload.retention.manifestId,
      payloadHash(bytes),
      permissionHash,
      configurationHash,
      stored,
      expiresAt,
      now
    )
    db.prepare("INSERT INTO governance_actions(record_type,id,preview_id,gap_id,actor,created_at) VALUES('gap_preview',?,?,?,?,?)").run(
      token,
      token,
      row.id,
      actor,
      now
    )
    return {
      previewToken: token,
      expiresAt,
      vaultId: opened.vaultId,
      scopeHash: live.parents[0].record.payload.scopeHash,
      baseManifestId: live.parents[0].record.payload.retention.manifestId,
      permissionHash,
      configurationHash,
      action,
      impact: {
        sourceRefs: [],
        semanticUnitIds: [],
        projectionIds: [],
        indexIds: [],
        evidenceBundleIds: [],
        caseIds: [],
        citationCount: unknown('GAP_STATUS_DOES_NOT_MEASURE_CITATIONS'),
        unencodedSpans: [],
        overrideConflicts: []
      }
    }
  })()
}
type ConfirmationRow = { sequence: number; preview_id: string; gap_id: string; actor: string; safe_audit_id: string }
export function confirmGapGovernanceIn(opened: OpenedRepresentationVault, actor: string, raw: unknown): GovernanceResult {
  const input = healthInputs.confirmGovernance.parse(raw)
  current(opened, actor)
  const db = opened.connection
  const result = db.transaction(() => {
    const prior = db
      .prepare(
        'SELECT sequence,preview_id,gap_id,actor,safe_audit_id FROM knowledge_gap_status_confirmations WHERE actor=? AND idempotency_key=?'
      )
      .get(actor, input.idempotencyKey) as ConfirmationRow | undefined
    if (prior) {
      if (prior.preview_id !== input.previewToken) throw new Error('INVALID_INPUT')
      liveCandidate(opened, actor, gapRow(db, prior.gap_id, actor), { bytes: 0 })
      return { auditId: prior.safe_audit_id, changedIds: [prior.gap_id], sequence: prior.sequence }
    }
    const row = db
      .prepare(
        "SELECT p.* ,b.gap_id,b.actor FROM change_previews p JOIN knowledge_gap_status_preview_bindings b ON b.id=p.id WHERE p.id=? AND p.action='gap_status'"
      )
      .get(input.previewToken) as
      | {
          id: string
          gap_id: string
          actor: string
          payload_scope_key: string
          impact_payload_id: string | null
          content_hash: string
          permission_hash: string
          config_hash: string
          expires_at: number
          consumed_at: number | null
          availability: string
        }
      | undefined
    if (!row) throw new Error('STALE_PREVIEW')
    if (row.actor !== actor) throw new Error('RESTRICTED')
    const now = Date.now()
    if (
      row.expires_at <= now ||
      row.consumed_at !== null ||
      row.availability !== 'available' ||
      !row.impact_payload_id ||
      row.payload_scope_key !== payloadScopeKey(statusPreviewScope(row.id))
    )
      throw new Error('STALE_PREVIEW')
    const size = db.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=?').get(row.impact_payload_id) as
      { n: number } | undefined
    if (!size || size.n > 65536) throw new Error('STALE_PREVIEW')
    const bytes = readDerivedPayload(db, row.impact_payload_id, statusPreviewScope(row.id))
    if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('STALE_PREVIEW')
    const frozen = frozenStatusSchema.parse(JSON.parse(bytes.toString())),
      stamp = policy(opened)
    if (
      frozen.actor !== actor ||
      frozen.vaultId !== opened.vaultId ||
      frozen.previewToken !== row.id ||
      frozen.action.gapId !== row.gap_id ||
      frozen.expiresAt !== row.expires_at ||
      JSON.stringify(frozen.policy) !== JSON.stringify(stamp) ||
      row.permission_hash !== payloadHash(JSON.stringify(stamp))
    )
      throw new Error('STALE_PREVIEW')
    const candidate = gapRow(db, row.gap_id, actor),
      live = liveCandidate(opened, actor, candidate, { bytes: 0 })
    if (
      candidate.version !== frozen.action.expectedVersion ||
      candidate.review_status !== frozen.fromStatus ||
      JSON.stringify(live.bindings.map((b) => b.id).sort()) !== JSON.stringify(frozen.bindingIds) ||
      row.config_hash !== payloadHash(JSON.stringify([candidate.id, candidate.version, frozen.action.status]))
    )
      throw new Error('STALE_PREVIEW')
    consumeChangePreview(db, 'gap_status', row.id, now)
    const auditId = uuidv7()
    db.prepare(
      "INSERT INTO safe_audit_payloads(id,schema_version,action,result,count,safe_ref,created_at) VALUES(?,'safe-audit-v1','gap_status','confirmed',1,?,?)"
    ).run(auditId, JSON.stringify(['knowledge_gap_candidate', candidate.id]), now)
    const receipt = storeChangeConfirmation(db, {
      recordType: 'gap_confirmation',
      id: uuidv7(),
      previewId: row.id,
      gapId: candidate.id,
      actor,
      idempotencyKey: input.idempotencyKey,
      fromVersion: candidate.version,
      toVersion: candidate.version + 1,
      fromStatus: candidate.review_status,
      toStatus: frozen.action.status,
      safeAuditId: auditId,
      createdAt: now
    })
    const changed = db
      .prepare(
        "UPDATE knowledge_gap_candidates SET review_status=?,version=version+1 WHERE id=? AND actor=? AND version=? AND availability='available'"
      )
      .run(frozen.action.status, candidate.id, actor, candidate.version)
    if (changed.changes !== 1) throw new Error('STALE_PREVIEW')
    return { auditId, changedIds: [candidate.id], sequence: Number(receipt.lastInsertRowid) }
  })()
  try {
    notifyHealthCommit('governance', opened.vaultId, result.changedIds)
  } catch {
    /* The confirmation is already committed. */
  }
  return result
}
function operation<T>(
  raw: unknown,
  schema: z.ZodType,
  run: (opened: OpenedRepresentationVault, actor: string, raw: unknown) => T
): Promise<HealthResult<T>> {
  if (!schema.safeParse(raw).success)
    return Promise.resolve({ ok: false, error: { code: 'INVALID_INPUT', message: 'INVALID_INPUT', retryable: false } })
  try {
    const opened = healthContext(),
      actor = userId(),
      data = run(opened, actor, raw)
    current(opened, actor)
    return Promise.resolve({ ok: true, data })
  } catch (error) {
    const safe = new Set([
        'INVALID_INPUT',
        'WRONG_VAULT',
        'RESTRICTED',
        'NOT_FOUND',
        'RESOURCE_LIMIT',
        'STALE_PREVIEW',
        'STALE_INPUT',
        'NO_PAYLOAD',
        'PERMISSION_CHANGED'
      ]),
      code: HealthErrorCode = error instanceof Error && safe.has(error.message) ? (error.message as HealthErrorCode) : 'INTERNAL'
    return Promise.resolve({ ok: false, error: { code, message: code, retryable: false } })
  }
}
export const collectKnowledgeGaps = (raw: unknown) => operation(raw, CollectKnowledgeGapsInputSchema, collectKnowledgeGapsIn)
export const readKnowledgeGaps = (raw: unknown) =>
  healthOperation('readKnowledgeGaps', raw as HealthInput<'readKnowledgeGaps'>, async (raw) => {
    const input = ReadKnowledgeGapsInputSchema.parse(raw)
    if (input.vaultId !== activeHealthRegistryId()) {
      const actor = readCurrentUserId()
      if (!actor) throw new Error('PERMISSION_CHANGED')
      return registeredDomain('readKnowledgeGaps', input, actor)
    }
    const opened = healthContext(),
      actor = userId()
    if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
    const data = readKnowledgeGapsIn(opened, actor, input)
    current(opened, actor)
    return data
  })
export const previewGapGovernance = (raw: unknown) => operation(raw, gapActionSchema, previewGapGovernanceIn)
export const confirmGapGovernance = (raw: unknown) => operation(raw, healthInputs.confirmGovernance, confirmGapGovernanceIn)
