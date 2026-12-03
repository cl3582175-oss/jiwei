import { z } from 'zod'
import { getSqlite } from '../db'
import { payloadHash } from '../db/derivedPayloads'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from './ai/requestReader'
import { recordConcept } from './learner'
import { enqueue, registerJobKind } from './jobs'
import { emit } from '../events'
import { mistakeText } from './mistakesMessages'
import { captureRootMetadataDependencies, mergeEvidenceDependencies } from './ai/evidenceDependencies'
import { newId } from '../lib/ids'

const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  key = (id: string) => 'mistake-personal:' + id,
  IntentSchema = z.strictObject({
    version: z.literal('mistake-personal-v1'),
    vaultId: z.string().min(1),
    mistakeId: z.string().min(1),
    proposalId: z.string().min(1),
    proposalHash: z.string().regex(/^[a-f0-9]{64}$/),
    concepts: z.array(z.string().max(40)),
    note: z.string().max(200),
    graph: EvidenceDependencyGraphSchema,
    inputHash: z.string().regex(/^[a-f0-9]{64}$/),
    state: z.enum(['pending', 'done', 'void'])
  }),
  inputHash = (value: Omit<z.infer<typeof IntentSchema>, 'version' | 'inputHash' | 'state'>) =>
    hash([value.vaultId, value.mistakeId, value.proposalId, value.proposalHash, value.concepts, value.note, value.graph])
function proposal(id: string) {
  return getSqlite().prepare('SELECT id,note_id,ops,status,op_status FROM proposals WHERE id=?').get(id) as
    { id: string; note_id: string; ops: string; status: string; op_status: string } | undefined
}
/** The learning signal is an intent in the same main-store confirmation, and
 * is written to the personal store only after that commit. */
export function queueMistakePersonalWrites(
  id: string,
  proposalId: string,
  graph: EvidenceDependencyGraph,
  afterCommit: (effect: () => void) => void
): void {
  const opened = currentRepresentationVault(),
    row = opened.connection
      .prepare('SELECT note_id,row_id,question,cause_reason,concepts FROM mistakes WHERE id=? AND deleted_at IS NULL')
      .get(id) as { note_id: string; row_id: string; question: string; cause_reason: string; concepts: string } | undefined,
    confirmed = proposal(proposalId)
  if (
    !opened.connection.inTransaction ||
    !row?.row_id ||
    !confirmed ||
    confirmed.note_id !== row.note_id ||
    JSON.parse(confirmed.ops).skill !== 'mistake-landing:' + id ||
    confirmed.status !== 'resolved' ||
    !JSON.parse(confirmed.op_status).every((state: string) => state === 'accepted')
  )
    throw new Error('MISTAKE_PERSONAL_TRANSACTION_REQUIRED')
  const value = {
      vaultId: opened.vaultId,
      mistakeId: id,
      proposalId,
      proposalHash: hash(confirmed),
      concepts: JSON.parse(row.concepts),
      note: (row.cause_reason || row.question).slice(0, 200),
      graph: mergeEvidenceDependencies(newId(), [
        graph,
        captureRootMetadataDependencies(
          opened,
          newId(),
          { vaultId: opened.vaultId, entityType: 'note', entityId: row.note_id },
          { view: 'mistake_confirmation', mistakeId: id, proposalId, rowId: row.row_id }
        )
      ])
    },
    saved = IntentSchema.parse({ ...value, version: 'mistake-personal-v1', inputHash: inputHash(value), state: 'pending' })
  opened.connection.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key(proposalId), JSON.stringify(saved))
  enqueue('mistake.personal', { proposalId }, { dedupeKey: key(proposalId), afterCommit })
}
export function settleMistakePersonalWrites(proposalId: string): void {
  const opened = currentRepresentationVault(),
    connection = opened.connection,
    raw = connection.prepare('SELECT value FROM meta WHERE key=?').get(key(proposalId)) as { value: string } | undefined
  if (!raw) return // Legacy confirmations never gain a newly invented signal.
  const saved = IntentSchema.parse(JSON.parse(raw.value)),
    confirmed = proposal(proposalId)
  if (
    connection.inTransaction ||
    !confirmed ||
    saved.vaultId !== opened.vaultId ||
    saved.proposalId !== proposalId ||
    JSON.parse(confirmed.ops).skill !== 'mistake-landing:' + saved.mistakeId ||
    saved.proposalHash !== hash(confirmed) ||
    saved.inputHash !== inputHash(saved)
  )
    throw new Error('MISTAKE_PERSONAL_INPUT_CHANGED')
  if (saved.state !== 'pending') return
  const owner = connection.prepare('SELECT deleted_at FROM mistakes WHERE id=?').get(saved.mistakeId) as
    { deleted_at: number | null } | undefined
  if (!owner || owner.deleted_at !== null) {
    connection.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify({ ...saved, state: 'void' }), key(proposalId))
    return
  }
  for (const name of saved.concepts)
    recordConcept(
      name,
      'confused',
      {
        conversationId: 'mistake:' + saved.mistakeId,
        vaultId: saved.vaultId,
        evidenceDependencies: saved.graph,
        note: saved.note
      },
      { silent: true }
    )
  connection.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify({ ...saved, state: 'done' }), key(proposalId))
  emit('memory:changed', {})
}
export function registerMistakePersonalJob(): void {
  registerJobKind<{ proposalId: string }>('mistake.personal', {
    lane: 'user',
    title: () => mistakeText('learningUpdate'),
    run: async ({ proposalId }) => settleMistakePersonalWrites(proposalId)
  })
}
