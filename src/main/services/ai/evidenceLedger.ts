import type { Citation, SearchHit } from '@shared/types'
import type { CitationLedger, EvidenceRef, EvidenceDependencyGraph } from '@shared/ragCore'
import { captureEvidenceDependencies } from './evidenceDependencies'
import { payloadHash } from '../../db/derivedPayloads'
import {
  createCitationSnapshotter,
  citationEvidenceKey,
  aggregateEvidenceKey,
  createAggregateSnapshot,
  type CitationEvidenceSnapshot
} from '../knowledgeHealth/evidence'
import type { AggregateEvidence } from './structuredRead'
import { freeze } from './representationEncoding'
import { assertOwnedReadSession, assertReadSessionOrigin, type RequestReadSession } from './requestReadSession'
import { assertPreparedContextPlan, type BudgetEvidence, type ContextPlanRecord } from './contextPlan'
import { assertCapturedModelEvidence, type ModelEvidenceAttempt } from './evidenceCapture'
import { retainRegisteredEvidence } from '../knowledgeHealth/evidenceStore'
import { CitationLedgerRetentionSchema } from '@shared/modelDiagnostics'
import { chatStorage } from './chatStorage'
import { renderEvidenceWitness } from './evidenceWitness'

interface Entry {
  n: number
  key: string
  snapshot: CitationEvidenceSnapshot
  retired: boolean
  branch: number
}
interface Send {
  branch: number
  attempt: ModelEvidenceAttempt
  numbers: readonly number[]
}
const sameRef = (a: EvidenceRef, b: EvidenceRef) => JSON.stringify(a) === JSON.stringify(b)

/** A message owns numbering, not an attempt or an SDK tool step. Every body is
 * immutable from registration; abandoned branch numbers remain retired. */
export function createMessageCitationLedger(messageId: string, reader?: RequestReadSession) {
  const entries: Entry[] = [],
    sends = new Map<string, Send>()
  const issuedCitations = new WeakSet<Citation>()
  let capture: ReturnType<typeof createCitationSnapshotter> | null = createCitationSnapshotter(reader)
  const assertAlive = () => {
    if (!capture) throw new Error('CITATION_LIFETIME_ENDED')
  }
  let branch = 0,
    next = 1
  const active = () => entries.filter((item) => !item.retired && item.branch === branch)
  const entry = (n: number) => entries.find((item) => item.n === n)
  const acceptedEntries = () => {
    assertAlive()
    if (reader) assertOwnedReadSession(reader)
    const numbers = new Set(
      [...sends.values()].flatMap((send) => (send.branch === branch && send.attempt.sendStatus === 'accepted' ? [...send.numbers] : []))
    )
    return active().filter((item) => numbers.has(item.n))
  }
  const witness = (item: Entry) => {
    const ref = item.snapshot.ref
    const id = ref.type === 'evidence' ? ref.evidenceId : ref.bundleId
    return renderEvidenceWitness(id, item.n, ref.contentHash, item.snapshot.transportText)
  }
  const ledgerView = (): CitationLedger =>
    freeze({
      scope: { type: 'message' as const, messageId },
      nextCitationNo: next,
      entries: entries.map((item) => ({ citationNo: item.n, target: item.snapshot.ref, retired: item.retired }))
    })
  return {
    messageId,
    beginBranch() {
      assertAlive()
      active().forEach((item) => {
        item.retired = true
      })
      branch++
    },
    /** Drop a speculative in-memory assembly before its plan or witnesses
     * have been exposed. Numbering from prior physical attempts is preserved. */
    discardUnsubmittedBranch() {
      assertAlive()
      if ([...sends.values()].some((send) => send.branch === branch)) throw new Error('CITATION_BRANCH_ALREADY_SUBMITTED')
      const start = entries.findIndex((item) => item.branch === branch)
      if (start < 0) return
      next = entries[start].n
      entries.length = start
    },
    /** Metadata-only retirement after an actual handoff has ended the corpus
     * reader. It never obtains body access or restores that reader's lifetime. */
    retireRetainedBranch() {
      assertAlive()
      const before = ledgerView()
      active().forEach((item) => {
        item.retired = true
      })
      branch++
      if (!reader) return
      assertReadSessionOrigin(reader)
      const connection = reader.connection,
        storage = chatStorage(connection),
        message = storage.message(messageId)
      if (!message || !storage.outputAlive(messageId)) throw new Error('CHAT_OUTPUT_UNAVAILABLE')
      const header = CitationLedgerRetentionSchema.parse(JSON.parse(message.context ?? '{}').modelTransport?.citationLedger)
      if (header.state === 'not_retained') return
      if (header.state === 'complete' && header.ledgerHash !== payloadHash(JSON.stringify(before)))
        throw new Error('LEDGER_BINDING_MISMATCH')
      connection.transaction(() => {
        for (const item of before.entries.filter((item) => !item.retired)) {
          const result = connection
            .prepare(
              `UPDATE citation_entries SET retired=1 WHERE scope_type='message' AND scope_id=?
            AND citation_no=? AND evidence_id IS ? AND bundle_id IS ? AND content_hash=? AND retired=0`
            )
            .run(
              messageId,
              item.citationNo,
              item.target.type === 'evidence' ? item.target.evidenceId : null,
              item.target.type === 'bundle' ? item.target.bundleId : null,
              item.target.contentHash
            )
          if (
            result.changes !== 1 &&
            (header.state === 'complete' ||
              connection
                .prepare("SELECT 1 FROM citation_entries WHERE scope_type='message' AND scope_id=? AND citation_no=?")
                .get(messageId, item.citationNo))
          )
            throw new Error('LEDGER_BINDING_MISMATCH')
        }
        if (header.state === 'complete')
          storage.sealCitationLedgerHeader(messageId, {
            ...header,
            ledgerHash: payloadHash(JSON.stringify(ledgerView())),
            finalCitationNos: []
          })
      })()
    },
    register(input: SearchHit): { hit: SearchHit; n: number } {
      assertAlive()
      if (reader) assertOwnedReadSession(reader)
      const key = citationEvidenceKey(input)
      let known = active().find((item) => item.key === key)
      if (!known) {
        const snapshot = capture!(input)
        known = { n: next++, key, snapshot, retired: false, branch }
        entries.push(known)
      }
      return { hit: known.snapshot.hit, n: known.n }
    },
    /** All snapshots are authenticated before the synchronous batch is exposed.
     * Numbering and retirement remain message-owned, including duplicate input. */
    registerMany(inputs: readonly SearchHit[]): { hit: SearchHit; n: number }[] {
      assertAlive()
      // many() proves the actual reader before and after capture. The remaining
      // work only binds its frozen snapshots to the current branch in memory.
      const snapshots = capture!.many(inputs)
      assertAlive()
      const indexed = new Map(active().map((item) => [item.key, item]))
      return snapshots.map((snapshot) => {
        const key = citationEvidenceKey(snapshot.hit)
        let known = indexed.get(key)
        if (!known) {
          known = { n: next++, key, snapshot, retired: false, branch }
          entries.push(known)
          indexed.set(key, known)
        }
        return { hit: known.snapshot.hit, n: known.n }
      })
    },
    registerAggregate(actual: AggregateEvidence): { hit: SearchHit; n: number } {
      assertAlive()
      if (!reader) throw new Error('REQUEST_READER_UNAVAILABLE')
      const key = aggregateEvidenceKey(reader, actual)
      let known = active().find((item) => item.key === key)
      if (!known) {
        const snapshot = createAggregateSnapshot(reader, actual, capture!)
        known = { n: next++, key, snapshot, retired: false, branch }
        entries.push(known)
      }
      return { hit: known.snapshot.hit, n: known.n }
    },
    bundle(n: number) {
      assertAlive()
      if (reader) assertOwnedReadSession(reader)
      const item = entry(n)
      if (!item || item.retired) throw new Error('CITATION_RETIRED')
      return item.snapshot.bundle ?? null
    },
    numberOf(hit: SearchHit): number | null {
      return active().find((item) => item.snapshot.hit === hit)?.n ?? null
    },
    text(n: number): string {
      assertAlive()
      const item = entry(n)
      if (!item || item.retired) throw new Error('CITATION_RETIRED')
      return witness(item)
    },
    evidence(): BudgetEvidence[] {
      assertAlive()
      return active().map((item) => {
        const snapshot = item.snapshot,
          hit = snapshot.hit
        return {
          key: snapshot.ref.type === 'evidence' ? snapshot.ref.evidenceId : snapshot.ref.bundleId,
          text: snapshot.transportText,
          versionId: snapshot.bundle?.revisionId ?? hit.evidence?.versionId ?? `captured-text:${snapshot.originalTextHash}`,
          unitId: snapshot.bundle?.bundleId ?? hit.evidence?.unitId ?? hit.ownerId,
          sourceSpans: snapshot.bundle?.members.flatMap((member) => member.identity.spans) ?? hit.evidence?.nativeRefs ?? [],
          ...(snapshot.bundle
            ? { transformation: 'aggregation' as const }
            : hit.evidence?.fieldSelection
              ? { transformation: 'native_fields' as const }
              : {}),
          ...(hit.evidence?.textRange ? { textRange: hit.evidence.textRange } : {}),
          root: { type: hit.parentType, id: hit.parentId },
          ...(snapshot.sourceState !== 'legacy'
            ? {
                citation: { messageId, n: item.n, evidenceRef: snapshot.ref, witness: witness(item) }
              }
            : {})
        }
      })
    },
    /** Planned membership follows exact ledger identities, never a parallel hit
     * array's position. It remains separate from HTTP-accepted membership. */
    preparedHits(record: ContextPlanRecord): SearchHit[] {
      assertAlive()
      if (reader) assertOwnedReadSession(reader)
      assertPreparedContextPlan(record)
      const planned = new Map(
        record.evidence.flatMap((member) =>
          member.included && member.citation?.messageId === messageId ? [[member.citation.n, member] as const] : []
        )
      )
      return active()
        .filter((item) => {
          const member = planned.get(item.n)
          return (
            !!member?.citation &&
            sameRef(member.citation.evidenceRef, item.snapshot.ref) &&
            member.contentHash === payloadHash(JSON.stringify(item.snapshot.transportText))
          )
        })
        .map((item) => item.snapshot.hit)
    },
    /** Every accepted active input counts even when the answer cites none.
     * Registration, preparation, rejection and retired branches do not count. */
    acceptedHits(): SearchHit[] {
      return acceptedEntries().map((item) => item.snapshot.hit)
    },
    acceptedSnapshots(): CitationEvidenceSnapshot[] {
      return acceptedEntries().map((item) => item.snapshot)
    },
    acceptedCitationSnapshots(): { citationNo: number; snapshot: CitationEvidenceSnapshot }[] {
      return acceptedEntries().map(({ n, snapshot }) => ({ citationNo: n, snapshot }))
    },
    observe(attempt: ModelEvidenceAttempt): void {
      if (!capture) return
      try {
        assertCapturedModelEvidence(attempt)
      } catch {
        return
      }
      // A collector with missing/ambiguous witnesses cannot attest membership.
      // HTTP acceptance alone never authenticates a citation.
      if (attempt.citationScopeId !== messageId || attempt.citationNos === null || attempt.matchState !== 'verified') return
      const previous = sends.get(attempt.id),
        attemptBranch = previous?.branch ?? branch
      const numbers = attempt.evidence.flatMap((member) => {
        const item = member.citationNo === undefined ? undefined : entry(member.citationNo)
        return item &&
          item.branch === attemptBranch &&
          member.evidenceRef &&
          attempt.citationNos!.includes(item.n) &&
          sameRef(member.evidenceRef, item.snapshot.ref) &&
          member.contentHash === item.snapshot.ref.contentHash &&
          member.keyHash === payloadHash(item.snapshot.ref.type === 'evidence' ? item.snapshot.ref.evidenceId : item.snapshot.ref.bundleId)
          ? [item.n]
          : []
      })
      if (new Set(numbers).size !== attempt.citationNos.length) return
      sends.set(attempt.id, { branch: attemptBranch, attempt, numbers: freeze(numbers) })
    },
    view(): CitationLedger {
      assertAlive()
      return ledgerView()
    },
    dependencies(inherited: readonly (EvidenceDependencyGraph | null)[] = []): EvidenceDependencyGraph {
      assertAlive()
      if (!reader) return { artifactRef: messageId, dependencies: [], completeness: 'legacy_unknown' }
      return captureEvidenceDependencies(
        reader,
        messageId,
        entries.map((entry) => entry.snapshot),
        inherited
      )
    },
    citations(answer: string, allowed: (hit: SearchHit) => boolean): Citation[] {
      if (!capture) return []
      const used = new Set([...answer.matchAll(/[[［](\d+)[\]］]/gu)].map((match) => Number(match[1])))
      const citations = active().flatMap((item) => {
        if (!used.has(item.n) || !allowed(item.snapshot.hit)) return []
        const accepted = [...sends.values()].filter(
          (send) => send.branch === branch && send.attempt.sendStatus === 'accepted' && send.numbers.includes(item.n)
        )
        if (!accepted.length) return []
        const h = item.snapshot.hit
        return [
          freeze({
            n: item.n,
            projectSource: h.projectSource,
            parentType: h.parentType,
            parentId: h.parentId,
            ownerId: h.ownerId,
            ...(h.evidence ? { evidence: h.evidence } : {}),
            ...(item.snapshot.selector ? { selector: item.snapshot.selector } : {}),
            title: h.title,
            snippet: h.text.slice(0, 280),
            locator: h.locator,
            learnedAt: h.learnedAt,
            updatedAt: h.updatedAt,
            status: h.status,
            origin: h.origin,
            via: h.via,
            url: h.url,
            site: h.site,
            snippetOnly: h.snippetOnly,
            suspicious: h.suspicious,
            meta: h.meta,
            webOrigin: h.webOrigin,
            binding: {
              state: 'sent' as const,
              evidenceRef: item.snapshot.ref,
              originalTextHash: item.snapshot.originalTextHash,
              snapshotState: 'not_retained' as const,
              attempts: accepted.map(({ attempt }) => ({ attemptId: attempt.id, contextPlanId: attempt.contextPlanId, step: attempt.step }))
            }
          })
        ]
      })
      citations.forEach((citation) => issuedCitations.add(citation))
      return citations
    },
    retain(citations: readonly Citation[]): Citation[] {
      assertAlive()
      if (!reader) return [...citations]
      citations.forEach((citation) => {
        if (!issuedCitations.has(citation)) throw new Error('UNOWNED_CITATION')
        const item = entry(citation.n)
        if (!item || item.retired || item.branch !== branch) throw new Error('CITATION_RETIRED')
      })
      const items = entries.map((item) => ({
        n: item.n,
        snapshot: item.snapshot,
        retired: item.retired,
        attempts: [...sends.values()]
          .filter((send) => send.branch === item.branch && send.numbers.includes(item.n))
          .map((send) => send.attempt)
      }))
      const retained = reader.connection.transaction(() => {
        const retained = retainRegisteredEvidence(reader, messageId, items),
          storage = chatStorage(reader.connection),
          message = storage.message(messageId)!,
          header = CitationLedgerRetentionSchema.parse(
            storage.requireConversation(message.conversationId).incognito
              ? { schemaVersion: 'message-citation-retention-v1', state: 'not_retained', reasonCode: 'EPHEMERAL_OWNER' }
              : entries.every(({ snapshot }) =>
                    retained.has(snapshot.ref.type === 'evidence' ? snapshot.ref.evidenceId : snapshot.ref.bundleId)
                  )
                ? {
                    schemaVersion: 'message-citation-retention-v1',
                    state: 'complete',
                    registeredEntries: entries.length,
                    nextCitationNo: next,
                    ledgerHash: payloadHash(JSON.stringify(ledgerView())),
                    finalCitationNos: citations.map((citation) => citation.n)
                  }
                : { schemaVersion: 'message-citation-retention-v1', state: 'partial', reasonCode: 'UNRETAINED_EVIDENCE' }
          )
        storage.sealCitationLedgerHeader(messageId, header)
        return retained
      })()
      return citations.map((citation) => {
        const binding = citation.binding
        if (
          binding?.state !== 'sent' ||
          !retained.has(binding.evidenceRef.type === 'evidence' ? binding.evidenceRef.evidenceId : binding.evidenceRef.bundleId)
        )
          return citation
        const next = freeze({ ...citation, binding: { ...binding, snapshotState: 'available' as const } })
        issuedCitations.add(next)
        return next
      })
    },
    close() {
      entries.length = 0
      sends.clear()
      capture = null
    }
  }
}
export type MessageCitationLedger = ReturnType<typeof createMessageCitationLedger>
