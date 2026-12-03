import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { people } from '../db/schema'
import { getProfileDb, profileDb } from '../db/profile'
import { payloadHash } from '../db/derivedPayloads'
import { newId } from '../lib/ids'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from './ai/requestReader'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from './ai/evidenceDependencies'

const RecordSchema = z.strictObject({
  version: z.literal('person-note-evidence-v1'),
  personId: z.string().min(1),
  noteHash: z.string().regex(/^[a-f0-9]{64}$/),
  graph: EvidenceDependencyGraphSchema,
  graphHash: z.string().regex(/^[a-f0-9]{64}$/)
})
const key = (id: string) => 'person-note-evidence:' + id
function stored(id: string, note: string) {
  try {
    const row = profileDb().prepare('SELECT value FROM meta WHERE key=?').get(key(id)) as { value: string } | undefined,
      value = RecordSchema.parse(JSON.parse(row?.value ?? '{}'))
    return value.personId === id && value.noteHash === payloadHash(note) && value.graphHash === payloadHash(JSON.stringify(value.graph))
      ? value
      : null
  } catch {
    return null
  }
}

/** A manual edit retains old AI ancestry. Unbound old text cannot acquire a
 * fresh user classification merely by being edited in the person page. */
export function sealPersonNoteEvidence(id: string, note: string, previous: string | undefined, input?: EvidenceDependencyGraph): void {
  const connection = profileDb()
  if (!connection.inTransaction) throw new Error('PERSON_NOTE_TRANSACTION_REQUIRED')
  const row = getProfileDb().select().from(people).where(eq(people.id, id)).get()
  if (!row || row.note !== note) throw new Error('PERSON_NOTE_OUTPUT_UNAVAILABLE')
  const artifactRef = newId(),
    prior = previous !== undefined ? stored(id, previous) : null,
    // An empty old note contributed no text. Newly authored notes, like newly
    // authored actions, are user input rather than verified source quotations.
    parents = [...(prior ? [prior.graph] : previous?.trim() ? [null] : []), ...(input ? [input] : [])],
    graph = mergeEvidenceDependencies(artifactRef, parents),
    value = RecordSchema.parse({
      version: 'person-note-evidence-v1',
      personId: id,
      noteHash: payloadHash(note),
      graph,
      graphHash: payloadHash(JSON.stringify(graph))
    })
  connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key(id), JSON.stringify(value))
}

export function capturePersonNoteEvidence(id: string) {
  const personal = profileDb(),
    opened = currentRepresentationVault(),
    row = getProfileDb().select().from(people).where(eq(people.id, id)).get()
  if (!row || row.deletedAt !== null) return null
  const saved = stored(id, row.note)
  if (!saved || !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', opened.connection))
    return null
  const snapshotHash = payloadHash(JSON.stringify([id, row.note, saved])),
    graph = saved.graph
  return {
    note: row.note,
    graph,
    snapshotHash,
    assertCurrent(): void {
      if (profileDb() !== personal || currentRepresentationVault().connection !== opened.connection)
        throw new Error('PERSON_NOTE_INPUT_CHANGED')
      const current = capturePersonNoteEvidence(id)
      if (!current || current.snapshotHash !== snapshotHash) throw new Error('PERSON_NOTE_INPUT_CHANGED')
    }
  }
}
