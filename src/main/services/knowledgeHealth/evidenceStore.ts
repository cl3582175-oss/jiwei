import { createCitationSnapshotReader } from './citationSnapshotRead'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import type { Citation } from '@shared/types'
import { NativeEvidenceBindingSchema, WebEvidenceBindingSchema } from '@shared/ragCore'
import { assertCitationSnapshot, assertCitationSnapshots, webCitationInput, type CitationEvidenceSnapshot } from './evidence'
import { assertOwnedReadSession, type RequestReadSession } from '../ai/requestReadSession'
import { assertCapturedModelEvidence, type ModelEvidenceAttempt } from '../ai/evidenceCapture'
import { createKnowledgeAccess, authorizedPayloadScope, readKnowledgeContextOwner } from './access'
import { payloadHash, payloadScopeKey, putDerivedPayload } from '../../db/derivedPayloads'
import { chatStorage } from '../ai/chatStorage'
import { RepresentationStore } from '../ai/representationStore'
import { structuralSpan, qualifySpan, qualifyFieldSelection } from '../ai/representationEncoding'
import { openEvidenceLifetime } from './lifecycle'
import { hasFormalCitationSend, hasFormalAcceptedSend } from './evidenceTransportStore'
import { authorizedWebEvidenceScope } from './webEvidenceAccess'
import { readRetainedCitationLedger } from './citationLedgerReadModel'
import { historyEvidenceDependenciesReadable, messageEvidenceDependencies } from '../ai/evidenceDependencies'

export interface CitationSnapshotToRetain {
  n: number
  snapshot: CitationEvidenceSnapshot
  attempts: readonly ModelEvidenceAttempt[]
}
export interface RegisteredCitationSnapshot extends CitationSnapshotToRetain {
  retired: boolean
}

/** Writes only source-owned bytes whose snapshot and send receipts are live
 * main-owned objects. Serialized DTOs and navigation aliases confer no grant.
 * The caller may encompass this savepoint in the final message transaction. */
export function retainCitationSnapshots(
  reader: RequestReadSession,
  messageId: string,
  items: readonly CitationSnapshotToRetain[]
): Set<string> {
  return retainSnapshots(
    reader,
    messageId,
    items.map((item) => ({ ...item, retired: false })),
    'accepted_citations'
  )
}

/** Registration proves the source snapshot, independently of whether the model
 * received or cited it. Only genuine observed receipts can add send membership. */
export function retainRegisteredEvidence(
  reader: RequestReadSession,
  messageId: string,
  items: readonly RegisteredCitationSnapshot[]
): Set<string> {
  return retainSnapshots(reader, messageId, items, 'registered_ledger')
}

function retainSnapshots(
  reader: RequestReadSession,
  messageId: string,
  items: readonly RegisteredCitationSnapshot[],
  operation: 'accepted_citations' | 'registered_ledger' | 'bundle_members'
): Set<string> {
  assertOwnedReadSession(reader)
  const connection = reader.connection,
    storage = chatStorage(connection),
    message = storage.message(messageId)
  if (!message || message.role !== 'assistant' || message.conversationId !== reader.conversationId || !storage.outputAlive(messageId))
    throw new Error('EVIDENCE_OUTPUT_OWNER_MISMATCH')
  const conversation = storage.requireConversation(message.conversationId)
  if (conversation.incognito) return new Set()
  const access = createKnowledgeAccess(connection, reader.vaultId)
  return connection.transaction(() => {
    const inputs = items.map((item) => ({ ...item, attempts: [...item.attempts] }))
    const selected = inputs.filter(
      ({ snapshot }) =>
        snapshot.sourceState === 'selected' &&
        snapshot.ref.type === 'evidence' &&
        snapshot.hit.evidence &&
        snapshot.hit.parentType !== 'web'
    )
    assertCitationSnapshots(
      selected.map((item) => item.snapshot),
      reader
    )
    const grants = new Map<string, ReturnType<RequestReadSession['authorize']>>()
    const rootKey = (hit: CitationEvidenceSnapshot['hit']) => JSON.stringify([hit.parentType, hit.parentId])
    // Acquire scope-bound grants before our own payload writes. These are only
    // synchronous comparison checkpoints: every row authorizes afresh below.
    for (const { snapshot } of selected) {
      const hit = snapshot.hit,
        key = rootKey(hit)
      if (!grants.has(key) && hit.parentType !== 'web')
        grants.set(
          key,
          reader.authorize({ vaultId: reader.vaultId, entityType: hit.parentType, entityId: hit.parentId }, 'persistence', {
            type: 'local'
          })
        )
    }
    const retained = new Set<string>()
    for (const item of inputs) {
      const snapshot = item.snapshot,
        hit = snapshot.hit,
        selected = hit.evidence,
        ref = snapshot.ref
      if (ref.type === 'bundle' && operation !== 'bundle_members') {
        if (retainBundleSnapshot(reader, messageId, item, operation)) retained.add(ref.bundleId)
        continue
      }
      if (snapshot.sourceState === 'captured_web' && ref.type === 'evidence' && operation !== 'bundle_members') {
        const input = webCitationInput(snapshot, reader)
        if (!input) continue
        if (hit.parentType !== 'web' || !hit.url || !input.urls.includes(hit.url)) throw new Error('WEB_INPUT_RANGE_MISMATCH')
        const binding = WebEvidenceBindingSchema.parse({
            kind: 'captured_web_input',
            requestId: reader.requestId,
            view: input.view,
            capturedInputHash: input.capturedInputHash
          }),
          scope = authorizedWebEvidenceScope(connection, reader.vaultId, messageId, ref.evidenceId, binding)
        if (!scope) continue
        if (payloadHash(snapshot.transportText) !== ref.contentHash || payloadHash(hit.text) !== snapshot.originalTextHash)
          throw new Error('EVIDENCE_SNAPSHOT_HASH_MISMATCH')
        validateSendProof(messageId, item, operation === 'accepted_citations')
        const body = Buffer.from(snapshot.transportText),
          auxiliary = Buffer.from(
            JSON.stringify({
              schemaVersion: 'retained-web-citation-v1',
              messageId,
              evidenceId: ref.evidenceId,
              contentHash: ref.contentHash,
              originalTextHash: snapshot.originalTextHash,
              originalText: hit.text,
              webBinding: binding,
              webInput: input,
              navigation: {
                parentId: hit.parentId,
                ownerId: hit.ownerId,
                url: hit.url,
                snippetOnly: hit.snippetOnly ?? false,
                webOrigin: hit.webOrigin ?? null,
                title: hit.title,
                locator: hit.locator
              }
            })
          )
        try {
          const bodyId = putDerivedPayload(connection, scope, body),
            auxId = putDerivedPayload(connection, scope, auxiliary),
            old = connection
              .prepare('SELECT body_payload_id,auxiliary_payload_id,availability FROM evidence_snapshots WHERE id=?')
              .get(ref.evidenceId) as
              { body_payload_id: string | null; auxiliary_payload_id: string | null; availability: string } | undefined
          if (old) {
            if (old.body_payload_id !== bodyId || old.auxiliary_payload_id !== auxId || old.availability !== 'available')
              throw new Error('EVIDENCE_SNAPSHOT_IMMUTABLE')
          } else
            connection
              .prepare(
                `INSERT INTO evidence_snapshots(id,payload_scope_key,vault_id,root_type,root_id,revision_id,native_binding,web_binding,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,auxiliary_payload_id,availability,created_at)
            VALUES(?,?,?,'web',?,NULL,NULL,?,'web_capture','[]',?,'data',?,?,?,?, 'available',?)`
              )
              .run(
                ref.evidenceId,
                payloadScopeKey(scope),
                reader.vaultId,
                ref.evidenceId,
                JSON.stringify(binding),
                ref.contentHash,
                JSON.stringify({ type: 'captured_web_input', originalTextHash: snapshot.originalTextHash }),
                JSON.stringify({ type: 'web', id: hit.parentId, ownerId: hit.ownerId }),
                bodyId,
                auxId,
                Date.now()
              )
          storeCitationEntry(connection, messageId, item)
          if (!authorizedWebEvidenceScope(connection, reader.vaultId, messageId, ref.evidenceId, binding))
            throw new Error('EVIDENCE_RESTRICTED')
          webCitationInput(snapshot, reader)
          retained.add(ref.evidenceId)
        } finally {
          body.fill(0)
          auxiliary.fill(0)
        }
        continue
      }
      // Native captures keep their actual request/snapshot binding. Web/legacy
      // data still cannot acquire a fabricated source retention owner.
      if (snapshot.sourceState !== 'selected' || !selected || ref.type !== 'evidence' || hit.parentType === 'web') continue
      const root = { vaultId: reader.vaultId, entityType: hit.parentType, entityId: hit.parentId }
      const actualBinding = [...reader.bindings, ...reader.annotationBindings].find(
          (binding) =>
            binding.kind === selected.bindingKind &&
            (binding.kind === 'durable_manifest' ? binding.revisionId : binding.snapshotId) === selected.versionId &&
            binding.rootRef.entityType === hit.parentType &&
            binding.rootRef.entityId === hit.parentId
        ),
        nativeBinding =
          selected.bindingKind === 'transient_snapshot' && actualBinding?.kind === 'transient_snapshot'
            ? NativeEvidenceBindingSchema.parse({
                kind: actualBinding.kind,
                requestId: actualBinding.requestId,
                snapshotId: actualBinding.snapshotId,
                textSnapshotHash: actualBinding.textSnapshotHash,
                originalHash: actualBinding.originalHash,
                nativeStateHash: actualBinding.nativeStateHash,
                provenance: actualBinding.provenance
              })
            : null
      if (
        selected.bindingKind === 'transient_snapshot' &&
        (!nativeBinding ||
          nativeBinding.snapshotId !== selected.versionId ||
          nativeBinding.requestId !== selected.requestId ||
          selected.nativeRefs.length)
      )
        throw new Error('EVIDENCE_INPUT_BINDING_INVALID')
      const grant = access.authorize({
          rootRef: root,
          conversationId: reader.conversationId,
          purpose: 'persistence',
          sink: { type: 'local' }
        }),
        scope = authorizedPayloadScope(grant)
      if (JSON.stringify(grant) !== JSON.stringify(grants.get(rootKey(hit)))) throw new Error('EVIDENCE_INPUT_AUTHORITY_CHANGED')
      if (!scope) continue
      const stored = nativeBinding
        ? scope
        : access.storedReadScope(
            { rootRef: root, conversationId: reader.conversationId, purpose: 'persistence', sink: { type: 'local' } },
            selected.versionId
          )
      if (!stored || payloadScopeKey(stored) !== payloadScopeKey(scope)) continue
      const views = new Set(selected.nativeRefs.map((span) => span.view))
      if (!nativeBinding && (!selected.nativeRefs.length || views.size !== 1)) continue // Mixed views require an explicit bundle.
      if (payloadHash(snapshot.transportText) !== ref.contentHash || payloadHash(hit.text) !== snapshot.originalTextHash)
        throw new Error('EVIDENCE_SNAPSHOT_HASH_MISMATCH')
      validateSendProof(messageId, item, operation === 'accepted_citations')
      const metadata = {
        schemaVersion: 'retained-citation-snapshot-v1',
        messageId,
        evidenceId: ref.evidenceId,
        contentHash: ref.contentHash,
        originalTextHash: snapshot.originalTextHash,
        originalText: snapshot.originalTextHash === ref.contentHash ? null : hit.text,
        rootType: hit.parentType,
        rootId: hit.parentId,
        ownerId: hit.ownerId,
        title: hit.title,
        selected: {
          ...selected,
          nativeRefs: selected.nativeRefs.map((span) => qualifySpan(span, '')),
          ...(selected.fieldSelection ? { fieldSelection: qualifyFieldSelection(selected.fieldSelection, '') } : {})
        },
        selector: snapshot.selector,
        ...(nativeBinding ? { nativeBinding } : {})
      }
      const body = Buffer.from(snapshot.transportText),
        auxiliary = Buffer.from(JSON.stringify(metadata))
      try {
        const bodyId = putDerivedPayload(connection, scope, body),
          auxId = putDerivedPayload(connection, scope, auxiliary)
        const old = connection
          .prepare(
            'SELECT content_hash,body_payload_id,auxiliary_payload_id,payload_scope_key,availability FROM evidence_snapshots WHERE id=?'
          )
          .get(ref.evidenceId) as
          | {
              content_hash: string
              body_payload_id: string | null
              auxiliary_payload_id: string | null
              payload_scope_key: string | null
              availability: string
            }
          | undefined
        if (old) {
          if (
            old.content_hash !== ref.contentHash ||
            old.body_payload_id !== bodyId ||
            old.auxiliary_payload_id !== auxId ||
            old.payload_scope_key !== payloadScopeKey(scope) ||
            old.availability !== 'available'
          )
            throw new Error('EVIDENCE_SNAPSHOT_IMMUTABLE')
        } else
          connection
            .prepare(
              `INSERT INTO evidence_snapshots(id,payload_scope_key,vault_id,root_type,root_id,revision_id,native_binding,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,auxiliary_payload_id,availability,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,'data',?,?,?,?, 'available',?)`
            )
            .run(
              ref.evidenceId,
              payloadScopeKey(scope),
              reader.vaultId,
              hit.parentType,
              hit.parentId,
              nativeBinding ? null : selected.versionId,
              nativeBinding ? JSON.stringify(nativeBinding) : null,
              nativeBinding ? 'native_capture' : selected.nativeRefs[0].view,
              JSON.stringify(selected.nativeRefs.map(structuralSpan)),
              ref.contentHash,
              JSON.stringify({ type: 'registered_source_text', originalTextHash: snapshot.originalTextHash }),
              JSON.stringify({ type: hit.parentType, id: hit.parentId, ownerId: hit.ownerId }),
              bodyId,
              auxId,
              Date.now()
            )
        if (operation !== 'bundle_members') storeCitationEntry(connection, messageId, item)
        retained.add(ref.evidenceId)
      } finally {
        body.fill(0)
        auxiliary.fill(0)
      }
    }
    if (
      retained.size &&
      operation !== 'bundle_members' &&
      reader.durable &&
      inputs.some(
        (item) =>
          (item.snapshot.hit.evidence?.bindingKind === 'durable_manifest' &&
            retained.has(item.snapshot.ref.type === 'evidence' ? item.snapshot.ref.evidenceId : item.snapshot.ref.bundleId)) ||
          (item.snapshot.ref.type === 'bundle' && retained.has(item.snapshot.ref.bundleId))
      )
    )
      new RepresentationStore({ connection, vaultId: reader.vaultId }).pin(
        { vaultId: reader.vaultId, id: reader.durable!.context.manifestId },
        'history',
        'citation:' + messageId
      )
    assertOwnedReadSession(reader)
    return retained
  })()
}

function validateSendProof(messageId: string, item: RegisteredCitationSnapshot, requireAccepted: boolean) {
  const ref = item.snapshot.ref
  if (requireAccepted && !item.attempts.length) throw new Error('EVIDENCE_SEND_UNPROVEN')
  for (const attempt of item.attempts) {
    assertCapturedModelEvidence(attempt)
    if (
      attempt.citationScopeId !== messageId ||
      (requireAccepted && attempt.sendStatus !== 'accepted') ||
      attempt.captureState !== 'complete' ||
      !attempt.citationNos?.includes(item.n) ||
      !attempt.evidence.some((member) => {
        const target = member.evidenceRef
        return (
          member.citationNo === item.n &&
          member.contentHash === ref.contentHash &&
          target?.contentHash === ref.contentHash &&
          (target.type === 'evidence' && ref.type === 'evidence'
            ? target.evidenceId === ref.evidenceId
            : target.type === 'bundle' && ref.type === 'bundle' && target.bundleId === ref.bundleId)
        )
      })
    )
      throw new Error('EVIDENCE_SEND_UNPROVEN')
  }
}

function storeCitationEntry(connection: Database.Database, messageId: string, item: RegisteredCitationSnapshot) {
  const ref = item.snapshot.ref,
    evidenceId = ref.type === 'evidence' ? ref.evidenceId : null,
    bundleId = ref.type === 'bundle' ? ref.bundleId : null,
    entry = connection
      .prepare(
        "SELECT evidence_id,bundle_id,content_hash,retired FROM citation_entries WHERE scope_type='message' AND scope_id=? AND citation_no=?"
      )
      .get(messageId, item.n) as { evidence_id: string | null; bundle_id: string | null; content_hash: string; retired: number } | undefined
  if (entry) {
    if (
      entry.evidence_id !== evidenceId ||
      entry.bundle_id !== bundleId ||
      entry.content_hash !== ref.contentHash ||
      (entry.retired && !item.retired)
    )
      throw new Error('CITATION_ENTRY_IMMUTABLE')
    if (!entry.retired && item.retired)
      connection
        .prepare("UPDATE citation_entries SET retired=1 WHERE scope_type='message' AND scope_id=? AND citation_no=?")
        .run(messageId, item.n)
  } else
    connection
      .prepare(
        "INSERT INTO citation_entries(id,scope_type,scope_id,citation_no,evidence_id,bundle_id,content_hash,retired,created_at) VALUES(?,'message',?,?,?,?,?,?,?)"
      )
      .run(uuidv7(), messageId, item.n, evidenceId, bundleId, ref.contentHash, item.retired ? 1 : 0, Date.now())
}

/** Bundle inputs are source snapshots, not implicit final citations or model
 * sends. All bytes and membership commit with the message's namespace seal. */
function retainBundleSnapshot(
  reader: RequestReadSession,
  messageId: string,
  item: RegisteredCitationSnapshot,
  operation: 'accepted_citations' | 'registered_ledger'
): boolean {
  const snapshot = item.snapshot,
    ref = snapshot.ref,
    bundle = snapshot.bundle,
    members = snapshot.bundleMembers,
    connection = reader.connection
  assertCitationSnapshot(snapshot, reader)
  if (
    ref.type !== 'bundle' ||
    !bundle ||
    !members?.length ||
    ref.bundleId !== bundle.bundleId ||
    ref.contentHash !== bundle.contentHash ||
    members.length !== bundle.members.length
  )
    throw new Error('BUNDLE_BINDING_MISMATCH')
  if (snapshot.hit.parentType === 'web') return false
  const root = { vaultId: reader.vaultId, entityType: snapshot.hit.parentType, entityId: snapshot.hit.parentId },
    scope = authorizedPayloadScope(reader.authorize(root, 'persistence', { type: 'local' })),
    access = createKnowledgeAccess(connection, reader.vaultId)
  if (!scope) return false
  const stored = access.storedReadScope(
    { rootRef: root, conversationId: reader.conversationId, purpose: 'persistence', sink: { type: 'local' } },
    bundle.revisionId
  )
  if (!stored || payloadScopeKey(stored) !== payloadScopeKey(scope)) return false
  validateSendProof(messageId, item, operation === 'accepted_citations')
  if (payloadHash(snapshot.transportText) !== ref.contentHash || payloadHash(snapshot.hit.text) !== snapshot.originalTextHash)
    throw new Error('EVIDENCE_SNAPSHOT_HASH_MISMATCH')
  for (const [ordinal, member] of members.entries()) {
    assertCitationSnapshot(member, reader)
    const expected = bundle.members[ordinal],
      target = member.ref,
      selected = member.hit.evidence
    if (
      target.type !== 'evidence' ||
      expected.evidenceId !== target.evidenceId ||
      expected.identity.contentHash !== target.contentHash ||
      member.hit.parentType !== root.entityType ||
      member.hit.parentId !== root.entityId ||
      selected?.versionId !== bundle.revisionId
    )
      throw new Error('BUNDLE_MEMBER_BINDING_MISMATCH')
  }
  const kept = retainSnapshots(
    reader,
    messageId,
    members.map((member, ordinal) => ({ n: ordinal + 1, snapshot: member, attempts: [], retired: false })),
    'bundle_members'
  )
  if (members.some((member) => member.ref.type !== 'evidence' || !kept.has(member.ref.evidenceId)))
    throw new Error('BUNDLE_MEMBERS_NOT_RETAINED')
  const metadata = {
      schemaVersion: 'retained-citation-bundle-v1',
      messageId,
      bundleId: ref.bundleId,
      revisionId: bundle.revisionId,
      contentHash: ref.contentHash,
      originalTextHash: snapshot.originalTextHash,
      originalText: snapshot.originalTextHash === ref.contentHash ? null : snapshot.hit.text,
      memberRefs: members.map((member) => member.ref),
      memberMetadata: bundle.members.map(
        ({ metadata, trust, provenance, authorization, coverage, selection, fieldSelection, auxiliary }) => ({
          metadata,
          trust,
          provenance,
          authorization,
          coverage,
          selection,
          ...(fieldSelection ? { fieldSelection: { ...qualifyFieldSelection(fieldSelection, ''), unit: fieldSelection.unit } } : {}),
          auxiliary
        })
      )
    },
    body = Buffer.from(snapshot.transportText),
    auxiliary = Buffer.from(JSON.stringify(metadata)),
    relations = JSON.stringify(bundle.relations)
  try {
    const bodyId = putDerivedPayload(connection, scope, body),
      auxiliaryId = putDerivedPayload(connection, scope, auxiliary),
      scopeKey = payloadScopeKey(scope),
      old = connection.prepare('SELECT * FROM evidence_bundles WHERE id=?').get(ref.bundleId) as
        | {
            content_hash: string
            revision_id: string | null
            payload_scope_key: string | null
            body_payload_id: string | null
            auxiliary_payload_id: string | null
            relations: string
            availability: string
          }
        | undefined
    if (old) {
      if (
        old.content_hash !== ref.contentHash ||
        old.revision_id !== bundle.revisionId ||
        old.payload_scope_key !== scopeKey ||
        old.body_payload_id !== bodyId ||
        old.auxiliary_payload_id !== auxiliaryId ||
        old.relations !== relations ||
        old.availability !== 'available'
      )
        throw new Error('BUNDLE_IDENTITY_IMMUTABLE')
    } else {
      connection
        .prepare(
          "INSERT INTO evidence_bundles(id,content_hash,relations,created_at,revision_id,payload_scope_key,body_payload_id,auxiliary_payload_id,availability) VALUES(?,?,?,?,?,?,?,?,'available')"
        )
        .run(ref.bundleId, ref.contentHash, relations, Date.now(), bundle.revisionId, scopeKey, bodyId, auxiliaryId)
      members.forEach((member, ordinal) => {
        if (member.ref.type !== 'evidence') throw new Error('INVALID_BUNDLE_MEMBER')
        connection
          .prepare('INSERT INTO evidence_bundle_members(id,bundle_id,evidence_id,ordinal,created_at) VALUES(?,?,?,?,?)')
          .run(uuidv7(), ref.bundleId, member.ref.evidenceId, ordinal, Date.now())
      })
    }
    const recorded = connection
      .prepare('SELECT evidence_id,ordinal FROM evidence_bundle_members WHERE bundle_id=? ORDER BY ordinal')
      .all(ref.bundleId) as { evidence_id: string; ordinal: number }[]
    if (
      recorded.length !== members.length ||
      recorded.some(
        (row, index) =>
          row.ordinal !== index || members[index].ref.type !== 'evidence' || row.evidence_id !== bundle.members[index].evidenceId
      )
    )
      throw new Error('BUNDLE_MEMBER_BINDING_MISMATCH')
    storeCitationEntry(connection, messageId, item)
    return true
  } finally {
    body.fill(0)
    auxiliary.fill(0)
  }
}

function citationSnapshotReader() {
  return createCitationSnapshotReader({
    message: (connection, id) => chatStorage(connection).message(id),
    createKnowledgeAccess,
    readKnowledgeContextOwner,
    openEvidenceLifetime,
    hasFormalCitationSend,
    hasFormalAcceptedSend,
    authorizedWebEvidenceScope,
    readRetainedCitationLedger,
    historyEvidenceDependenciesReadable,
    messageEvidenceDependencies
  })
}

/** A read never upgrades a legacy/not-retained citation or writes a repair. */
export function currentCitationRetention(connection: Database.Database, messageId: string, citations: Citation[]): Citation[] {
  return citationSnapshotReader().currentCitationRetention(connection, messageId, citations)
}
export function readRetainedCitation(connection: Database.Database, messageId: string, citation: Citation) {
  return citationSnapshotReader().readRetainedCitation(connection, messageId, citation)
}
export function readRetainedRegisteredEvidence(connection: Database.Database, messageId: string, citationNo: number) {
  return citationSnapshotReader().readRetainedRegisteredEvidence(connection, messageId, citationNo)
}
