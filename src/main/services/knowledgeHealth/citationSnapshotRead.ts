import type Database from 'better-sqlite3'
import type { Citation } from '@shared/types'
import {
  EvidenceBundleSchema,
  SourceSpanRefSchema,
  NativeEvidenceBindingSchema,
  WebEvidenceBindingSchema,
  type SourceSpanRef,
  type EvidenceRef
} from '@shared/ragCore'
import { payloadHash, payloadScopeKey, readDerivedPayload } from '../../db/derivedPayloads'
import { structuralSpan, qualifySpan, qualifyFieldSelection } from '../ai/representationEncoding'
import type { MessageRow } from '../ai/chatStorage'
import type { createKnowledgeAccess, readKnowledgeContextOwner } from './access'
import type { openEvidenceLifetime } from './lifecycle'
import type { hasFormalCitationSend, hasFormalAcceptedSend } from './evidenceTransportStore'
import type { authorizedWebEvidenceScope } from './webEvidenceAccess'
import type { readRetainedCitationLedger } from './citationLedgerReadModel'
import type { historyEvidenceDependenciesReadable, messageEvidenceDependencies } from '../ai/evidenceDependencies'

export interface CitationSnapshotReadRuntime {
  message(
    connection: Database.Database,
    id: string
  ): Pick<MessageRow, 'id' | 'conversationId' | 'role' | 'context' | 'citations'> | undefined
  createKnowledgeAccess: typeof createKnowledgeAccess
  readKnowledgeContextOwner: typeof readKnowledgeContextOwner
  openEvidenceLifetime: typeof openEvidenceLifetime
  hasFormalCitationSend: typeof hasFormalCitationSend
  hasFormalAcceptedSend: typeof hasFormalAcceptedSend
  authorizedWebEvidenceScope: typeof authorizedWebEvidenceScope
  readRetainedCitationLedger: typeof readRetainedCitationLedger
  historyEvidenceDependenciesReadable: typeof historyEvidenceDependenciesReadable
  messageEvidenceDependencies: typeof messageEvidenceDependencies
}

/** Shared retained-byte and identity validation. Callers supply actual read
 * owners; no Main database, producer, mutation or memory grant is imported. */
export function createCitationSnapshotReader(runtime: CitationSnapshotReadRuntime) {
  const {
    createKnowledgeAccess,
    readKnowledgeContextOwner,
    openEvidenceLifetime,
    hasFormalCitationSend,
    hasFormalAcceptedSend,
    authorizedWebEvidenceScope,
    readRetainedCitationLedger,
    historyEvidenceDependenciesReadable,
    messageEvidenceDependencies
  } = runtime

  function recordedCitation(connection: Database.Database, messageId: string, citation: Citation) {
    const binding = citation.binding
    if (binding?.state !== 'sent') throw new Error('EVIDENCE_NOT_RETAINED')
    const message = runtime.message(connection, messageId)
    if (!message || message.role !== 'assistant') throw new Error('EVIDENCE_OWNER_ENDED')
    const recorded = (JSON.parse(message.citations ?? '[]') as Citation[]).find((item) => item.n === citation.n)
    if (!recorded || recorded.binding?.state !== 'sent') throw new Error('EVIDENCE_NOT_IN_MESSAGE')
    if (
      recorded.parentType !== citation.parentType ||
      recorded.parentId !== citation.parentId ||
      recorded.ownerId !== citation.ownerId ||
      JSON.stringify(recorded.evidence) !== JSON.stringify(citation.evidence) ||
      JSON.stringify(recorded.binding.evidenceRef) !== JSON.stringify(binding.evidenceRef) ||
      recorded.binding.originalTextHash !== binding.originalTextHash ||
      JSON.stringify(recorded.binding.attempts) !== JSON.stringify(binding.attempts) ||
      (citation.parentType === 'web' &&
        (recorded.url !== citation.url ||
          recorded.snippetOnly !== citation.snippetOnly ||
          JSON.stringify(recorded.webOrigin) !== JSON.stringify(citation.webOrigin)))
    )
      throw new Error('EVIDENCE_METADATA_MISMATCH')
    return { message, binding }
  }

  function ownedCitation(connection: Database.Database, messageId: string, citation: Citation) {
    const { binding } = recordedCitation(connection, messageId, citation)
    if (binding.evidenceRef.type !== 'evidence' || citation.parentType === 'web' || !citation.evidence)
      throw new Error('EVIDENCE_NOT_RETAINED')
    return ownedSourceSnapshot(connection, messageId, {
      n: citation.n,
      ref: binding.evidenceRef,
      parentType: citation.parentType,
      parentId: citation.parentId,
      ownerId: citation.ownerId,
      originalTextHash: binding.originalTextHash,
      selected: citation.evidence
    })
  }
  type SourceSnapshotExpectation = {
    n: number
    ref: Extract<EvidenceRef, { type: 'evidence' }>
    parentType: 'source' | 'note'
    parentId: string
    ownerId: string
    originalTextHash: string
    selected: NonNullable<Citation['evidence']>
  }
  function ownedSourceSnapshot(connection: Database.Database, messageId: string, expected: SourceSnapshotExpectation) {
    const message = runtime.message(connection, messageId)
    if (!message || message.role !== 'assistant') throw new Error('EVIDENCE_OWNER_ENDED')
    const row = connection
      .prepare(
        `SELECT e.*,c.content_hash citation_hash,c.retired citation_retired FROM citation_entries c JOIN evidence_snapshots e ON e.id=c.evidence_id
    WHERE c.scope_type='message' AND c.scope_id=? AND c.citation_no=? AND e.id=?`
      )
      .get(messageId, expected.n, expected.ref.evidenceId) as
      | {
          id: string
          vault_id: string
          root_type: 'source' | 'note'
          root_id: string
          revision_id: string | null
          native_binding: string | null
          view: string
          spans: string
          content_hash: string
          citation_hash: string
          citation_retired: number
          payload_scope_key: string | null
          body_payload_id: string | null
          auxiliary_payload_id: string | null
          availability: string
          navigation_target: string
        }
      | undefined
    if (!row || row.content_hash !== expected.ref.contentHash || row.citation_hash !== row.content_hash || row.citation_retired)
      throw new Error('EVIDENCE_UNAVAILABLE')
    const target = JSON.parse(row.navigation_target)
    let nativeBinding: import('@shared/ragCore').NativeEvidenceBinding | null = null
    if (row.native_binding !== null) {
      try {
        nativeBinding = NativeEvidenceBindingSchema.parse(JSON.parse(row.native_binding))
      } catch {
        throw new Error('EVIDENCE_METADATA_MISMATCH')
      }
    }
    if (
      row.root_type !== expected.parentType ||
      row.root_id !== expected.parentId ||
      target.ownerId !== expected.ownerId ||
      expected.selected.bindingKind !== (nativeBinding ? 'transient_snapshot' : 'durable_manifest') ||
      expected.selected.versionId !== (nativeBinding?.snapshotId ?? row.revision_id) ||
      (nativeBinding !== null && (row.revision_id !== null || expected.selected.requestId !== nativeBinding.requestId))
    )
      throw new Error('EVIDENCE_METADATA_MISMATCH')
    const access = createKnowledgeAccess(connection, row.vault_id),
      input = {
        rootRef: { vaultId: row.vault_id, entityType: row.root_type, entityId: row.root_id },
        conversationId: message.conversationId,
        purpose: 'semantic_judgment' as const,
        sink: { type: 'local' as const }
      }
    const grant = access.authorize(input)
    if (grant.decision !== 'allowed') throw new Error('EVIDENCE_RESTRICTED')
    const scope = access.storedEvidenceReadScope(input, row.id)
    if (!scope || row.payload_scope_key !== payloadScopeKey(scope)) throw new Error('EVIDENCE_RESTRICTED')
    if (row.availability !== 'available' || !row.body_payload_id || !row.auxiliary_payload_id) throw new Error('EVIDENCE_UNAVAILABLE')
    return { row, input, scope, nativeBinding, expected }
  }

  function ownedBundleCitation(connection: Database.Database, messageId: string, citation: Citation) {
    const { message, binding } = recordedCitation(connection, messageId, citation)
    if (binding.evidenceRef.type !== 'bundle') throw new Error('EVIDENCE_NOT_RETAINED')
    const row = connection
      .prepare(
        `SELECT b.*,v.root_type,v.root_id,e.vault_id,c.content_hash citation_hash,c.retired citation_retired
      FROM citation_entries c JOIN evidence_bundles b ON b.id=c.bundle_id
      JOIN representation_revisions v ON v.id=b.revision_id
      JOIN evidence_bundle_members m ON m.bundle_id=b.id AND m.ordinal=0
      JOIN evidence_snapshots e ON e.id=m.evidence_id
      WHERE c.scope_type='message' AND c.scope_id=? AND c.citation_no=? AND b.id=?`
      )
      .get(messageId, citation.n, binding.evidenceRef.bundleId) as
      | {
          id: string
          vault_id: string
          root_type: 'source' | 'note'
          root_id: string
          revision_id: string
          content_hash: string
          citation_hash: string
          citation_retired: number
          payload_scope_key: string | null
          body_payload_id: string | null
          auxiliary_payload_id: string | null
          availability: string
          relations: string
        }
      | undefined
    if (!row || row.content_hash !== binding.evidenceRef.contentHash || row.citation_hash !== row.content_hash || row.citation_retired)
      throw new Error('EVIDENCE_UNAVAILABLE')
    if (row.root_type !== citation.parentType || row.root_id !== citation.parentId || citation.evidence || citation.ownerId)
      throw new Error('EVIDENCE_METADATA_MISMATCH')
    const access = createKnowledgeAccess(connection, row.vault_id),
      input = {
        rootRef: { vaultId: row.vault_id, entityType: row.root_type, entityId: row.root_id },
        conversationId: message.conversationId,
        purpose: 'semantic_judgment' as const,
        sink: { type: 'local' as const }
      }
    if (access.authorize(input).decision !== 'allowed') throw new Error('EVIDENCE_RESTRICTED')
    const scope = access.storedReadScope(input, row.revision_id)
    if (!scope || row.payload_scope_key !== payloadScopeKey(scope)) throw new Error('EVIDENCE_RESTRICTED')
    if (row.availability !== 'available' || !row.body_payload_id || !row.auxiliary_payload_id) throw new Error('EVIDENCE_UNAVAILABLE')
    if (
      connection
        .prepare(
          `SELECT 1 FROM evidence_bundle_members m JOIN evidence_snapshots e ON e.id=m.evidence_id
    WHERE m.bundle_id=? AND (e.availability!='available' OR e.body_payload_id IS NULL OR e.auxiliary_payload_id IS NULL
    OR e.revision_id!=? OR e.payload_scope_key IS NOT ?) LIMIT 1`
        )
        .get(row.id, row.revision_id, row.payload_scope_key)
    )
      throw new Error('EVIDENCE_UNAVAILABLE')
    return { row, input, scope }
  }

  /** A read never upgrades a legacy/not-retained citation or writes a repair. */
  function currentCitationRetention(connection: Database.Database, messageId: string, citations: Citation[]): Citation[] {
    return citations.map((citation) => {
      if (citation.binding?.state !== 'sent' || citation.binding.snapshotState === 'not_retained') return citation
      try {
        if (citation.parentType === 'web') readRetainedWebCitation(connection, messageId, citation)
        else if (citation.binding.evidenceRef.type === 'bundle') ownedBundleCitation(connection, messageId, citation)
        else ownedCitation(connection, messageId, citation)
        return { ...citation, binding: { ...citation.binding, snapshotState: 'available' as const } }
      } catch (error) {
        return {
          ...citation,
          binding: {
            ...citation.binding,
            snapshotState:
              error instanceof Error && error.message === 'EVIDENCE_RESTRICTED' ? ('restricted' as const) : ('unavailable' as const)
          }
        }
      }
    })
  }

  /** Historical text read. Formal certification is independently checked
   * against retained attempts; old snapshots retain only their message receipt. */
  function readRetainedCitation(connection: Database.Database, messageId: string, citation: Citation) {
    if (citation.parentType === 'web') return readRetainedWebCitation(connection, messageId, citation)
    if (citation.binding?.state === 'sent' && citation.binding.evidenceRef.type === 'bundle')
      return readRetainedBundleCitation(connection, messageId, citation)
    const owner = ownedCitation(connection, messageId, citation)
    return readOwnedSourceSnapshot(
      connection,
      messageId,
      owner,
      () => {
        ownedCitation(connection, messageId, citation)
      },
      () => hasFormalCitationSend(connection, messageId, owner.expected.n, owner.expected.ref)
    )
  }

  /** Message-owned accepted-range read. Callers supply a local number, never
   * a Citation DTO, raw evidence ID, source body or replacement authorization.
   * The real ledger and accepted send must issue the complete expectation. */
  function readRetainedRegisteredEvidence(connection: Database.Database, messageId: string, citationNo: number) {
    if (!Number.isSafeInteger(citationNo) || citationNo < 1) throw new Error('EVIDENCE_NOT_RETAINED')
    const issue = () => {
      const message = runtime.message(connection, messageId)
      if (!message || message.role !== 'assistant') throw new Error('EVIDENCE_OWNER_ENDED')
      if (!readKnowledgeContextOwner(connection, message.conversationId)) throw new Error('EVIDENCE_RESTRICTED')
      if (
        !messageEvidenceDependencies(message.context, messageId, connection) ||
        !historyEvidenceDependenciesReadable(message.context, message.conversationId, connection)
      )
        throw new Error('EVIDENCE_DEPENDENCIES_UNAVAILABLE')
      const ledger = readRetainedCitationLedger(connection, messageId),
        entry = ledger.ledger?.entries.find((entry) => entry.citationNo === citationNo)
      if (ledger.state !== 'available' || !entry || entry.retired || entry.target.type !== 'evidence')
        throw new Error('EVIDENCE_NOT_RETAINED')
      const row = connection
        .prepare(
          `SELECT e.*,c.retired citation_retired FROM citation_entries c JOIN evidence_snapshots e ON e.id=c.evidence_id
      WHERE c.scope_type='message' AND c.scope_id=? AND c.citation_no=? AND c.content_hash=e.content_hash AND e.id=?`
        )
        .get(messageId, citationNo, entry.target.evidenceId) as
        | {
            id: string
            vault_id: string
            root_type: string
            root_id: string
            content_hash: string
            citation_retired: number
            payload_scope_key: string | null
            auxiliary_payload_id: string | null
            availability: string
            provenance: string
            navigation_target: string
          }
        | undefined
      if (
        !row ||
        row.citation_retired ||
        row.content_hash !== entry.target.contentHash ||
        row.availability !== 'available' ||
        !row.auxiliary_payload_id ||
        !['source', 'note'].includes(row.root_type)
      )
        throw new Error('EVIDENCE_UNAVAILABLE')
      const parentType = row.root_type as 'source' | 'note',
        access = createKnowledgeAccess(connection, row.vault_id),
        input = {
          rootRef: { vaultId: row.vault_id, entityType: parentType, entityId: row.root_id },
          conversationId: message.conversationId,
          purpose: 'semantic_judgment' as const,
          sink: { type: 'local' as const }
        },
        scope = access.storedEvidenceReadScope(input, row.id)
      if (access.authorize(input).decision !== 'allowed' || !scope || payloadScopeKey(scope) !== row.payload_scope_key)
        throw new Error('EVIDENCE_RESTRICTED')
      const bytes = readDerivedPayload(connection, row.auxiliary_payload_id, scope)
      if (!bytes) throw new Error('EVIDENCE_UNAVAILABLE')
      try {
        const metadata = JSON.parse(bytes.toString()),
          provenance = JSON.parse(row.provenance),
          navigation = JSON.parse(row.navigation_target)
        if (
          metadata.schemaVersion !== 'retained-citation-snapshot-v1' ||
          metadata.messageId !== messageId ||
          metadata.evidenceId !== row.id ||
          metadata.contentHash !== row.content_hash ||
          metadata.rootType !== row.root_type ||
          metadata.rootId !== row.root_id ||
          metadata.ownerId !== navigation.ownerId ||
          metadata.originalTextHash !== provenance.originalTextHash ||
          !/^[a-f0-9]{64}$/.test(metadata.originalTextHash) ||
          !Array.isArray(metadata.selected?.nativeRefs)
        )
          throw new Error('EVIDENCE_METADATA_MISMATCH')
        const selected = {
          ...metadata.selected,
          nativeRefs: metadata.selected.nativeRefs.map((span: Parameters<typeof qualifySpan>[0]) =>
            SourceSpanRefSchema.parse(qualifySpan(span, row.vault_id))
          ),
          ...(metadata.selected.fieldSelection
            ? { fieldSelection: qualifyFieldSelection(metadata.selected.fieldSelection, row.vault_id) }
            : {})
        } as NonNullable<Citation['evidence']>
        if (!hasFormalAcceptedSend(connection, messageId, citationNo, entry.target, selected)) throw new Error('EVIDENCE_NOT_ACCEPTED')
        return ownedSourceSnapshot(connection, messageId, {
          n: citationNo,
          ref: entry.target,
          parentType,
          parentId: row.root_id,
          ownerId: navigation.ownerId,
          originalTextHash: metadata.originalTextHash,
          selected
        })
      } finally {
        bytes.fill(0)
      }
    }
    return connection.transaction(() => {
      const owner = issue(),
        snapshot = readOwnedSourceSnapshot(
          connection,
          messageId,
          owner,
          () => {
            if (JSON.stringify(issue().expected) !== JSON.stringify(owner.expected)) throw new Error('EVIDENCE_METADATA_MISMATCH')
          },
          () => hasFormalAcceptedSend(connection, messageId, citationNo, owner.expected.ref, owner.expected.selected)
        )
      if (snapshot.sendCertification !== 'formal_send_members') throw new Error('EVIDENCE_NOT_ACCEPTED')
      const { sendCertification: _finalCitationCertification, ...range } = snapshot
      return {
        ...range,
        acceptance: 'accepted_transport_member' as const,
        evidenceRef: owner.expected.ref,
        citationNo,
        rootRef: owner.input.rootRef,
        ownerId: owner.expected.ownerId
      }
    })()
  }

  /** Both final-citation and registered-range reads retain this byte/range
   * validator. Their separate issuers remain responsible for actual ownership. */
  function readOwnedSourceSnapshot(
    connection: Database.Database,
    messageId: string,
    owner: ReturnType<typeof ownedSourceSnapshot>,
    revalidate: () => void,
    formal: () => boolean
  ) {
    const { row, input, scope, nativeBinding, expected } = owner
    const lease = openEvidenceLifetime(connection, row.vault_id, row.id, input)
    let auxiliary: Buffer | null = null
    try {
      const body = lease.read()
      if (payloadHash(body) !== row.content_hash) throw new Error('EVIDENCE_HASH_MISMATCH')
      auxiliary = readDerivedPayload(connection, row.auxiliary_payload_id!, scope)
      if (!auxiliary) throw new Error('EVIDENCE_UNAVAILABLE')
      const metadata = JSON.parse(auxiliary.toString())
      if (
        metadata.schemaVersion !== 'retained-citation-snapshot-v1' ||
        metadata.messageId !== messageId ||
        metadata.evidenceId !== row.id ||
        metadata.contentHash !== row.content_hash ||
        metadata.rootType !== row.root_type ||
        metadata.rootId !== row.root_id ||
        metadata.selected?.versionId !== (nativeBinding?.snapshotId ?? row.revision_id) ||
        JSON.stringify(metadata.nativeBinding ?? null) !== JSON.stringify(nativeBinding) ||
        metadata.ownerId !== expected.ownerId ||
        metadata.originalTextHash !== expected.originalTextHash ||
        metadata.selected.unitId !== expected.selected.unitId ||
        (metadata.selected.textView ?? 'plain_text') !== (expected.selected.textView ?? 'plain_text') ||
        JSON.stringify(metadata.selected.fieldSelection) !==
          JSON.stringify(expected.selected.fieldSelection ? qualifyFieldSelection(expected.selected.fieldSelection, '') : undefined) ||
        JSON.stringify(metadata.selected.textRange) !== JSON.stringify(expected.selected.textRange)
      )
        throw new Error('EVIDENCE_METADATA_MISMATCH')
      const spans = metadata.selected.nativeRefs.map((span: Parameters<typeof qualifySpan>[0]) =>
        SourceSpanRefSchema.parse(qualifySpan(span, row.vault_id))
      )
      if (JSON.stringify(spans.map(structuralSpan)) !== row.spans) throw new Error('EVIDENCE_METADATA_MISMATCH')
      const sentText = body.toString(),
        originalText = metadata.originalText ?? sentText
      if (typeof originalText !== 'string' || payloadHash(originalText) !== metadata.originalTextHash)
        throw new Error('EVIDENCE_HASH_MISMATCH')
      lease.assertCurrent()
      revalidate()
      return {
        sentText,
        originalText,
        contentHash: row.content_hash,
        originalTextHash: metadata.originalTextHash as string,
        selected: {
          ...metadata.selected,
          nativeRefs: spans,
          ...(metadata.selected.fieldSelection
            ? { fieldSelection: qualifyFieldSelection(metadata.selected.fieldSelection, row.vault_id) }
            : {})
        } as NonNullable<Citation['evidence']>,
        bundle: null,
        nativeBinding,
        sendCertification: formal() ? ('formal_send_members' as const) : ('message_receipt_only' as const)
      }
    } finally {
      auxiliary?.fill(0)
      lease.release()
    }
  }

  function readRetainedWebCitation(connection: Database.Database, messageId: string, citation: Citation) {
    const { binding } = recordedCitation(connection, messageId, citation)
    if (binding.evidenceRef.type !== 'evidence') throw new Error('EVIDENCE_NOT_RETAINED')
    const row = connection
      .prepare(
        `SELECT e.*,c.retired FROM evidence_snapshots e JOIN citation_entries c ON c.evidence_id=e.id
    WHERE c.scope_type='message' AND c.scope_id=? AND c.citation_no=? AND e.id=? AND c.content_hash=e.content_hash`
      )
      .get(messageId, citation.n, binding.evidenceRef.evidenceId) as
      | {
          id: string
          vault_id: string
          root_type: string
          root_id: string
          revision_id: string | null
          native_binding: string | null
          web_binding: string | null
          payload_scope_key: string
          body_payload_id: string | null
          auxiliary_payload_id: string | null
          content_hash: string
          availability: string
          retired: number
          spans: string
          view: string
        }
      | undefined
    if (!row || row.retired || row.content_hash !== binding.evidenceRef.contentHash) throw new Error('EVIDENCE_UNAVAILABLE')
    if (
      row.root_type !== 'web' ||
      row.root_id !== row.id ||
      row.native_binding !== null ||
      row.revision_id !== null ||
      row.spans !== '[]' ||
      row.view !== 'web_capture'
    )
      throw new Error('EVIDENCE_METADATA_MISMATCH')
    const webBinding = WebEvidenceBindingSchema.parse(JSON.parse(row.web_binding!)),
      authorize = () => authorizedWebEvidenceScope(connection, row.vault_id, messageId, row.id, webBinding),
      scope = authorize()
    if (!scope || payloadScopeKey(scope) !== row.payload_scope_key) throw new Error('EVIDENCE_RESTRICTED')
    if (row.availability !== 'available' || !row.body_payload_id || !row.auxiliary_payload_id) throw new Error('EVIDENCE_UNAVAILABLE')
    let body: Buffer | null = null,
      auxiliary: Buffer | null = null
    try {
      body = readDerivedPayload(connection, row.body_payload_id, scope)
      auxiliary = readDerivedPayload(connection, row.auxiliary_payload_id, scope)
      if (!body || !auxiliary || payloadHash(body) !== row.content_hash) throw new Error('EVIDENCE_UNAVAILABLE')
      const metadata = JSON.parse(auxiliary.toString()),
        navigation = metadata.navigation
      if (
        metadata.schemaVersion !== 'retained-web-citation-v1' ||
        metadata.messageId !== messageId ||
        metadata.evidenceId !== row.id ||
        metadata.contentHash !== row.content_hash ||
        metadata.originalTextHash !== binding.originalTextHash ||
        typeof metadata.originalText !== 'string' ||
        payloadHash(metadata.originalText) !== binding.originalTextHash ||
        JSON.stringify(metadata.webBinding) !== JSON.stringify(webBinding) ||
        metadata.webInput?.vaultId !== row.vault_id ||
        metadata.webInput?.view !== webBinding.view ||
        metadata.webInput?.capturedInputHash !== webBinding.capturedInputHash ||
        !Array.isArray(metadata.webInput?.urls) ||
        !metadata.webInput.urls.includes(citation.url) ||
        navigation?.parentId !== citation.parentId ||
        navigation?.ownerId !== citation.ownerId ||
        navigation?.url !== citation.url ||
        navigation?.snippetOnly !== (citation.snippetOnly ?? false) ||
        JSON.stringify(navigation?.webOrigin) !== JSON.stringify(citation.webOrigin ?? null)
      )
        throw new Error('EVIDENCE_METADATA_MISMATCH')
      if (!authorize()) throw new Error('EVIDENCE_RESTRICTED')
      return {
        sentText: body.toString(),
        originalText: metadata.originalText as string,
        contentHash: row.content_hash,
        originalTextHash: binding.originalTextHash,
        selected: null,
        bundle: null,
        nativeBinding: null,
        webBinding,
        sendCertification: hasFormalCitationSend(connection, messageId, citation.n, binding.evidenceRef)
          ? ('formal_send_members' as const)
          : ('message_receipt_only' as const)
      }
    } finally {
      body?.fill(0)
      auxiliary?.fill(0)
    }
  }

  /** Inputs retain their own source identity and text; they are not invented
   * message citations or model sends. The derivation keeps its separate body. */
  function readRetainedBundleCitation(connection: Database.Database, messageId: string, citation: Citation) {
    const { row, input, scope } = ownedBundleCitation(connection, messageId, citation),
      leases: ReturnType<typeof openEvidenceLifetime>[] = [],
      buffers: Buffer[] = []
    const read = (id: string) => {
      const bytes = readDerivedPayload(connection, id, scope)
      if (!bytes) throw new Error('EVIDENCE_UNAVAILABLE')
      buffers.push(bytes)
      return bytes
    }
    try {
      const lease = openEvidenceLifetime(
        connection,
        row.vault_id,
        { type: 'bundle', bundleId: row.id, contentHash: row.content_hash },
        input
      )
      leases.push(lease)
      const body = lease.read(),
        sentText = body.toString(),
        metadata = JSON.parse(read(row.auxiliary_payload_id!).toString()),
        originalText = metadata.originalText ?? sentText
      if (
        metadata.schemaVersion !== 'retained-citation-bundle-v1' ||
        metadata.messageId !== messageId ||
        metadata.bundleId !== row.id ||
        metadata.revisionId !== row.revision_id ||
        metadata.contentHash !== row.content_hash ||
        citation.binding?.state !== 'sent' ||
        metadata.originalTextHash !== citation.binding.originalTextHash ||
        !Array.isArray(metadata.memberRefs) ||
        !Array.isArray(metadata.memberMetadata)
      )
        throw new Error('EVIDENCE_METADATA_MISMATCH')
      if (
        payloadHash(body) !== row.content_hash ||
        typeof originalText !== 'string' ||
        payloadHash(originalText) !== metadata.originalTextHash
      )
        throw new Error('EVIDENCE_HASH_MISMATCH')
      const members = connection
        .prepare(
          `SELECT e.*,m.ordinal FROM evidence_bundle_members m JOIN evidence_snapshots e ON e.id=m.evidence_id
        WHERE m.bundle_id=? ORDER BY m.ordinal`
        )
        .all(row.id) as {
        id: string
        ordinal: number
        vault_id: string
        root_type: string
        root_id: string
        revision_id: string
        view: string
        spans: string
        content_hash: string
        payload_scope_key: string | null
        auxiliary_payload_id: string | null
      }[]
      const refs = members.map((member) => ({ type: 'evidence' as const, evidenceId: member.id, contentHash: member.content_hash }))
      if (
        !members.length ||
        metadata.memberMetadata.length !== members.length ||
        JSON.stringify(refs) !== JSON.stringify(metadata.memberRefs)
      )
        throw new Error('BUNDLE_MEMBER_BINDING_MISMATCH')
      const bundle = EvidenceBundleSchema.parse({
        bundleId: row.id,
        revisionId: row.revision_id,
        contentHash: row.content_hash,
        relations: JSON.parse(row.relations),
        members: members.map((member, ordinal) => {
          if (
            member.ordinal !== ordinal ||
            member.vault_id !== row.vault_id ||
            member.root_type !== row.root_type ||
            member.root_id !== row.root_id ||
            member.revision_id !== row.revision_id ||
            member.payload_scope_key !== row.payload_scope_key ||
            !member.auxiliary_payload_id
          )
            throw new Error('BUNDLE_MEMBER_BINDING_MISMATCH')
          const lease = openEvidenceLifetime(connection, row.vault_id, member.id, input)
          leases.push(lease)
          const text = lease.read().toString(),
            auxiliary = JSON.parse(read(member.auxiliary_payload_id).toString()),
            original = auxiliary.originalText ?? text
          if (
            auxiliary.schemaVersion !== 'retained-citation-snapshot-v1' ||
            auxiliary.messageId !== messageId ||
            auxiliary.evidenceId !== member.id ||
            auxiliary.contentHash !== member.content_hash ||
            auxiliary.rootType !== row.root_type ||
            auxiliary.rootId !== row.root_id ||
            auxiliary.selected?.versionId !== row.revision_id ||
            auxiliary.selected.bindingKind !== 'durable_manifest' ||
            payloadHash(text) !== member.content_hash ||
            typeof original !== 'string' ||
            payloadHash(original) !== auxiliary.originalTextHash
          )
            throw new Error('BUNDLE_MEMBER_BINDING_MISMATCH')
          const spans: SourceSpanRef[] = auxiliary.selected.nativeRefs.map((span: Parameters<typeof qualifySpan>[0]) =>
            SourceSpanRefSchema.parse(qualifySpan(span, row.vault_id))
          )
          if (
            !spans.length ||
            spans.some((span) => span.view !== member.view) ||
            JSON.stringify(spans.map(structuralSpan)) !== member.spans
          )
            throw new Error('BUNDLE_MEMBER_BINDING_MISMATCH')
          const selection = metadata.memberMetadata[ordinal].selection,
            fieldSelection = metadata.memberMetadata[ordinal].fieldSelection,
            selected = auxiliary.selected,
            range = selected.textRange ?? { start: 0, end: original.length }
          if (
            selection !== undefined &&
            (selection?.unit?.kind !== selected.unitKind ||
              selection?.unit?.id !== selected.unitId ||
              selection?.textView !== (selected.textView ?? 'plain_text') ||
              selection?.textRange?.start !== range.start ||
              selection?.textRange?.end !== range.end)
          )
            throw new Error('BUNDLE_MEMBER_BINDING_MISMATCH')
          if (
            fieldSelection
              ? selection !== undefined ||
                selected.textRange !== undefined ||
                fieldSelection.unit?.kind !== selected.unitKind ||
                fieldSelection.unit?.id !== selected.unitId ||
                JSON.stringify(qualifyFieldSelection(fieldSelection, '')) !== JSON.stringify(selected.fieldSelection)
              : selected.fieldSelection !== undefined
          )
            throw new Error('BUNDLE_MEMBER_BINDING_MISMATCH')
          return {
            ...metadata.memberMetadata[ordinal],
            ...(fieldSelection
              ? { fieldSelection: { ...qualifyFieldSelection(fieldSelection, row.vault_id), unit: fieldSelection.unit } }
              : {}),
            evidenceId: member.id,
            identity: {
              rootRef: input.rootRef,
              snapshotHash: spans[0].sourceSnapshotHash,
              revisionId: row.revision_id,
              view: member.view,
              spans,
              contentHash: member.content_hash
            },
            originalTextHash: auxiliary.originalTextHash,
            text
          }
        })
      })
      const derived = JSON.parse(originalText)
      if (
        derived.kind !== 'derived_native_aggregate' ||
        derived.inputMembers !== members.length ||
        derived.aggregate?.complete !== true ||
        derived.orderedInputsHash !== payloadHash(JSON.stringify(refs))
      )
        throw new Error('BUNDLE_MEMBER_BINDING_MISMATCH')
      leases.forEach((lease) => lease.assertCurrent())
      ownedBundleCitation(connection, messageId, citation)
      return {
        sentText,
        originalText,
        contentHash: row.content_hash,
        originalTextHash: metadata.originalTextHash as string,
        selected: null,
        bundle,
        sendCertification: hasFormalCitationSend(connection, messageId, citation.n, {
          type: 'bundle',
          bundleId: row.id,
          contentHash: row.content_hash
        })
          ? ('formal_send_members' as const)
          : ('message_receipt_only' as const)
      }
    } finally {
      buffers.forEach((buffer) => buffer.fill(0))
      leases.forEach((lease) => lease.release())
    }
  }

  return { currentCitationRetention, readRetainedCitation, readRetainedRegisteredEvidence }
}
