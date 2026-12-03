import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  mode: 'cloud' as 'cloud' | 'local' | 'off',
  model: 'fixture',
  fetch: vi.fn(),
  local: vi.fn(),
  assertCurrent: vi.fn()
}))
vi.mock('electron', () => ({ net: { fetch: fixture.fetch } }))
vi.mock('electron-log/main', () => ({ default: { error: vi.fn() } }))
vi.mock('../../settings', () => ({
  getSettings: () => ({ ai: { embedding: { mode: fixture.mode, providerId: 'fixture', model: fixture.model } } })
}))
vi.mock('../../../events', () => ({ emit: vi.fn() }))
vi.mock('../providers', () => ({ getProviderRow: () => ({ baseUrl: 'https://fixture.invalid/v1' }), decryptKey: () => '' }))
// Engineering HTTP/process doubles; actual local transport and facade remain under test.
vi.mock('../llamaServer', () => ({
  LlamaServer: class {
    run<T>(operation: (url: string, assertCurrent: () => void) => Promise<T>): Promise<T> {
      return operation('http://127.0.0.1:1', fixture.assertCurrent)
    }
  }
}))
vi.mock('../accel', () => ({ modelsDir: () => '/unused-engineering-fixture' }))
vi.mock('../llamaRuntime', () => ({ runtimeManager: {}, llamaSupported: () => false }))
import { embedRaw } from '../localEmbedding'
import { embed, getStatus, isReady, setStatus, refreshStatus } from '../embedding'

beforeEach(() => {
  fixture.assertCurrent.mockReset()
  fixture.mode = 'cloud'
  fixture.model = 'fixture'
  fixture.fetch.mockReset().mockImplementation(async (_url, init) => {
    const inputs = JSON.parse(init.body).input as string[]
    return Response.json({ data: inputs.map((_, index) => ({ index, embedding: [1, ...Array(511).fill(0)] })) })
  })
  vi.stubGlobal('fetch', fixture.local)
  fixture.local.mockReset().mockImplementation(async (_url, init) => {
    const inputs = JSON.parse(init.body).input as string[]
    return Response.json({ data: inputs.map((_, index) => ({ index, embedding: [1, ...Array(767).fill(0)] })) })
  })
})

describe('web embedding send guard', () => {
  it('disables both transports while retaining the saved cloud choice', async () => {
    fixture.mode = 'off'
    await expect(embed(['private'], 'doc')).rejects.toThrow('EMBEDDING_UNCONFIGURED')
    expect(await isReady()).toBe(false)
    expect(await refreshStatus()).toMatchObject({ mode: 'off', state: 'unconfigured', message: null })
    expect(fixture.fetch).not.toHaveBeenCalled()
    expect(fixture.local).not.toHaveBeenCalled()
  })

  it('rejects cloud dimensions before MRL truncation can disguise an incompatible model', async () => {
    fixture.fetch.mockResolvedValue(Response.json({ data: [{ index: 0, embedding: Array(768).fill(0) }] }))
    await expect(embed(['合成资料'], 'doc')).rejects.toThrow(/768/)
  })
  it('rejects before any cloud request when current privacy denies the candidate', async () => {
    const denied = new Error('Controlled privacy denial')
    await expect(
      embed(['private'], 'doc', undefined, () => {
        throw denied
      })
    ).rejects.toBe(denied)
    expect(fixture.fetch).not.toHaveBeenCalled()
  })

  it.each(['cloud', 'local'] as const)('stops subsequent %s batches after privacy changes during the first batch', async (mode) => {
    fixture.mode = mode
    let allowed = true
    const guard = () => {
      if (!allowed) throw new Error('Controlled privacy denial')
    }
    if (mode === 'cloud') {
      fixture.fetch.mockImplementation(async (_url, init) => {
        allowed = false
        const inputs = JSON.parse(init.body).input as string[]
        return Response.json({ data: inputs.map((_, index) => ({ index, embedding: [1, ...Array(511).fill(0)] })) })
      })
    } else
      fixture.local.mockImplementation(async (_url, init) => {
        allowed = false
        const inputs = JSON.parse(init.body).input as string[]
        return Response.json({ data: inputs.map((_, index) => ({ index, embedding: [1, ...Array(767).fill(0)] })) })
      })
    await expect(
      embed(
        Array.from({ length: 33 }, (_, i) => `passage-${i}`),
        'doc',
        undefined,
        guard
      )
    ).rejects.toThrow('Controlled privacy denial')
    expect(mode === 'cloud' ? fixture.fetch : fixture.local).toHaveBeenCalledTimes(1)
  })

  it('preserves unguarded batching and normalization for existing callers', async () => {
    const result = await embed(
      Array.from({ length: 33 }, (_, i) => `passage-${i}`),
      'doc'
    )
    expect(fixture.fetch).toHaveBeenCalledTimes(3)
    expect(result).toEqual(Array.from({ length: 33 }, () => [1, ...Array(511).fill(0)]))
  })
})

it('dimension errors survive status refresh until a model change or retry, then await verified cloud admission', async () => {
  setStatus({ state: 'error', message: 'Embedding model returned768dimensions' })
  await refreshStatus()
  expect(getStatus()).toMatchObject({ state: 'error', message: 'Embedding model returned768dimensions' })
  fixture.model = 'compatible'
  await refreshStatus()
  expect(getStatus()).toMatchObject({ state: 'starting', message: null })
  setStatus({ state: 'error', message: 'retryable error' })
  await refreshStatus(true)
  expect(getStatus()).toMatchObject({ state: 'starting', message: null })
})

afterEach(() => vi.unstubAllGlobals())

for (const mode of ['cloud', 'local'] as const) {
  describe(`${mode} actual transport response contract (engineering HTTP doubles)`, () => {
    const dim = mode === 'cloud' ? 512 : 768
    const vector = (position = 0, value = 1) => Array.from({ length: dim }, (_, i) => (i === position ? value : 0))
    const row = (index: number) => ({ index, embedding: vector(index) })
    const cases: [string, unknown][] = [
      ['null body', null],
      ['absent data', {}],
      ['malformed data', { data: {} }],
      ['null row', { data: [null, row(1)] }],
      ['missing row', { data: [row(0)] }],
      ['extra row', { data: [row(0), row(1), row(2)] }],
      ...[-1, 0.5, 2, 0].map((index): [string, unknown] => [`invalid second index ${index}`, { data: [row(0), row(index)] }]),
      ['missing index', { data: [row(0), { embedding: vector() }] }],
      ['wrong dimension', { data: [row(0), { index: 1, embedding: [1] }] }],
      ...[NaN, Infinity, 0, Number.MAX_VALUE].map((value): [string, unknown] => [
        `invalid vector ${value}`,
        { data: [row(0), { index: 1, embedding: Array(dim).fill(value) }] }
      ]),
      ['string vector', { data: [row(0), { index: 1, embedding: Array(dim).fill('1') }] }]
    ]
    beforeEach(() => {
      fixture.mode = mode
    })
    it.each(cases)('rejects entire batch: %s', async (_name, body) => {
      // json() double preserves non-JSON NaN/Infinity for the unknown-value boundary.
      const transport = mode === 'cloud' ? fixture.fetch : fixture.local
      transport.mockResolvedValue({ ok: true, json: async () => body })
      await expect(embed(['first', 'second'], 'doc')).rejects.toThrow()
    })
    it('restores shuffled associations and preserves raw768 versus legacy512', async () => {
      const transport = mode === 'cloud' ? fixture.fetch : fixture.local
      transport.mockResolvedValue({ ok: true, json: async () => ({ data: [row(1), row(0)] }) })
      const result = await embed(['first', 'second'], 'doc')
      expect(result).toEqual([vector(0).slice(0, 512), vector(1).slice(0, 512)])
      if (mode === 'local') expect(await embedRaw(['first', 'second'])).toEqual([vector(0), vector(1)])
    })
    it('rejects later invalid batch without successful prefix or further sends', async () => {
      const transport = mode === 'cloud' ? fixture.fetch : fixture.local
      transport
        .mockResolvedValueOnce({ ok: true, json: async () => ({ data: Array.from({ length: 16 }, (_, i) => row(i)) }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [] }) })
      await expect(
        embed(
          Array.from({ length: 33 }, (_, i) => `synthetic-${i}`),
          'doc'
        )
      ).rejects.toThrow()
      expect(transport).toHaveBeenCalledTimes(2)
    })
    it('normalizes finite extreme magnitudes without zero substitution', async () => {
      const transport = mode === 'cloud' ? fixture.fetch : fixture.local
      for (const value of [1e300, Number.MIN_VALUE]) {
        transport.mockResolvedValue({ ok: true, json: async () => ({ data: [{ index: 0, embedding: vector(0, value) }] }) })
        expect((await embed(['synthetic'], 'doc'))[0]).toEqual(vector().slice(0, 512))
      }
    })
    it('sanitizes transport and JSON errors without exposing body, URL or cause', async () => {
      const transport = mode === 'cloud' ? fixture.fetch : fixture.local
      for (const response of [
        () => Promise.reject(new Error('secret-url-input-header')),
        async () => ({
          ok: true,
          json: async () => {
            throw new Error('secret-provider-body')
          }
        }),
        async () => ({ ok: false, status: 500, text: async () => 'secret-provider-body' })
      ]) {
        transport.mockImplementation(response)
        const error = await embed(['synthetic'], 'doc').catch((e: unknown) => e)
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).not.toContain('secret')
        expect((error as Error).cause).toBeUndefined()
      }
    })
  })
}
it('rejects legacy truncation whose retained512 dimensions are zero', async () => {
  fixture.mode = 'local'
  fixture.local.mockResolvedValue({ ok: true, json: async () => ({ data: [{ index: 0, embedding: [...Array(767).fill(0), 1] }] }) })
  await expect(embed(['synthetic'], 'doc')).rejects.toThrow('INVALID_VECTOR')
})

it('local stop authority wins over a delayed malformed response', async () => {
  fixture.mode = 'local'
  const stopped = new Error('controlled stopped session')
  fixture.local.mockResolvedValue({
    ok: true,
    json: async () => {
      fixture.assertCurrent.mockImplementation(() => {
        throw stopped
      })
      return { data: [] }
    }
  })
  await expect(embed(['synthetic'], 'doc')).rejects.toBe(stopped)
})
it('sanitized local network failure retains managed recovery classification', async () => {
  fixture.local.mockRejectedValue(new TypeError('fetch secret-url failed'))
  const error = await embedRaw(['synthetic']).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(TypeError)
  expect((error as Error).message).toBe('EMBEDDING_PROVIDER_UNAVAILABLE: fetch failed')
  expect((error as Error).cause).toBeUndefined()
})
