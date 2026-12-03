import { AuthorizationContextSchema, type Dependency, type EvidenceDependencyGraph, type AuthorizationContext } from '@shared/ragCore'
import type { SearchHit } from '@shared/types'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { assertOwnedReadSession, type RequestReadSession } from './requestReadSession'
import { freeze } from './representationEncoding'
import { readKnowledgeContextOwner } from '../knowledgeHealth/access'

/** A public input fact, not a SourceIR revision, citation or fetch permission.
 * Only the actual main-process producer and its live reader own this receipt. */
export type WebInputCapture = Extract<Dependency['parent'], { type: 'web_input' }>
interface Owner {
  reader: RequestReadSession
  value: object
  capture: WebInputCapture
  inherited: readonly EvidenceDependencyGraph[]
  assertCurrent(): void
}
const producers = new WeakMap<object, Owner>(),
  captures = new WeakMap<WebInputCapture, Owner>(),
  hits = new WeakMap<SearchHit, { owner: Owner; hash: string }>()

function assertOwner(owner: Owner): void {
  assertOwnedReadSession(owner.reader)
  if (getSqlite() !== owner.reader.connection || payloadHash(JSON.stringify(owner.value)) !== owner.capture.capturedInputHash)
    throw new Error('WEB_INPUT_UNAVAILABLE')
  owner.assertCurrent()
}

/** Called after a real search/read returns and passes its current policy.
 * The input object identity and hash survive scoring; serialized DTOs do not. */
export function captureWebInput(
  reader: RequestReadSession,
  value: object,
  view: WebInputCapture['view'],
  urls: readonly string[],
  assertCurrent: () => void,
  inherited: readonly EvidenceDependencyGraph[] = []
): WebInputCapture {
  const capture: WebInputCapture = freeze({
      type: 'web_input',
      vaultId: reader.vaultId,
      urls: [...new Set(urls)],
      view,
      capturedInputHash: payloadHash(JSON.stringify(value))
    }),
    owner = { reader, value, capture, assertCurrent, inherited: freeze(structuredClone(inherited)) }
  assertOwner(owner)
  producers.set(value, owner)
  captures.set(capture, owner)
  return capture
}

export function assertCapturedWebInput(reader: RequestReadSession, capture: WebInputCapture): WebInputCapture {
  const owner = captures.get(capture)
  if (!owner || owner.reader !== reader) throw new Error('UNOWNED_WEB_INPUT')
  assertOwner(owner)
  return capture
}

/** The actual producer's live URL/reader guard already permits processing this
 * returned public input locally. This receipt grants no cloud purpose, source
 * revision, fetch or persistence, and cannot be issued from a serialized DTO. */
export function authorizeWebInputLocally(
  reader: RequestReadSession,
  capture: WebInputCapture,
  evidenceId: string
): AuthorizationContext | null {
  const input = assertCapturedWebInput(reader, capture)
  if (!reader.conversationId) return null
  const conversation = readKnowledgeContextOwner(reader.connection, reader.conversationId)
  if (!conversation) return null
  const { epoch } = reader.connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }
  return freeze(
    AuthorizationContextSchema.parse({
      rootRef: {
        vaultId: reader.vaultId,
        entityType: 'web',
        entityId: evidenceId,
        snapshotHash: input.capturedInputHash,
        authorizedEntryRef: reader.requestId,
        conversationId: reader.conversationId
      },
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      conversationId: reader.conversationId,
      projectId: conversation.project_id,
      retention: { class: 'ephemeral', bodyStorage: 'memory_only', expiresAt: null, grantRef: reader.requestId, policyEpoch: epoch },
      policyEpoch: epoch,
      decision: 'allowed',
      reasonCode: 'CAPTURED_WEB_LOCAL_DATA',
      sourceClass: 'public_web_input'
    })
  )
}

export function webInputAncestors(reader: RequestReadSession, capture: WebInputCapture): readonly EvidenceDependencyGraph[] {
  assertCapturedWebInput(reader, capture)
  return captures.get(capture)!.inherited
}

/** The producer's own projection checks its real passage before binding a hit.
 * An arbitrary hit with the same URL never acquires a receipt. */
export function bindWebInputHit(value: object, hit: SearchHit, matches = true): SearchHit {
  const owner = producers.get(value)
  if (!owner) return hit
  assertOwner(owner)
  if (!matches) throw new Error('WEB_INPUT_RANGE_MISMATCH')
  hits.set(hit, { owner, hash: payloadHash(JSON.stringify(hit)) })
  return hit
}

function hitOwner(hit: SearchHit): Owner | null {
  const input = hits.get(hit)
  if (!input) return null
  assertOwner(input.owner)
  if (input.hash !== payloadHash(JSON.stringify(hit))) throw new Error('WEB_INPUT_VIEW_MISMATCH')
  return input.owner
}

/** Scoring changes rank only. Keep this constrained projection explicit rather
 * than treating arbitrary object copies as producer-owned observations. */
export function scoreWebInputHit(hit: SearchHit, score: number): SearchHit {
  const owner = hitOwner(hit),
    scored = { ...hit, score }
  if (owner) hits.set(scored, { owner, hash: payloadHash(JSON.stringify(scored)) })
  return scored
}

export function webInputForHit(reader: RequestReadSession, hit: SearchHit): WebInputCapture | null {
  const owner = hitOwner(hit)
  return owner ? assertCapturedWebInput(reader, owner.capture) : null
}
