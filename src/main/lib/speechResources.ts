import { createHash } from 'node:crypto'
import { open, stat, realpath, readdir, readFile } from 'node:fs/promises'
import { statSync, realpathSync, type BigIntStats } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { ASR_MODELS, ASR_RUNTIME_VERSION, ASR_DECODER_SANDBOX_SHA } from './asrArtifacts'

export interface InstalledSpeechPaths {
  runtime: string
  ffmpeg: string
  vad: string
  model: string
  tokens: string
  decoderSandbox?: string
}
export interface SpeechFileProof {
  path: string
  bytes: number
  sha256: string
}
export interface SpeechResourceProof {
  hash: string
  runtimeHash: string
  files: SpeechFileProof[]
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const stamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')

async function captureFile(path: string, name: string, maxBytes: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const canonical = await realpath(path),
    fd = await open(canonical, 'r')
  try {
    const before = await fd.stat({ bigint: true }),
      identity = stamp(before)
    if (!before.isFile() || before.size > BigInt(maxBytes)) throw new Error('MEDIA_ENGINE_UNAVAILABLE')
    const digest = createHash('sha256'),
      buffer = Buffer.allocUnsafe(256 * 1024)
    for (;;) {
      signal?.throwIfAborted()
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, null)
      if (!bytesRead) break
      digest.update(buffer.subarray(0, bytesRead))
    }
    if (
      stamp(await fd.stat({ bigint: true })) !== identity ||
      (await realpath(path)) !== canonical ||
      stamp(await stat(path, { bigint: true })) !== identity
    )
      throw new Error('MEDIA_RESOURCE_CHANGED')
    const proof: SpeechFileProof = { path: name, bytes: Number(before.size), sha256: digest.digest('hex') }
    const assertCurrentSync = () => {
      signal?.throwIfAborted()
      try {
        if (realpathSync(path) !== canonical || stamp(statSync(path, { bigint: true })) !== identity)
          throw new Error('MEDIA_RESOURCE_CHANGED')
      } catch (cause) {
        throw new Error('MEDIA_RESOURCE_CHANGED', { cause })
      }
    }
    const assertCurrent = async () => {
      signal?.throwIfAborted()
      try {
        if ((await realpath(path)) !== canonical || stamp(await stat(path, { bigint: true })) !== identity)
          throw new Error('MEDIA_RESOURCE_CHANGED')
      } catch (cause) {
        throw new Error('MEDIA_RESOURCE_CHANGED', { cause })
      }
    }
    return { proof, assertCurrent, assertCurrentSync }
  } finally {
    await fd.close()
  }
}

/** Observes an already installed runtime, without importing native code. The
 * observed inventory is not distribution/signing/licensing/platform admission. */
export async function captureSpeechRuntime(runtime: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  try {
    const root = await realpath(runtime),
      pending = [root],
      paths: string[] = [],
      directories: { path: string; stamp: string }[] = []
    let visited = 0
    while (pending.length) {
      signal?.throwIfAborted()
      const directory = pending.pop()!
      const before = await stat(directory, { bigint: true })
      if (!before.isDirectory()) throw new Error('MEDIA_ENGINE_UNAVAILABLE')
      directories.push({ path: directory, stamp: stamp(before) })
      for (const item of await readdir(directory, { withFileTypes: true })) {
        if (++visited > 2048) throw new Error('MEDIA_ENGINE_UNAVAILABLE')
        const path = join(directory, item.name),
          target = await realpath(path)
        if (target !== root && !target.startsWith(root + sep)) throw new Error('MEDIA_ENGINE_UNAVAILABLE')
        if (item.isDirectory()) {
          if (relative(root, path).split(sep).length > 16) throw new Error('MEDIA_ENGINE_UNAVAILABLE')
          pending.push(path)
        } else if (item.isFile() || item.isSymbolicLink()) {
          if (!(await stat(path)).isFile()) throw new Error('MEDIA_ENGINE_UNAVAILABLE')
          paths.push(path)
        } else throw new Error('MEDIA_ENGINE_UNAVAILABLE')
      }
    }
    const receipts: Awaited<ReturnType<typeof captureFile>>[] = []
    let bytes = 0
    for (const path of paths.sort()) {
      const receipt = await captureFile(path, 'runtime/' + relative(root, path).split(sep).join('/'), 1024 * 1024 * 1024 - bytes, signal)
      bytes += receipt.proof.bytes
      receipts.push(receipt)
    }
    const packagePath = join(root, 'node_modules/sherpa-onnx-node/package.json'),
      packageEntry = receipts.find((receipt) => receipt.proof.path === 'runtime/node_modules/sherpa-onnx-node/package.json')
    if (!packageEntry || packageEntry.proof.bytes > 128 * 1024) throw new Error('MEDIA_ENGINE_UNAVAILABLE')
    const pkg = JSON.parse(await readFile(packagePath, 'utf8'))
    if (pkg.name !== 'sherpa-onnx-node' || pkg.version !== ASR_RUNTIME_VERSION) throw new Error('MEDIA_ENGINE_PROFILE_UNAVAILABLE')
    const proof = {
      hash: hash({ schema: 'installed-speech-runtime-v1', version: ASR_RUNTIME_VERSION, files: receipts.map((receipt) => receipt.proof) }),
      files: receipts.map((receipt) => ({ ...receipt.proof }))
    }
    const assertCurrentSync = () => {
      signal?.throwIfAborted()
      try {
        if (realpathSync(runtime) !== root) throw new Error('MEDIA_RESOURCE_CHANGED')
      } catch (cause) {
        throw new Error('MEDIA_RESOURCE_CHANGED', { cause })
      }
      for (const directory of directories) {
        try {
          if (stamp(statSync(directory.path, { bigint: true })) !== directory.stamp) throw new Error('MEDIA_RESOURCE_CHANGED')
        } catch (cause) {
          throw new Error('MEDIA_RESOURCE_CHANGED', { cause })
        }
      }
      for (const receipt of receipts) receipt.assertCurrentSync()
    }
    const assertCurrent = async () => {
      signal?.throwIfAborted()
      if ((await realpath(runtime)) !== root) throw new Error('MEDIA_RESOURCE_CHANGED')
      for (const directory of directories) {
        try {
          if (stamp(await stat(directory.path, { bigint: true })) !== directory.stamp) throw new Error('MEDIA_RESOURCE_CHANGED')
        } catch (cause) {
          throw new Error('MEDIA_RESOURCE_CHANGED', { cause })
        }
      }
      for (const receipt of receipts) await receipt.assertCurrent()
    }
    assertCurrentSync()
    return { proof, assertCurrentSync, assertCurrent }
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof Error && /^(?:MEDIA_RESOURCE_CHANGED|MEDIA_ENGINE_PROFILE_UNAVAILABLE)$/.test(cause.message)) throw cause
    throw new Error('MEDIA_ENGINE_UNAVAILABLE', { cause })
  }
}

export async function captureSpeechResources(paths: InstalledSpeechPaths, signal?: AbortSignal) {
  signal?.throwIfAborted()
  try {
    const runtime = await captureSpeechRuntime(paths.runtime, signal),
      files: Awaited<ReturnType<typeof captureFile>>[] = []
    for (const key of ['vad', 'tokens', 'model', 'ffmpeg'] as const) {
      const pin = key === 'ffmpeg' ? null : ASR_MODELS[key]
      if (pin && (await stat(paths[key])).size !== pin.size) throw new Error('MEDIA_RESOURCE_HASH_MISMATCH')
      const receipt = await captureFile(paths[key], key, pin ? pin.size : 256 * 1024 * 1024, signal)
      if (pin && (receipt.proof.bytes !== pin.size || receipt.proof.sha256 !== pin.sha256)) throw new Error('MEDIA_RESOURCE_HASH_MISMATCH')
      files.push(receipt)
    }
    if (paths.decoderSandbox) {
      const receipt = await captureFile(paths.decoderSandbox, 'decoderSandbox', 64 * 1024, signal)
      if (receipt.proof.sha256 !== ASR_DECODER_SANDBOX_SHA) throw new Error('MEDIA_RESOURCE_HASH_MISMATCH')
      files.push(receipt)
    }
    const entries = [...runtime.proof.files, ...files.map((file) => file.proof)].sort((a, b) => a.path.localeCompare(b.path)),
      proof: SpeechResourceProof = {
        hash: hash({ schema: 'installed-speech-resources-v1', runtimeHash: runtime.proof.hash, files: entries }),
        runtimeHash: runtime.proof.hash,
        files: structuredClone(entries)
      }
    const assertCurrentSync = () => {
      runtime.assertCurrentSync()
      for (const file of files) file.assertCurrentSync()
    }
    const assertCurrent = async () => {
      await runtime.assertCurrent()
      for (const file of files) await file.assertCurrent()
    }
    assertCurrentSync()
    return { proof, runtime, assertCurrent, assertCurrentSync }
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof Error && /^MEDIA_(?:RESOURCE_CHANGED|RESOURCE_HASH_MISMATCH|ENGINE_PROFILE_UNAVAILABLE)$/.test(cause.message))
      throw cause
    throw new Error('MEDIA_ENGINE_UNAVAILABLE', { cause })
  }
}
