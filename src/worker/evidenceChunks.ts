import type Database from 'better-sqlite3'
import type { RetrievalReadContext } from '@shared/ragCore'
import { randomUUID } from 'node:crypto'
import { knowledgeConnectionIdentity, openKnowledgeConnection } from '../main/db/knowledgeConnection'
import { verifyRepresentationMetadata } from '../main/db/representationMetadata'
import type { EvidenceTextUnit } from '../main/services/ai/evidenceReader'
import { RepresentationRevisions, type RevisionChunkInput, type SourceIRReadMemo } from '../main/services/ai/representationRevisions'
import { buildRevisionEvidence } from '../main/services/ai/revisionEvidence'
import { readScopeMembership, type MembershipManifest } from '../main/services/ai/scopeMembership'
import type { StoredManifest, VaultRef } from '../main/services/ai/representationStore'

export interface EvidenceChunkRequest {
  file: ReturnType<typeof knowledgeConnectionIdentity>
  context: RetrievalReadContext
  groups: readonly RevisionChunkInput[]
  lookupManifestReceipt?: string
}

export type EvidenceChunkReply = { revisionId: string; units: readonly EvidenceTextUnit[] }[]

interface PreparedLookupManifest {
  file: EvidenceChunkRequest['file']
  manifest: StoredManifest
  receipt: string
  sourceIR: SourceIRReadMemo
}

let preparedManifest: PreparedLookupManifest | undefined

function matchingFile(left: EvidenceChunkRequest['file'], right: EvidenceChunkRequest['file']): boolean {
  return left.path === right.path && left.dev === right.dev && left.ino === right.ino
}

function readSnapshot<T>(file: EvidenceChunkRequest['file'], signal: AbortSignal, read: (db: Database.Database) => T): T {
  signal.throwIfAborted()
  const db = openKnowledgeConnection(file.path, { readonly: true })
  try {
    const actual = knowledgeConnectionIdentity(db)
    if (!matchingFile(actual, file)) throw new Error('REQUEST_VAULT_CHANGED')
    db.pragma('query_only=ON')
    const result = db.transaction(() => read(db))()
    signal.throwIfAborted()
    knowledgeConnectionIdentity(db)
    return result
  } finally {
    db.close()
  }
}

class EvidenceRepresentations extends RepresentationRevisions {
  constructor(
    db: Database.Database,
    vaultId: string,
    private readonly lookup?: PreparedLookupManifest
  ) {
    super(db, vaultId, lookup?.sourceIR)
  }

  override getManifest(ref: VaultRef): StoredManifest {
    const lookup = this.lookup?.manifest
    if (
      lookup?.ref.id === ref.id &&
      lookup.ref.vaultId === ref.vaultId &&
      this.conn
        .prepare('SELECT 1 FROM index_manifests WHERE id=? AND member_hash=? AND state=?')
        .get(ref.id, lookup.memberHash, lookup.state)
    )
      return lookup
    return super.getManifest(ref)
  }
}

/** Decode the selected body and its native anchors in the same read-only
 * snapshot. Main authorizes the inputs and revalidates the reply's custody. */
export async function runEvidenceChunks(request: EvidenceChunkRequest, signal: AbortSignal): Promise<EvidenceChunkReply> {
  return readSnapshot(request.file, signal, (db) => {
    if (!db.prepare('SELECT 1 FROM access_policy_revision WHERE singleton=1 AND epoch=?').get(request.context.policyEpoch))
      throw new Error('READ_SESSION_POLICY_CHANGED')
    const previous = preparedManifest
    const lookup =
      previous && previous.receipt === request.lookupManifestReceipt && matchingFile(previous.file, request.file) ? previous : undefined
    const storage = new EvidenceRepresentations(db, request.context.vaultId, lookup)
    const revisions = storage.readRevisionChunkGroups(request.context, request.groups)
    return revisions.map((revision, index) => {
      if (revision.availability !== 'available' || !revision.sourceIR || revision.legacy) throw new Error('REPRESENTATION_UNAVAILABLE')
      const group = request.groups[index]
      const expiresAt = JSON.parse(group.scope.lifecycle)[2] as number | null
      if (expiresAt !== null && expiresAt <= Date.now()) throw new Error('STORED_INPUT_UNAUTHORIZED')
      return { revisionId: revision.revision.id, units: buildRevisionEvidence(revision, new Set(group.chunkIds)).units }
    })
  })
}

export interface RepresentationMetadataRequest {
  file: EvidenceChunkRequest['file']
  previousDigest?: string
}

export async function runRepresentationMetadataCheck(request: RepresentationMetadataRequest, signal: AbortSignal): Promise<string> {
  return readSnapshot(request.file, signal, (db) => verifyRepresentationMetadata(db, request.previousDigest))
}

const MAX_LOOKUP_REPLY_BYTES = 32 * 1024 * 1024
const MEMBERS_PER_BUFFER = 2048

export interface LookupManifestRequest {
  file: EvidenceChunkRequest['file']
  ref: VaultRef
}

export interface LookupManifestReply {
  receipt: string
  packed: Uint8Array
}

export async function runLookupManifest(request: LookupManifestRequest, signal: AbortSignal): Promise<LookupManifestReply | null> {
  const manifest = readSnapshot(request.file, signal, (db) => new RepresentationRevisions(db, request.ref.vaultId).getManifest(request.ref))
  const packed = Buffer.from(JSON.stringify(manifest))
  if (packed.byteLength > MAX_LOOKUP_REPLY_BYTES) return null
  const receipt = randomUUID()
  preparedManifest = { file: request.file, manifest, receipt, sourceIR: {} }
  return { packed, receipt }
}

export interface LookupMembersRequest {
  file: EvidenceChunkRequest['file']
  manifest: MembershipManifest
  revisionIds: readonly string[]
}

/** The authorized revision list is selected by Main. Pack the bounded SQL
 * result in small pages so delivering it does not deserialize the whole
 * scope as objects inside one Main IPC callback. */
export async function runLookupMembers(request: LookupMembersRequest, signal: AbortSignal): Promise<Uint8Array[] | null> {
  return readSnapshot(request.file, signal, (db) => {
    const { manifest, revisionIds } = request
    if (!db.prepare('SELECT 1 FROM index_manifests WHERE id=? AND member_hash=?').get(manifest.ref.id, manifest.memberHash))
      throw new Error('KNOWLEDGE_READ_CHANGED')
    const read = readScopeMembership(db, manifest, revisionIds).next()
    if (!read.done) throw new Error('SCOPE_MEMBERSHIP_READ_INCOMPLETE')
    const packed: Uint8Array[] = []
    let bytes = 0
    for (let offset = 0; offset < read.value.length; offset += MEMBERS_PER_BUFFER) {
      const part = Buffer.from(JSON.stringify(read.value.slice(offset, offset + MEMBERS_PER_BUFFER)))
      bytes += part.byteLength
      if (bytes > MAX_LOOKUP_REPLY_BYTES) return null
      packed.push(part)
    }
    return packed
  })
}
