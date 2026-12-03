import { getSqlite } from '../db'
import { canReadSource } from './attachmentsAccess'
import { canUseNote } from './notePrivacy'
import { chatStorage } from './ai/chatStorage'
import { digestWaiting } from './recognize'
import { payloadHash } from '../db/derivedPayloads'

/** A receipt of the real queued operation, not a serialized confirmation grant. */
export interface DigestHandoff {
  readonly jobId: string
  readonly noteId: string
  readonly sourceId: string
  readonly conversationId: string | null
  assertCurrent(): void
  message(zh: boolean): string
}
const owned = new WeakSet<DigestHandoff>()
export function assertDigestHandoff(receipt: DigestHandoff): void {
  if (!owned.has(receipt)) throw new Error('UNOWNED_DIGEST_HANDOFF')
  receipt.assertCurrent()
}
/** Called by startDigest only after its actual enqueue. Reads the saved job, not
 * caller flags or a model's tool result. The receipt never authorizes body reads. */
export function digestHandoff(jobId: string): DigestHandoff {
  const connection = getSqlite(),
    storage = chatStorage(connection)
  const row = connection.prepare("SELECT payload FROM jobs WHERE id=? AND kind='source.digest' AND status='queued'").get(jobId) as
    { payload: string } | undefined
  if (!row) throw new Error('DIGEST_HANDOFF_UNAVAILABLE')
  const payload = JSON.parse(row.payload) as {
    noteId: string
    sourceId: string
    conversationId?: string
    fromPage?: number
    toPage?: number
    noWait?: boolean
    dispatch: { stage: 'prepare' | 'selected' }
  }
  const stamp = payloadHash(row.payload)
  const current = () => {
    if (getSqlite() !== connection || !connection.open) throw new Error('DIGEST_HANDOFF_VAULT_CHANGED')
    storage.assertLive()
    if (payload.conversationId) storage.requireConversation(payload.conversationId)
    const job = connection.prepare("SELECT payload,status FROM jobs WHERE id=? AND kind='source.digest'").get(jobId) as
      { payload: string; status: string } | undefined
    if (!job || !['queued', 'running', 'done'].includes(job.status) || payloadHash(job.payload) !== stamp)
      throw new Error('DIGEST_HANDOFF_ENDED')
    if (
      !canReadSource(payload.sourceId, payload.conversationId ?? null, connection) ||
      !canUseNote(payload.noteId, payload.conversationId ?? null, connection)
    )
      throw new Error('DIGEST_HANDOFF_REVOKED')
    return job
  }
  const receipt: DigestHandoff = Object.freeze({
    jobId,
    noteId: payload.noteId,
    sourceId: payload.sourceId,
    conversationId: payload.conversationId ?? null,
    assertCurrent: () => {
      current()
    },
    message: (zh: boolean) => {
      const job = current()
      const waiting = job.status === 'queued' && payload.dispatch.stage === 'prepare' ? digestWaiting(payload) : null
      const status =
        job.status === 'done'
          ? zh
            ? '后台整理已完成'
            : 'The background digest is complete'
          : waiting
            ? waiting.reason === 'parsing'
              ? zh
                ? '等待资料解析完成'
                : 'Waiting for the source to finish parsing'
              : zh
                ? '等待识别完成'
                : 'Waiting for recognition'
            : zh
              ? '已安排后台整理'
              : 'The background digest is scheduled'
      return zh
        ? `${status}。笔记 ID：${payload.noteId}；任务 ID：${jobId}。结果将作为提案放进笔记，由你确认。`
        : `${status}. Note ID: ${payload.noteId}; job ID: ${jobId}. The result arrives as a proposal for you to confirm.`
    }
  })
  owned.add(receipt)
  current()
  return receipt
}
