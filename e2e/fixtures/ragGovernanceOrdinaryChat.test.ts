import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import {
  assertGovernanceOrdinaryEdition,
  createGovernanceOrdinaryProtocol,
  observeOrAskGovernanceOrdinary,
  startGovernanceOrdinaryPeer,
  type OrdinaryEdition
} from './knowledgeHealthGovernanceOrdinaryChat'
import { NATIVE_Q8_QUESTION } from './knowledgeHealthIssueResolutionFrozenInput'

const root = { vaultId: 'vault', entityType: 'source', entityId: 'source' },
  originalHash = 'a'.repeat(64),
  target = { manifestId: 'M0', revisionId: 'R0', sequence: 2 },
  model = 'deepseek-flash',
  text = 'Pressure is 12 kPa. Calibration does not waive approval.',
  digest = createHash('sha256').update(text).digest('hex'),
  evidence = `<jiwei-evidence id="00000000-0000-7000-8000-000000000001" n="1" hash="${digest}">\n${text}\n</jiwei-evidence id="00000000-0000-7000-8000-000000000001">`
afterEach(() => vi.unstubAllGlobals())
function request(tools: number, overrides: Record<string, unknown> = {}) {
  const header = JSON.stringify({
    input: { kind: 'durable_manifest', manifestId: 'M0', revisionId: 'R0' },
    requestedRange: { kind: 'all' },
    readState: { complete: true },
    next: null
  })
  return {
    method: 'POST',
    path: '/v1/chat/completions',
    bytes: Buffer.from(
      JSON.stringify({
        model,
        messages: [
          { role: 'user', content: NATIVE_Q8_QUESTION },
          ...(tools ? [{ role: 'tool', content: evidence }] : []),
          ...(tools > 1 ? [{ role: 'tool', content: header + '\n' + evidence }] : [])
        ],
        tools: [{ type: 'function', function: { name: 'source_read' } }],
        ...overrides
      })
    )
  }
}
const protocol = () => createGovernanceOrdinaryProtocol({ sourceId: 'source', model, question: NATIVE_Q8_QUESTION })
it('drives two genuine tool rounds and refuses a seventh physical generation', () => {
  const peer = protocol()
  for (const phase of ['rollback', 'correction'] as const) {
    peer.arm(phase, target)
    expect(peer.receive(request(0))).toMatchObject({ call: { name: 'knowledge_search', arguments: { sourceIds: ['source'] } } })
    expect(peer.receive(request(1))).toMatchObject({ call: { name: 'source_read', arguments: { select: { kind: 'all' } } } })
    expect(peer.receive(request(2))).toMatchObject({ text: 'Pressure is 12 kPa. Calibration does not waive approval. [1]' })
  }
  expect(peer.read()).toMatchObject({ attempts: 6, generations: 6, judges: 0, failed: false })
  expect(() => peer.receive(request(2))).toThrow('Q6_ORDINARY_SEND_LIMIT')
  expect(peer.read()).toMatchObject({ attempts: 7, generations: 6, failed: true })
})
it.each(['judge', 'gold', 'model', 'question', 'path', 'method', 'order'] as const)(
  'rejects %s before issuing any controlled answer',
  (fault) => {
    const peer = protocol()
    peer.arm('rollback', target)
    const value = request(fault === 'order' ? 1 : 0, {
      ...(fault === 'judge' ? { system: 'knowledge-answer-judge-v1' } : {}),
      ...(fault === 'gold' ? { system: 'Q8_INDEPENDENT_GOLD_ONLY' } : {}),
      ...(fault === 'model' ? { model: 'another-model' } : {}),
      ...(fault === 'question' ? { messages: [{ role: 'user', content: 'unfrozen question' }] } : {})
    })
    if (fault === 'path') value.path = '/v1/responses'
    if (fault === 'method') value.method = 'GET'
    expect(() => peer.receive(value)).toThrow()
    expect(peer.read()).toMatchObject({ attempts: 1, generations: 0, failed: true })
    expect(peer.read().judges).toBe(fault === 'judge' ? 1 : 0)
  }
)
it('requires an all-source complete read of the exact target edition before its final answer', () => {
  for (const fault of ['edition', 'partial', 'range'] as const) {
    const peer = protocol()
    peer.arm('rollback', target)
    peer.receive(request(0))
    peer.receive(request(1))
    const value = request(2),
      body = JSON.parse(value.bytes.toString())
    body.messages[2].content = body.messages[2].content
      .replace(fault === 'edition' ? '"M0"' : 'no-op', '"wrong-edition"')
      .replace(fault === 'partial' ? '"complete":true' : 'no-op', '"complete":false')
      .replace(fault === 'range' ? '"kind":"all"' : 'no-op', '"kind":"preview"')
    value.bytes = Buffer.from(JSON.stringify(body))
    expect(() => peer.receive(value), fault).toThrow('Q6_ORDINARY_FULL_SOURCE_REQUIRED')
    expect(peer.read()).toMatchObject({ generations: 2, failed: true })
  }
})
it('records a malformed physical HTTP request before failing closed without a resend allowance', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'q6-ordinary-http-')),
    observations: { phase: string; value: unknown }[] = [],
    peer = await startGovernanceOrdinaryPeer({
      sourceId: 'source',
      model,
      question: NATIVE_Q8_QUESTION,
      requestDirectory: directory,
      record: (phase, value) => observations.push({ phase, value })
    })
  try {
    peer.protocol.arm('rollback', target)
    const response = await fetch(peer.endpoint + '/chat/completions', { method: 'POST', body: '{invalid' })
    expect(response.status).toBe(500)
    expect(peer.protocol.read()).toMatchObject({ attempts: 1, generations: 0, failed: true })
    expect(observations.map((row) => row.phase)).toEqual(['q6-physical-peer-request-received', 'q6-physical-peer-request-rejected'])
    expect(() => peer.protocol.arm('rollback', target)).toThrow('Q6_ORDINARY_CANNOT_REARM')
  } finally {
    await peer.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
function edition(): OrdinaryEdition {
  return {
    active: target,
    originalHash,
    nativeRefs: [{ rootRef: root, revisionId: 'R0', sourceSnapshotHash: originalHash }],
    chunks: [{ id: 'chunk', revisionId: 'R0', hashMatches: true }],
    lexical: [{ chunkRevisionId: 'chunk', ready: true, live: true }],
    vectors: [{ projectionId: 'projection', chunkRevisionId: 'chunk', ready: true }],
    physical: { manifestId: 'M0', revisionId: 'R0', readyProjectionIds: ['projection'], vectorErrors: [] }
  }
}
it('accepts only coherent native spans, FTS and physical vectors from the requested manifest', () => {
  expect(() => assertGovernanceOrdinaryEdition(edition(), target, root, originalHash)).not.toThrow()
  for (const fault of ['pointer', 'native', 'chunk', 'fts', 'vector', 'physical', 'original'] as const) {
    const state = edition()
    if (fault === 'pointer') state.active = { ...target, manifestId: 'M1' }
    if (fault === 'native') state.nativeRefs[0].revisionId = 'R1'
    if (fault === 'chunk') state.chunks[0].revisionId = 'R1'
    if (fault === 'fts') state.lexical[0].live = false
    if (fault === 'vector') state.vectors[0].projectionId = 'unbound-projection'
    if (fault === 'physical') state.physical!.manifestId = 'M1'
    if (fault === 'original') state.originalHash = 'b'.repeat(64)
    expect(() => assertGovernanceOrdinaryEdition(state, target, root, originalHash), fault).toThrow('Q6_ORDINARY_EDITION_MISMATCH')
  }
})
it('observes an existing message identity without calling chat.send again', async () => {
  vi.stubGlobal('window', {
    jiwei: {
      chat: {
        send: () => {
          throw new Error('RESUME_MUST_NOT_SEND')
        },
        messages: (conversationId: string) => [{ id: 'existing-message', conversationId, status: 'done', content: text }]
      }
    }
  })
  const page = { evaluate: async (fn: (value: unknown) => unknown, value: unknown) => fn(value) } as unknown as Page,
    observed = await observeOrAskGovernanceOrdinary(
      page,
      { providerId: 'provider', model, text: NATIVE_Q8_QUESTION, sourceId: 'source' },
      { conversationId: 'existing-conversation', messageId: 'existing-message' },
      () => {
        throw new Error('RESUME_MUST_NOT_CREATE_IDENTITY')
      }
    )
  expect(observed).toMatchObject({ conversationId: 'existing-conversation', message: { id: 'existing-message', status: 'done' } })
})
