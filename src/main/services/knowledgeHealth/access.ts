import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { dialog } from 'electron'
import type { SourceRef } from '@shared/ragCore'
import { readQuery } from '../../db/readQuery'
import type { RootPayloadScope } from '../../db/derivedPayloads'
import { chatStorage, messageContextIds } from '../ai/chatStorage'
import { assertJobExecution } from '../jobExecutionAuthority'
import { assertEvaluationGenerationQueryOwner } from './evaluationExecution'
import { canUseNote, privateAttachmentsOf } from '../notePrivacy'
import { privateSourceAncestorsOf } from '../notePrivacyRead'
import { hasProjectReaderGrant, readerSourceAccessible } from '../projectReader'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { assertRegisteredKnowledgeConnection } from './vault'
import {
  canReadSource,
  conversationNoteIds,
  conversationProjectSources,
  hasPrivateAttachmentHistory,
  isProjectSource
} from '../attachmentsAccess'
import { evaluationJudgeSlotAllows, type EvaluationJudgeSlot } from './evaluationJudgeGrant'
import { createKnowledgePolicyEngine, type KnowledgePolicyRuntime } from './accessPolicyEngine'
import { readKnowledgeContextOwnerIn } from './contextOwnerRead'
import {
  authorizedPayloadScope,
  type KnowledgeAccess,
  type KnowledgeContextOwner as Owner,
  type NativeExportGrant
} from './accessPolicyTypes'
export { endpointIdentity, authorizedPayloadScope } from './accessPolicyTypes'
export type { AccessRequest, PolicyStamp, VisibleRootMetadata, KnowledgeAccess, NativeExportGrant } from './accessPolicyTypes'

/** Current identity comes from the actual live Main chat owner. */
export function readKnowledgeContextOwner(connection: Database.Database, id: string | null): Owner | null {
  return readKnowledgeContextOwnerIn(connection, id, (contextId) => chatStorage(connection).conversation(contextId))
}

const exportGrants = new WeakMap<
  NativeExportGrant,
  { connection: Database.Database; vaultId: string; root: SourceRef; epoch: number; expiresAt: number }
>()
export async function confirmNativeExport(
  connection: Database.Database,
  vaultId: string,
  root: SourceRef,
  evidenceCount: number
): Promise<NativeExportGrant | null> {
  const access = createKnowledgeAccess(connection, vaultId)
  const epoch = access.policyStamp().epoch
  const visible = access.visibleMetadata(root)
  if (!visible || visible.private || visible.aiExcluded) throw new Error('RESTRICTED')
  const answer = await dialog.showMessageBox({
    type: 'warning',
    title: '导出完整证据 / Export full evidence',
    message: '完整证据可能包含原文。仅在你确认的本地文件中保存。',
    detail: `Full evidence export: ${evidenceCount} evidence records. The default summary contains no body.`,
    buttons: ['取消 / Cancel', '导出完整证据 / Export full evidence'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  if (answer.response !== 1) return null
  if (access.policyStamp().epoch !== epoch || !access.visibleMetadata(root)) throw new Error('PERMISSION_CHANGED')
  const grant = Object.freeze({ token: randomUUID() })
  exportGrants.set(grant, { connection, vaultId, root: { ...root }, epoch, expiresAt: Date.now() + 5 * 60_000 })
  return grant
}

/** Main-process only. Never accept a renderer connection, boot registry, grants or allowIds. */
export function createKnowledgeAccess(connection: Database.Database, vaultId: string, exportGrant?: NativeExportGrant): KnowledgeAccess {
  return createKnowledgePolicy(connection, vaultId, exportGrant)
}
/** Main-owned evaluation receipt only; no renderer/tool input accepts a slot. */
export function createEvaluationJudgeAccess(connection: Database.Database, vaultId: string, slot: EvaluationJudgeSlot): KnowledgeAccess {
  return createKnowledgePolicy(connection, vaultId, undefined, false, slot)
}

/** The Main adapter retains the original live private, native consent, queue,
 * evaluation and staged-restore authorities; policy rules stay in one engine. */
function createKnowledgePolicy(
  connection: Database.Database,
  vaultId: string,
  exportGrant?: NativeExportGrant,
  stagedRetention = false,
  evaluationJudgeSlot?: EvaluationJudgeSlot
): KnowledgeAccess {
  const runtime: KnowledgePolicyRuntime = {
    assertVault: () => {
      if (stagedRetention) assertKnowledgeConnection(connection)
      else assertRegisteredKnowledgeConnection(connection, vaultId)
    },
    readKnowledgeContextOwner: (...args) => readKnowledgeContextOwner(...args),
    canUseNote: (...args) => canUseNote(...args),
    privateAttachmentsOf: (...args) => privateAttachmentsOf(...args),
    privateSourceAncestorsOf: (...args) => privateSourceAncestorsOf(...args),
    readerSourceAccessible: (...args) => readerSourceAccessible(...args),
    hasPrivateAttachmentHistory: (...args) => hasPrivateAttachmentHistory(...args),
    conversationNoteIds: (...args) => conversationNoteIds(...args),
    messageContextIds: (...args) => messageContextIds(...args),
    isProjectSource: (...args) => isProjectSource(...args),
    canReadSource: (...args) => canReadSource(...args),
    conversationProjectSources: (...args) => conversationProjectSources(...args),
    hasProjectReaderGrant: (...args) => hasProjectReaderGrant(...args),
    assertJobExecution: (...args) => {
      assertJobExecution(...args)
    },
    assertEvaluationGenerationQueryOwner: (...args) => {
      assertEvaluationGenerationQueryOwner(...args)
    },
    evaluationJudgeSlotAllows: (...args) => evaluationJudgeSlotAllows(...args),
    exportGrants: { get: (grant) => exportGrants.get(grant) }
  }
  return createKnowledgePolicyEngine(connection, vaultId, runtime, exportGrant, evaluationJudgeSlot)
}

/** Validate retained derived bytes in an attested private restore stage using the
 * actual persistence decision. This exposes no read/export/query grant and does
 * not register or publish the staging connection as a live vault. */
export function createStagedRetentionPolicy(
  connection: Database.Database
): (scope: RootPayloadScope, conversationId?: string | null) => boolean {
  const policy = createKnowledgePolicy(connection, 'restore-stage', undefined, true)
  return (scope, conversationId) => {
    const contexts =
      conversationId !== undefined
        ? [conversationId]
        : [
            null,
            ...(
              readQuery(
                connection,
                'SELECT id FROM conversations WHERE deleted_at IS NULL UNION SELECT id FROM decisions WHERE deleted_at IS NULL'
              ).all() as { id: string }[]
            ).map((row) => row.id)
          ]
    return contexts.some((conversationId) => {
      const grant = authorizedPayloadScope(
        policy.authorize({
          rootRef: { vaultId: 'restore-stage', entityType: scope.rootType, entityId: scope.rootId },
          conversationId,
          purpose: 'persistence',
          sink: { type: 'local' }
        })
      )
      if (!grant) return false
      if (scope.lifecycle === 'legacy-durable') return JSON.parse(grant.lifecycle)[0] === 'source'
      if (scope.lifecycle === 'legacy-attachment-local') return ['conversation', 'project'].includes(JSON.parse(grant.lifecycle)[0])
      return scope.lifecycle === grant.lifecycle
    })
  }
}
