import { v7 as uuidv7 } from 'uuid'
import { GovernanceReadInputSchema, LineagePageSchema } from '@shared/knowledgeGovernance'
import { GovernanceReadEngine } from './governanceReadEngine'
import type { VaultReadRequest, VaultReadData } from './vaultReadProtocol'
import { payloadHash } from '../../db/derivedPayloads'
import { createRegisteredChatRead } from './registeredChatRead'
import { createRegisteredTraceReader, createRegisteredPersistentTraceReader } from './registeredTraceReaders'
import { createRegisteredCitationReader } from './registeredTraceReaders'
import { readRegisteredSnapshot, type RegisteredReadVault } from './registeredReadSnapshot'
import { z } from 'zod'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { DuplicateReadEngine } from './duplicateReadEngine'
import { RepresentationRevisions } from '../ai/representationRevisions'
import type { StoredManifest, VaultRef } from '../ai/representationStore'
import { isRegisteredDomainOperation, type RegisteredDomainRequest, type RegisteredDomainResult } from './registeredDomainProtocol'
import { KnowledgeGapReadEngine } from './gapReadEngine'
import { readGovernanceGraphWindow } from './governanceGraphWindow'
import { stateStampIn } from './readModels'
import { readGovernanceCollectionWindow } from './governanceCollectionWindow'
import { createRegisteredClaimEngine } from './registeredEvidenceReads'

/** The domain algorithm reads real scoped rows, ordinary chat, retained traces
 * and independently validated retained source/bundle citation owners. */
export function readRegisteredGovernance(
  vault: RegisteredReadVault,
  request: NonNullable<VaultReadRequest['governance']>
): Pick<VaultReadData, 'stamp' | 'governance'> {
  const { connection, vaultId, access, assert } = vault
  const input = GovernanceReadInputSchema.parse(request.input)
  if (input.ref.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  if (input.cursor || !Number.isSafeInteger(request.offset) || request.offset < 0 || request.offset > 200000)
    throw new Error('INVALID_INPUT')
  if (typeof request.actor !== 'string' || !request.actor || request.actor.length > 128) throw new Error('RESTRICTED')
  let digest: string | undefined,
    nextOffset: number | null = null
  const unavailable = (): never => {
    throw new Error('RESTRICTED')
  }
  const chat = createRegisteredChatRead(connection, assert, (id) => {
    assert()
    if (id !== vaultId) throw new Error('WRONG_VAULT')
  })
  const trace = createRegisteredTraceReader(connection, vaultId, access, chat, assert, request.actor)
  const engine = new GovernanceReadEngine(connection, vaultId, request.actor, {
    assertNamespace: (_db, id) => {
      assert()
      if (id !== vaultId) throw new Error('WRONG_VAULT')
    },
    createAccess: () => access,
    readTrace: (_db, _id, input) => trace.detail(input),
    readMessage: (_db, id) => chat.messageMetadata(id),
    conversationIncognito: (_db, id) => chat.conversation(id)?.incognito,
    contextOwner: (_db, id) => chat.contextOwner(id),
    privateHistory: (id) => chat.privateHistory(id),
    readRetainedCitation: createRegisteredCitationReader(connection, vaultId, access, chat, assert),
    pageStart: (_db, stamp) => {
      digest = stamp
      return { offset: request.offset, expiresAt: Date.now() + 300000 }
    },
    nextPage: (_db, _stamp, window) => {
      nextOffset = window.offset
      // This child-local token is replaced by Main's connection-bound token.
      return uuidv7()
    }
  })
  const snapshot = readRegisteredSnapshot(connection, assert, () => {
    const page = request.kind === 'lineage' ? engine.lineage(input) : request.kind === 'history' ? engine.history(input) : unavailable()
    assert()
    // Restricted/broken subjects return before pagination and disclose no row set.
    if (!digest) digest = JSON.stringify([request.kind, input.ref, page.subject, page.coverage])
    const epoch = connection
      .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
      .get(input.ref.entityType, input.ref.entityId)
    const stamp = payloadHash(JSON.stringify([digest, access.policyStamp().epoch, epoch, access.visibleMetadata(input.ref)]))
    if (Buffer.byteLength(JSON.stringify(page)) > 1024 * 1024 - 4096) throw new Error('RESOURCE_LIMIT')
    return { stamp, governance: { kind: request.kind, page, nextOffset } }
  })
  const stamp = payloadHash(JSON.stringify([snapshot.value.stamp, snapshot.changeStamp]))
  if (request.expectedDigest && stamp !== request.expectedDigest) throw new Error('STALE_INPUT')
  return { ...snapshot.value, stamp }
}

class SnapshotRevisions extends RepresentationRevisions {
  getManifest(_ref: VaultRef): StoredManifest {
    throw new Error('READ_SNAPSHOT_REQUIRED')
  }
}

export function createRegisteredDuplicateEngine(
  vault: RegisteredReadVault,
  actor: string,
  paging?: { offset: number; next(offset: number): void }
) {
  const { connection, vaultId, access, assert } = vault
  const revisions = new SnapshotRevisions(connection, vaultId),
    engine = new DuplicateReadEngine(
      {
        connection,
        vaultId,
        readRuntime: {
          assertNamespace: assert,
          createAccess: () => {
            assert()
            return access
          },
          policy: () => {
            assert()
            return { epoch: access.policyStamp().epoch, connectionId: 'registered-readonly-v1' }
          },
          readSnapshotRevisionChunks: (revision, authority, ids) => {
            assert()
            return revisions.readSnapshotRevisionChunks(revision, authority, ids)
          },
          pageStart: () => ({ offset: paging?.offset ?? 0, expiresAt: Date.now() + 300000 }),
          nextPage: (_db, _key, window) => {
            paging?.next(window.offset)
            return 'registered-next-page'
          }
        }
      },
      actor
    )
  return engine
}

export function readRegisteredDuplicate(
  vault: RegisteredReadVault,
  request: RegisteredDomainRequest
): { domain: RegisteredDomainResult; stamp: string } {
  const { connection, vaultId, access, assert } = vault
  if (
    !Number.isSafeInteger(request.offset) ||
    request.offset < 0 ||
    request.offset > 200000 ||
    typeof request.actor !== 'string' ||
    !request.actor ||
    request.actor.length > 128
  )
    throw new Error('INVALID_INPUT')
  if (!isRegisteredDomainOperation(request.operation)) throw new Error('INVALID_INPUT')
  const input = healthInputs[request.operation].parse(request.input)
  if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  if ('cursor' in input && input.cursor) throw new Error('INVALID_INPUT')
  let nextOffset: number | null = null
  const engine = createRegisteredDuplicateEngine(vault, request.actor, {
    offset: request.offset,
    next: (offset) => {
      nextOffset = offset
    }
  })
  try {
    const captured = readRegisteredSnapshot(connection, assert, () => {
        const { vaultId: _vault, ...selector } = input
        switch (request.operation) {
          case 'readDuplicateUnits':
            return engine.units(selector)
          case 'readDuplicateUnitText':
            return engine.unitText(selector)
          case 'readDuplicateGroups':
            return engine.groups(selector)
          case 'readDuplicateGroupMembers':
            return engine.members(selector)
          case 'readDuplicateReviewHistory':
            return engine.history(selector)
          default:
            throw new Error('INVALID_INPUT')
        }
      }),
      snapshot = payloadHash(JSON.stringify([captured.changeStamp, access.policyStamp().epoch, request.operation, request.actor, input]))
    if (request.expectedSnapshot && request.expectedSnapshot !== snapshot) throw new Error('STALE_INPUT')
    const domain: RegisteredDomainResult = { operation: request.operation, value: captured.value, snapshot, nextOffset }
    if (Buffer.byteLength(JSON.stringify(domain)) > 1024 * 1024 - 4096) throw new Error('RESOURCE_LIMIT')
    return { domain, stamp: payloadHash(JSON.stringify(domain)) }
  } catch (cause) {
    if (cause instanceof z.ZodError || cause instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause })
    const code = cause instanceof Error ? cause.message : ''
    if (['DUPLICATE_GROUP_UNAVAILABLE', 'SELECTED_CHUNKS_UNAVAILABLE'].includes(code)) throw new Error('RESTRICTED', { cause })
    if (code === 'RETENTION_CHANGED') throw new Error('PERMISSION_CHANGED', { cause })
    throw cause
  }
}

export function createRegisteredGapEngine(
  vault: RegisteredReadVault,
  actor: string,
  paging?: { offset: number; next(offset: number): void }
) {
  const { connection, vaultId, access, assert } = vault
  const chat = createRegisteredChatRead(connection, assert, (id) => {
      assert()
      if (id !== vaultId) throw new Error('WRONG_VAULT')
    }),
    traces = createRegisteredPersistentTraceReader(connection, vaultId, access, chat, assert)
  return new KnowledgeGapReadEngine(
    {
      connection,
      vaultId,
      readRuntime: {
        assertNamespace: assert,
        policy: () => {
          assert()
          return { epoch: access.policyStamp().epoch, connectionId: 'registered-readonly-v1' }
        },
        readTrace: traces.readTrace,
        pageStart: () => ({ offset: paging?.offset ?? 0, expiresAt: Date.now() + 300000 }),
        nextPage: (_db, _key, window) => {
          paging?.next(window.offset)
          return 'registered-next-page'
        }
      }
    },
    actor
  )
}

export function readRegisteredGap(
  vault: RegisteredReadVault,
  request: RegisteredDomainRequest
): { domain: RegisteredDomainResult; stamp: string } {
  const { connection, vaultId, access, assert } = vault
  if (request.operation !== 'readKnowledgeGaps') throw new Error('INVALID_INPUT')
  if (
    !Number.isSafeInteger(request.offset) ||
    request.offset < 0 ||
    request.offset > 200000 ||
    typeof request.actor !== 'string' ||
    !request.actor ||
    request.actor.length > 128
  )
    throw new Error('INVALID_INPUT')
  const input = healthInputs.readKnowledgeGaps.parse(request.input)
  if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  if (input.cursor) throw new Error('INVALID_INPUT')
  let nextOffset: number | null = null
  const engine = createRegisteredGapEngine(vault, request.actor, {
      offset: request.offset,
      next: (value) => {
        nextOffset = value
      }
    }),
    captured = readRegisteredSnapshot(connection, assert, () => engine.read(input)),
    snapshot = payloadHash(JSON.stringify([captured.changeStamp, access.policyStamp().epoch, request.operation, request.actor, input]))
  if (request.expectedSnapshot && request.expectedSnapshot !== snapshot) throw new Error('STALE_INPUT')
  const domain: RegisteredDomainResult = { operation: request.operation, value: captured.value, snapshot, nextOffset }
  if (Buffer.byteLength(JSON.stringify(domain)) > 1024 * 1024 - 4096) throw new Error('RESOURCE_LIMIT')
  return { domain, stamp: payloadHash(JSON.stringify(domain)) }
}

/** Every emitted window is sampled and re-read with its actual lineage owners;
 * filesystem freshness never substitutes for those current permission checks. */
export function readRegisteredGovernanceGraph(vault: RegisteredReadVault, request: NonNullable<VaultReadRequest['governanceGraph']>) {
  const { connection, vaultId, access, assert } = vault
  const input = healthInputs.governanceView.parse(request.input)
  if (input.scope.type === 'current') throw new Error('READ_ONLY_SCOPE')
  if (input.scope.type === 'vault' && input.scope.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  if (typeof request.actor !== 'string' || !request.actor || request.actor.length > 128) throw new Error('RESTRICTED')
  const context = { connection, vaultId, access },
    read = readRegisteredSnapshot(connection, assert, () => {
      const window =
        input.kind !== 'graph_layers'
          ? readGovernanceCollectionWindow(
              context,
              input,
              request.actor,
              request.offset,
              {
                duplicate: input.kind === 'duplicates' ? createRegisteredDuplicateEngine(vault, request.actor) : undefined,
                conflict:
                  input.kind === 'conflicts' ? (id) => createRegisteredClaimEngine(vault, request.actor).conflictGovernance(id) : undefined,
                gap: input.kind === 'gaps' ? (id) => createRegisteredGapEngine(vault, request.actor).governance(id) : undefined
              },
              request.probeOnly
            )
          : readGovernanceGraphWindow(
              context,
              input,
              request.offset,
              (ref) => {
                const result = readRegisteredGovernance(vault, {
                  kind: 'lineage',
                  input: { ref },
                  actor: request.actor,
                  offset: 0
                })
                return LineagePageSchema.parse(result.governance?.page)
              },
              request.probeOnly
            )
      return { window, metadata: stateStampIn(context) }
    }),
    snapshot = payloadHash(JSON.stringify([read.changeStamp, read.value.metadata, request.actor]))
  if (request.expectedSnapshot && request.expectedSnapshot !== snapshot) throw new Error('STALE_INPUT')
  const governanceGraph = { snapshot, window: read.value.window }
  if (Buffer.byteLength(JSON.stringify(governanceGraph)) > 1024 * 1024 - 4096) throw new Error('RESOURCE_LIMIT')
  return { governanceGraph, stamp: payloadHash(JSON.stringify(governanceGraph)) }
}
