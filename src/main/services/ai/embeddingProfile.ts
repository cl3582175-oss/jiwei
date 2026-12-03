import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import {
  CompatibilityPolicySchema,
  EmbeddingProfileSchema,
  type EmbeddingProfile,
  type AuthorizationContext,
  type SourceRef
} from '@shared/ragCore'
import { LOCAL_EMBEDDING } from '@shared/ai'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { recordVerifiedEmbeddingProbe } from '../../db/representationMetadata'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload } from '../../db/derivedPayloads'
import { createKnowledgeAccess, endpointIdentity, authorizedPayloadScope } from '../knowledgeHealth/access'
import type { LocalEmbeddingSession } from './localEmbedding'
import type { SerializedEmbeddingInput } from './tokenizer'

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}
const common = {
  adapter: 'jiwei-embedding-v3',
  normalizationVersion: 'l2-full-vector-v1',
  serializationVersion: 'literal-title-context-v1',
  distanceMetric: 'cosine' as const,
  normalize: true,
  mrl: { enabled: false as const }
}
export function localEmbeddingProfile(session: LocalEmbeddingSession): EmbeddingProfile {
  return deepFreeze(
    EmbeddingProfileSchema.parse({
      ...common,
      id: uuidv7(),
      model: { mode: 'local', artifactHash: session.artifactHash, modelId: LOCAL_EMBEDDING.id },
      adapterVersion: session.configurationIdentity,
      queryInstruction: LOCAL_EMBEDDING.queryPrefix,
      documentInstruction: '',
      titleTemplate: 'title: {title} | text: ',
      contextTemplate: '',
      tokenizer: {
        id: 'embeddinggemma-2-gguf',
        version: session.runtimeHash,
        artifactHash: session.artifactHash,
        specialTokenRules: 'llama-tokenize:add_special=true;with_pieces=false;parse_special=runtime-default'
      },
      maxInputTokens: session.maxInputTokens,
      outputDimension: 768
    })
  )
}
export interface RemoteEmbeddingObservation {
  served: string
  dimension: number
  capacity: number
  tokenizer: EmbeddingProfile['tokenizer']
}

export function remoteEmbeddingProfile(
  providerId: string,
  baseUrl: string,
  requested: string,
  observed?: RemoteEmbeddingObservation
): EmbeddingProfile {
  return deepFreeze(
    EmbeddingProfileSchema.parse({
      ...common,
      id: uuidv7(),
      model: {
        mode: 'remote',
        requested,
        served: observed?.served ?? null,
        identity: { state: 'opaque' },
        providerConfigurationRevision: uuidv7(),
        endpointIdentity: endpointIdentity(baseUrl),
        credentialRef: providerId
      },
      adapterVersion: observed ? 'openai-compatible-observed-v1' : 'openai-compatible-v1',
      queryInstruction: '',
      documentInstruction: '',
      titleTemplate: observed ? 'title: {title}\n' : '',
      contextTemplate: '',
      tokenizer: observed?.tokenizer ?? { id: 'remote-unobserved', version: 'unknown', artifactHash: null, specialTokenRules: 'unknown' },
      maxInputTokens: observed
        ? { state: 'known', value: observed.capacity }
        : { state: 'unknown', value: null, reasonCode: 'REMOTE_TOKENIZER_UNOBSERVED' },
      outputDimension: observed?.dimension ?? 512
    })
  )
}
/** Compare complete nonsecret configuration, excluding database-issued revision identities. */
export function embeddingConfiguration(profile: EmbeddingProfile): string {
  const { id: _id, ...rest } = profile
  const model = { ...rest.model }
  if (model.mode === 'remote') model.providerConfigurationRevision = 'configuration-revision'
  return JSON.stringify({ ...rest, model })
}
export interface EmbeddingSpace {
  readonly profile: EmbeddingProfile
  readonly epochId: string
}

export interface EmbeddingProjectionTarget {
  profileId: string
  epochId: string
  profileHash: string
}

const REMOTE_POLICY = 'observed-cloud-embedding-v1'
const REMOTE_LEASE_MS = 7 * 24 * 60 * 60 * 1_000
export const REMOTE_PROBE_INTERVAL_MS = 60_000
type RemoteEvidence = {
  probeSetHash: string
  baselineVectorHash: string
  stabilityEvidenceHash: string
}
type RemoteLease = RemoteEvidence & { epochId: string; policyId: string; expiresAt: number; lastProbeAt: number }
// A persisted opaque epoch never authorizes a send from a new connection or
// process before its own observations have been checked.
const remoteLeases = new WeakMap<Database.Database, Map<string, RemoteLease>>()

export function admitObservedRemoteEmbedding(
  conn: Database.Database,
  proposed: EmbeddingProfile,
  evidence: RemoteEvidence
): EmbeddingSpace {
  if (proposed.model.mode !== 'remote' || !proposed.model.served || proposed.maxInputTokens.state !== 'known')
    throw new Error('CLOUD_EMBEDDING_OBSERVATION_INVALID')
  const result = conn.transaction(() => {
    const { profile } = freezeEmbeddingSpace(conn, proposed)
    const now = Date.now()
    const old = conn
      .prepare(
        `SELECT e.id,e.epoch,e.state,e.lease_expires_at,e.policy_id,p.policy
         FROM embedding_compatibility_epochs e LEFT JOIN embedding_compatibility_policies p ON p.id=e.policy_id
         WHERE e.profile_id=? ORDER BY e.epoch DESC LIMIT 1`
      )
      .get(profile.id) as {
      id: string
      epoch: number
      state: string
      lease_expires_at: number | null
      policy_id: string | null
      policy: string | null
    }
    const policy = old.policy ? CompatibilityPolicySchema.parse(JSON.parse(old.policy)) : null
    const matches =
      policy?.version === REMOTE_POLICY &&
      policy.baselineVectorHash === evidence.baselineVectorHash &&
      policy.probeSetHash === evidence.probeSetHash &&
      policy.stabilityEvidenceHash === evidence.stabilityEvidenceHash
    if (matches && old.policy_id === policy.id && old.state !== 'drifted' && old.lease_expires_at !== null && old.lease_expires_at > now) {
      conn
        .prepare(
          "UPDATE embedding_compatibility_epochs SET state='verified',last_probe_at=?,reason_code='REMOTE_PROBE_VERIFIED' WHERE id=?"
        )
        .run(now, old.id)
      return { profile, epochId: old.id, policyId: policy.id, expiresAt: old.lease_expires_at, lastProbeAt: now }
    }
    if (!matches && old.policy_id && old.state !== 'drifted') invalidateEmbeddingSpace(conn, { profile, epochId: old.id })
    const policyId = uuidv7(),
      epochId = uuidv7(),
      expiresAt = now + REMOTE_LEASE_MS,
      frozenPolicy = CompatibilityPolicySchema.parse({
        id: policyId,
        version: REMOTE_POLICY,
        ...evidence,
        distanceTolerance: 0,
        probeIntervalMs: REMOTE_PROBE_INTERVAL_MS,
        leaseDurationMs: REMOTE_LEASE_MS,
        invalidateOnRestart: true,
        invalidateOnDisconnect: true,
        residualRisk: 'REMOTE_OPAQUE_PROBE_LIMITED'
      })
    conn
      .prepare('INSERT INTO embedding_compatibility_policies(id,version,policy,created_at) VALUES(?,?,?,?)')
      .run(policyId, REMOTE_POLICY, JSON.stringify(frozenPolicy), now)
    conn
      .prepare(
        `INSERT INTO embedding_compatibility_epochs
       (id,profile_id,policy_id,policy_version,epoch,served_identity,probe_set_hash,baseline_hash,lease_expires_at,
        last_probe_at,state,reason_code,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,'verified','REMOTE_PROBE_VERIFIED',?)`
      )
      .run(
        epochId,
        profile.id,
        policyId,
        REMOTE_POLICY,
        old.epoch + 1,
        JSON.stringify(profile.model),
        evidence.probeSetHash,
        evidence.baselineVectorHash,
        expiresAt,
        now,
        now
      )
    return { profile, epochId, policyId, expiresAt, lastProbeAt: now }
  })()
  const leases = remoteLeases.get(conn) ?? new Map<string, RemoteLease>()
  leases.set(result.profile.id, {
    ...evidence,
    epochId: result.epochId,
    policyId: result.policyId,
    expiresAt: result.expiresAt,
    lastProbeAt: result.lastProbeAt
  })
  remoteLeases.set(conn, leases)
  return Object.freeze({ profile: result.profile, epochId: result.epochId })
}

export function remoteEmbeddingLease(conn: Database.Database, space: EmbeddingSpace): Readonly<RemoteLease> {
  assertEmbeddingSpace(conn, space)
  const lease = remoteLeases.get(conn)?.get(space.profile.id)
  if (!lease || lease.epochId !== space.epochId) throw new Error('EMBEDDING_SPACE_UNVERIFIED')
  return Object.freeze({ ...lease })
}

export function renewRemoteEmbeddingProbe(conn: Database.Database, space: EmbeddingSpace): void {
  const lease = remoteEmbeddingLease(conn, space)
  const lastProbeAt = Date.now()
  recordVerifiedEmbeddingProbe(conn, space.epochId, lastProbeAt)
  remoteLeases.get(conn)!.set(space.profile.id, { ...lease, lastProbeAt })
}

export function disconnectRemoteEmbedding(conn: Database.Database, space: EmbeddingSpace): void {
  assertKnowledgeConnection(conn)
  conn
    .prepare(
      "UPDATE embedding_compatibility_epochs SET state='unverified',reason_code='REMOTE_DISCONNECTED' WHERE id=? AND profile_id=? AND state='verified'"
    )
    .run(space.epochId, space.profile.id)
  const leases = remoteLeases.get(conn)
  if (leases?.get(space.profile.id)?.epochId === space.epochId) leases.delete(space.profile.id)
}
/** Reuse immutable owner tables; no process-global registry or connection swapping. */
export function freezeEmbeddingSpace(conn: Database.Database, proposed: EmbeddingProfile): EmbeddingSpace {
  assertKnowledgeConnection(conn)
  const candidate = EmbeddingProfileSchema.parse(proposed)
  return conn.transaction(() => {
    const key = embeddingConfiguration(candidate)
    let profile = candidate
    const rows = conn
      .prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE output_dimension=? AND distance_metric=?')
      .all(candidate.outputDimension, candidate.distanceMetric) as { profile: string; profile_hash: string }[]
    let exists = false
    for (const row of rows) {
      if (payloadHash(row.profile) !== row.profile_hash) throw new Error('EMBEDDING_PROFILE_INVALID')
      const saved = EmbeddingProfileSchema.parse(JSON.parse(row.profile))
      if (embeddingConfiguration(saved) === key) {
        profile = saved
        exists = true
        break
      }
    }
    if (!exists) {
      profile = { ...profile, id: uuidv7() }
      const json = JSON.stringify(profile)
      conn
        .prepare('INSERT INTO embedding_profiles(id,profile,profile_hash,output_dimension,distance_metric,created_at) VALUES(?,?,?,?,?,?)')
        .run(profile.id, json, payloadHash(json), profile.outputDimension, profile.distanceMetric, Date.now())
    }
    const old = conn
      .prepare('SELECT id,state FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch DESC LIMIT 1')
      .get(profile.id) as { id: string; state: string } | undefined
    if (old) return Object.freeze({ profile: deepFreeze(profile), epochId: old.id })
    const epochId = uuidv7()
    const pinned = profile.model.mode === 'local' || profile.model.identity.state === 'pinned'
    conn
      .prepare(
        `INSERT INTO embedding_compatibility_epochs
      (id,profile_id,policy_version,epoch,served_identity,state,reason_code,created_at) VALUES(?,?,?,0,?,?,?,?)`
      )
      .run(
        epochId,
        profile.id,
        pinned ? 'pinned-v1' : 'opaque-unverified-v1',
        JSON.stringify(profile.model),
        pinned ? 'verified' : 'unverified',
        pinned ? 'PINNED_IDENTITY' : 'OPAQUE_NO_ADMITTED_POLICY',
        Date.now()
      )
    return Object.freeze({ profile: deepFreeze(profile), epochId })
  })()
}
/** For opaque profiles, the current connection must have proven the persisted policy. */
export function assertEmbeddingSpace(conn: Database.Database, space: EmbeddingSpace): void {
  assertKnowledgeConnection(conn)
  const row = conn
    .prepare(
      `SELECT e.state,e.lease_expires_at,e.policy_id,e.policy_version,e.probe_set_hash,e.baseline_hash,e.last_probe_at,p.profile,p.profile_hash FROM embedding_compatibility_epochs e
    JOIN embedding_profiles p ON p.id=e.profile_id WHERE e.id=? AND p.id=?`
    )
    .get(space.epochId, space.profile.id) as
    | {
        state: string
        lease_expires_at: number | null
        policy_id: string | null
        policy_version: string
        probe_set_hash: string | null
        baseline_hash: string | null
        last_probe_at: number | null
        profile: string
        profile_hash: string
      }
    | undefined
  if (!row || row.state !== 'verified' || (row.lease_expires_at !== null && row.lease_expires_at <= Date.now()))
    throw new Error('EMBEDDING_SPACE_UNVERIFIED')
  if (space.profile.model.mode === 'remote' && space.profile.model.identity.state === 'opaque') {
    const lease = remoteLeases.get(conn)?.get(space.profile.id)
    if (
      !lease ||
      lease.epochId !== space.epochId ||
      lease.policyId !== row.policy_id ||
      row.policy_version !== REMOTE_POLICY ||
      lease.expiresAt !== row.lease_expires_at ||
      lease.lastProbeAt !== row.last_probe_at ||
      lease.probeSetHash !== row.probe_set_hash ||
      lease.baselineVectorHash !== row.baseline_hash
    )
      throw new Error('EMBEDDING_SPACE_UNVERIFIED')
  }
  if (row.profile !== JSON.stringify(space.profile) || payloadHash(row.profile) !== row.profile_hash)
    throw new Error('EMBEDDING_PROFILE_INVALID')
}

export function readVerifiedEmbeddingSpace(conn: Database.Database, profileId: string, epochId: string): EmbeddingSpace {
  const row = conn.prepare('SELECT profile FROM embedding_profiles WHERE id=?').get(profileId) as { profile: string } | undefined
  if (!row) throw new Error('EMBEDDING_PROFILE_INVALID')
  const space = { profile: EmbeddingProfileSchema.parse(JSON.parse(row.profile)), epochId }
  assertEmbeddingSpace(conn, space)
  return space
}

/** Observed drift revokes the entire epoch, never silently retargeting existing readers/caches. */
export function invalidateEmbeddingSpace(conn: Database.Database, space: EmbeddingSpace): void {
  assertKnowledgeConnection(conn)
  conn
    .prepare("UPDATE embedding_compatibility_epochs SET state='drifted',reason_code='OBSERVED_SPACE_DRIFT' WHERE id=? AND profile_id=?")
    .run(space.epochId, space.profile.id)
  const leases = remoteLeases.get(conn)
  if (leases?.get(space.profile.id)?.epochId === space.epochId) leases.delete(space.profile.id)
}
/** These internal primitives require the caller's fresh persistence authorization at each use. */
function readEmbeddingCache(
  conn: Database.Database,
  space: EmbeddingSpace,
  input: SerializedEmbeddingInput,
  auth: AuthorizationContext
): number[] | null {
  assertEmbeddingSpace(conn, space)
  const scope = authorizedPayloadScope(auth)
  if (!scope || auth.purpose !== 'persistence' || auth.sink.type !== 'local') return null
  const row = conn
    .prepare(
      `SELECT vector_payload_id FROM embedding_cache_entries WHERE embedding_profile_id=? AND compatibility_epoch=?
    AND actual_input_hash=? AND representation_context_hash=? AND scope_key=? AND availability='available'`
    )
    .get(space.profile.id, space.epochId, input.actualInputHash, input.representationContextHash, payloadScopeKey(scope)) as
    { vector_payload_id: string } | undefined
  if (!row) return null
  const bytes = readDerivedPayload(conn, row.vector_payload_id, scope)
  if (!bytes) return null
  const vector: unknown = JSON.parse(bytes.toString())
  if (
    !Array.isArray(vector) ||
    vector.length !== space.profile.outputDimension ||
    vector.some((x) => typeof x !== 'number' || !Number.isFinite(x)) ||
    !vector.some((x) => x !== 0)
  )
    throw new Error('EMBEDDING_CACHE_INVALID')
  return vector
}
function writeEmbeddingCache(
  conn: Database.Database,
  space: EmbeddingSpace,
  input: SerializedEmbeddingInput,
  vector: number[],
  auth: AuthorizationContext
): void {
  assertEmbeddingSpace(conn, space)
  const scope = authorizedPayloadScope(auth)
  if (!scope || auth.purpose !== 'persistence' || auth.sink.type !== 'local') return
  if (vector.length !== space.profile.outputDimension || vector.some((x) => !Number.isFinite(x)) || !vector.some((x) => x !== 0))
    throw new Error('EMBEDDING_CACHE_INVALID')
  conn.transaction(() => {
    const scopeKey = payloadScopeKey(scope)
    const prior = conn
      .prepare(
        `SELECT 1 FROM embedding_cache_entries WHERE embedding_profile_id=? AND compatibility_epoch=?
      AND actual_input_hash=? AND representation_context_hash=? AND scope_key=?`
      )
      .get(space.profile.id, space.epochId, input.actualInputHash, input.representationContextHash, scopeKey)
    if (prior) return // Detached immutable entries cannot be resurrected.
    const payload = putDerivedPayload(conn, scope, Buffer.from(JSON.stringify(vector)))
    conn
      .prepare(
        `INSERT INTO embedding_cache_entries(id,payload_scope_key,embedding_profile_id,compatibility_epoch,
      actual_input_hash,representation_context_hash,scope_key,vector_payload_id,availability,created_at) VALUES(?,?,?,?,?,?,?,?,'available',?)`
      )
      .run(
        uuidv7(),
        scopeKey,
        space.profile.id,
        space.epochId,
        input.actualInputHash,
        input.representationContextHash,
        scopeKey,
        payload,
        Date.now()
      )
  })()
}

/** No hash-only or caller-issued grant retrieval surface. Always recheck the real vault owner. */
export function createEmbeddingCache(conn: Database.Database, vaultId: string) {
  const access = createKnowledgeAccess(conn, vaultId)
  const stamp = access.policyStamp()
  const authorize = (rootRef: SourceRef, conversationId: string | null): AuthorizationContext =>
    access.authorize({ rootRef, conversationId, purpose: 'persistence', sink: { type: 'local' } }, stamp)
  return Object.freeze({
    read: (space: EmbeddingSpace, input: SerializedEmbeddingInput, root: SourceRef, conversationId: string | null): number[] | null =>
      readEmbeddingCache(conn, space, input, authorize(root, conversationId)),
    write: (
      space: EmbeddingSpace,
      input: SerializedEmbeddingInput,
      vector: number[],
      root: SourceRef,
      conversationId: string | null
    ): void => writeEmbeddingCache(conn, space, input, vector, authorize(root, conversationId))
  })
}
