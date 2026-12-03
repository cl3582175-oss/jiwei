import type Database from 'better-sqlite3'
import { getSqlite } from '../../db'
import { writeHealthLocationState } from '../../db/representationMetadata'
import { registeredVaultId } from '../vaultIdentity'
import { healthInputs, HealthLocationPrefsSchema, type HealthInput } from '@shared/knowledgeHealthSchemas'
import {
  defaultHealthLocationPrefs,
  type HealthLocationPrefs,
  type HealthLocationResult,
  type HealthLocationNotice,
  type HealthResult
} from '@shared/knowledgeHealth'
import { healthLocationOwner, HEALTH_LOCATION_COMPONENT } from '../uiStateNamespace'
import { createKnowledgeAccess } from './access'
import { chatStorage } from '../ai/chatStorage'
import { hasPrivateAttachmentHistory } from '../attachmentsAccess'
import { ChatTraceReader } from './traceReadModel'

const MAX_BYTES = 16_384
function owner(connection: Database.Database, vaultId: string): void {
  if (getSqlite() !== connection || registeredVaultId(connection) !== vaultId) throw new Error('WRONG_VAULT')
}
function authorize(connection: Database.Database, vaultId: string, prefs: HealthLocationPrefs): HealthLocationResult {
  const restore = prefs.restore
  let notice: HealthLocationNotice | null = null
  if (restore.type === 'source') {
    if (restore.ref.vaultId !== vaultId) notice = 'wrong_vault'
    else {
      // No conversation parameter: no private/temporary grant can be resurrected.
      const visible = createKnowledgeAccess(connection, vaultId).visibleMetadata(restore.ref)
      if (!visible || visible.private) notice = 'target_unavailable'
    }
  } else if (restore.type === 'message') {
    const storage = chatStorage(connection)
    const message = storage.message(restore.messageId)
    const conversation = message && storage.conversation(message.conversationId)
    if (!message || !conversation) notice = 'target_missing'
    else if (conversation.incognito || hasPrivateAttachmentHistory(conversation.id, connection)) notice = 'target_restricted'
    else if (!connection.prepare('SELECT 1 FROM messages WHERE id=?').get(message.id)) notice = 'target_unavailable'
  } else if (restore.type === 'run') {
    const run = connection.prepare('SELECT availability FROM rag_runs WHERE id=?').get(restore.runId) as
      { availability: string } | undefined
    const replay = run ? new ChatTraceReader(connection, vaultId).detail({ vaultId, runId: restore.runId }) : null
    notice = !run
      ? 'target_missing'
      : replay?.state === 'available'
        ? null
        : replay?.state === 'restricted'
          ? 'target_restricted'
          : 'target_unavailable'
  } else if (restore.type === 'dataset') {
    if (!connection.prepare('SELECT 1 FROM eval_datasets WHERE id=? AND deleted_at IS NULL').get(restore.datasetId))
      notice = 'target_missing'
  }
  return { prefs: notice ? { ...prefs, restore: { type: 'list' } } : prefs, notice }
}
function failure(error: unknown): HealthResult<HealthLocationResult> {
  const code = error instanceof Error && error.message === 'WRONG_VAULT' ? 'WRONG_VAULT' : 'INTERNAL'
  // Do not propagate JSON errors, IDs, question/body data or raw database failures.
  return { ok: false, error: { code, message: code, retryable: code === 'INTERNAL' } }
}
export function getLocationPrefs(raw: HealthInput<'getLocationPrefs'>): HealthResult<HealthLocationResult> {
  const input = healthInputs.getLocationPrefs.safeParse(raw)
  if (!input.success) return { ok: false, error: { code: 'INVALID_INPUT', message: 'INVALID_INPUT', retryable: false } }
  try {
    const connection = getSqlite(),
      vaultId = input.data.vaultId
    owner(connection, vaultId)
    const row = connection
      .prepare('SELECT state FROM ui_states WHERE message_id=? AND component_id=?')
      .get(healthLocationOwner(vaultId), HEALTH_LOCATION_COMPONENT) as { state: string } | undefined
    if (!row)
      return {
        ok: true,
        data: authorize(connection, vaultId, {
          ...defaultHealthLocationPrefs(),
          ...(input.data.restore ? { restore: input.data.restore } : {})
        })
      }
    let prefs: HealthLocationPrefs
    try {
      if (Buffer.byteLength(row.state) > MAX_BYTES) throw new Error('LIMIT')
      prefs = HealthLocationPrefsSchema.parse(JSON.parse(row.state))
    } catch {
      const data = authorize(connection, vaultId, {
        ...defaultHealthLocationPrefs(),
        ...(input.data.restore ? { restore: input.data.restore } : {})
      })
      return { ok: true, data: { ...data, notice: data.notice ?? 'invalid_preferences' } }
    }
    return { ok: true, data: authorize(connection, vaultId, { ...prefs, ...(input.data.restore ? { restore: input.data.restore } : {}) }) }
  } catch (error) {
    return failure(error)
  }
}
export function saveLocationPrefs(raw: HealthInput<'saveLocationPrefs'>): HealthResult<HealthLocationResult> {
  const input = healthInputs.saveLocationPrefs.safeParse(raw)
  if (!input.success) return { ok: false, error: { code: 'INVALID_INPUT', message: 'INVALID_INPUT', retryable: false } }
  try {
    const connection = getSqlite(),
      { vaultId, prefs } = input.data
    owner(connection, vaultId)
    return connection.transaction(() => {
      const data = authorize(connection, vaultId, prefs),
        state = JSON.stringify(data.prefs)
      if (Buffer.byteLength(state) > MAX_BYTES)
        return { ok: false as const, error: { code: 'INVALID_INPUT' as const, message: 'INVALID_INPUT', retryable: false } }
      owner(connection, vaultId)
      writeHealthLocationState(connection, healthLocationOwner(vaultId), HEALTH_LOCATION_COMPONENT, state)
      return { ok: true as const, data }
    })()
  } catch (error) {
    return failure(error)
  }
}
