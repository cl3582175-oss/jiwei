import type { Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { askInApp, terminalAnswer, type PendingAnswer } from './ragChat'
import { evidenceToolResults, observeEvidenceRequest, writeEvidenceReply } from './ragTransport'

export type OrdinaryPhase = 'rollback' | 'correction'
export type OrdinaryTarget = { manifestId: string; revisionId: string; sequence: number }
export type OrdinaryEdition = {
  active: OrdinaryTarget
  originalHash: string
  nativeRefs: { revisionId: string; sourceSnapshotHash: string; rootRef: { vaultId: string; entityType: string; entityId: string } }[]
  chunks: { id: string; revisionId: string; hashMatches: boolean }[]
  lexical: { chunkRevisionId: string; ready: boolean; live: boolean }[]
  vectors: { projectionId: string; chunkRevisionId: string; ready: boolean }[]
  physical: { manifestId: string; revisionId: string; readyProjectionIds: string[]; vectorErrors: string[] } | null
}
export function createGovernanceOrdinaryProtocol(input: { sourceId: string; model: string; question: string }) {
  let attempts = 0,
    judges = 0,
    failed = false,
    selected: { phase: OrdinaryPhase; target: OrdinaryTarget; count: number } | undefined
  const phases = new Set<OrdinaryPhase>(),
    receipts: {
      phase: OrdinaryPhase
      ordinal: number
      hash: string
      toolResults: number
      members: ReturnType<typeof observeEvidenceRequest>['members']
    }[] = [],
    fail = (code: string): never => {
      failed = true
      throw new Error(code)
    }
  return {
    arm(phase: OrdinaryPhase, target: OrdinaryTarget) {
      if (failed || phases.has(phase) || (selected && selected.count !== 3) || (phase === 'correction' && !phases.has('rollback')))
        fail('Q6_ORDINARY_CANNOT_REARM')
      phases.add(phase)
      selected = { phase, target: { ...target }, count: 0 }
    },
    receive(request: { method: string; path: string; bytes: Buffer }) {
      attempts++
      const raw = request.bytes.toString(),
        isJudge = raw.includes('knowledge-answer-judge-v1')
      if (isJudge) judges++
      try {
        const current = selected
        if (failed || !current || attempts > 6 || current.count >= 3) return fail('Q6_ORDINARY_SEND_LIMIT')
        if (request.method !== 'POST' || request.path !== '/v1/chat/completions') fail('Q6_ORDINARY_EXACT_PEER_REQUIRED')
        const body = JSON.parse(raw) as Record<string, unknown>
        if (isJudge) fail('Q6_ORDINARY_JUDGE_FORBIDDEN')
        if (/Q8_INDEPENDENT_(GOLD|RUBRIC)_ONLY|T073_GOLD_MUST_NOT_ENTER_CHAT/.test(raw)) fail('Q6_ORDINARY_GOLD_FORBIDDEN')
        if (body.model !== input.model || !Array.isArray(body.tools) || !Array.isArray(body.messages))
          return fail('Q6_ORDINARY_MODEL_REQUIRED')
        const user = body.messages
            .filter((message) => message?.role === 'user')
            .map((message) => JSON.stringify(message.content))
            .join('\n'),
          tools = evidenceToolResults('openai', body),
          observed = observeEvidenceRequest('openai', body)
        if (!user.includes(input.question) || tools.length !== current.count) fail('Q6_ORDINARY_TOOL_ORDER_REQUIRED')
        const member = observed.members.find((value) => value.text.includes('Pressure is 12 kPa.'))
        if (tools.length === 2) {
          const headers = tools.flatMap((text) =>
            text.split('\n').flatMap((line) => {
              try {
                const value = JSON.parse(line)
                return value && typeof value === 'object' && value.requestedRange ? [value] : []
              } catch {
                return []
              }
            })
          )
          if (
            !member ||
            member.hash !== member.actualHash ||
            !tools.some((text) => text.includes('Calibration does not waive approval.')) ||
            !headers.some(
              (header) =>
                header.requestedRange.kind === 'all' &&
                header.readState?.complete === true &&
                header.next === null &&
                header.input?.kind === 'durable_manifest' &&
                header.input.manifestId === current.target.manifestId &&
                header.input.revisionId === current.target.revisionId
            )
          )
            fail('Q6_ORDINARY_FULL_SOURCE_REQUIRED')
        }
        receipts.push({
          phase: current.phase,
          ordinal: attempts,
          hash: createHash('sha256').update(request.bytes).digest('hex'),
          toolResults: tools.length,
          members: observed.members
        })
        current.count++
        return {
          model: input.model,
          ...(tools.length === 0
            ? {
                call: {
                  id: 'q6-search',
                  name: 'knowledge_search',
                  arguments: { query: 'T073_PRESSURE Pressure', sourceIds: [input.sourceId] }
                }
              }
            : tools.length === 1
              ? {
                  call: {
                    id: 'q6-read',
                    name: 'source_read',
                    arguments: { sourceId: input.sourceId, select: { kind: 'all' }, charLimit: 64000 }
                  }
                }
              : { text: `Pressure is 12 kPa. Calibration does not waive approval. [${member!.n}]` })
        }
      } catch (error) {
        failed = true
        throw error
      }
    },
    read() {
      return { attempts, generations: receipts.length, judges, failed, receipts: structuredClone(receipts) }
    },
    rejectBeforeParse() {
      attempts++
      failed = true
    }
  }
}
export function assertGovernanceOrdinaryEdition(
  edition: OrdinaryEdition,
  target: OrdinaryTarget,
  root: { vaultId: string; entityType: string; entityId: string },
  originalHash: string
): void {
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right),
    chunks = edition.chunks.map((chunk) => chunk.id).sort()
  if (
    edition.active.manifestId !== target.manifestId ||
    edition.active.revisionId !== target.revisionId ||
    edition.active.sequence !== target.sequence ||
    edition.originalHash !== originalHash ||
    !edition.nativeRefs.length ||
    edition.nativeRefs.some(
      (ref) =>
        ref.rootRef.vaultId !== root.vaultId ||
        ref.rootRef.entityType !== root.entityType ||
        ref.rootRef.entityId !== root.entityId ||
        ref.revisionId !== target.revisionId ||
        ref.sourceSnapshotHash !== originalHash
    ) ||
    !chunks.length ||
    edition.chunks.some((chunk) => chunk.revisionId !== target.revisionId || !chunk.hashMatches) ||
    !same(edition.lexical.map((entry) => entry.chunkRevisionId).sort(), chunks) ||
    edition.lexical.some((entry) => !entry.ready || !entry.live) ||
    !edition.vectors.length ||
    edition.vectors.some((entry) => !entry.ready || !chunks.includes(entry.chunkRevisionId)) ||
    !edition.physical ||
    edition.physical.manifestId !== target.manifestId ||
    edition.physical.revisionId !== target.revisionId ||
    edition.physical.vectorErrors.length ||
    !same(edition.vectors.map((entry) => entry.projectionId).sort(), [...edition.physical.readyProjectionIds].sort())
  )
    throw new Error('Q6_ORDINARY_EDITION_MISMATCH')
}
export async function observeOrAskGovernanceOrdinary(
  page: Page,
  input: { providerId: string; model: string; text: string; sourceId: string },
  pending: PendingAnswer | undefined,
  onSent: (identity: PendingAnswer) => void
) {
  if (pending) return { conversationId: pending.conversationId, message: await terminalAnswer(page, pending) }
  return askInApp(
    page,
    { providerId: input.providerId, model: input.model, text: input.text, scope: { type: 'items', notes: [], sources: [input.sourceId] } },
    onSent,
    45_000
  )
}

/** The only HTTP listener is the test's own exact loopback peer. Every request
 * is recorded before validation; no remote transport or judge is implemented. */
export async function startGovernanceOrdinaryPeer(input: {
  sourceId: string
  model: string
  question: string
  requestDirectory: string
  record(phase: string, value: unknown): void
}) {
  const protocol = createGovernanceOrdinaryProtocol(input),
    server = createServer(async (request, response) => {
      const parts: Buffer[] = []
      let size = 0,
        counted = false
      try {
        for await (const part of request) {
          const bytes = Buffer.from(part)
          size += bytes.length
          if (size > 4 * 1024 * 1024) throw new Error('Q6_ORDINARY_BODY_LIMIT')
          parts.push(bytes)
        }
        const bytes = Buffer.concat(parts),
          ordinal = protocol.read().attempts + 1,
          path = join(input.requestDirectory, String(ordinal).padStart(3, '0') + '.json')
        writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
        input.record('q6-physical-peer-request-received', { ordinal, path, sha256: createHash('sha256').update(bytes).digest('hex') })
        counted = true
        const turn = protocol.receive({ method: request.method ?? '', path: request.url ?? '', bytes }),
          body = JSON.parse(bytes.toString()) as Record<string, unknown>
        writeEvidenceReply(response, 'openai', body, request.url ?? '', turn)
      } catch (error) {
        if (!counted) protocol.rejectBeforeParse()
        input.record('q6-physical-peer-request-rejected', {
          reasonCode: error instanceof Error ? error.message : 'Q6_ORDINARY_PEER_FAILED'
        })
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'Q6_ORDINARY_PEER_REJECTED' } }))
      }
    })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Q6_ORDINARY_LOOPBACK_REQUIRED')
  return {
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    protocol,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
}
