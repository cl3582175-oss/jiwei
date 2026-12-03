import { createHash } from 'node:crypto'
import { PersonReferenceSchema, type PersonReference, type PersonReferenceReadability } from '@shared/personReference'
import { captureProfileReferenceNamespace, readExistingProfileReferenceNamespace, onProfileDatabaseClosing } from '../db/profile'
import { onMainEvent } from '../events'

type PersonMetadata = { id: string; name?: string; created_at: number; deleted_at: number | null; merged_into: string | null }
const creation = (namespace: string, row: PersonMetadata) =>
  createHash('sha256')
    .update(JSON.stringify([namespace, row.id, row.created_at]))
    .digest('hex')
const readable = (row: PersonMetadata | undefined): row is PersonMetadata => !!row && row.deleted_at === null && row.merged_into === null

/** The existing people owner uses the current personal database and excludes
 * deleted/merged identities. No note, voiceprint or centroid is selected. */
export function personReferenceChoice(personId: string) {
  const owner = captureProfileReferenceNamespace(),
    row = owner.connection.prepare('SELECT id,name,created_at,deleted_at,merged_into FROM people WHERE id=?').get(personId) as
      PersonMetadata | undefined
  if (!readable(row)) return null
  owner.assertCurrent()
  return {
    id: row.id,
    name: row.name!,
    personRef: PersonReferenceSchema.parse({ profileRef: owner.namespace, personId: row.id, creationRef: creation(owner.namespace, row) })
  }
}

export function listPersonReferenceChoices() {
  const owner = captureProfileReferenceNamespace(),
    rows = owner.connection
      .prepare(
        'SELECT id,name,created_at,deleted_at,merged_into FROM people WHERE deleted_at IS NULL AND merged_into IS NULL ORDER BY id LIMIT 10001'
      )
      .all() as PersonMetadata[]
  if (rows.length > 10000) throw new Error('PERSON_REFERENCE_RESOURCE_LIMIT')
  owner.assertCurrent()
  return rows.map((row) => ({
    id: row.id,
    name: row.name!,
    personRef: PersonReferenceSchema.parse({ profileRef: owner.namespace, personId: row.id, creationRef: creation(owner.namespace, row) })
  }))
}

/** A synchronous live lease. Returning to another profile, recreating a person
 * with the same ID, deletion or merge never validates this captured identity. */
export function capturePersonReference(input: PersonReference) {
  const ref = PersonReferenceSchema.parse(input),
    owner = captureProfileReferenceNamespace()
  const assertCurrent = () => {
    owner.assertCurrent()
    if (ref.profileRef !== owner.namespace) throw new Error('PERSON_REFERENCE_PROFILE_CHANGED')
    const row = owner.connection.prepare('SELECT id,created_at,deleted_at,merged_into FROM people WHERE id=?').get(ref.personId) as
      PersonMetadata | undefined
    if (!readable(row) || creation(owner.namespace, row) !== ref.creationRef) throw new Error('PERSON_REFERENCE_UNAVAILABLE')
  }
  assertCurrent()
  return Object.freeze({ ref, assertCurrent })
}

/** Current readability only, without initialization, names, notes or biometrics. */
export function readPersonReferenceAvailability(input: PersonReference): PersonReferenceReadability {
  const ref = PersonReferenceSchema.parse(input),
    owner = readExistingProfileReferenceNamespace()
  if (!owner) return { state: 'unknown', reasonCode: 'PERSON_PROFILE_NOT_OPEN_OR_INITIALIZED' }
  if (ref.profileRef !== owner.namespace) return { state: 'unavailable', reasonCode: 'PERSON_REFERENCE_PROFILE_CHANGED' }
  const row = owner.connection.prepare('SELECT id,created_at,deleted_at,merged_into FROM people WHERE id=?').get(ref.personId) as
    PersonMetadata | undefined
  owner.assertCurrent()
  return readable(row) && creation(owner.namespace, row) === ref.creationRef
    ? { state: 'available' }
    : { state: 'unavailable', reasonCode: 'PERSON_REFERENCE_UNAVAILABLE' }
}

/** A content-free invalidation signal. It grants no reference access and never
 * purges a knowledge source or personal body. Reads still recheck the owner. */
export function observePersonReferenceChanges(invalidate: () => void): () => void {
  const stops = [onMainEvent('people:changed', invalidate), onProfileDatabaseClosing(invalidate)]
  return () => {
    for (const stop of stops) stop()
  }
}
