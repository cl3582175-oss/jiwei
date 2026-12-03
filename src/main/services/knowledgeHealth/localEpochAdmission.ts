import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { DomainIdSchema, Sha256Schema, EmbeddingProfileSchema, type EmbeddingProfile } from '@shared/ragCore'
import { withInstalledEmbeddingSession, type LocalEmbeddingSession } from '../ai/localEmbedding'
import { assertEmbeddingSpace, embeddingConfiguration, localEmbeddingProfile, type EmbeddingSpace } from '../ai/embeddingProfile'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { assertJobExecution, type JobExecutionLease } from '../jobs'
import { payloadHash } from '../../db/derivedPayloads'
import { getSettings } from '../settings'
import { assertRegisteredKnowledgeConnection } from './vault'
import { StaleInputError } from './sourceInput'

export interface LocalEpochAdmissionExpected {
  active: { manifestId: string; sequence: number; memberHash: string }
  profileId: string
  baselineEpochId: string
  latestEpochId: string
}
export interface InstalledLocalEpochTarget {
  profileId: string
  epochId: string
  profileHash: string
}
export interface LocalEpochOwner {
  signal?: AbortSignal
  assertCurrent(): void
}
export interface LocalEpochTargetOwner extends LocalEpochOwner {
  executionLease: JobExecutionLease
}
declare const admissionBrand: unique symbol
export interface LocalEpochAdmission {
  readonly [admissionBrand]: true
}
export interface InstalledLocalEpochAdmission {
  space: EmbeddingSpace
  profileHash: string
  previousEpochId: string
  mode: 'created' | 'reused'
}
const expectedSchema = z.strictObject({
  active: z.strictObject({
    manifestId: DomainIdSchema,
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    memberHash: Sha256Schema
  }),
  profileId: DomainIdSchema,
  baselineEpochId: DomainIdSchema,
  latestEpochId: DomainIdSchema
})
const targetSchema = z.strictObject({ profileId: DomainIdSchema, epochId: DomainIdSchema, profileHash: Sha256Schema })
interface EpochRow {
  id: string
  profile_id: string
  epoch: number
  state: string
  served_identity: string
  lease_expires_at: number | null
}
const admissions = new WeakMap<
  LocalEpochAdmission,
  {
    opened: OpenedRepresentationVault
    assertCurrent(): void
    value: InstalledLocalEpochAdmission
  }
>()
function stale(): never {
  throw new StaleInputError()
}
function thenable(value: unknown): value is PromiseLike<unknown> {
  return !!value && (typeof value === 'object' || typeof value === 'function') && typeof (value as PromiseLike<unknown>).then === 'function'
}
function liveOwner(opened: OpenedRepresentationVault, owner: LocalEpochOwner) {
  if (!owner || typeof owner.assertCurrent !== 'function') stale()
  const signal = owner.signal,
    check = owner.assertCurrent.bind(owner)
  const assertMain = () => {
    signal?.throwIfAborted()
    const checked: unknown = check()
    if (thenable(checked)) {
      void Promise.resolve(checked).catch(() => {})
      stale()
    }
    assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
    signal?.throwIfAborted()
  }
  assertMain()
  const ai = JSON.stringify(getSettings(opened.connection).ai)
  return () => {
    assertMain()
    const current = getSettings(opened.connection).ai
    if (current.embedding.mode !== 'local' || JSON.stringify(current) !== ai) stale()
    signal?.throwIfAborted()
  }
}
function profile(opened: OpenedRepresentationVault, id: string) {
  const row = opened.connection
    .prepare('SELECT profile,profile_hash,output_dimension,distance_metric FROM embedding_profiles WHERE id=?')
    .get(id) as { profile: string; profile_hash: string; output_dimension: number; distance_metric: string } | undefined
  if (!row || payloadHash(row.profile) !== row.profile_hash) stale()
  const parsed = freeze(EmbeddingProfileSchema.parse(JSON.parse(row.profile)))
  if (
    parsed.id !== id ||
    parsed.model.mode !== 'local' ||
    parsed.outputDimension !== row.output_dimension ||
    parsed.distanceMetric !== row.distance_metric ||
    JSON.stringify(parsed) !== row.profile
  )
    stale()
  return { profile: parsed, hash: row.profile_hash }
}
function epoch(opened: OpenedRepresentationVault, id: string): EpochRow {
  const row = opened.connection
    .prepare('SELECT id,profile_id,epoch,state,served_identity,lease_expires_at FROM embedding_compatibility_epochs WHERE id=?')
    .get(id) as EpochRow | undefined
  if (
    !row ||
    !Number.isSafeInteger(row.epoch) ||
    row.epoch < 0 ||
    (row.lease_expires_at !== null && (!Number.isSafeInteger(row.lease_expires_at) || row.lease_expires_at < 0))
  )
    stale()
  return row
}
function latest(opened: OpenedRepresentationVault, profileId: string): EpochRow {
  const row = opened.connection
    .prepare('SELECT id FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch DESC LIMIT 1')
    .get(profileId) as { id: string } | undefined
  if (!row) stale()
  return epoch(opened, row.id)
}
function healthy(row: EpochRow) {
  return row.state === 'verified' && (row.lease_expires_at === null || row.lease_expires_at > Date.now())
}
function recoverable(row: EpochRow) {
  return row.state === 'drifted' || (row.state === 'verified' && row.lease_expires_at !== null && row.lease_expires_at <= Date.now())
}
function activeCurrent(opened: OpenedRepresentationVault, expected: LocalEpochAdmissionExpected) {
  const row = opened.connection
    .prepare(
      `SELECT a.manifest_id,a.sequence,m.member_hash,m.embedding_profile_id,m.compatibility_epoch,m.state
    FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id WHERE a.key='retrieval'`
    )
    .get() as
    | {
        manifest_id: string
        sequence: number
        member_hash: string
        embedding_profile_id: string | null
        compatibility_epoch: string | null
        state: string
      }
    | undefined
  if (
    !row ||
    row.manifest_id !== expected.active.manifestId ||
    row.sequence !== expected.active.sequence ||
    row.member_hash !== expected.active.memberHash ||
    row.embedding_profile_id !== expected.profileId ||
    row.compatibility_epoch !== expected.baselineEpochId ||
    row.state !== 'active'
  )
    stale()
  const baseline = epoch(opened, expected.baselineEpochId)
  if (baseline.profile_id !== expected.profileId) stale()
}
function targetCurrent(opened: OpenedRepresentationVault, target: InstalledLocalEpochTarget): EmbeddingSpace {
  const saved = profile(opened, target.profileId),
    row = epoch(opened, target.epochId)
  if (
    saved.hash !== target.profileHash ||
    row.profile_id !== saved.profile.id ||
    latest(opened, target.profileId).id !== target.epochId ||
    !healthy(row) ||
    JSON.stringify(JSON.parse(row.served_identity)) !== JSON.stringify(saved.profile.model)
  )
    stale()
  const space = Object.freeze({ profile: saved.profile, epochId: target.epochId })
  try {
    assertEmbeddingSpace(opened.connection, space)
  } catch {
    stale()
  }
  return space
}
function matchingSession(saved: EmbeddingProfile, session: LocalEmbeddingSession) {
  session.assertCurrent()
  if (session.maxInputTokens.state !== 'known' || embeddingConfiguration(localEmbeddingProfile(session)) !== embeddingConfiguration(saved))
    stale()
}

/** Explicit Main reindex issuer only. The caller supplies CAS data and a live
 * Main closure, never a renderer profile or a serialized admission. The only
 * mutation is a new pinned-local epoch, atomically with synchronous enqueue. */
export async function withInstalledLocalEpochAdmission<T>(
  opened: OpenedRepresentationVault,
  rawExpected: LocalEpochAdmissionExpected,
  owner: LocalEpochOwner,
  operation: (admission: LocalEpochAdmission) => T
): Promise<{ state: 'not_required' } | { state: 'admitted'; value: T }> {
  const expected = freeze(expectedSchema.parse(rawExpected)),
    assertOwner = liveOwner(opened, owner)
  assertOwner()
  activeCurrent(opened, expected)
  const saved = profile(opened, expected.profileId)
  const initial = latest(opened, expected.profileId)
  if (initial.id !== expected.latestEpochId || (!healthy(initial) && !recoverable(initial))) stale()
  // A healthy current space belongs to the existing reindex/configuration
  // path. In particular, do not intercept a deliberate compute-profile change
  // by trying to admit that new configuration into the old profile.
  if (initial.id === expected.baselineEpochId && healthy(initial)) {
    return opened.connection
      .transaction(() => {
        assertOwner()
        activeCurrent(opened, expected)
        targetCurrent(opened, { profileId: saved.profile.id, epochId: initial.id, profileHash: saved.hash })
        assertOwner()
        return { state: 'not_required' as const }
      })
      .immediate()
  }
  let admittedTarget: InstalledLocalEpochTarget | null = null
  const current = () => {
    assertOwner()
    activeCurrent(opened, expected)
    if (profile(opened, expected.profileId).hash !== saved.hash) stale()
    if (admittedTarget) targetCurrent(opened, admittedTarget)
  }
  return withInstalledEmbeddingSession(
    async (session) => {
      current()
      matchingSession(saved.profile, session)
      try {
        return opened.connection
          .transaction(() => {
            current()
            session.assertCurrent()
            const old = latest(opened, expected.profileId)
            if (old.id !== expected.latestEpochId) stale()
            if (healthy(old) && old.id === expected.baselineEpochId) {
              admittedTarget = { profileId: saved.profile.id, epochId: old.id, profileHash: saved.hash }
              return { state: 'not_required' as const }
            }
            let mode: InstalledLocalEpochAdmission['mode'] = 'reused',
              epochId = old.id
            if (!healthy(old)) {
              if (!recoverable(old) || old.epoch === Number.MAX_SAFE_INTEGER) stale()
              mode = 'created'
              epochId = uuidv7()
              const inserted = opened.connection
                .prepare(
                  `INSERT INTO embedding_compatibility_epochs
            (id,profile_id,policy_version,epoch,served_identity,state,reason_code,created_at)
            SELECT ?,profile_id,'pinned-v1',epoch+1,?,'verified','EXPLICIT_LOCAL_FULL_REBUILD',?
            FROM embedding_compatibility_epochs e WHERE id=? AND profile_id=?
            AND NOT EXISTS (SELECT 1 FROM embedding_compatibility_epochs n WHERE n.profile_id=e.profile_id AND n.epoch>e.epoch)`
                )
                .run(epochId, JSON.stringify(saved.profile.model), Date.now(), old.id, saved.profile.id)
              if (inserted.changes !== 1) stale()
            }
            admittedTarget = { profileId: saved.profile.id, epochId, profileHash: saved.hash }
            const assertCurrent = () => {
                current()
                session.assertCurrent()
              },
              value = freeze({
                space: targetCurrent(opened, admittedTarget),
                profileHash: saved.hash,
                previousEpochId: expected.baselineEpochId,
                mode
              }),
              handle = Object.freeze(
                Object.defineProperty(Object.create(null), 'toJSON', {
                  value() {
                    throw new Error('LOCAL_EPOCH_ADMISSION_NOT_SERIALIZABLE')
                  }
                })
              ) as LocalEpochAdmission
            admissions.set(handle, { opened, assertCurrent, value })
            try {
              assertCurrent()
              const result = operation(handle)
              if (thenable(result)) {
                void Promise.resolve(result).catch(() => {})
                throw new StaleInputError('LOCAL_EPOCH_SYNCHRONOUS_ENQUEUE_REQUIRED')
              }
              assertCurrent()
              return { state: 'admitted' as const, value: result }
            } finally {
              admissions.delete(handle)
            }
          })
          .immediate()
      } catch (error) {
        admittedTarget = null
        throw error
      }
    },
    { signal: owner.signal, assertCurrent: current }
  )
}
export function readInstalledLocalEpochAdmission(
  opened: OpenedRepresentationVault,
  admission: LocalEpochAdmission
): InstalledLocalEpochAdmission {
  const record = admissions.get(admission)
  if (!record || record.opened.connection !== opened.connection || record.opened.vaultId !== opened.vaultId) stale()
  record.assertCurrent()
  return record.value
}
/** Queue execution/restart path: re-prove the fixed target with a new installed
 * session. It cannot append/renew an epoch. Only model methods require the live
 * single-input execution lease, so a completed commit may finish safe checks. */
export async function withInstalledLocalEpochTarget<T>(
  opened: OpenedRepresentationVault,
  rawTarget: InstalledLocalEpochTarget,
  owner: LocalEpochTargetOwner,
  operation: (session: LocalEmbeddingSession) => Promise<T>
): Promise<T> {
  const target = freeze(targetSchema.parse(rawTarget)),
    assertOwner = liveOwner(opened, owner)
  const current = () => {
    assertOwner()
    targetCurrent(opened, target)
  }
  current()
  assertJobExecution(owner.executionLease, opened.connection, opened.vaultId)
  return withInstalledEmbeddingSession(
    async (session) => {
      current()
      matchingSession(profile(opened, target.profileId).profile, session)
      let live = true
      const assertCurrent = () => {
          if (!live) stale()
          current()
          session.assertCurrent()
        },
        modelCurrent = () => {
          assertCurrent()
          assertJobExecution(owner.executionLease, opened.connection, opened.vaultId)
        },
        guarded: LocalEmbeddingSession = Object.freeze({
          ...session,
          assertCurrent,
          count: async (input: string) => {
            modelCurrent()
            const result = await session.count(input)
            modelCurrent()
            return result
          },
          embed: async (inputs: string[]) => {
            modelCurrent()
            try {
              return await session.embed(inputs)
            } finally {
              modelCurrent()
            }
          }
        })
      try {
        const result = await operation(guarded)
        assertCurrent()
        return result
      } finally {
        live = false
      }
    },
    { signal: owner.signal, assertCurrent: current }
  )
}
