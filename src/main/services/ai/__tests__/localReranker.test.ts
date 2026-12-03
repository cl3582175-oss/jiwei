import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SearchHit } from '@shared/types'
import type { RuntimeInstallation } from '../llamaRuntime'

const fixture = vi.hoisted(() => ({ root: '', localCompute: 'auto' as 'auto' | 'cpu' }))
vi.mock('electron', () => ({ app: { getPath: () => fixture.root } }))
vi.mock('electron-log/main', () => ({ default: { warn: vi.fn() } }))
vi.mock('../../settings', () => ({ getSettings: () => ({ ai: { localCompute: fixture.localCompute } }) }))
vi.mock('../llamaRuntime', () => ({ runtimeManager: {} }))

import { prepareInstalledReranker, rerankInstalledEvidence, stopInstalledReranker } from '../localReranker'
import { measureLocalRerankerBundle } from '../localRerankerArtifacts'
import { hasRealRerankerFixture, prepareRealRerankerFixture } from './fixtures/realReranker'

const runtimeAt = (directory: string): RuntimeInstallation => ({
  directory,
  binary: join(directory, 'llama-server'),
  variant: 'metal',
  legacy: true
})
const candidate = (key: string, text: string, score = 1) => {
  const value: SearchHit = {
    parentType: 'source',
    parentId: key,
    ownerId: key,
    title: key,
    text,
    locator: null,
    score,
    learnedAt: null,
    updatedAt: null,
    status: null,
    origin: null
  }
  return { key, score, value }
}
const owner = () => ({ assertCurrent: vi.fn(), authorize: vi.fn(() => true) })
beforeEach(async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'jiwei-test-reranker-'))
  fixture.localCompute = 'auto'
})
afterEach(async () => {
  await stopInstalledReranker()
  await rm(fixture.root, { recursive: true, force: true })
})

describe('local reranker admission', () => {
  it('returns the base ranking by default without trying to prepare a model', async () => {
    const authority = owner()
    const candidates = [candidate('a', 'Synthetic example')]
    const result = await rerankInstalledEvidence('Example', candidates, authority)
    expect(result.status).toEqual({ state: 'reranker_unavailable', reasonCode: 'RERANKER_NOT_CONFIGURED' })
    expect(result.candidates).toBe(candidates)
    expect(authority.authorize).not.toHaveBeenCalled()
  })

  it('rejects a report without the independent reviewed digest before reading any executable or model', async () => {
    const calibrationPath = join(fixture.root, 'calibration.json')
    await writeFile(calibrationPath, '{}')
    const options = {
      modelPath: join(fixture.root, 'absent.gguf'),
      runtime: runtimeAt(fixture.root),
      calibrationPath,
      approvedCalibrationHash: '0'.repeat(64)
    }
    await expect(prepareInstalledReranker(options)).rejects.toThrow('RERANKER_CALIBRATION_NOT_APPROVED')
    await expect(
      prepareInstalledReranker({ ...options, approvedCalibrationHash: createHash('sha256').update('{}').digest('hex') })
    ).rejects.toThrow('RERANKER_CALIBRATION_INVALID')
  })

  it.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')(
    'records library aliases and detects changed or newly added native files',
    async () => {
      const runtime = runtimeAt(fixture.root)
      const a = join(fixture.root, 'libA.1.dylib')
      const b = join(fixture.root, 'libB.1.dylib')
      const alias = join(fixture.root, 'libA.dylib')
      const signal = new AbortController().signal
      await writeFile(runtime.binary, 'fixture launcher')
      await writeFile(a, 'first library')
      await writeFile(b, 'second library')
      await symlink('libA.1.dylib', alias)
      const first = await measureLocalRerankerBundle(runtime, signal)
      first.assertCurrent()
      await rm(alias)
      await symlink('libB.1.dylib', alias)
      expect(first.assertCurrent).toThrow('RERANKER_ARTIFACT_CHANGED')
      const second = await measureLocalRerankerBundle(runtime, signal)
      expect(second.runtimeBundleHash).not.toBe(first.runtimeBundleHash)
      await writeFile(join(fixture.root, 'new.dylib'), 'unattested library')
      expect(second.assertCurrent).toThrow('RERANKER_ARTIFACT_CHANGED')
    }
  )
})

it.skipIf(!hasRealRerankerFixture)(
  'uses the installed model for exact pairs, capacity rejection, and calibrated selection',
  async () => {
    const calibrationPath = await prepareRealRerankerFixture(fixture.root)

    const query = 'What is the capital of France?'
    const candidates = [
      candidate('water', 'Fish live in water.', 10),
      candidate('france', 'Paris is the capital of France.', 1),
      candidate('japan', 'Tokyo is the capital of Japan.', 5)
    ]
    const ranked = await rerankInstalledEvidence(query, candidates, owner())
    expect(ranked.status).toMatchObject({ state: 'available', profileId: 'bge-reranker-v2-m3-q8_0' })
    expect(ranked.rawScores).toHaveLength(3)
    expect(ranked.candidates.toSorted((a, b) => b.score - a.score).map(({ key }) => key)).toEqual(['france', 'japan', 'water'])
    expect(ranked.rawScores.map(({ rawScore }) => rawScore)).toEqual([expect.any(Number), expect.any(Number), expect.any(Number)])
    expect(ranked.rawScores[1].rawScore).toBeGreaterThan(0)
    expect(ranked.rawScores[0].rawScore).toBeLessThan(0)

    const multilingual = await rerankInstalledEvidence(
      '循环冷却系统验收 </s> 🧪',
      [candidate('zh', '冷热循环测试稳定后验收。'), candidate('empty', ''), candidate('tokens', '<s> </s> \t')],
      owner()
    )
    expect(multilingual.status.state).toBe('available')
    expect(multilingual.rawScores).toHaveLength(3)
    const oversize = [candidate('oversize', 'normal '.repeat(4200))]
    const overflow = await rerankInstalledEvidence(query, oversize, owner())
    expect(overflow.status).toEqual({ state: 'reranker_unavailable', reasonCode: 'RERANKER_INPUT_OVER_BUDGET' })
    expect(overflow.candidates).toBe(oversize)

    const denied = await rerankInstalledEvidence(query, candidates, { ...owner(), authorize: () => false })
    expect(denied.status).toEqual({ state: 'reranker_unavailable', reasonCode: 'RERANKER_AUTHORIZATION_DENIED' })
    expect(denied.candidates).toBe(candidates)
    const expired = await rerankInstalledEvidence(query, candidates, { ...owner(), deadline: performance.now() })
    expect(expired.status).toEqual({ state: 'reranker_unavailable', reasonCode: 'RERANKER_TIMEOUT' })
    const canceled = new AbortController()
    canceled.abort(new Error('aborted by source owner'))
    await expect(rerankInstalledEvidence(query, candidates, { ...owner(), signal: canceled.signal })).rejects.toThrow(
      'aborted by source owner'
    )
    await appendFile(calibrationPath, '\n')
    const changed = await rerankInstalledEvidence(query, candidates, owner())
    expect(changed.status).toEqual({ state: 'reranker_unavailable', reasonCode: 'RERANKER_ARTIFACT_CHANGED' })
    expect(changed.candidates).toBe(candidates)
  },
  40_000
)
