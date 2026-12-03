import { createHash, createHmac } from 'node:crypto'
import { z } from 'zod'
import { DomainIdSchema, SafeAuditEventSchema, type SafeAuditEvent } from '@shared/ragCore'
import type { AuditEntry, ToolLevel } from '@shared/agent'
import type { agentAudit } from '../../db/schema'

export type StoredAudit = typeof agentAudit.$inferSelect
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

// Only code-owned action keys can be readable audit labels. New/custom tools
// still have a stable opaque identity; syntax alone cannot certify a name as
// free of source text or credentials. No plugin/server display name is copied.
const actions = new Set([
  'knowledge_search',
  'source_read',
  'source_outline',
  'source_digest',
  'note_read',
  'note_find',
  'note_image_view',
  'note_create',
  'note_add_rows',
  'note_set_cues',
  'note_set_summary',
  'note_replace_block',
  'note_update_mindmap',
  'note_add_table',
  'note_add_chart',
  'note_add_diagram',
  'note_add_graph',
  'note_add_timeline',
  'note_add_code_steps',
  'note_delete_block',
  'note_add_mindmap',
  'note_add_interactive',
  'memory_remember',
  'memory_search',
  'skills_load',
  'skills_read_file',
  'today_overview',
  'browser_read_page',
  'browser_find',
  'browser_links',
  'browser_open',
  'browser_tabs',
  'web_search',
  'read_url',
  'academic_search',
  'read_paper',
  'plan_list',
  'plan_event_create',
  'actions_list',
  'goals_list',
  'mistakes_list',
  'action_create',
  'action_complete',
  'goal_create',
  'inbox_add',
  'task_create',
  'mail_list',
  'mail_read',
  'mcp_find_tools',
  'mcp_call',
  'ask_user',
  'search_knowledge',
  'read_note',
  'read_source',
  'list_notes',
  'list_sources',
  'get_due_reviews',
  'get_mastery',
  'add_inbox',
  'add_source',
  'create_note',
  'propose_note_edit',
  'resource:note',
  'resource:source',
  'task_output_inbox',
  'task_output_briefing',
  'task_output_note',
  'task_output_action',
  'importer.undo',
  'importer.run',
  'importer.cues',
  'discover.podcast',
  'discover.feedSave',
  'discover.feed',
  'discover.path',
  'discover.pick',
  'discover.save',
  'discover.skip',
  'discover.dislike',
  'discover.like',
  'discover.daily',
  'discover.deduplicate',
  'discover.similarity',
  'plan.ics.refresh',
  'plan.scheduleApply',
  'plan.autoComplete',
  'advisor.memo',
  'works.generate',
  'plugins.install',
  'plugins.uninstall',
  'plugins.enable',
  'plugins.disable',
  'plugins.update',
  'plugins.marketAdd',
  'plugins.marketRemove',
  'plugins.marketRefresh'
])
const opaqueAction = /^tool:[a-f0-9]{64}$/
export function auditAction(value: string, identityKey?: string): string {
  if (actions.has(value)) return value
  return identityKey
    ? 'tool:' +
        createHmac('sha256', identityKey)
          .update('tool\0' + value)
          .digest('hex')
    : 'external_tool'
}
export function auditCaller(value: string, identityKey?: string): string {
  if (['assistant', 'job', 'app', 'user', 'calendar', 'external'].includes(value)) return value
  const prefix = value.startsWith('mcp:') ? 'mcp' : value.startsWith('task:') ? 'task' : 'external'
  return identityKey
    ? prefix +
        ':opaque:' +
        createHmac('sha256', identityKey)
          .update('caller\0' + value)
          .digest('hex')
    : prefix + ':legacy'
}
export function auditCallerFilter(value: string, identityKey?: string): string {
  return /^(mcp|task|external):(?:opaque:[a-f0-9]{64}|legacy)$/.test(value) ? value : auditCaller(value, identityKey)
}
function encodedCaller(value: string): boolean {
  return (
    ['assistant', 'job', 'app', 'user', 'calendar', 'external'].includes(value) || /^(mcp|task|external):opaque:[a-f0-9]{64}$/.test(value)
  )
}

export const AUDIT_ERROR_CODES = new Set([
  'AUDIT_WRITE_FAILED',
  'TOOL_EXECUTION_FAILED',
  'INVALID_TOOL_INPUT',
  'POLICY_DENIED',
  'APPROVAL_DENIED',
  'APPROVAL_EXPIRED',
  'INVALID_READ_RANGE',
  'STALE_READ_CURSOR',
  'EVIDENCE_RANGE_MISMATCH',
  'EVIDENCE_REQUEST_MISMATCH',
  'EVIDENCE_VERSION_MISMATCH',
  'ANNOTATION_VIEW_UNAVAILABLE',
  'MCP_CLIENT_UNAVAILABLE',
  'MCP_READ_UNAVAILABLE',
  'MCP_TOOL_FAILED',
  'OPERATION_FAILED',
  'OPERATION_DENIED'
])
const availability = z.strictObject({
  unavailable: z
    .array(
      z.strictObject({
        availability: z.enum(['not_ready', 'partial', 'failed', 'unavailable']),
        reasonCodes: z
          .array(
            z.enum([
              'RETRIEVAL_NOT_READY',
              'SELECTED_MEMBERS_UNAVAILABLE',
              'SELECTED_VECTOR_MEMBERS_UNAVAILABLE',
              'SELECTED_BODY_UNAVAILABLE',
              'SELECTED_BODY_PARTIAL',
              'SELECTED_BODY_READ_FAILED',
              'SELECTED_VIEW_READ_FAILED',
              'VECTOR_UNAVAILABLE',
              'PROFILE_UNAVAILABLE',
              'EMBEDDING_UNAVAILABLE',
              'SCOPE_UNAVAILABLE'
            ])
          )
          .max(32)
      })
    )
    .max(1000)
})
const calendarStage = z.strictObject({ stage: z.enum(['request', 'fetch', 'response', 'parse', 'provenance', 'publish', 'commit']) })

/** Exact codes and explicitly closed diagnostics only. An arbitrary JSON object
 * or uppercase prefix remains untrusted text, including on otherwise public reads. */
export function auditDetail(action: string, value: string | null | undefined): string | null {
  if (!value) return null
  if (AUDIT_ERROR_CODES.has(value)) return value
  try {
    const schema = action === 'discover.similarity' ? availability : action === 'plan.ics.refresh' ? calendarStage : null
    if (!schema) return null
    const result = schema.safeParse(JSON.parse(value))
    return result.success ? JSON.stringify(result.data) : null
  } catch {
    return null
  }
}

export interface AuditWrite {
  caller: string
  tool: string
  level: ToolLevel
  /** Compatibility input only: source-derived descriptions are never persisted. */
  summary: string
  status: 'ok' | 'error' | 'denied'
  detail?: string | null
  durationMs?: number
  conversationId?: string | null
}
const EnvelopeSchema = z.strictObject({
  version: z.literal('agent-safe-audit-v1'),
  rowHash: z.string().regex(/^[a-f0-9]{64}$/),
  event: SafeAuditEventSchema
})
const status = (value: AuditWrite['status']): SafeAuditEvent['status'] =>
  value === 'ok' ? 'complete' : value === 'denied' ? 'blocked' : 'failed'
const base = (row: Omit<StoredAudit, 'summary'>) => ({
  id: row.id,
  at: row.at,
  caller: row.caller,
  tool: row.tool,
  level: row.level,
  status: row.status,
  detail: row.detail,
  durationMs: row.durationMs,
  conversationId: row.conversationId
})

/** A single existing agent_audit row owns both operation metadata and its
 * versioned envelope. Its normal explicit clear/prune/backup lifecycle stays
 * atomic; no parallel immutable table can retain a second copy after clearing. */
export function storedAudit(id: string, input: AuditWrite, identityKey: string): StoredAudit {
  if (!['read', 'write', 'external'].includes(input.level) || !['ok', 'error', 'denied'].includes(input.status))
    throw new Error('INVALID_AUDIT_EVENT')
  const durationMs =
      input.durationMs !== undefined && Number.isFinite(input.durationMs) && input.durationMs >= 0 ? Math.round(input.durationMs) : null,
    tool = auditAction(input.tool, identityKey),
    detail = auditDetail(tool, input.detail),
    row = base({
      id,
      at: Date.now(),
      caller: auditCaller(input.caller, identityKey),
      tool,
      level: input.level,
      status: input.status,
      detail,
      durationMs: durationMs ?? 0,
      conversationId: DomainIdSchema.safeParse(input.conversationId).success ? input.conversationId! : null
    }),
    event = SafeAuditEventSchema.parse({
      schemaVersion: 1,
      action: tool,
      safeRefs: [id],
      status: status(input.status),
      // One recorded operation. This is not a count of retrieved/returned data.
      count: 1,
      durationMs,
      errorCode:
        input.status === 'ok'
          ? null
          : detail && AUDIT_ERROR_CODES.has(detail)
            ? detail
            : input.status === 'denied'
              ? 'OPERATION_DENIED'
              : 'OPERATION_FAILED',
      dependencyRefs: []
    })
  return {
    ...row,
    summary: JSON.stringify(EnvelopeSchema.parse({ version: 'agent-safe-audit-v1', rowHash: hash(JSON.stringify(row)), event }))
  }
}

function readEvent(row: StoredAudit): SafeAuditEvent | null {
  try {
    const envelope = EnvelopeSchema.parse(JSON.parse(row.summary)),
      event = envelope.event
    if (
      envelope.rowHash !== hash(JSON.stringify(base(row))) ||
      !encodedCaller(row.caller) ||
      (!actions.has(row.tool) && !opaqueAction.test(row.tool)) ||
      auditDetail(row.tool, row.detail) !== row.detail ||
      event.action !== row.tool ||
      event.status !== status(row.status) ||
      event.count !== 1 ||
      JSON.stringify(event.safeRefs) !== JSON.stringify([row.id]) ||
      event.dependencyRefs.length !== 0 ||
      event.durationMs !== (event.durationMs === null ? null : row.durationMs) ||
      event.errorCode !==
        (row.status === 'ok'
          ? null
          : row.detail && AUDIT_ERROR_CODES.has(row.detail)
            ? row.detail
            : row.status === 'denied'
              ? 'OPERATION_DENIED'
              : 'OPERATION_FAILED')
    )
      return null
    return event
  } catch {
    return null
  }
}

/** No migration, body recovery or deletion. Even a copied/mismatched envelope
 * becomes a content-free legacy projection, with the original bytes retained. */
export function publicAudit(row: StoredAudit): AuditEntry {
  const event = readEvent(row),
    action = event?.action ?? (typeof row.tool === 'string' && actions.has(row.tool) ? row.tool : 'legacy_tool'),
    knownStatus = ['ok', 'error', 'denied'].includes(row.status) ? row.status : 'unknown'
  return {
    id: DomainIdSchema.safeParse(row.id).success ? row.id : 'audit:' + hash(String(row.id)),
    at: Number.isSafeInteger(row.at) && row.at >= 0 ? row.at : null,
    caller: event ? row.caller : auditCaller(typeof row.caller === 'string' ? row.caller : 'external'),
    tool: action,
    level: ['read', 'write', 'external'].includes(row.level) ? row.level : 'external',
    summary: opaqueAction.test(action)
      ? 'Tool operation · ' + action.slice(5, 17)
      : action === 'legacy_tool'
        ? 'Legacy tool operation'
        : action,
    status: knownStatus,
    detail: event ? row.detail : null,
    durationMs: event?.durationMs ?? null,
    conversationId: DomainIdSchema.safeParse(row.conversationId).success ? row.conversationId : null,
    payloadState: event ? 'safe' : 'legacy',
    safeEvent: event
  }
}
