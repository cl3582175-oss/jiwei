import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, cp, chmod, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
type Paths = { runtime: string; ffmpeg: string; vad: string; model: string; tokens: string }
interface ResourceApi {
  captureSpeechRuntime(runtime: string): Promise<{ proof: { hash: string }; assertCurrentSync(): void; assertCurrent(): Promise<void> }>
  captureSpeechResources(
    paths: Paths,
    signal?: AbortSignal
  ): Promise<{
    proof: { hash: string; runtimeHash: string; files: { path: string; bytes: number; sha256: string }[] }
    assertCurrent(): Promise<void>
    assertCurrentSync(): void
  }>
}
const api = () => vi.importActual<ResourceApi>('../speechResources')
const paths = (root: string): Paths => ({
  runtime: join(root, 'runtime'),
  ffmpeg: join(root, 'ffmpeg'),
  model: join(root, 'model.onnx'),
  vad: join(root, 'vad.onnx'),
  tokens: join(root, 'tokens.txt')
})

it('rejects absent installed resources and cancellation without a process, installer or fabricated receipt', async () => {
  const owner = await api(),
    directory = await mkdtemp(join(tmpdir(), 'jiwei-speech-input-'))
  directories.push(directory)
  await expect(owner.captureSpeechResources(paths(directory))).rejects.toThrow('MEDIA_ENGINE_UNAVAILABLE')
  const abort = new AbortController()
  abort.abort(new Error('CANCELED_BEFORE_RESOURCE_READ'))
  await expect(owner.captureSpeechResources(paths(directory), abort.signal)).rejects.toThrow('CANCELED_BEFORE_RESOURCE_READ')
})

it('requires the existing fixed model hashes even if package versions and filenames look valid', async () => {
  const owner = await api(),
    directory = await mkdtemp(join(tmpdir(), 'jiwei-speech-pins-'))
  directories.push(directory)
  const input = paths(directory)
  await mkdir(join(input.runtime, 'node_modules/sherpa-onnx-node'), { recursive: true })
  await writeFile(
    join(input.runtime, 'node_modules/sherpa-onnx-node/package.json'),
    JSON.stringify({ name: 'sherpa-onnx-node', version: '1.13.8' })
  )
  for (const file of [input.ffmpeg, input.vad, input.model, input.tokens]) await writeFile(file, 'UNAPPROVED_BYTES')
  await expect(owner.captureSpeechResources(input)).rejects.toThrow('MEDIA_RESOURCE_HASH_MISMATCH')
  await writeFile(input.vad, Buffer.alloc(2327525))
  await expect(owner.captureSpeechResources(input)).rejects.toThrow('MEDIA_RESOURCE_HASH_MISMATCH')
})

it('detects runtime inventory insertion and removal even when previously captured files do not change', async () => {
  const owner = await api(),
    directory = await mkdtemp(join(tmpdir(), 'jiwei-speech-membership-'))
  directories.push(directory)
  const runtime = join(directory, 'runtime'),
    packageDirectory = join(runtime, 'node_modules/sherpa-onnx-node')
  await mkdir(packageDirectory, { recursive: true })
  await writeFile(join(packageDirectory, 'package.json'), JSON.stringify({ name: 'sherpa-onnx-node', version: '1.13.8' }))
  const receipt = await owner.captureSpeechRuntime(runtime)
  await writeFile(join(packageDirectory, 'added.js'), 'exports.changed = true')
  expect(() => receipt.assertCurrentSync()).toThrow('MEDIA_RESOURCE_CHANGED')
  await rm(join(packageDirectory, 'added.js'))
  await expect(receipt.assertCurrent()).rejects.toThrow('MEDIA_RESOURCE_CHANGED')
})

const component = process.env.JIWEI_NATIVE_SPEECH_COMPONENT
it.runIf(process.env.JIWEI_NATIVE_SPEECH_INTEGRATION === '1' && !!component)(
  'seals the actual complete installed runtime and model bytes; detects own-copy runtime A to B to A synchronously for queue commit',
  async () => {
    const owner = await api(),
      directory = await mkdtemp(join(tmpdir(), 'jiwei-speech-actual-receipt-'))
    directories.push(directory)
    const input = paths(component!)
    await cp(input.runtime, join(directory, 'runtime'), { recursive: true })
    input.runtime = join(directory, 'runtime')
    const packagePath = join(input.runtime, 'node_modules/sherpa-onnx-node/package.json')
    await chmod(packagePath, 0o600)
    const original = await readFile(packagePath)
    const receipt = await owner.captureSpeechResources(input)
    expect(receipt.proof.files).toHaveLength(30)
    expect(receipt.proof.files.find((file) => file.path === 'model')).toMatchObject({
      bytes: 239233841,
      sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51'
    })
    expect(JSON.stringify(receipt.proof)).not.toContain(directory)
    receipt.assertCurrentSync()
    await receipt.assertCurrent()
    await writeFile(packagePath, Buffer.concat([original, Buffer.from('\n')]))
    const changed = await owner.captureSpeechResources(input)
    expect(changed.proof.runtimeHash).not.toBe(receipt.proof.runtimeHash)
    await writeFile(packagePath, original)
    expect(() => receipt.assertCurrentSync()).toThrow('MEDIA_RESOURCE_CHANGED')
    await expect(receipt.assertCurrent()).rejects.toThrow('MEDIA_RESOURCE_CHANGED')
  },
  120_000
)
