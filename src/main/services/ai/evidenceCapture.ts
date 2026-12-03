import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { assertPreparedContextPlan, type BudgetEvidence, type ContextPlanRecord } from './contextPlan'
import type { EvidenceRef } from '@shared/ragCore'
import { ModelBudgetError } from './modelContext'

type Protocol = 'openai' | 'anthropic' | 'google' | 'other'
const capturedAttempts = new WeakSet<ModelEvidenceAttempt>()
/** A serialized diagnostic is not a new live transport receipt. */
export function assertCapturedModelEvidence(attempt: ModelEvidenceAttempt): void {
  if (!capturedAttempts.has(attempt)) throw new Error('UNOWNED_MODEL_EVIDENCE_ATTEMPT')
}
export interface PreparedModelEvidence {
  record: ContextPlanRecord
  evidence: readonly BudgetEvidence[]
  citationScopeId?: string
}
export interface ModelPhysicalSend {
  readonly id: string
  readonly protocol: Protocol
  readonly url: string
  readonly method: string
  readonly bodyHash: string
  readonly record: ContextPlanRecord
}
type PhysicalSendState = { state: 'prepared' | 'sending' | 'responded' | 'failed'; httpStatus: number | null; bodyComplete: boolean }
const physicalSends = new WeakMap<ModelPhysicalSend, PhysicalSendState>()
/** The transport owns this receipt. Copied DTOs and observation callbacks
 * cannot manufacture a known successful HTTP response for a format repair. */
export function readModelPhysicalSend(send: ModelPhysicalSend): Readonly<PhysicalSendState> {
  const state = physicalSends.get(send)
  if (!state) throw new Error('UNOWNED_PHYSICAL_SEND')
  return Object.freeze({ ...state })
}
export interface CapturedModelEvidence {
  keyHash: string
  versionId: string
  unitId: string
  contentHash: string
  occurrences: number
  evidenceRef?: EvidenceRef
  citationNo?: number
}
/** Text presence alone cannot manufacture an EvidenceRef. Complete capture only
 * covers the declared set with immutable message-ledger wire witnesses. It is
 * separate from HTTP acceptance, retained historical bodies and answer support. */
export interface ModelEvidenceAttempt {
  schemaVersion: 'model-evidence-capture-v1'
  id: string
  sequence: number
  runId: string | null
  contextPlanId: string | null
  manifestId: string | null
  modelProfileId: string | null
  step: number | null
  plannedAttempt: number | null
  protocol: Protocol
  evidence: readonly CapturedModelEvidence[]
  missingKeyHashes: readonly string[]
  citationNos: readonly number[] | null
  citationScopeId?: string | null
  evidenceDigest: string | null
  budget: ContextPlanRecord['plan']['tokenLedger'] | null
  inputTotal?: ContextPlanRecord['plan']['inputTotal']
  providerInputCount?: ContextPlanRecord['providerInputCount']
  matchState: 'verified' | 'partial' | 'unknown'
  sendStatus: 'attempted' | 'accepted' | 'rejected' | 'transport_failed' | 'canceled'
  httpStatus: number | null
  captureState: 'complete' | 'partial' | 'not_collected'
  reasonCodes: readonly string[]
  durationMs: number | null
}
export interface ModelEvidenceCaptureOptions {
  /** Explicit request owner; a missing plan is unknown, never an empty proof. */
  prepared(): PreparedModelEvidence | null
  /** Authorization errors propagate. This is never a best-effort diagnostic. */
  guard(): void
  /** Synchronous safe-metadata delivery; no request or response body. */
  onAttempt?(attempt: ModelEvidenceAttempt): void
  /** Main-only synchronous authorization, after final budget/serialization
   * checks and before transport. Exceptions propagate; no bytes have left. */
  beforePhysicalSend?(send: ModelPhysicalSend, serializedBody: string): void
}
const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
const unavailable = (reason: string) => ({
  evidence: [],
  missingKeyHashes: [],
  evidenceDigest: null,
  budget: null,
  matchState: 'unknown' as const,
  captureState: 'not_collected' as const,
  reasonCodes: ['EVIDENCE_SNAPSHOT_UNAVAILABLE', 'CITATION_LEDGER_UNAVAILABLE', reason],
  citationNos: null,
  citationScopeId: null
})
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
function openAiText(body: unknown): string[] | null {
  if (!object(body)) return null
  const texts: string[] = []
  const content = (value: unknown, partType: 'text' | 'input_text'): void => {
    if (typeof value === 'string') texts.push(value)
    else if (Array.isArray(value))
      for (const part of value) if (object(part) && part.type === partType && typeof part.text === 'string') texts.push(part.text)
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages)
      if (object(message) && ['system', 'developer', 'user', 'tool'].includes(String(message.role))) content(message.content, 'text')
    return texts
  }
  if (!(typeof body.input === 'string' || Array.isArray(body.input))) return null
  if (typeof body.instructions === 'string') texts.push(body.instructions)
  if (typeof body.input === 'string') texts.push(body.input)
  else
    for (const item of body.input) {
      if (!object(item)) continue
      if (item.type === 'function_call_output') content(item.output, 'input_text')
      else if ((!item.type || item.type === 'message') && ['user', 'system', 'developer'].includes(String(item.role)))
        content(item.content, 'input_text')
    }
  return texts
}
function anthropicText(body: unknown): string[] | null {
  if (!object(body) || !Array.isArray(body.messages)) return null
  const texts: string[] = []
  const content = (value: unknown, tools: boolean): void => {
    if (typeof value === 'string') {
      texts.push(value)
      return
    }
    if (!Array.isArray(value)) return
    for (const part of value) {
      if (!object(part)) continue
      if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
      else if (tools && part.type === 'tool_result' && part.is_error !== true) content(part.content, false)
    }
  }
  content(body.system, false)
  for (const message of body.messages) if (object(message) && message.role === 'user') content(message.content, true)
  return texts
}
function googleText(body: unknown): string[] | null {
  if (!object(body) || !Array.isArray(body.contents)) return null
  const texts: string[] = []
  const parts = (value: unknown, tools: boolean): void => {
    if (!Array.isArray(value)) return
    for (const part of value) {
      if (!object(part)) continue
      if (typeof part.text === 'string') texts.push(part.text)
      else if (tools && object(part.functionResponse) && object(part.functionResponse.response)) {
        const value = part.functionResponse.response.content
        if (value !== undefined) texts.push(typeof value === 'string' ? value : JSON.stringify(value))
      }
    }
  }
  if (object(body.systemInstruction)) parts(body.systemInstruction.parts, false)
  for (const item of body.contents) if (object(item) && item.role === 'user') parts(item.parts, true)
  return texts
}
function observe(protocol: Protocol, body: unknown, prepared: PreparedModelEvidence | null) {
  const reasons: string[] = []
  if (!prepared) return unavailable('CONTEXT_PLAN_UNAVAILABLE')
  if (prepared.evidence.length > 5000) return unavailable('CAPTURE_LIMIT_REACHED')
  const { record } = prepared
  if (
    record.evidence.length !== prepared.evidence.length ||
    prepared.evidence.some((item, index) => {
      const planned = record.evidence[index]
      // ContextPlan v1 hashes its JSON string value; the observation below also
      // records the independent raw UTF-8 text hash. Neither is a snapshot ID.
      return (
        planned.key !== item.key ||
        planned.contentHash !== digest(JSON.stringify(item.text)) ||
        planned.versionId !== item.versionId ||
        planned.unitId !== item.unitId ||
        JSON.stringify(planned.root ?? null) !== JSON.stringify(item.root ?? null) ||
        JSON.stringify(planned.citation ?? null) !==
          JSON.stringify(
            item.citation
              ? {
                  messageId: item.citation.messageId,
                  n: item.citation.n,
                  evidenceRef: item.citation.evidenceRef,
                  witnessHash: digest(JSON.stringify(item.citation.witness))
                }
              : null
          ) ||
        (item.citation &&
          JSON.stringify(record.plan.evidenceSelection[index]?.evidenceRef) !== JSON.stringify(item.citation.evidenceRef)) ||
        JSON.stringify(record.plan.evidenceSelection[index]?.sourceSpans) !== JSON.stringify(item.sourceSpans)
      )
    })
  )
    return unavailable('CONTEXT_EVIDENCE_BINDING_MISMATCH')
  const texts =
    protocol === 'openai'
      ? openAiText(body)
      : protocol === 'anthropic'
        ? anthropicText(body)
        : protocol === 'google'
          ? googleText(body)
          : null
  if (texts === null) return unavailable('TRANSPORT_BODY_UNAVAILABLE')
  const found: { value: CapturedModelEvidence; position: number }[] = [],
    missing: string[] = []
  const unmatchedCitations: string[] = []
  const numberedRanges = texts.map((): [number, number][] => [])
  const textForms = (text: string) => [...new Set([text, JSON.stringify(text).slice(1, -1)])]
  const presentHashes = new Set<string>()
  let ambiguous = false,
    unexpected = false,
    unbound = !prepared.citationScopeId
  prepared.evidence.forEach((item, index) => {
    if (!item.text) return
    const included = record.evidence[index].included
    const citation = item.citation,
      bound =
        !!citation &&
        !!citation.witness &&
        citation.witness.includes(item.text) &&
        citation.messageId === prepared.citationScopeId &&
        citation.evidenceRef.contentHash === digest(item.text),
      actualText = bound ? citation.witness : item.text,
      forms = textForms(actualText)
    let occurrences = 0,
      position = Infinity
    texts.forEach((text, part) => {
      for (const form of forms) {
        let start = text.indexOf(form)
        while (start >= 0) {
          occurrences++
          position = Math.min(position, part + start / (text.length + 1))
          if (bound) numberedRanges[part].push([start, start + form.length])
          start = text.indexOf(form, start + form.length)
        }
      }
    })
    const keyHash = digest(item.key),
      contentHash = digest(item.text)
    if (!occurrences) {
      if (included) {
        missing.push(keyHash)
        if (bound) reasons.push('CITATION_WITNESS_NOT_IN_TRANSPORT')
      } else if (bound) unmatchedCitations.push(item.text)
      return
    }
    if (!included) unexpected = true
    if (!bound) {
      unbound = true
      if (presentHashes.has(contentHash)) ambiguous = true
      presentHashes.add(contentHash)
    }
    found.push({
      position,
      value: {
        keyHash,
        contentHash,
        versionId: item.versionId,
        unitId: item.unitId,
        occurrences,
        ...(bound ? { evidenceRef: structuredClone(citation.evidenceRef), citationNo: citation.n } : {})
      }
    })
  })
  let bareCitation = false
  if (unmatchedCitations.length) {
    // Covered witnesses account for identical wording under a different
    // citation. An unmatched copy in ordinary wire text leaves capture partial.
    const outsideWitnesses = texts.flatMap((text, index) => {
      const parts: string[] = []
      let cursor = 0
      for (const [start, end] of numberedRanges[index].sort(([left], [right]) => left - right)) {
        if (start > cursor) parts.push(text.slice(cursor, start))
        cursor = Math.max(cursor, end)
      }
      if (cursor < text.length) parts.push(text.slice(cursor))
      return parts
    })
    bareCitation = unmatchedCitations.some((text) => textForms(text).some((form) => outsideWitnesses.some((part) => part.includes(form))))
    if (bareCitation) reasons.push('CITATION_WITNESS_NOT_IN_TRANSPORT')
  }
  if (missing.length) reasons.push('PREPARED_EVIDENCE_NOT_IN_TRANSPORT')
  if (unexpected) reasons.push('UNPLANNED_EVIDENCE_PRESENT')
  if (ambiguous) reasons.push('AMBIGUOUS_EVIDENCE_MATCH')
  const evidence = found.sort((a, b) => a.position - b.position).map((item) => item.value)
  if (!unbound && new Set(evidence.map((item) => item.citationNo)).size !== evidence.length) {
    unbound = true
    reasons.push('CITATION_LEDGER_BINDING_MISMATCH')
  }
  if (unbound) reasons.push('EVIDENCE_SNAPSHOT_UNAVAILABLE', 'CITATION_LEDGER_UNAVAILABLE')
  const verified = !missing.length && !unexpected && !ambiguous && !bareCitation
  return {
    evidence,
    missingKeyHashes: missing,
    evidenceDigest: digest(JSON.stringify(evidence)),
    budget: structuredClone(record.plan.tokenLedger),
    ...(record.plan.inputTotal ? { inputTotal: record.plan.inputTotal } : {}),
    ...(record.providerInputCount ? { providerInputCount: record.providerInputCount } : {}),
    matchState: verified ? ('verified' as const) : ('partial' as const),
    captureState: !unbound && verified ? ('complete' as const) : ('partial' as const),
    citationNos: !unbound && verified ? evidence.map((item) => item.citationNo!) : null,
    citationScopeId: prepared.citationScopeId ?? null,
    reasonCodes: reasons
  }
}
const thenable = (value: unknown): value is PromiseLike<unknown> =>
  !!value && (typeof value === 'object' || typeof value === 'function') && 'then' in value && typeof value.then === 'function'

/** A builder/request closure owns this collector. It never reads headers, stores
 * prompts, consumes a response, or converts a collector fault into permission. */
export function createModelEvidenceCapture(options: ModelEvidenceCaptureOptions) {
  const attempts: ModelEvidenceAttempt[] = []
  let sequence = 0,
    limitReached = false,
    sinkFailed = false
  const deliver = (attempt: ModelEvidenceAttempt): ModelEvidenceAttempt => {
    const immutable = freeze(attempt)
    capturedAttempts.add(immutable)
    const index = attempts.findIndex((item) => item.id === attempt.id)
    if (index < 0 && attempts.length >= 256) {
      limitReached = true
      return immutable
    }
    if (index < 0) attempts.push(immutable)
    else attempts[index] = immutable
    try {
      const delivery: unknown = options.onAttempt?.(immutable)
      if (thenable(delivery)) {
        void Promise.resolve(delivery).catch(() => {})
        throw new Error('CAPTURE_SINK_FAILED')
      }
    } catch {
      sinkFailed = true
      const failed = freeze({
        ...immutable,
        captureState: 'not_collected' as const,
        reasonCodes: [...immutable.reasonCodes, 'CAPTURE_SINK_FAILED']
      })
      capturedAttempts.add(failed)
      attempts[index < 0 ? attempts.length - 1 : index] = failed
      return failed
    }
    return immutable
  }
  const receipt = () => ({
    attempted: sequence,
    retained: attempts.length,
    captureState:
      !sequence || limitReached || sinkFailed || attempts.some((item) => item.captureState === 'not_collected')
        ? ('not_collected' as const)
        : attempts.every((item) => item.captureState === 'complete')
          ? ('complete' as const)
          : ('partial' as const),
    ...(!sequence
      ? { reasonCode: 'NOT_ATTEMPTED' }
      : limitReached
        ? { reasonCode: 'CAPTURE_LIMIT_REACHED' }
        : sinkFailed
          ? { reasonCode: 'CAPTURE_SINK_FAILED' }
          : {})
  })
  return {
    snapshot: (): readonly ModelEvidenceAttempt[] => Object.freeze([...attempts]),
    receipt,
    /** Safe for the existing message metadata owner, including after a source
     * is revoked. Full attempts remain request-local pending T043 retention. */
    summary: () => ({
      schemaVersion: 'model-transport-summary-v1' as const,
      captureState: receipt().captureState,
      detailState: 'not_retained' as const,
      observedAttempts: sequence,
      httpAcceptedAttempts: attempts.filter((item) => item.sendStatus === 'accepted').length,
      httpRejectedAttempts: attempts.filter((item) => item.sendStatus === 'rejected' && item.httpStatus !== null).length,
      guardRejectedAttempts: attempts.filter((item) => item.sendStatus === 'rejected' && item.httpStatus === null).length,
      transportFailedAttempts: attempts.filter((item) => item.sendStatus === 'transport_failed').length,
      canceledAttempts: attempts.filter((item) => item.sendStatus === 'canceled').length,
      verifiedTextMatches: attempts.filter((item) => item.matchState === 'verified').length,
      partialTextMatches: attempts.filter((item) => item.matchState === 'partial').length,
      unknownTextMatches: attempts.filter((item) => item.matchState === 'unknown').length,
      reasonCodes: [...new Set([...attempts.flatMap((item) => item.reasonCodes), ...(receipt().reasonCode ? [receipt().reasonCode!] : [])])]
    }),
    wrap(transport: typeof globalThis.fetch, protocol: Protocol): typeof globalThis.fetch {
      return async (input, init) => {
        let budgetRecord: ContextPlanRecord | null = null
        const read = () => {
          const prepared = options.prepared()
          budgetRecord = prepared?.record ?? null
          let body: unknown = null
          if (typeof init?.body === 'string' && init.body.length <= 16 * 1024 * 1024) body = JSON.parse(init.body)
          return {
            runId: prepared?.record.plan.runId ?? null,
            contextPlanId: prepared?.record.plan.id ?? null,
            manifestId: prepared?.record.manifestId ?? null,
            modelProfileId: prepared?.record.plan.modelProfileId ?? null,
            step: prepared?.record.plan.step ?? null,
            plannedAttempt: prepared?.record.plan.attempt ?? null,
            ...observe(protocol, body, prepared)
          }
        }
        let observation: ReturnType<typeof read>
        try {
          observation = read()
        } catch {
          observation = {
            runId: null,
            contextPlanId: null,
            manifestId: null,
            modelProfileId: null,
            step: null,
            plannedAttempt: null,
            ...unavailable('CAPTURE_FAILED')
          }
        }
        const started = performance.now()
        let attempt: ModelEvidenceAttempt = freeze({
          schemaVersion: 'model-evidence-capture-v1',
          id: uuidv7(),
          sequence: sequence++,
          ...observation,
          protocol,
          sendStatus: 'attempted',
          httpStatus: null,
          durationMs: null
        })
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
        let physical: ModelPhysicalSend | undefined
        try {
          signal?.throwIfAborted()
          const guarded: unknown = options.guard()
          if (thenable(guarded)) {
            void Promise.resolve(guarded).catch(() => {})
            throw new Error('SEND_GUARD_UNVERIFIABLE')
          }
          const record = budgetRecord as ContextPlanRecord | null
          if (record?.pendingProviderInputCount) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
          if (record?.plan.capabilitySource === 'provider_count') {
            assertPreparedContextPlan(record)
            if (
              protocol !== record.providerInputCount?.protocol ||
              typeof init?.body !== 'string' ||
              digest(init.body) !== record.providerInputCount?.serializedInputHash
            )
              throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
          }
          if (options.beforePhysicalSend) {
            if (!record || typeof init?.body !== 'string') throw new Error('PHYSICAL_SEND_UNVERIFIABLE')
            assertPreparedContextPlan(record)
            if (record.plan.budgetState !== 'verified') throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
            physical = Object.freeze({
              id: attempt.id,
              protocol,
              url: input instanceof Request ? input.url : String(input),
              method: init.method ?? (input instanceof Request ? input.method : 'GET'),
              bodyHash: digest(init.body),
              record
            })
            physicalSends.set(physical, { state: 'prepared', httpStatus: null, bodyComplete: false })
            const checked: unknown = options.beforePhysicalSend(physical, init.body)
            if (thenable(checked)) {
              void Promise.resolve(checked).catch(() => {})
              throw new Error('PHYSICAL_SEND_GUARD_UNVERIFIABLE')
            }
          }
        } catch (error) {
          if (physical) physicalSends.set(physical, { state: 'failed', httpStatus: null, bodyComplete: false })
          deliver({
            ...attempt,
            sendStatus: signal?.aborted ? 'canceled' : 'rejected',
            reasonCodes: [...attempt.reasonCodes, 'SEND_GUARD_REJECTED'],
            durationMs: performance.now() - started
          })
          throw error
        }
        try {
          if (physical) physicalSends.set(physical, { state: 'sending', httpStatus: null, bodyComplete: false })
          // An exact-sink capability cannot authorize an implicit redirected
          // POST. Ordinary requests retain their existing transport options.
          const sending = transport(input, physical ? { ...init, redirect: 'error' } : init)
          attempt = deliver(attempt)
          const response = await sending
          if (physical)
            physicalSends.set(physical, { state: 'responded', httpStatus: response.status, bodyComplete: response.body === null })
          attempt = deliver({
            ...attempt,
            sendStatus: response.ok ? 'accepted' : 'rejected',
            httpStatus: response.status,
            durationMs: performance.now() - started
          })
          if (!physical || !response.body) return response
          let ended = false
          const lease = physical,
            reader = response.body.getReader(),
            monitored = new ReadableStream<Uint8Array>({
              async pull(controller) {
                try {
                  const next = await reader.read()
                  if (ended) return
                  if (next.done) {
                    ended = true
                    physicalSends.set(lease, { state: 'responded', httpStatus: response.status, bodyComplete: true })
                    controller.close()
                  } else controller.enqueue(next.value)
                } catch (error) {
                  if (ended) return
                  ended = true
                  physicalSends.set(lease, { state: 'failed', httpStatus: response.status, bodyComplete: false })
                  controller.error(error)
                }
              },
              cancel(reason) {
                if (ended) return
                ended = true
                physicalSends.set(lease, { state: 'failed', httpStatus: response.status, bodyComplete: false })
                return reader.cancel(reason)
              }
            })
          return new Response(monitored, { status: response.status, statusText: response.statusText, headers: response.headers })
        } catch (error) {
          if (physical) physicalSends.set(physical, { state: 'failed', httpStatus: null, bodyComplete: false })
          deliver({ ...attempt, sendStatus: signal?.aborted ? 'canceled' : 'transport_failed', durationMs: performance.now() - started })
          throw error
        }
      }
    }
  }
}
export type ModelEvidenceCapture = ReturnType<typeof createModelEvidenceCapture>
