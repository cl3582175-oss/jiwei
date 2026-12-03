import type Database from 'better-sqlite3'
import { readQuery } from '../../db/readQuery'
import { createKnowledgePolicyEngine, type KnowledgePolicyRuntime } from './accessPolicyEngine'
import { AccessRequestSchema, type AccessRequest, type KnowledgeAccess } from './accessPolicyTypes'
import { assertRegisteredRead } from './vaultRegistryRead'
import { evidenceRootReadableIn, type EvidenceReadPolicy } from '../dependencyPrivacyRead'
import { directNoteAllowedIn, directSourceAllowedIn } from '../directEvidenceAccess'
import { privateAttachmentsOf, privateSourceAncestorsOf } from '../notePrivacyRead'
import { noteEvidenceDependencyGraphs } from '../ai/evidenceDependencyRead'
import { sourceEvidenceDependencyGraphsIn, sourceEvidenceInputAllowedIn } from '../sourceEvidenceRead'
import { assertDependencyWebInputsIn } from '../ai/evidenceWebPolicy'
import { readStoredSettings } from '../settingsRead'
import { assertReadableUrlIn, isExcludedSourceUrlIn } from '../retrieval/pagePolicyRead'
import { createRegisteredChatRead } from './registeredChatRead'

/** Called only inside the isolated registered-vault owner. No renderer path,
 * scope, config object or retained authorization is an input to this factory. */
export function createRegisteredReadAccess(
  connection: Database.Database,
  configFile: string,
  vaultId: string,
  registryDigest: string
): KnowledgeAccess {
  const assert = () => {
    if (!connection.open || !connection.readonly || !connection.pragma('query_only', { simple: true })) throw new Error('READ_ONLY_SCOPE')
    assertRegisteredRead(connection, configFile, vaultId, registryDigest)
  }
  const namespace = (id: string) => {
    assert()
    if (id !== vaultId) throw new Error('WRONG_VAULT')
  }
  const blockedSites = () => readStoredSettings(connection).browser?.aiBlockedSites ?? []
  const chat = createRegisteredChatRead(connection, assert, namespace)
  const readPolicy: EvidenceReadPolicy = {
    directNoteAllowed: (id, _context, db) =>
      directNoteAllowedIn(
        db,
        id,
        (noteId) => privateAttachmentsOf(noteId, db, namespace),
        () => false
      ),
    directSourceAllowed: (id, _context, db) => directSourceAllowedIn(db, id, () => false),
    privateAttachmentsOf: (id, db) => privateAttachmentsOf(id, db, namespace),
    sourceEvidenceInputAllowed: (db, id) => sourceEvidenceInputAllowedIn(db, id, namespace, blockedSites),
    noteEvidenceDependencyGraphs,
    sourceEvidenceDependencyGraphs: (db, id) => sourceEvidenceDependencyGraphsIn(db, id, namespace),
    assertDependencyVault: (_db, root) => namespace(root.vaultId),
    assertDependencyWebInputs: (db, graph) =>
      assertDependencyWebInputsIn(db, graph, {
        assertNamespace: namespace,
        blockedSites,
        assertReadableUrl: (url) =>
          assertReadableUrlIn(url, {
            allowLocalFixture: false,
            blockedSites,
            isExcludedSourceUrl: (value) =>
              isExcludedSourceUrlIn(
                value,
                () => readQuery(db, 'SELECT url FROM sources WHERE ai_excluded=1').all() as { url: string | null }[]
              )
          })
      })
  }
  const unavailable = (): never => {
    assert()
    throw new Error('READ_ONLY_SCOPE')
  }
  const runtime: KnowledgePolicyRuntime = {
    assertVault: assert,
    assertReceiptNamespace: namespace,
    readKnowledgeContextOwner: (_db, id) => chat.contextOwner(id),
    canUseNote: (id, context, db) => evidenceRootReadableIn('note', id, context, db, readPolicy),
    canReadSource: (id, context, db) => evidenceRootReadableIn('source', id, context, db, readPolicy),
    privateAttachmentsOf: (id, db) => privateAttachmentsOf(id, db, namespace),
    privateSourceAncestorsOf: (id, db) => privateSourceAncestorsOf(id, db, namespace),
    readerSourceAccessible: () => false,
    hasPrivateAttachmentHistory: (id) => chat.privateHistory(id),
    conversationNoteIds: (id) => chat.noteIds(id),
    messageContextIds: (id, field) => chat.contextIds(id, field),
    isProjectSource: () => false,
    conversationProjectSources: (id, db) =>
      chat.projectSources(id).filter((item) => evidenceRootReadableIn(item.itemType, item.itemId, id, db, readPolicy)),
    hasProjectReaderGrant: () => false,
    assertJobExecution: unavailable,
    assertEvaluationGenerationQueryOwner: unavailable,
    evaluationJudgeSlotAllows: () => false,
    exportGrants: { get: () => undefined }
  }
  const engine = createKnowledgePolicyEngine(connection, vaultId, runtime)
  const localRead = (raw: AccessRequest): AccessRequest => {
    assert()
    const request = AccessRequestSchema.parse(raw)
    if (
      (request.conversationId && !chat.contextOwner(request.conversationId)) ||
      request.sink.type !== 'local' ||
      !['metadata', 'local_preview', 'semantic_judgment', 'reranking', 'evaluation_judge', 'persistence'].includes(request.purpose)
    )
      throw new Error('READ_ONLY_SCOPE')
    return request
  }
  return Object.freeze<KnowledgeAccess>({
    authorize: (request, expected) => engine.authorize(localRead(request), expected),
    storedReadScope: (request, revisionId) => engine.storedReadScope(localRead(request), revisionId),
    storedEvidenceReadScope: (request, evidenceId) => engine.storedEvidenceReadScope(localRead(request), evidenceId),
    visibleMetadata: (ref, context) => {
      assert()
      if (context && !chat.contextOwner(context)) throw new Error('READ_ONLY_SCOPE')
      return engine.visibleMetadata(ref, context)
    },
    listMetadata: (context) => {
      assert()
      if (context && !chat.contextOwner(context)) throw new Error('READ_ONLY_SCOPE')
      return engine.listMetadata(context)
    },
    policyStamp: engine.policyStamp,
    authorizeQuery: unavailable,
    inspectGenerationQuery: unavailable,
    authorizeWorkGenerationQuery: unavailable,
    authorizeEvaluationGenerationQuery: unavailable
  })
}
