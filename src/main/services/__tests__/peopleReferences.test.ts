import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const env = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ app: { getPath: () => env.directory, getAppPath: () => process.cwd(), isPackaged: false } }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { closeProfileDb, profileDb, onProfileDatabaseClosing } from '../../db/profile'
import {
  capturePersonReference,
  personReferenceChoice,
  listPersonReferenceChoices,
  readPersonReferenceAvailability
} from '../peopleReferences'
beforeEach(() => {
  closeProfileDb()
  env.directory = mkdtempSync(join(tmpdir(), 'jiwei-person-reference-'))
  profileDb()
    .prepare("INSERT INTO people(id,name,note,created_at,updated_at) VALUES('person','Private display name','Private profile note',1,1)")
    .run()
})
afterEach(() => {
  vi.restoreAllMocks()
  closeProfileDb()
  rmSync(env.directory, { recursive: true, force: true })
})
it('uses actual personal migrations and selects only person-reference metadata, with a stable namespace after restart', () => {
  const db = profileDb(),
    queries: string[] = [],
    prepare = db.prepare.bind(db)
  vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
    queries.push(sql)
    return prepare(sql)
  }) as typeof db.prepare)
  const choice = personReferenceChoice('person')!,
    lease = capturePersonReference(choice.personRef)
  expect(listPersonReferenceChoices()).toEqual([choice])
  expect(JSON.stringify(choice.personRef)).not.toMatch(/Private|note|voiceprint|centroid/)
  expect(queries.some((sql) => /voiceprints|centroid|\bnote\b|SELECT \*/i.test(sql))).toBe(false)
  lease.assertCurrent()
  vi.restoreAllMocks()
  closeProfileDb()
  expect(() => lease.assertCurrent()).toThrow('PERSON_REFERENCE_PROFILE_CHANGED')
  expect(personReferenceChoice('person')!.personRef).toEqual(choice.personRef)
})
it('denies deletion, merge and recreation of the same person ID instead of reviving a stale opaque reference', () => {
  const ref = personReferenceChoice('person')!.personRef
  for (const change of ['deleted_at=2', "deleted_at=NULL,merged_into='other'", 'deleted_at=NULL,merged_into=NULL,created_at=3']) {
    profileDb()
      .prepare('UPDATE people SET ' + change + " WHERE id='person'")
      .run()
    expect(() => capturePersonReference(ref)).toThrow('PERSON_REFERENCE_UNAVAILABLE')
  }
})
it('binds actual profile connection and namespace, even when another profile repeats the same person ID and creation time', () => {
  const first = personReferenceChoice('person')!.personRef,
    old = env.directory,
    close = vi.fn(),
    stop = onProfileDatabaseClosing(close)
  closeProfileDb()
  expect(close).toHaveBeenCalledOnce()
  stop()
  const second = mkdtempSync(join(tmpdir(), 'jiwei-other-person-profile-'))
  env.directory = second
  try {
    profileDb().prepare("INSERT INTO people(id,name,created_at,updated_at) VALUES('person','Different profile person',1,1)").run()
    expect(() => capturePersonReference(first)).toThrow('PERSON_REFERENCE_PROFILE_CHANGED')
    expect(personReferenceChoice('person')!.personRef.profileRef).not.toBe(first.profileRef)
  } finally {
    closeProfileDb()
    rmSync(second, { recursive: true, force: true })
    env.directory = old
  }
})
it('checks current readability without names or initialization and never creates or reopens a closed profile', () => {
  const db = profileDb(),
    choice = personReferenceChoice('person')!,
    before = db.prepare('SELECT total_changes() n').get(),
    prepare = vi.spyOn(db, 'prepare')
  expect(readPersonReferenceAvailability(choice.personRef)).toEqual({ state: 'available' })
  expect(prepare.mock.calls.every(([sql]) => !/\bname\b|\bnote\b|voiceprint|centroid|INSERT|UPDATE/i.test(sql))).toBe(true)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  db.prepare("UPDATE people SET deleted_at=2 WHERE id='person'").run()
  expect(readPersonReferenceAvailability(choice.personRef)).toMatchObject({ state: 'unavailable' })
  vi.restoreAllMocks()
  closeProfileDb()
  rmSync(join(env.directory, 'profile'), { recursive: true, force: true })
  expect(readPersonReferenceAvailability(choice.personRef)).toEqual({
    state: 'unknown',
    reasonCode: 'PERSON_PROFILE_NOT_OPEN_OR_INITIALIZED'
  })
  expect(existsSync(join(env.directory, 'profile'))).toBe(false)
  const uninitialized = profileDb()
  expect(readPersonReferenceAvailability(choice.personRef).state).toBe('unknown')
  expect(uninitialized.prepare("SELECT value FROM meta WHERE key='person-reference.namespace-v1'").get()).toBeUndefined()
})
