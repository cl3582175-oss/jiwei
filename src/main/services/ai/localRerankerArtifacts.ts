import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { computeArgs } from './accel'
import type { RuntimeInstallation } from './llamaRuntime'
import {
  LEGACY_RERANK_INPUT_PROTOCOL,
  RERANK_INPUT_PROTOCOL,
  rerankerCalibrationSchema,
  rerankerDigest,
  RerankerUnavailable,
  type RerankInput,
  type RerankerLease
} from './rerank'

// The gpustack Q8_0 artifact is identified in its Apache-2.0 model card.
const MODEL_SHA256 = 'a43c7c9b11a4c1517e5bf95151960e1621d1b72f7a493364b01e386cf1aaa1d3'
const MODEL_BYTES = 635_676_416n
export const LOCAL_RERANKER_LAUNCH = Object.freeze({
  build: 'b11491',
  commit: '9b4ed0ca5',
  platform: 'darwin',
  arch: 'arm64',
  backend: 'metal',
  offloadedLayers: 25,
  context: 4096,
  batch: 4096,
  microBatch: 4096,
  slots: 1,
  alias: 'jiwei-bge-reranker-v2-m3'
} as const)
export const LOCAL_RERANKER_ARGS = Object.freeze([
  '--reranking',
  '--pooling',
  'rank',
  '-c',
  String(LOCAL_RERANKER_LAUNCH.context),
  '-b',
  String(LOCAL_RERANKER_LAUNCH.batch),
  '-ub',
  String(LOCAL_RERANKER_LAUNCH.microBatch),
  '-np',
  String(LOCAL_RERANKER_LAUNCH.slots),
  '--no-webui',
  '--alias',
  LOCAL_RERANKER_LAUNCH.alias
])
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const reportSchema = z.strictObject({
  version: z.literal('installed-reranker-calibration-v1'),
  runtimeBundleHash: digest,
  budget: z.strictObject({
    maxCandidates: z.number().int().min(1).max(512),
    timeoutMs: z.number().int().min(1).max(30_000)
  }),
  calibration: rerankerCalibrationSchema
})
export interface LocalRerankerAdmission {
  modelPath: string
  runtime: RuntimeInstallation
  calibrationPath: string
  /** This pin must come from Main's reviewed component configuration. */
  approvedCalibrationHash: string
}

function fileSnapshot(path: string) {
  const stat = lstatSync(path, { bigint: true })
  return {
    stat,
    assertCurrent: () => {
      const live = lstatSync(path, { bigint: true })
      if (
        live.dev !== stat.dev ||
        live.ino !== stat.ino ||
        live.size !== stat.size ||
        live.mode !== stat.mode ||
        live.mtimeNs !== stat.mtimeNs ||
        live.ctimeNs !== stat.ctimeNs
      )
        throw new RerankerUnavailable('RERANKER_ARTIFACT_CHANGED')
    }
  }
}

async function fileHash(path: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path, { signal, highWaterMark: 1024 * 1024 })) hash.update(bytes)
  return hash.digest('hex')
}

/** Attest the launcher and all dylibs in its rpath directory, including aliases. */
export async function measureLocalRerankerBundle(installation: RuntimeInstallation, signal: AbortSignal) {
  if (
    process.platform !== LOCAL_RERANKER_LAUNCH.platform ||
    process.arch !== LOCAL_RERANKER_LAUNCH.arch ||
    installation.variant !== LOCAL_RERANKER_LAUNCH.backend
  )
    throw new RerankerUnavailable('RERANKER_RUNTIME_UNSUPPORTED')
  const binary = realpathSync(installation.binary)
  const directory = realpathSync(installation.directory)
  if (!binary.startsWith(directory + sep) || basename(binary) !== 'llama-server') throw new RerankerUnavailable('RERANKER_RUNTIME_INVALID')
  const bundle = dirname(binary)
  const list = () =>
    readdirSync(bundle)
      .filter((name) => name === 'llama-server' || name.endsWith('.dylib') || name === 'LICENSE')
      .sort()
  const names = list()
  const paths = names.map((name) => join(bundle, name))
  const snapshots = paths.map(fileSnapshot)
  const assertCurrent = (): void => {
    const live = list()
    if (live.length !== names.length || live.some((name, i) => name !== names[i]))
      throw new RerankerUnavailable('RERANKER_ARTIFACT_CHANGED')
    for (const snapshot of snapshots) snapshot.assertCurrent()
  }
  const entries = []
  for (const [i, path] of paths.entries()) {
    signal.throwIfAborted()
    const name = names[i]
    const { stat } = snapshots[i]
    if (stat.isFile()) {
      entries.push({ name, sha256: await fileHash(path, signal) })
    } else if (stat.isSymbolicLink() && name.endsWith('.dylib')) {
      const target = readlinkSync(path)
      if (!target.endsWith('.dylib') || !names.includes(target)) throw new RerankerUnavailable('RERANKER_RUNTIME_INVALID')
      // Every intermediate alias and the terminal file belongs to the bundle.
      if (!paths.includes(realpathSync(path))) throw new RerankerUnavailable('RERANKER_RUNTIME_INVALID')
      entries.push({ name, target })
    } else {
      throw new RerankerUnavailable('RERANKER_RUNTIME_INVALID')
    }
  }
  assertCurrent()
  return {
    runtime: Object.freeze({ ...installation, binary, directory }),
    runtimeBundleHash: rerankerDigest(entries),
    assertCurrent
  }
}

export function localRerankerProfile(
  runtimeBundleHash: string,
  budget: z.infer<typeof reportSchema>['budget'],
  serializationVersion: RerankInput['protocol'] = RERANK_INPUT_PROTOCOL
): RerankerLease['profile'] {
  return Object.freeze({
    id: 'bge-reranker-v2-m3-q8_0',
    version: '1',
    modelHash: MODEL_SHA256,
    runtimeHash: rerankerDigest({
      runtimeBundleHash,
      launch: LOCAL_RERANKER_LAUNCH,
      args: LOCAL_RERANKER_ARGS,
      computeArgs: computeArgs('auto', 'metal', 'embedding'),
      budget
    }),
    serializationVersion,
    maxInputTokens: LOCAL_RERANKER_LAUNCH.context
  })
}

export async function attestInstalledReranker(admission: LocalRerankerAdmission, signal: AbortSignal) {
  signal.throwIfAborted()
  const calibrationPath = resolve(admission.calibrationPath)
  const reportSnapshot = fileSnapshot(calibrationPath)
  if (!reportSnapshot.stat.isFile() || reportSnapshot.stat.size > 128n * 1024n)
    throw new RerankerUnavailable('RERANKER_CALIBRATION_INVALID')
  const content = await readFile(calibrationPath, { signal })
  if (createHash('sha256').update(content).digest('hex') !== admission.approvedCalibrationHash)
    throw new RerankerUnavailable('RERANKER_CALIBRATION_NOT_APPROVED')
  let report: z.infer<typeof reportSchema>
  try {
    report = reportSchema.parse(JSON.parse(content.toString('utf8')))
  } catch {
    throw new RerankerUnavailable('RERANKER_CALIBRATION_INVALID')
  }
  const current = localRerankerProfile(report.runtimeBundleHash, report.budget)
  // A pinned report may still cover the original full evidence serialization.
  const profile =
    report.calibration.profileHash === rerankerDigest(current)
      ? current
      : localRerankerProfile(report.runtimeBundleHash, report.budget, LEGACY_RERANK_INPUT_PROTOCOL)
  if (report.calibration.profileHash !== rerankerDigest(profile)) throw new RerankerUnavailable('RERANKER_CALIBRATION_INVALID')

  const modelPath = resolve(admission.modelPath)
  const modelSnapshot = fileSnapshot(modelPath)
  if (!modelSnapshot.stat.isFile() || modelSnapshot.stat.size !== MODEL_BYTES || (await fileHash(modelPath, signal)) !== MODEL_SHA256)
    throw new RerankerUnavailable('RERANKER_MODEL_IDENTITY_INVALID')
  const bundle = await measureLocalRerankerBundle(admission.runtime, signal)
  if (bundle.runtimeBundleHash !== report.runtimeBundleHash) throw new RerankerUnavailable('RERANKER_RUNTIME_IDENTITY_INVALID')
  const assertCurrent = (): void => {
    try {
      reportSnapshot.assertCurrent()
      modelSnapshot.assertCurrent()
      bundle.assertCurrent()
    } catch {
      throw new RerankerUnavailable('RERANKER_ARTIFACT_CHANGED')
    }
  }
  assertCurrent()
  for (const point of report.calibration.points) Object.freeze(point)
  Object.freeze(report.calibration.points)
  return {
    modelPath,
    runtime: bundle.runtime,
    profile,
    calibration: Object.freeze(report.calibration),
    budget: Object.freeze(report.budget),
    assertCurrent
  }
}
