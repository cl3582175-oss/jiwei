import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb } from '../db'
import { derivationLandings, derivations } from '../db/schema'
import { payloadHash } from '../db/derivedPayloads'
import type { LensItem, LandingObject } from '@shared/lens'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from './ai/requestReader'
import { enqueue, registerJobKind } from './jobs'
import { listPeople, savePerson } from './people'
import { recordConcept } from './learner'
import { emit } from '../events'
import { getSettings } from './settings'

const sha = z.string().regex(/^[a-f0-9]{64}$/),
  hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  IntentSchema = z.strictObject({
    version: z.literal('lens-personal-v1'),
    phase: z.enum(['apply', 'undo']),
    landingId: z.string().min(1),
    vaultId: z.string().min(1),
    sourceId: z.string().min(1),
    derivationId: z.string().min(1),
    landingHash: sha,
    inputHash: sha,
    concepts: z.array(z.strictObject({ itemId: z.string().min(1), name: z.string().max(200) })),
    people: z.array(z.strictObject({ id: z.string().min(1), before: z.string(), after: z.string().max(2000) })),
    graph: EvidenceDependencyGraphSchema,
    state: z.enum(['pending', 'done', 'void'])
  })
type Phase = 'apply' | 'undo'
const key = (id: string, phase: Phase) => 'lens-personal:' + id + (phase === 'undo' ? ':undo' : ''),
  landingHash = (row: typeof derivationLandings.$inferSelect) => hash([row.id, row.derivationId, row.items]),
  inputHash = (
    value: Pick<z.infer<typeof IntentSchema>, 'phase' | 'concepts' | 'people' | 'graph' | 'landingHash' | 'derivationId' | 'sourceId'>
  ) => hash([value.phase, value.derivationId, value.sourceId, value.landingHash, value.concepts, value.people, value.graph])

/** Durable local write intent shares the confirmed main-store transaction.
 * Profile-store replay is idempotent and never precedes that commit. */
export function queueLensPersonalWrites(
  landingId: string,
  concepts: { itemId: string; name: string }[],
  people: { id: string; before: string; after: string }[],
  graph: EvidenceDependencyGraph,
  phase: Phase = 'apply'
): void {
  if (!concepts.length && !people.length) return
  const opened = currentRepresentationVault(),
    row = getDb().select().from(derivationLandings).where(eq(derivationLandings.id, landingId)).get(),
    owner = row ? getDb().select().from(derivations).where(eq(derivations.id, row.derivationId)).get() : null
  if (!opened.connection.inTransaction || !row || row.status !== (phase === 'apply' ? 'applied' : 'undone') || !owner)
    throw new Error('LENS_PERSONAL_TRANSACTION_REQUIRED')
  const items = JSON.parse(row.items) as LensItem[],
    objects = JSON.parse(row.objects) as LandingObject[]
  if (
    (phase === 'undo' && concepts.length > 0) ||
    concepts.some((entry) => !items.some((item) => item.id === entry.itemId && item.category === 'concept' && item.title === entry.name)) ||
    people.some(
      (entry) =>
        !objects.some(
          (object) =>
            object.kind === 'person' &&
            object.id === entry.id &&
            JSON.stringify(JSON.parse(object.snapshot)) ===
              JSON.stringify(
                phase === 'apply' ? { before: entry.before, after: entry.after } : { before: entry.after, after: entry.before }
              )
        )
    )
  )
    throw new Error('LENS_PERSONAL_INPUT_CHANGED')
  const value = {
      landingId,
      phase,
      vaultId: opened.vaultId,
      sourceId: owner.sourceId,
      derivationId: owner.id,
      landingHash: landingHash(row),
      concepts,
      people,
      graph
    },
    saved = IntentSchema.parse({ ...value, version: 'lens-personal-v1', inputHash: inputHash(value), state: 'pending' })
  opened.connection.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key(landingId, phase), JSON.stringify(saved))
  enqueue('lens.personal', { id: landingId, phase }, { dedupeKey: key(landingId, phase) })
}

export function settleLensPersonalWrites(id: string, phase: Phase = 'apply'): void {
  const opened = currentRepresentationVault(),
    connection = opened.connection,
    raw = connection.prepare('SELECT value FROM meta WHERE key=?').get(key(id, phase)) as { value: string } | undefined
  if (!raw) return // Legacy confirmations are not reclassified on a later retry.
  const saved = IntentSchema.parse(JSON.parse(raw.value)),
    row = getDb().select().from(derivationLandings).where(eq(derivationLandings.id, id)).get()
  if (
    !row ||
    saved.landingId !== id ||
    saved.phase !== phase ||
    saved.vaultId !== opened.vaultId ||
    saved.landingHash !== landingHash(row) ||
    saved.inputHash !== inputHash(saved)
  )
    throw new Error('LENS_PERSONAL_INPUT_CHANGED')
  if (saved.state !== 'pending') return
  if (row.deletedAt !== null || (phase === 'apply' && (row.status === 'undone' || row.status === 'undoing'))) {
    connection.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify({ ...saved, state: 'void' }), key(id, phase))
    return
  }
  if (row.status !== (phase === 'apply' ? 'applied' : 'undone')) throw new Error('LENS_PERSONAL_OWNER_UNAVAILABLE')
  for (const item of saved.people) {
    const person = listPeople().find((person) => person.id === item.id)
    if (!person || (person.note !== item.before && person.note !== item.after)) throw new Error('LENS_PERSON_NOTE_CONFLICT')
    if (person.note !== item.after) savePerson({ ...person, note: item.after }, person.id, saved.graph)
  }
  const objects = JSON.parse(row.objects) as LandingObject[]
  for (const item of saved.concepts) {
    const concept = recordConcept(
      item.name,
      'asked',
      {
        conversationId: `lens:${id}:${item.itemId}`,
        vaultId: saved.vaultId,
        evidenceDependencies: saved.graph,
        note: JSON.stringify({ derivationId: saved.derivationId, itemId: item.itemId, sourceId: saved.sourceId })
      },
      { silent: true }
    )
    if (concept && !objects.some((object) => object.kind === 'concept' && object.itemId === item.itemId))
      objects.push({ kind: 'concept', id: concept.id, itemId: item.itemId, snapshot: '' })
  }
  connection.transaction(() => {
    getDb()
      .update(derivationLandings)
      .set({ objects: JSON.stringify(objects) })
      .where(eq(derivationLandings.id, id))
      .run()
    connection.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify({ ...saved, state: 'done' }), key(id, phase))
  })()
  emit('memory:changed', {})
  emit('lenses:changed', { sourceId: saved.sourceId })
}

export function registerLensPersonalJob(): void {
  registerJobKind<{ id: string; phase?: Phase }>('lens.personal', {
    lane: 'user',
    executionOwner: true,
    title: () => (getSettings().language.startsWith('zh') ? '保存学习记录' : 'Save learning records'),
    run: async ({ id, phase }, ctx) => {
      if (!ctx.isCanceled()) settleLensPersonalWrites(id, phase)
    }
  })
}
