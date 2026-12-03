import { INPUT_LINEAGE_PROTOCOL, type EvidenceDependencyGraph } from '@shared/ragCore'
import type { Memory } from '@shared/types'
import type { ActionItem } from '@shared/types'
import { admitActionEvidence, type ActionEvidenceInput } from './actionEvidence'
import { captureInsightEvidence } from './insightEvidence'
import type { Insight } from '@shared/types'
import { getSqlite } from '../db'
import { payloadHash } from '../db/derivedPayloads'
import { profileDb } from '../db/profile'
import { newId } from '../lib/ids'
import { canReadSource } from './attachmentsAccess'
import { canUseNote } from './notePrivacy'
import { getMemory } from './memory'
import { memoryEvidenceGraph } from './memoryEvidence'
import { conceptEvidenceGraph, getConcept } from './learner'
import { currentRepresentationVault } from './ai/requestReader'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies, noteEvidenceDependencyGraphs } from './ai/evidenceDependencies'
import { createKnowledgeAccess } from './knowledgeHealth/access'
import { assertRegisteredKnowledgeConnection } from './knowledgeHealth/vault'
import { feynmanReportEvidence, parseMeta } from './feynman'
import { chatStorage } from './ai/chatStorage'

/** Main-owned capture of the stored metadata views actually used by reflection.
 * A quote stored in an annotation or a projected cue is not an original-source
 * snapshot. Its owner and transitive provenance still govern every reuse. */
export function createReflectionEvidenceScope(includePersonal = true) {
  const opened = currentRepresentationVault(),
    connection = opened.connection,
    personal = profileDb(),
    access = createKnowledgeAccess(connection, opened.vaultId),
    artifactRef = newId(),
    parents: EvidenceDependencyGraph[] = [],
    checks = new Map<string, () => void>(),
    fingerprints = new Map<string, string>(),
    roots = new Map<string, { rootRef: { vaultId: string; entityType: 'note' | 'source'; entityId: string }; values: unknown[] }>(),
    actionInputs = new Map<string, ActionEvidenceInput>()
  let omissions = false
  let checkedState: string | null = null
  const databaseState = (): string =>
    JSON.stringify([
      connection.prepare('SELECT total_changes() n').get(),
      connection.pragma('data_version', { simple: true }),
      personal.prepare('SELECT total_changes() n').get(),
      personal.pragma('data_version', { simple: true })
    ])
  const watch = (key: string, read: () => unknown): void => {
    if (checks.has(key)) return
    checkedState = null
    const captured = payloadHash(JSON.stringify(read()) ?? 'undefined')
    fingerprints.set(key, captured)
    checks.set(key, () => {
      if (payloadHash(JSON.stringify(read()) ?? 'undefined') !== captured) throw new Error('REFLECTION_INPUT_UNAVAILABLE')
    })
  }
  const allowed = (type: 'note' | 'source', id: string): boolean =>
    // Reflection is a global learning summary. Project/private grants in its
    // conversation must not widen which personal records may enter it.
    type === 'note' ? canUseNote(id, null, connection) : canReadSource(id, null, connection)
  const memoryValue = (memory: Memory | null) =>
    memory && [memory.id, memory.kind, memory.content, memory.origin, memory.status, memory.projectId, memory.updatedAt, memory.evidence]
  const scope = {
    /** Reuse main-owned captured facts and their live guard. This is provenance
     * only; it does not issue a request-reader or write capability. */
    include(key: string, input: { graph: EvidenceDependencyGraph; snapshotHash: string; assertCurrent(): void }): void {
      const existing = fingerprints.get(key)
      if (existing && existing !== input.snapshotHash) throw new Error('REFLECTION_INPUT_UNAVAILABLE')
      if (existing) return
      input.assertCurrent()
      parents.push(input.graph)
      fingerprints.set(key, input.snapshotHash)
      checks.set(key, input.assertCurrent)
      checkedState = null
    },
    insight(value: Insight): boolean {
      const captured = captureInsightEvidence(value.id)
      if (!captured || Object.entries(value).some(([key, expected]) => captured.value[key as keyof Insight] !== expected))
        return scope.omit()
      parents.push(captured.graph)
      checkedState = null
      fingerprints.set('insight:' + value.id, captured.snapshotHash)
      checks.set('insight:' + value.id, captured.assertCurrent)
      return true
    },
    action(value: ActionItem): boolean {
      const captured = admitActionEvidence(value)
      if (!captured) return scope.omit()
      parents.push(captured.graph)
      actionInputs.set(value.id, captured)
      checkedState = null
      fingerprints.set('action:' + value.id, captured.snapshotHash)
      checks.set('action:' + value.id, captured.assertCurrent)
      return true
    },
    get actionInputs(): readonly ActionEvidenceInput[] {
      return [...actionInputs.values()]
    },
    root(type: 'note' | 'source', id: string, value: unknown): boolean {
      if (!allowed(type, id)) {
        omissions = true
        return false
      }
      checkedState = null
      const rootRef = { vaultId: opened.vaultId, entityType: type, entityId: id },
        key = JSON.stringify(rootRef),
        entry = roots.get(key)
      if (entry) entry.values.push(value)
      else {
        roots.set(key, { rootRef, values: [value] })
        watch(key, () => [
          type === 'note'
            ? connection
                .prepare('SELECT id,title,edited_at,updated_at,ai_excluded,user_ai_excluded,deleted_at FROM notes WHERE id=?')
                .get(id)
            : connection.prepare('SELECT id,title,url,space,updated_at,ai_excluded,deleted_at FROM sources WHERE id=?').get(id),
          connection.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?').get(type, id)
        ])
        if (type === 'note') parents.push(...noteEvidenceDependencyGraphs(connection, id))
      }
      return true
    },
    memory(memory: Memory): boolean {
      const graph = includePersonal && memory.projectId === null && memory.status === 'active' ? memoryEvidenceGraph(memory) : null
      if (!graph) {
        omissions = true
        return false
      }
      parents.push(graph)
      checkedState = null
      watch('memory:' + memory.id, () => memoryValue(getMemory(memory.id)))
      checks.set('memory-access:' + memory.id, () => {
        if (!memoryEvidenceGraph(memory)) throw new Error('REFLECTION_INPUT_UNAVAILABLE')
      })
      return true
    },
    concept(id: string): boolean {
      const graph = includePersonal ? conceptEvidenceGraph(id) : null
      if (!graph) {
        omissions = true
        return false
      }
      parents.push(graph)
      checkedState = null
      watch('concept:' + id, () => [
        getConcept(id),
        profileDb().prepare('SELECT id,evidence FROM concept_events WHERE concept_id=? ORDER BY id').all(id)
      ])
      checks.set('concept-access:' + id, () => {
        if (!conceptEvidenceGraph(id)) throw new Error('REFLECTION_INPUT_UNAVAILABLE')
      })
      return true
    },
    feynman(id: string): boolean {
      const conversation = chatStorage(connection).conversation(id),
        meta = parseMeta(conversation?.meta ?? null),
        graph = includePersonal && conversation?.kind === 'feynman' && !conversation.incognito && meta ? feynmanReportEvidence(meta) : null
      if (!graph) return scope.omit()
      parents.push(graph)
      checkedState = null
      watch('feynman:' + id, () => {
        const current = chatStorage(connection).conversation(id)
        return current ? [current.meta, current.kind, current.incognito] : null
      })
      return true
    },
    watch,
    omit(): false {
      omissions = true
      return false
    },
    get omissions(): boolean {
      return omissions
    },
    get fingerprint(): string {
      return payloadHash(JSON.stringify([opened.vaultId, [...fingerprints], [...roots], parents]))
    },
    dependencies(): EvidenceDependencyGraph {
      const metadata: EvidenceDependencyGraph = {
        artifactRef,
        completeness: 'complete',
        inputProtocol: INPUT_LINEAGE_PROTOCOL,
        dependencies: [...roots.values()].map(({ rootRef, values }) => {
          const authorizationContext = access.authorize({ rootRef, purpose: 'semantic_judgment', sink: { type: 'local' } })
          if (authorizationContext.decision !== 'allowed') throw new Error('REFLECTION_INPUT_UNAVAILABLE')
          return {
            id: newId(),
            artifactRef,
            parent: { type: 'root_metadata', rootRef, capturedMetadataHash: payloadHash(JSON.stringify(values)) },
            purpose: authorizationContext.purpose,
            authorizationContext,
            policyEpoch: authorizationContext.policyEpoch,
            state: 'valid'
          }
        })
      }
      return mergeEvidenceDependencies(artifactRef, [metadata, ...parents])
    },
    assertCurrent(): void {
      if (getSqlite() !== connection || profileDb() !== personal) throw new Error('REFLECTION_INPUT_UNAVAILABLE')
      assertRegisteredKnowledgeConnection(connection, opened.vaultId)
      // Poll both owners for same-connection and external-connection writes.
      // Unchanged storage needs no repeated Yjs/ancestry decoding per token.
      const state = databaseState()
      if (state === checkedState) return
      for (const { rootRef } of roots.values())
        if (!allowed(rootRef.entityType, rootRef.entityId)) throw new Error('REFLECTION_INPUT_UNAVAILABLE')
      for (const check of checks.values()) check()
      if (parents.some((graph) => !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)))
        throw new Error('REFLECTION_INPUT_UNAVAILABLE')
      if (databaseState() !== state) throw new Error('REFLECTION_INPUT_UNAVAILABLE')
      checkedState = state
    }
  }
  return scope
}

export type ReflectionEvidenceScope = ReturnType<typeof createReflectionEvidenceScope>
