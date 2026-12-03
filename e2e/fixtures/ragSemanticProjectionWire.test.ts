import { afterEach, expect, it, vi } from 'vitest'

// Only unrelated Electron/SQL/parser imports are isolated. The fetch observer,
// its real Response handling and its asynchronous window writes stay unmocked.
const denied = vi.hoisted(() => () => {
  throw new Error('UNUSED_APP_DATABASE_OR_PARSER_OPERATION')
})
const sqlReads = vi.hoisted(() => ({ count: 0 }))
vi.mock('electron', () => ({ app: {}, nativeImage: { createFromBuffer: denied } }))
vi.mock('../../src/main/db', () => ({ openDatabase: denied, closeDatabase: denied }))
vi.mock('../../src/main/db/knowledgeConnection', () => ({
  openKnowledgeConnection: () => {
    sqlReads.count++
    return {
      prepare: () => ({ get: () => ({ n: 0 }) }),
      close: () => {}
    }
  }
}))
vi.mock('../../src/main/db/derivedPayloads', () => ({ putDerivedPayload: denied, payloadHash: denied, registerPayloadFunctions: denied }))
vi.mock('../../src/main/services/parsers/nativeJobs', () => ({ configureInstalledNativeProjection: denied }))
vi.mock('../../src/main/services/ai/localEmbedding', () => ({ stopAndWait: denied }))
vi.mock('../../src/main/services/jobs', () => ({ stopJobsAndWait: denied }))
vi.mock('../../src/main/services/knowledgeHealth/sourceInput', () => ({ captureOriginal: denied, captureOriginalAssetBytes: denied }))
vi.mock('../../src/main/services/parsers/documentJobs', () => ({}))
vi.mock('../../src/main/services/parsers/codeJobs', () => ({}))
vi.mock('../../src/main/services/parsers/tableJobs', () => ({}))
vi.mock('./knowledgeHealthDocumentEvidence', () => ({ installDocumentEvidenceComponents: denied }))
vi.mock('./knowledgeHealthNativeEvidence', () => ({
  observeNativeEvidence: denied,
  stopNativeEvidence: denied,
  inspectNativeEvidence: denied,
  prepareInstalledSpeechEvidence: denied
}))

import {
  inspectProjectionEvidence,
  observeProjectionWire,
  releaseProjectionWire,
  sealProjectionWireWindows,
  snapshotProjectionWireWindows,
  stopProjectionWire
} from './knowledgeHealthProjectionEvidence'

afterEach(() => {
  stopProjectionWire()
  vi.unstubAllGlobals()
  sqlReads.count = 0
})
const request = (text: string) =>
    fetch('http://127.0.0.1:12345/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ input: [text] })
    }),
  response = () =>
    new Response(JSON.stringify({ usage: { prompt_tokens: 3 }, data: [{ embedding: [0, 1] }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })

it('keeps a late response from an earlier source out of the newly installed window', async () => {
  let finish!: (value: Response) => void
  vi.stubGlobal(
    'fetch',
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve
      })
  )
  observeProjectionWire('unused', '', null)
  const previous = request('earlier source literal')
  stopProjectionWire()
  observeProjectionWire('unused', '', null)
  finish(response())
  await previous
  expect(inspectProjectionEvidence('unused', '').wire.embeddings).toEqual([])
})

it('seals the failed source facts before a next source begins instead of clearing them into a pass', async () => {
  vi.stubGlobal('fetch', async () => response())
  const failed = observeProjectionWire('unused', '', null)
  await request('failed source was actually dispatched')
  const sealed = stopProjectionWire([failed])
  expect(sealed[0].embeddings.map((entry) => entry.text)).toEqual(['failed source was actually dispatched'])
  expect(sealed[0].window).toMatchObject({ scope: 'global_fetch_observation_window', sourceOwnerVerified: false, inFlight: 0 })
  const next = observeProjectionWire('unused', '', null)
  expect(stopProjectionWire([next])[0].embeddings).toEqual([])
  expect(sealed[0].embeddings).toHaveLength(1)
  expect(sqlReads.count).toBe(0)
})

it('marks the cutoff as pending and retains the old completion without mutating a sealed snapshot or a later window', async () => {
  let finish!: (value: Response) => void
  vi.stubGlobal('fetch', (_url: unknown, init?: RequestInit) => {
    const input = JSON.parse(String(init?.body)).input[0]
    return input === 'old pending input'
      ? new Promise<Response>((resolve) => {
          finish = resolve
        })
      : Promise.resolve(response())
  })
  const old = observeProjectionWire('unused', '', null),
    pending = request('old pending input'),
    cutoff = stopProjectionWire([old])[0]
  expect(cutoff.dispatches).toHaveLength(1)
  expect(cutoff.embeddings).toEqual([])
  expect(cutoff.window).toMatchObject({ inFlight: 1, closedWhilePending: true, pendingAtSnapshot: true, sourceOwnerVerified: false })
  const next = observeProjectionWire('unused', '', null)
  await request('new current-window input')
  finish(response())
  await pending
  const [settled, current] = stopProjectionWire([old, next])
  expect(settled.embeddings.map((item) => item.text)).toEqual(['old pending input'])
  expect(settled.window).toMatchObject({ inFlight: 0, closedWhilePending: true, pendingAtSnapshot: false })
  expect(current.embeddings.map((item) => item.text)).toEqual(['new current-window input'])
  expect(cutoff.embeddings).toEqual([])
  expect(cutoff.window.pendingAtSnapshot).toBe(true)
  expect(sqlReads.count).toBe(0)
})

it('keeps a late transport failure in its old window and does not clear or relabel it under the next source', async () => {
  let reject!: (cause: Error) => void
  vi.stubGlobal('fetch', (url: string | URL) =>
    String(url).endsWith('/health')
      ? Promise.resolve(new Response('', { status: 503 }))
      : new Promise<Response>((_resolve, fail) => {
          reject = fail
        })
  )
  const old = observeProjectionWire('unused', '', null),
    pending = request('old failing request').catch((error: Error) => error),
    cutoff = stopProjectionWire([old])[0],
    next = observeProjectionWire('unused', '', null)
  reject(new Error('CONTROLLED_FETCH_FAILURE'))
  expect(await pending).toMatchObject({ message: 'CONTROLLED_FETCH_FAILURE' })
  const [failed, current] = stopProjectionWire([old, next])
  expect(failed.dispatches).toHaveLength(1)
  expect(failed.fetchFailures).toEqual([{ path: '/v1/embeddings', name: 'Error', healthStatus: 503 }])
  expect(failed.window.closedWhilePending).toBe(true)
  expect(current.dispatches).toEqual([])
  expect(current.fetchFailures).toEqual([])
  expect(cutoff.window.pendingAtSnapshot).toBe(true)
  expect(sqlReads.count).toBe(0)
})

it('does not trigger a stopped window fault when its tokenizer response arrives during a later source', async () => {
  let finish!: (value: Response) => void
  vi.stubGlobal(
    'fetch',
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve
      })
  )
  const old = observeProjectionWire('unused', 'not-a-business-owner', 'revoke'),
    pending = fetch('http://127.0.0.1:12345/tokenize', {
      method: 'POST',
      body: JSON.stringify({ content: 'old tokenizer text' })
    })
  stopProjectionWire([old])
  const next = observeProjectionWire('unused', '', null)
  finish(new Response(JSON.stringify({ tokens: [1, 2] }), { headers: { 'content-type': 'application/json' } }))
  await pending
  const [previous, current] = stopProjectionWire([old, next])
  expect(previous.tokens).toHaveLength(1)
  expect(previous.faultApplied).toBe(false)
  expect(current.tokens).toEqual([])
  expect(sqlReads.count).toBe(0)
})

it('preserves the existing live cancel pause and release within its own window', async () => {
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(JSON.stringify({ tokens: [1, 2] }), {
        headers: { 'content-type': 'application/json' }
      })
  )
  const id = observeProjectionWire('unused', '', 'cancel'),
    pending = fetch('http://127.0.0.1:12345/tokenize', {
      method: 'POST',
      body: JSON.stringify({ content: 'current live tokenization' })
    })
  await vi.waitFor(() => expect(inspectProjectionEvidence('unused', '').wire.paused).toBe(true))
  releaseProjectionWire()
  await pending
  const sealed = stopProjectionWire([id])[0]
  expect(sealed.faultApplied).toBe(true)
  expect(sealed.faultAfterSequence).toBe(0)
  expect(sealed.paused).toBe(false)
  expect(sealed.tokens).toHaveLength(1)
  expect(sealed.window.inFlight).toBe(0)
})

it('records a previous source background request initiated in the new interval without claiming new source ownership', async () => {
  vi.stubGlobal('fetch', async () => response())
  const old = observeProjectionWire('unused', '', null)
  stopProjectionWire([old])
  const next = observeProjectionWire('unused', '', null)
  await request('earlier source background producer initiated later')
  const [previous, current] = stopProjectionWire([old, next])
  expect(previous.dispatches).toEqual([])
  expect(current.embeddings.map((entry) => entry.text)).toEqual(['earlier source background producer initiated later'])
  expect(current.window.sourceOwnerVerified).toBe(false)
  expect(current.window.coverage).toContain('neither complete source coverage nor dispatch source ownership')
})

it('retains a failed remote attempt in its closed window while the next interval starts separately', async () => {
  vi.stubGlobal('fetch', async () => {
    throw new Error('PHYSICAL_NETWORK_NOT_ALLOWED_IN_THIS_TEST')
  })
  const old = observeProjectionWire('unused', '', null)
  await expect(fetch('https://unapproved.invalid/embeddings')).rejects.toThrow('UNEXPECTED_REMOTE_MODEL_SEND')
  const failed = stopProjectionWire([old])[0],
    next = observeProjectionWire('unused', '', null),
    current = stopProjectionWire([next])[0]
  expect(failed.remote).toBe(1)
  expect(failed.window.sourceOwnerVerified).toBe(false)
  expect(current.remote).toBe(0)
  expect(failed.remote).toBe(1)
})

it('keeps the remote deny boundary installed across the caller await after sealing a window', async () => {
  let physicalSends = 0
  vi.stubGlobal('fetch', async () => {
    physicalSends++
    return response()
  })
  const id = observeProjectionWire('unused', '', null)
  const sealed = sealProjectionWireWindows([id])
  await Promise.resolve() // persistence / next-source / owner-close scheduling boundary
  await expect(fetch('https://unapproved.invalid/embeddings')).rejects.toThrow('UNEXPECTED_REMOTE_MODEL_SEND')
  expect(physicalSends).toBe(0)
  expect(snapshotProjectionWireWindows([sealed.idleWindowId])[0].remote).toBe(1)
})

it('retains the idle interval facts independently when the next source starts and seals', async () => {
  vi.stubGlobal('fetch', async () => response())
  const first = observeProjectionWire('unused', '', null)
  await request('first source observed input')
  const sealedFirst = sealProjectionWireWindows([first])
  await Promise.resolve()
  await request('background input during caller persistence')
  const next = observeProjectionWire('unused', '', null),
    sealedNext = sealProjectionWireWindows([sealedFirst.idleWindowId, next]),
    idle = sealedNext.windows.find((item) => item.window.id === sealedFirst.idleWindowId)!,
    nextSource = sealedNext.windows.find((item) => item.window.id === next)!
  expect(idle.embeddings.map((item) => item.text)).toEqual(['background input during caller persistence'])
  expect(idle.window.sourceOwnerVerified).toBe(false)
  expect(idle.window.stoppedAt).not.toBeNull()
  expect(nextSource.embeddings).toEqual([])
  expect(sealedFirst.windows[0].embeddings.map((item) => item.text)).toEqual(['first source observed input'])
  expect(sqlReads.count).toBe(0)
})

it('keeps cleanup and pre-close snapshots behind the idle deny boundary while retaining the final cutoff limitation', async () => {
  let physicalSends = 0
  vi.stubGlobal('fetch', async () => {
    physicalSends++
    return response()
  })
  const source = observeProjectionWire('unused', '', null),
    cleanup = sealProjectionWireWindows([source])
  for (const stage of ['final runtime inspection', 'report persistence', 'judge owner close', 'pre-close snapshot']) {
    await Promise.resolve()
    snapshotProjectionWireWindows([cleanup.idleWindowId])
    await expect(fetch('https://unapproved.invalid/' + encodeURIComponent(stage))).rejects.toThrow('UNEXPECTED_REMOTE_MODEL_SEND')
  }
  const cutoff = snapshotProjectionWireWindows([cleanup.idleWindowId])[0]
  expect(cutoff.window.stoppedAt).toBeNull()
  expect(cutoff.remote).toBe(4)
  await Promise.resolve() // process-close scheduling happens after the last saved snapshot
  await expect(fetch('https://unapproved.invalid/process-close')).rejects.toThrow('UNEXPECTED_REMOTE_MODEL_SEND')
  expect(cutoff.remote).toBe(4)
  expect(snapshotProjectionWireWindows([cleanup.idleWindowId])[0].remote).toBe(5)
  expect(physicalSends).toBe(0)
  expect(sqlReads.count).toBe(0)
})

it('retains the existing explicit stop for an authorized answer interval and reinstalls denial on observe', async () => {
  let physicalSends = 0
  vi.stubGlobal('fetch', async () => {
    physicalSends++
    return response()
  })
  observeProjectionWire('unused', '', null)
  stopProjectionWire()
  await fetch('https://authorized-answer.invalid/completions')
  observeProjectionWire('unused', '', null)
  await expect(fetch('https://unapproved.invalid/completions')).rejects.toThrow('UNEXPECTED_REMOTE_MODEL_SEND')
  expect(physicalSends).toBe(1)
})
