import { expect, it } from 'vitest'
import { randomUUID, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import * as protocol from '../documentProtocol'
import profile from '../../../../../resources/parsers/docling/host-profile.json'

const requestId = randomUUID()
const sample = (phase: string, index = 1, options: Record<string, unknown> = {}) => ({
  type: 'phase',
  protocol: protocol.DOCUMENT_PROTOCOL,
  requestId,
  operation: 'docling',
  phase,
  cpuSeconds: index / 10,
  elapsedMs: index * 10,
  maxRSSBytes: index * 1024,
  ...options
})

it.each([
  ['docling', ['IMPORT', 'CONFIGURE', 'NATIVE_FRAMES', 'CONVERT', 'SERIALIZE', 'COMPRESS', 'WRITE']],
  ['syntax', ['IMPORT', 'CONFIGURE', 'CONVERT', 'SERIALIZE', 'WRITE']]
] as const)('accepts the actual complete %s phase path and preserves only cumulative measurements', (operation, phases) => {
  const tracker = protocol.createDocumentPhaseTracker(requestId, operation)
  expect(tracker.lastObservedChildPhase).toBeNull()
  tracker.hello()
  for (const [i, phase] of phases.entries()) tracker.observe(sample(phase, i + 1, { operation }))
  tracker.terminal()
  expect(tracker.samples).toEqual(
    phases.map((phase, i) => ({ phase, cpuSeconds: (i + 1) / 10, elapsedMs: (i + 1) * 10, maxRSSBytes: (i + 1) * 1024 }))
  )
  expect(tracker.lastObservedChildPhase).toBe('WRITE')
})

it.each(['native-evidence', 'native-semantic', 'docling-semantic', 'code-semantic'] as const)(
  'keeps %s phase facts genuinely absent',
  (operation) => {
    const tracker = protocol.createDocumentPhaseTracker(requestId, operation)
    tracker.hello()
    expect(() => tracker.observe(sample('IMPORT', 1, { operation }))).toThrow('DOCUMENT_PROTOCOL_INVALID')
    tracker.terminal()
    expect(tracker.samples).toEqual([])
    expect(tracker.lastObservedChildPhase).toBeNull()
  }
)

it('rejects premature, repeated, out of order, incomplete and late phase facts', () => {
  const tracker = protocol.createDocumentPhaseTracker(requestId, 'docling')
  expect(() => tracker.observe(sample('IMPORT'))).toThrow('DOCUMENT_PROTOCOL_INVALID')
  tracker.hello()
  expect(() => tracker.observe(sample('CONFIGURE'))).toThrow('DOCUMENT_PROTOCOL_INVALID')
  tracker.observe(sample('IMPORT'))
  expect(() => tracker.observe(sample('IMPORT'))).toThrow('DOCUMENT_PROTOCOL_INVALID')
  expect(() => tracker.terminal()).toThrow('DOCUMENT_PROTOCOL_INVALID')
  tracker.close()
  expect(() => tracker.observe(sample('CONFIGURE', 2))).toThrow('DOCUMENT_PROTOCOL_INVALID')
})

it('rejects a phase after a complete terminal and cannot reopen its handshake', () => {
  const tracker = protocol.createDocumentPhaseTracker(requestId, 'syntax')
  tracker.hello()
  for (const [i, phase] of ['IMPORT', 'CONFIGURE', 'CONVERT', 'SERIALIZE', 'WRITE'].entries())
    tracker.observe(sample(phase, i + 1, { operation: 'syntax' }))
  tracker.terminal()
  expect(() => tracker.observe(sample('WRITE', 6, { operation: 'syntax' }))).toThrow('DOCUMENT_PROTOCOL_INVALID')
  expect(() => tracker.hello()).toThrow('DOCUMENT_PROTOCOL_INVALID')
})

it.each([
  { requestId: randomUUID() },
  { operation: 'syntax' },
  { protocol: 'other' },
  { phase: 'BODY' },
  { stderr: 'PRIVATE_SENTINEL' },
  { path: '/private/source' },
  { cpuSeconds: -1 },
  { cpuSeconds: Infinity },
  { elapsedMs: NaN },
  { maxRSSBytes: 1.5 }
])('rejects forged identities and unsafe phase metadata (%j)', (options) => {
  const tracker = protocol.createDocumentPhaseTracker(requestId, 'docling')
  tracker.hello()
  expect(() => tracker.observe(sample('IMPORT', 1, options))).toThrow('DOCUMENT_PROTOCOL_INVALID')
  expect(tracker.samples).toEqual([])
})

it.each(['cpuSeconds', 'elapsedMs', 'maxRSSBytes'])('rejects known %s regressions across unknown samples', (field) => {
  const tracker = protocol.createDocumentPhaseTracker(requestId, 'docling')
  tracker.hello()
  tracker.observe(sample('IMPORT', 1, { [field]: 10 }))
  tracker.observe(sample('CONFIGURE', 2, { [field]: null }))
  expect(() => tracker.observe(sample('NATIVE_FRAMES', 3, { [field]: 9 }))).toThrow('DOCUMENT_PROTOCOL_INVALID')
  expect(tracker.samples[1][field as 'cpuSeconds']).toBeNull()
})

it('allows genuine over-limit measurements and leaves unknowns null without changing request limits', () => {
  const tracker = protocol.createDocumentPhaseTracker(requestId, 'docling')
  tracker.hello()
  tracker.observe(sample('IMPORT', 1, { cpuSeconds: 1200, elapsedMs: null, maxRSSBytes: 4 * 1024 ** 3 + 1 }))
  expect(tracker.samples[0]).toMatchObject({ cpuSeconds: 1200, elapsedMs: null, maxRSSBytes: 4 * 1024 ** 3 + 1 })
  expect(profile.limits).toMatchObject({ cpuSeconds: 1080, wallMs: 600000, rssBytes: 4 * 1024 ** 3 })
})

it('does not discard a real over-limit terminal measurement as a protocol shape failure', () => {
  const hash = 'a'.repeat(64)
  expect(
    protocol.DocumentTerminalSchema.safeParse({
      type: 'result',
      protocol: protocol.DOCUMENT_PROTOCOL,
      requestId,
      sourceHash: hash,
      profileHash: hash,
      inventoryHash: hash,
      operation: 'docling',
      binding: {
        rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'source' },
        revisionId: uuidv7(),
        snapshotHash: hash,
        parserProfileId: uuidv7(),
        recipeId: uuidv7(),
        sourceEpoch: 0,
        policyEpoch: 0,
        embeddingProfileId: null
      },
      artifactHash: hash,
      artifactBytes: 2,
      conversionStatus: 'success',
      cpuSeconds: 1101.25,
      maxRSSBytes: 4 * 1024 ** 3 + 1
    }).success
  ).toBe(true)
})

it.runIf(process.platform === profile.platform && process.arch === profile.arch)(
  'the actual Python phase emitter samples cumulative resource usage from one real worker clock origin',
  () => {
    const output = execFileSync(
      'python3',
      [
        '-c',
        `import runpy,time,sys
m=runpy.run_path(sys.argv[1],run_name='phase_unit')
r={'requestId':'${requestId}','operation':'docling'}
m['enter_phase'](r,'IMPORT')
time.sleep(0.005)
m['enter_phase'](r,'CONFIGURE')
`,
        resolve('resources/parsers/docling/worker.py')
      ],
      { encoding: 'utf8' }
    )
    const events = output
      .trim()
      .split('\n')
      .map((line) => protocol.DocumentPhaseEventSchema.parse(JSON.parse(line)))
    expect(events.map((event) => event.phase)).toEqual(['IMPORT', 'CONFIGURE'])
    expect(events[1].cpuSeconds!).toBeGreaterThanOrEqual(events[0].cpuSeconds!)
    expect(events[1].elapsedMs!).toBeGreaterThan(events[0].elapsedMs!)
    expect(events[0].maxRSSBytes!).toBeGreaterThan(0)
    expect(Object.keys(events[0]).sort()).toEqual(
      ['type', 'protocol', 'requestId', 'operation', 'phase', 'cpuSeconds', 'elapsedMs', 'maxRSSBytes'].sort()
    )
    expect(createHash('sha256').update(readFileSync('resources/parsers/docling/worker.py')).digest('hex')).toBe(profile.workerHash)
  }
)
