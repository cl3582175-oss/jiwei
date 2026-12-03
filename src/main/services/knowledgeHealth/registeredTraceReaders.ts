import type Database from 'better-sqlite3'
import type { KnowledgeAccess } from './accessPolicyTypes'
import type { createRegisteredChatRead } from './registeredChatRead'
import { readPersistentChatTrace, type PersistentTraceReadRuntime } from './persistentTraceRead'
import {
  assertTraceReadAuthorityIn,
  readRetentionPolicy,
  retainedTraceDescriptorIn,
  type TraceRetentionReadRuntime
} from './traceRetentionRead'
import { TraceReadEngine } from './traceReadEngine'
import { createCitationSnapshotReader, type CitationSnapshotReadRuntime } from './citationSnapshotRead'
import { openEvidenceLifetimeIn } from './evidenceLifetimeRead'
import { hasFormalCitationSend, hasFormalAcceptedSendIn } from './evidenceTransportRead'

/** Registered replay observes the same current grants and immutable bytes.
 * There is no memory registry, collector, model, queue or maintenance owner. */
export function createRegisteredPersistentTraceReader(
  connection: Database.Database,
  vaultId: string,
  access: KnowledgeAccess,
  chat: ReturnType<typeof createRegisteredChatRead>,
  assert: () => void,
  evaluationOwner?: TraceRetentionReadRuntime['assertEvaluationTraceOwner']
) {
  const authority: TraceRetentionReadRuntime = {
    access,
    contextOwner: (id) => chat.contextOwner(id),
    conversation: (id) => chat.conversation(id),
    message: (id) => chat.messageMetadata(id),
    privateHistory: (id) => chat.privateHistory(id),
    // An evaluation's actual confirmed read owner needs its own registered
    // adapter; its stored descriptor alone never proves current authority.
    assertEvaluationTraceOwner:
      evaluationOwner ??
      (() => {
        throw new Error('TRACE_OWNER_ENDED')
      })
  }
  const persistent: PersistentTraceReadRuntime = {
    policy: () => {
      assert()
      access.policyStamp()
      return readRetentionPolicy(connection)
    },
    descriptor: (row) => {
      assert()
      return retainedTraceDescriptorIn(connection, vaultId, row, authority)
    },
    assertAuthority: (retention) => {
      assert()
      assertTraceReadAuthorityIn(connection, vaultId, retention, authority)
    }
  }
  return Object.freeze({ readTrace: (id: string) => readPersistentChatTrace(connection, id, persistent), persistent })
}

export function createRegisteredTraceReader(
  connection: Database.Database,
  vaultId: string,
  access: KnowledgeAccess,
  chat: ReturnType<typeof createRegisteredChatRead>,
  assert: () => void,
  actor: string
) {
  const { persistent, readTrace } = createRegisteredPersistentTraceReader(connection, vaultId, access, chat, assert)
  return new TraceReadEngine(connection, vaultId, {
    createAccess: () => {
      assert()
      return access
    },
    readActor: () => actor,
    conversation: (id) => chat.conversation(id),
    message: (id) => chat.messageMetadata(id),
    privateHistory: (id) => chat.privateHistory(id),
    readTrace,
    descriptor: (row) => persistent.descriptor(row),
    retentionPolicy: () => persistent.policy()
  })
}

type CitationReader = ReturnType<typeof createCitationSnapshotReader>['readRetainedCitation']

const MAX_READ_BYTES = 8 * 1024 * 1024

/** Existing source/bundle citation owners, read on the registered snapshot.
 * Accepted ranges require explicit ordinary-message, dependency and ledger
 * owners. Web captures still require their own authority. */
export function createRegisteredCitationReadOwner(
  connection: Database.Database,
  vaultId: string,
  access: KnowledgeAccess,
  chat: ReturnType<typeof createRegisteredChatRead>,
  assert: () => void,
  accepted?: Pick<
    CitationSnapshotReadRuntime,
    'readRetainedCitationLedger' | 'historyEvidenceDependenciesReadable' | 'messageEvidenceDependencies'
  >
) {
  const charged = new Set<string>()
  let readBytes = 0
  const namespace = (db: Database.Database, id = vaultId) => {
    assert()
    if (db !== connection || id !== vaultId) throw new Error('WRONG_VAULT')
    if (!db.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
  }
  const unavailable = (): never => {
    namespace(connection)
    throw new Error('EVIDENCE_RESTRICTED')
  }
  // Inspect byte lengths before any retained body/auxiliary/attempt is loaded.
  // Limits cover the actual ordered bundle members, never caller counts.
  const preflight = (messageId: string, citationNo: number) => {
    let members = 0
    const payloads = connection
      .prepare(
        `
      WITH citation AS (SELECT evidence_id,bundle_id FROM citation_entries WHERE scope_type='message' AND scope_id=? AND citation_no=?),
      evidence AS (
        SELECT e.* FROM citation c JOIN evidence_snapshots e ON e.id=c.evidence_id
        UNION ALL SELECT e.* FROM citation c JOIN evidence_bundle_members m ON m.bundle_id=c.bundle_id JOIN evidence_snapshots e ON e.id=m.evidence_id
      ),
      snapshots AS (
        SELECT 'snapshot:'||e.id id,e.body_payload_id body,e.auxiliary_payload_id auxiliary,
          length(CAST(e.spans AS BLOB))+length(CAST(e.provenance AS BLOB))+length(CAST(e.navigation_target AS BLOB))+
          coalesce(length(CAST(e.native_binding AS BLOB)),0)+coalesce(length(CAST(e.web_binding AS BLOB)),0) n FROM evidence e
        UNION ALL SELECT 'bundle:'||b.id,b.body_payload_id,b.auxiliary_payload_id,length(CAST(b.relations AS BLOB))
          FROM citation c JOIN evidence_bundles b ON b.id=c.bundle_id
      )
      SELECT s.id,s.n FROM snapshots s
      UNION ALL SELECT p.id,length(p.bytes) n FROM snapshots s JOIN derived_payloads p ON p.id=s.body OR p.id=s.auxiliary LIMIT 30001
    `
      )
      .iterate(messageId, citationNo)
    for (const row of payloads) {
      if (++members > 30000) throw new Error('RESOURCE_LIMIT')
      const { id, n } = row as { id: string; n: number }
      if (charged.has(id)) continue
      if (!Number.isSafeInteger(n) || n < 0 || readBytes + n > MAX_READ_BYTES) throw new Error('RESOURCE_LIMIT')
      charged.add(id)
      readBytes += n
    }
    const attempts = connection
      .prepare(
        `
      SELECT a.id,length(CAST(a.truncation AS BLOB))+length(CAST(a.model_profile AS BLOB))+
        length(CAST(a.ordered_evidence_refs AS BLOB))+length(CAST(a.budget AS BLOB))+
        length(CAST(p.model_profile AS BLOB))+length(CAST(p.evidence_selection AS BLOB)) n
      FROM citation_entries c JOIN citation_send_members s ON s.citation_entry_id=c.id
      JOIN model_evidence_attempts a ON a.id=s.attempt_id JOIN rag_context_plans p ON p.id=a.context_plan_id AND p.run_id=a.run_id
      WHERE c.scope_type='message' AND c.scope_id=? AND c.citation_no=? LIMIT 10001
    `
      )
      .iterate(messageId, citationNo)
    let count = 0
    for (const row of attempts) {
      if (++count > 10000) throw new Error('RESOURCE_LIMIT')
      const { id, n } = row as { id: string; n: number },
        key = `attempt:${id}`
      if (charged.has(key)) continue
      if (!Number.isSafeInteger(n) || n < 0 || readBytes + n > MAX_READ_BYTES) throw new Error('RESOURCE_LIMIT')
      charged.add(key)
      readBytes += n
    }
  }
  const reader = createCitationSnapshotReader({
    message: (db, id) => {
      namespace(db)
      return chat.messageMetadata(id)
    },
    createKnowledgeAccess: (db, id, exportGrant) => {
      namespace(db, id)
      if (exportGrant) throw new Error('EVIDENCE_RESTRICTED')
      return access
    },
    readKnowledgeContextOwner: (db, id) => {
      namespace(db)
      return chat.contextOwner(id)
    },
    openEvidenceLifetime: (db, id, evidence, request, exportGrant) => {
      namespace(db, id)
      if (exportGrant) throw new Error('EVIDENCE_RESTRICTED')
      return openEvidenceLifetimeIn(db, id, evidence, request, {
        access,
        // This owner consumes and releases every lease synchronously within
        // readRegisteredSnapshot; no Main event/memory subscription is valid.
        observe: () => () => {}
      })
    },
    hasFormalCitationSend: (db, ...input) => {
      namespace(db)
      return hasFormalCitationSend(db, ...input)
    },
    hasFormalAcceptedSend: (db, messageId, citationNo, ref, selected) => {
      namespace(db)
      return hasFormalAcceptedSendIn(db, messageId, citationNo, ref, selected, (id) => chat.messageMetadata(id)?.context)
    },
    authorizedWebEvidenceScope: unavailable,
    readRetainedCitationLedger: accepted?.readRetainedCitationLedger ?? unavailable,
    historyEvidenceDependenciesReadable: accepted?.historyEvidenceDependenciesReadable ?? unavailable,
    messageEvidenceDependencies: accepted?.messageEvidenceDependencies ?? unavailable
  })
  const read: CitationReader = (db, messageId, citation) => {
    namespace(db)
    preflight(messageId, citation.n)
    return reader.readRetainedCitation(db, messageId, citation)
  }
  return {
    readRetainedCitation: read,
    readRetainedRegisteredEvidence: (db: Database.Database, messageId: string, citationNo: number) => {
      namespace(db)
      preflight(messageId, citationNo)
      return reader.readRetainedRegisteredEvidence(db, messageId, citationNo)
    }
  }
}

export function createRegisteredCitationReader(
  connection: Database.Database,
  vaultId: string,
  access: KnowledgeAccess,
  chat: ReturnType<typeof createRegisteredChatRead>,
  assert: () => void
) {
  return createRegisteredCitationReadOwner(connection, vaultId, access, chat, assert).readRetainedCitation
}
