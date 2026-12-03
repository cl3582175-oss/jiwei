import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { nativeHash, type NativeParseResult } from '../main/services/parsers/nativeDocument'

const processTrap = vi.hoisted(() => ({
  execFile: vi.fn(() => {
    throw new Error('UNEXPECTED_CHILD_PROCESS')
  })
}))
vi.mock('child_process', () => ({ execFile: processTrap.execFile }))
type Paths = { file: string; runtime: string; ffmpeg: string; vad: string; model: string; tokens: string }
interface Api {
  transcribeNative(paths: Paths, progress: (n: number) => void, options: unknown, signal?: AbortSignal): Promise<NativeParseResult>
  transcribe(paths: Paths, progress: (n: number) => void, signal?: AbortSignal): Promise<unknown>
}
const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  processTrap.execFile.mockClear()
})
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'jiwei-native-transcribe-'))
  dirs.push(dir)
  const file = join(dir, 'original'),
    bytes = Buffer.from('original bytes: negative paths never decode or run an ASR model')
  await writeFile(file, bytes)
  return {
    bytes,
    paths: {
      file,
      runtime: join(dir, 'missing-runtime'),
      ffmpeg: join(dir, 'missing-ffmpeg'),
      vad: join(dir, 'missing-vad'),
      model: join(dir, 'missing-model'),
      tokens: join(dir, 'missing-tokens')
    },
    options: {
      nativeArtifact: true,
      mediaStructure: true,
      sourceIRContext: {
        rootRef: { vaultId: 'native-transcribe-test', entityType: 'source', entityId: 'source' },
        snapshotHash: nativeHash(bytes),
        parserProfileId: uuidv7(),
        revisionId: uuidv7()
      }
    }
  }
}
const api = () => vi.importActual<Api>('./transcribe')
it('requires strict source content context and rejects cross-family options before reading or running a model', async () => {
  const impl = await api(),
    input = await fixture()
  await expect(impl.transcribeNative(input.paths, () => {}, { nativeArtifact: true, mediaStructure: true })).rejects.toThrow(
    'NATIVE_MEDIA_CONTEXT_REQUIRED'
  )
  await expect(impl.transcribeNative(input.paths, () => {}, { ...input.options, codeStructure: true })).rejects.toThrow(
    'NATIVE_PROTOCOL_OPTIONS_INVALID'
  )
  await expect(
    impl.transcribeNative(input.paths, () => {}, {
      ...input.options,
      sourceIRContext: { ...input.options.sourceIRContext, authorized: true }
    })
  ).rejects.toThrow()
  expect(processTrap.execFile).not.toHaveBeenCalled()
})
it('independently hashes actual original bytes before any missing-resource check or model execution', async () => {
  const impl = await api(),
    input = await fixture()
  await expect(
    impl.transcribeNative(input.paths, () => {}, {
      ...input.options,
      sourceIRContext: { ...input.options.sourceIRContext, snapshotHash: 'f'.repeat(64) }
    })
  ).rejects.toThrow('NATIVE_SOURCE_HASH_MISMATCH')
  expect(nativeHash(await readFile(input.paths.file))).toBe(nativeHash(input.bytes))
  expect(processTrap.execFile).not.toHaveBeenCalled()
})
it('reports absent actual speech resources without download, host fallback or fabricated transcription', async () => {
  const impl = await api(),
    input = await fixture()
  await expect(impl.transcribeNative(input.paths, () => {}, input.options)).rejects.toThrow('MEDIA_ENGINE_UNAVAILABLE')
  expect(processTrap.execFile).not.toHaveBeenCalled()
  expect(await readFile(input.paths.file)).toEqual(input.bytes)
})
it('honors an already canceled actual transcription request before loading a native module or launching ffmpeg', async () => {
  const impl = await api(),
    input = await fixture(),
    controller = new AbortController()
  controller.abort()
  await expect(impl.transcribe(input.paths, () => {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(impl.transcribeNative(input.paths, () => {}, input.options, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(processTrap.execFile).not.toHaveBeenCalled()
})
