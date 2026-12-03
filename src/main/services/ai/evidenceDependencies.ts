import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import {
  EvidenceDependencyGraphSchema,
  INPUT_LINEAGE_PROTOCOL,
  type EvidenceDependencyGraph,
  type Dependency,
  type EvidenceRootRef,
  type SourceRef
} from '@shared/ragCore'
import { assertCitationSnapshot, webCitationInput, type CitationEvidenceSnapshot } from '../knowledgeHealth/evidence'
import { assertOwnedReadSession, assertReadSessionStreamCurrent, type RequestReadSession } from './requestReadSession'
import { assertRegisteredKnowledgeConnection } from '../knowledgeHealth/vault'
import { payloadHash } from '../../db/derivedPayloads'
import { canReadSource } from '../attachmentsAccess'
import { canUseNote } from '../notePrivacy'
import { freeze } from './representationEncoding'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import type { OpenedRepresentationVault } from './representationStore'
import { sourceEvidenceDependencyGraphs } from '../sourceEvidence'
import { getSettings } from '../settings'
import { chatStorage } from './chatStorage'
import { createMessageEvidenceDependencyReader } from './messageEvidenceDependencyRead'
import { getSqlite } from '../../db'
import { assertCapturedWebInput, webInputAncestors, type WebInputCapture } from './webInputEvidence'
import { assertReadableUrl } from '../retrieval/pagePolicy'
import { webInputAllowedIn, assertDependencyWebInputsIn } from './evidenceWebPolicy'
import { currentInputGraph, uniqueDependencies, noteEvidenceDependencyGraphs, mergeEvidenceDependencies } from './evidenceDependencyRead'
export {
  noteEvidenceDependencyGraphs,
  dependencyEvidenceRoot,
  deriveEvidenceDependencies,
  mergeEvidenceDependencies,
  graphEvidenceRoots
} from './evidenceDependencyRead'

const mainMessageDependencyReads = createMessageEvidenceDependencyReader({
  message: (connection, id) => chatStorage(connection).message(id),
  assertDependencyWebInputs,
  assertDependencyVault,
  canReadSource,
  canUseNote
})
const ownedGraphs = new WeakMap<EvidenceDependencyGraph, RequestReadSession>()
/** A serialized or copied graph records provenance, but cannot authorize an
 * in-flight read owner's own mutation/reauthorization transition. */
export function assertOwnedEvidenceDependencies(reader: RequestReadSession, graph: EvidenceDependencyGraph): void {
  assertOwnedReadSession(reader)
  if (ownedGraphs.get(graph) !== reader) throw new Error('UNOWNED_EVIDENCE_DEPENDENCIES')
}

export function messageEvidenceDependencies(
  context: string | null,
  artifactRef?: string,
  connection?: Database.Database
): EvidenceDependencyGraph | null {
  return mainMessageDependencyReads.messageEvidenceDependencies(context, artifactRef, connection)
}

/** A screenshot shortcut question can quote generated OCR/reading output.
 * It is a provenance-bearing input even though its chat role is user. */
export function messageContextNeedsEvidence(context: string | null): boolean {
  try {
    const metadata = JSON.parse(context ?? '{}')
    return !!metadata.browserCaptureId || Object.hasOwn(metadata, 'evidenceDependencies')
  } catch {
    return true
  }
}

/** All registered inputs are a conservative dependency superset. Neither final
 * citation selection nor model compression may discard an input dependency. */
export function captureEvidenceDependencies(
  reader: RequestReadSession,
  artifactRef: string,
  snapshots: readonly CitationEvidenceSnapshot[],
  inherited: readonly (EvidenceDependencyGraph | null)[] = []
): EvidenceDependencyGraph {
  assertOwnedReadSession(reader)
  const dependencies: Dependency[] = [],
    seen = new Set<string>(),
    ancestors: EvidenceDependencyGraph[] = []
  let completeness: EvidenceDependencyGraph['completeness'] = 'complete'
  const add = (snapshot: CitationEvidenceSnapshot) => {
    const ref = snapshot.ref,
      key = ref.type === 'evidence' ? ref.evidenceId : ref.bundleId
    if (seen.has(key)) return
    seen.add(key)
    if (snapshot.bundleMembers) {
      snapshot.bundleMembers.forEach(add)
      return
    }
    if (snapshot.hit.parentType === 'web') {
      const input = webCitationInput(snapshot, reader)
      if (input) dependencies.push(...captureWebInputDependencies(reader, artifactRef, input).dependencies)
      else completeness = 'legacy_unknown'
      return
    }
    const selected = snapshot.hit.evidence
    if (snapshot.sourceState !== 'selected' || !selected) {
      completeness = 'legacy_unknown'
      return
    }
    assertCitationSnapshot(snapshot, reader)
    const rootRef = { vaultId: reader.vaultId, entityType: snapshot.hit.parentType, entityId: snapshot.hit.parentId },
      authorizationContext = reader.authorize(rootRef, 'semantic_judgment', { type: 'local' })
    if (authorizationContext.decision !== 'allowed') throw new Error('EVIDENCE_DEPENDENCY_RESTRICTED')
    ancestors.push(
      ...(rootRef.entityType === 'note'
        ? noteEvidenceDependencyGraphs(reader.connection, rootRef.entityId)
        : sourceEvidenceDependencyGraphs(reader.connection, rootRef.entityId))
    )
    dependencies.push({
      id: uuidv7(),
      artifactRef,
      parent: {
        type: 'snapshot',
        rootRef,
        evidenceRef: ref,
        bindingKind: selected.bindingKind,
        versionId: selected.versionId,
        originalTextHash: snapshot.originalTextHash
      },
      purpose: authorizationContext.purpose,
      authorizationContext,
      policyEpoch: authorizationContext.policyEpoch,
      state: 'valid'
    })
  }
  snapshots.forEach(add)
  for (const graph of [...ancestors, ...inherited]) {
    if (!graph) {
      completeness = 'legacy_unknown'
      continue
    }
    const actual = currentInputGraph(graph)
    if (actual.completeness !== 'complete') completeness = 'legacy_unknown'
    dependencies.push(...actual.dependencies.map((dependency) => ({ ...dependency, id: uuidv7(), artifactRef })), {
      id: uuidv7(),
      artifactRef,
      parent: { type: 'artifact', artifactRef: actual.artifactRef },
      purpose: 'generation',
      authorizationContext: null,
      policyEpoch: null,
      state: 'valid'
    })
  }
  const graph = freeze(
    EvidenceDependencyGraphSchema.parse({
      artifactRef,
      dependencies: uniqueDependencies(dependencies),
      completeness,
      inputProtocol: INPUT_LINEAGE_PROTOCOL
    })
  )
  ownedGraphs.set(graph, reader)
  return graph
}

/** Pending/resolved proposals and original Yjs metadata are both authoritative
 * provenance owners. Removing one local view cannot erase the other. */
/** Stored local input metadata has a real owner but is not a verified original
 * quotation. This records facts only; it issues no owned read/mutation grant. */
export function captureRootMetadataDependencies(
  opened: OpenedRepresentationVault,
  artifactRef: string,
  rootRef: SourceRef,
  metadata: unknown,
  conversationId: string | null = null
): EvidenceDependencyGraph {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (rootRef.vaultId !== opened.vaultId || !['note', 'source'].includes(rootRef.entityType)) throw new Error('INVALID_METADATA_ROOT')
  const authorizationContext = createKnowledgeAccess(opened.connection, opened.vaultId).authorize({
      rootRef,
      conversationId,
      purpose: 'local_preview',
      sink: { type: 'local' }
    }),
    graph = EvidenceDependencyGraphSchema.parse({
      artifactRef,
      inputProtocol: INPUT_LINEAGE_PROTOCOL,
      completeness: authorizationContext.decision === 'allowed' ? 'complete' : 'legacy_unknown',
      dependencies: [
        {
          id: uuidv7(),
          artifactRef,
          parent: { type: 'root_metadata', rootRef, capturedMetadataHash: payloadHash(JSON.stringify(metadata)) },
          purpose: authorizationContext.purpose,
          authorizationContext,
          policyEpoch: authorizationContext.policyEpoch,
          state:
            authorizationContext.decision === 'allowed'
              ? 'valid'
              : authorizationContext.sourceClass === 'deleted'
                ? 'deleted'
                : 'restricted'
        }
      ]
    })
  return mergeEvidenceDependencies(artifactRef, [
    graph,
    ...(authorizationContext.decision === 'allowed'
      ? rootRef.entityType === 'note'
        ? noteEvidenceDependencyGraphs(opened.connection, rootRef.entityId)
        : sourceEvidenceDependencyGraphs(opened.connection, rootRef.entityId)
      : [])
  ])
}

/** Scope-owned metadata only. The local preview receipt cannot itself grant AI
 * input use, so retain a fresh semantic permission check and the actual reader. */
export function captureScopedRootMetadataInput(reader: RequestReadSession, rootRef: SourceRef, metadata: unknown) {
  assertOwnedReadSession(reader)
  if (
    !reader.domainRoots.some(
      (root) => root.vaultId === rootRef.vaultId && root.entityType === rootRef.entityType && root.entityId === rootRef.entityId
    )
  )
    throw new Error('SOURCE_METADATA_INPUT_UNAVAILABLE')
  const access = createKnowledgeAccess(reader.connection, reader.vaultId),
    assertCurrent = (streaming = false) => {
      // A committed digest handoff may release body reading. It cannot bypass
      // current metadata permission or restore that reader for a model send.
      if (getSqlite() !== reader.connection || !reader.connection.open) throw new Error('SOURCE_METADATA_INPUT_UNAVAILABLE')
      if (!reader.released) {
        if (streaming) assertReadSessionStreamCurrent(reader)
        else reader.assertCurrent()
      }
      if (
        access.authorize({ rootRef, conversationId: reader.conversationId, purpose: 'semantic_judgment', sink: { type: 'local' } })
          .decision !== 'allowed'
      )
        throw new Error('SOURCE_METADATA_INPUT_UNAVAILABLE')
    }
  assertCurrent()
  return {
    graph: captureRootMetadataDependencies(
      { connection: reader.connection, vaultId: reader.vaultId },
      uuidv7(),
      rootRef,
      metadata,
      reader.conversationId
    ),
    assertCurrent: () => assertCurrent(),
    assertStreamCurrent: () => assertCurrent(true)
  }
}

function webInputAllowed(connection: Database.Database, url: string): boolean {
  return webInputAllowedIn(url, () => getSettings(connection).browser?.aiBlockedSites ?? [])
}

/** Real public search/page input ownership remains separate from native-source
 * authorization and from transport acceptance or semantic correctness. */
export function captureWebInputDependencies(
  reader: RequestReadSession,
  artifactRef: string,
  input: WebInputCapture
): EvidenceDependencyGraph {
  const parent = assertCapturedWebInput(reader, input),
    policy = reader.connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number },
    primitive = freeze(
      EvidenceDependencyGraphSchema.parse({
        artifactRef,
        inputProtocol: INPUT_LINEAGE_PROTOCOL,
        completeness: 'complete',
        dependencies: [
          {
            id: uuidv7(),
            artifactRef,
            parent,
            purpose: 'generation',
            authorizationContext: null,
            policyEpoch: policy.epoch,
            state: 'valid'
          }
        ]
      })
    )
  const graph = mergeEvidenceDependencies(artifactRef, [primitive, ...webInputAncestors(reader, input)])
  ownedGraphs.set(graph, reader)
  return graph
}

/** Main-owned public web input metadata, not a quotation, synthetic evidence ID,
 * browser grant or permission to fetch. The actual producer still owns its view. */
export function captureWebMetadataDependencies(
  opened: OpenedRepresentationVault,
  artifactRef: string,
  url: string,
  metadata: unknown
): EvidenceDependencyGraph {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (!webInputAllowed(opened.connection, url)) throw new Error('EVIDENCE_DEPENDENCY_RESTRICTED')
  const policy = opened.connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }
  return freeze(
    EvidenceDependencyGraphSchema.parse({
      artifactRef,
      inputProtocol: INPUT_LINEAGE_PROTOCOL,
      completeness: 'complete',
      dependencies: [
        {
          id: uuidv7(),
          artifactRef,
          parent: { type: 'web_metadata', vaultId: opened.vaultId, url, capturedMetadataHash: payloadHash(JSON.stringify(metadata)) },
          purpose: 'metadata',
          authorizationContext: null,
          policyEpoch: policy.epoch,
          state: 'valid'
        }
      ]
    })
  )
}

/** Every dependency consumer checks these retained public-input policies as well
 * as note/source roots; an artifact link cannot erase an inherited web origin. */
export function assertDependencyWebInputs(connection: Database.Database, graph: EvidenceDependencyGraph): void {
  assertDependencyWebInputsIn(connection, graph, {
    assertNamespace: (vaultId) => assertRegisteredKnowledgeConnection(connection, vaultId),
    assertReadableUrl: (url) => assertReadableUrl(url, connection),
    blockedSites: () => getSettings(connection).browser?.aiBlockedSites ?? []
  })
}

/** A copied artifact gets new edge identities and an explicit parent link. It
 * inherits provenance facts, never cached permission to reuse the parent. */
/** Verifies the stored namespace against the actual opened registered file;
 * a matching root ID in another vault never restores this dependency. */
export function assertDependencyVault(connection: Database.Database, root: EvidenceRootRef): void {
  assertRegisteredKnowledgeConnection(connection, root.vaultId)
}

/** Main keeps its existing scoped/private read owners; attested readers supply
 * their own actual registered owners to the same read-only algorithm. */
export function historyEvidenceDependenciesReadable(
  context: string | null,
  conversationId: string,
  connection: Database.Database,
  explicitLocalSave = false
): boolean {
  return mainMessageDependencyReads.historyEvidenceDependenciesReadable(context, conversationId, connection, explicitLocalSave)
}
