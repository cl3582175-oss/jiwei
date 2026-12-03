import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { prepareInstalledReranker } from '../../localReranker'
import { localRerankerProfile, measureLocalRerankerBundle } from '../../localRerankerArtifacts'
import { rerankerDigest } from '../../rerank'

const modelPath = process.env.JIWEI_RERANK_TEST_MODEL
const runtimeDirectory = process.env.JIWEI_RERANK_TEST_RUNTIME
export const hasRealRerankerFixture = Boolean(modelPath && runtimeDirectory)

export async function prepareRealRerankerFixture(root: string): Promise<string> {
  if (!modelPath || !runtimeDirectory) throw new Error('Installed model and isolated runtime paths are required')
  const runtime = {
    directory: runtimeDirectory,
    binary: join(runtimeDirectory, 'llama-server'),
    variant: 'metal' as const,
    legacy: true
  }
  const { runtimeBundleHash } = await measureLocalRerankerBundle(runtime, AbortSignal.timeout(5000))
  const budget = { maxCandidates: 4, timeoutMs: 3000 }
  // These points exercise the protocol with synthetic questions. They are not a reviewed release report.
  const body = JSON.stringify({
    version: 'installed-reranker-calibration-v1',
    runtimeBundleHash,
    budget,
    calibration: {
      version: 'piecewise-rank-v1',
      revision: 'real-process-test-fixture',
      profileHash: rerankerDigest(localRerankerProfile(runtimeBundleHash, budget)),
      datasetHash: rerankerDigest(['France', '循环冷却系统', 'literal special tokens']),
      points: [
        { rawScore: -100, rankScore: 0 },
        { rawScore: 100, rankScore: 200 }
      ]
    }
  })
  const calibrationPath = join(root, 'calibration.json')
  await writeFile(calibrationPath, body)
  const approvedCalibrationHash = createHash('sha256').update(body).digest('hex')
  await prepareInstalledReranker({ modelPath, runtime, calibrationPath, approvedCalibrationHash }, AbortSignal.timeout(30_000))
  return calibrationPath
}
