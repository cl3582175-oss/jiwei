import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { transcribe } from './transcribe'

const boundary = vi.hoisted(() => ({
  execute: vi.fn(),
  native: {} as Record<string, unknown>,
  startSample: 0,
  failFeed: false,
  flushed: 0
}))
vi.mock('child_process', () => ({ execFile: boundary.execute }))
vi.mock('module', () => ({
  createRequire: () =>
    Object.assign(
      (id: string) => {
        if (!id.endsWith('/node_modules/sherpa-onnx-node')) throw new Error('UNEXPECTED_NATIVE_MODULE')
        return boundary.native
      },
      { cache: {} }
    )
}))

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
class Decoder extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  kill = vi.fn(() => true)
}
type Segment = { start: number; samples: Float32Array }
/** The pinned v1.13.8 Silero V5 transport consumes 576 samples with a
 * 512-sample shift; flush omits its unprocessed last_. All processed samples
 * are speech here, isolating PCM conservation from model recognition quality.
 * https://github.com/k2-fsa/sherpa-onnx/blob/v1.13.8/sherpa-onnx/csrc/voice-activity-detector.cc
 * https://github.com/k2-fsa/sherpa-onnx/blob/v1.13.8/sherpa-onnx/csrc/silero-vad-model.cc
 */
class WindowedVad {
  private waiting: number[] = []
  private processed: number[] = []
  private segments: Segment[] = []
  acceptWaveform(samples: Float32Array) {
    if (boundary.failFeed) throw new Error('VAD_FEED_FAILED')
    if (samples.length > 512) throw new Error('VAD_CALL_TOO_LARGE')
    this.waiting.push(...samples)
    while (this.waiting.length >= 576) this.processed.push(...this.waiting.splice(0, 512))
  }
  flush() {
    boundary.flushed++
    if (this.processed.length > boundary.startSample)
      this.segments.push({ start: boundary.startSample, samples: Float32Array.from(this.processed.slice(boundary.startSample)) })
  }
  isEmpty() {
    return this.segments.length === 0
  }
  front(external: boolean) {
    if (external !== false) throw new Error('EXTERNAL_NATIVE_BUFFER_FORBIDDEN')
    return this.segments[0]
  }
  pop() {
    this.segments.shift()
  }
}
class RecognitionStream {
  samples = new Float32Array(0)
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }) {
    if (input.sampleRate !== 16000) throw new Error('UNEXPECTED_SAMPLE_RATE')
    this.samples = input.samples.slice()
  }
}
class PcmRecognizer {
  createStream() {
    return new RecognitionStream()
  }
  decode() {}
  getResult(stream: RecognitionStream) {
    return { text: digest(new Uint8Array(stream.samples.buffer)) }
  }
}
let directory: string
let paths: Parameters<typeof transcribe>[0]
const sealedRuntime = {
  proof: { hash: 'a'.repeat(64), files: [] },
  assertCurrentSync() {},
  async assertCurrent() {}
}
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'jiwei-transcribe-pcm-'))
  await mkdir(join(directory, 'runtime'))
  await writeFile(join(directory, 'original'), 'PCM boundary unit test only')
  await writeFile(join(directory, 'ffmpeg'), '')
  paths = {
    file: join(directory, 'original'),
    runtime: join(directory, 'runtime'),
    ffmpeg: join(directory, 'ffmpeg'),
    vad: join(directory, 'unused-vad'),
    model: join(directory, 'unused-model'),
    tokens: join(directory, 'unused-tokens'),
    decoderSandbox: join(directory, 'unused-sandbox')
  }
})
afterAll(async () => {
  await rm(directory, { recursive: true, force: true })
})
beforeEach(() => {
  boundary.execute.mockReset().mockImplementation(() => new Decoder())
  boundary.native = { Vad: WindowedVad, OfflineRecognizer: PcmRecognizer }
  boundary.startSample = 0
  boundary.failFeed = false
  boundary.flushed = 0
})
function pcm(samples: number) {
  const bytes = Buffer.alloc(samples * 4)
  for (let index = 0; index < samples; index++) bytes.writeFloatLE(((index % 37) + 1) / 64, index * 4)
  return bytes
}
function start(signal?: AbortSignal) {
  const progress: number[] = [],
    result = transcribe(paths, (value) => progress.push(value), signal, sealedRuntime),
    decoder = boundary.execute.mock.results.at(-1)!.value as Decoder
  return { result, decoder, progress }
}
async function decode(chunks: Buffer[]) {
  const run = start()
  for (const chunk of chunks) run.decoder.stdout.emit('data', chunk)
  run.decoder.emit('close', 0)
  return run.result
}
it.each(Array.from({ length: 512 }, (_, remainder) => ({ remainder })))(
  'preserves real samples and time with remainder $remainder',
  async ({ remainder }) => {
    const samples = 1024 + remainder,
      bytes = pcm(samples)
    expect(await decode([bytes])).toEqual([{ start: 0, end: samples / 16000, text: digest(bytes) }])
  }
)
it.each([1, 63, 64, 511, 512])('does not recognize padding as source audio for a short %i-sample input', async (samples) => {
  const bytes = pcm(samples)
  expect(await decode([bytes])).toEqual([{ start: 0, end: samples / 16000, text: digest(bytes) }])
})
it('does not create speech from an empty successful decoder output', async () => {
  expect(await decode([])).toEqual([])
})
it.each([1, 2, 3])('preserves float32 bytes split at byte offset %i across decoder chunks', async (offset) => {
  const bytes = pcm(1115),
    split = 2048 + offset
  expect(await decode([bytes.subarray(0, split), bytes.subarray(split, split + 1), bytes.subarray(split + 1)])).toEqual([
    { start: 0, end: 1115 / 16000, text: digest(bytes) }
  ])
})
it('clips a final speech segment relative to its nonzero start', async () => {
  boundary.startSample = 512
  const bytes = pcm(1025)
  expect(await decode([bytes])).toEqual([{ start: 512 / 16000, end: 1025 / 16000, text: digest(bytes.subarray(2048)) }])
})
it.each([1, 2, 3])('rejects an incomplete float32 sample with %i trailing bytes at successful decoder close', async (count) => {
  const run = start()
  run.decoder.stdout.emit('data', Buffer.concat([pcm(1024), Buffer.from([255, 128, 64]).subarray(0, count)]))
  run.decoder.emit('close', 0)
  await expect(run.result).rejects.toMatchObject({ code: 'MEDIA_DECODE_UNAVAILABLE' })
  expect(boundary.flushed).toBe(0)
  expect(run.progress).not.toContain(1)
})
it('waits for process close before flushing and completing the transcript', async () => {
  const run = start(),
    bytes = pcm(1115)
  let settled = false
  void run.result.then(() => {
    settled = true
  })
  run.decoder.stdout.emit('data', bytes)
  run.decoder.stdout.emit('end')
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(boundary.flushed).toBe(0)
  expect(run.progress).not.toContain(1)
  run.decoder.emit('close', 0)
  expect(await run.result).toEqual([{ start: 0, end: 1115 / 16000, text: digest(bytes) }])
})
it('retains decoder stderr and rejects a failed exit without flushing the tail', async () => {
  const run = start()
  run.decoder.stdout.emit('data', pcm(1115))
  run.decoder.stderr.emit('data', Buffer.from('decoder refused the media\n'))
  run.decoder.emit('close', 1)
  await expect(run.result).rejects.toMatchObject({ code: 'MEDIA_DECODE_UNAVAILABLE', message: expect.stringContaining('decoder refused') })
  expect(boundary.flushed).toBe(0)
  expect(run.progress).not.toContain(1)
})
it('rejects a decoder process error even when close subsequently reports zero', async () => {
  const run = start(),
    failure = new Error('DECODER_PROCESS_ERROR')
  run.decoder.stdout.emit('data', pcm(1115))
  run.decoder.emit('error', failure)
  run.decoder.emit('close', 0)
  await expect(run.result).rejects.toBe(failure)
  expect(boundary.flushed).toBe(0)
  expect(run.progress).not.toContain(1)
})
it('reaps a failed data handler before rejecting and never flushes its tail as success', async () => {
  boundary.failFeed = true
  const run = start()
  run.decoder.stdout.emit('data', pcm(1115))
  expect(run.decoder.kill).toHaveBeenCalledWith('SIGKILL')
  run.decoder.emit('close', 0)
  await expect(run.result).rejects.toThrow('VAD_FEED_FAILED')
  expect(boundary.flushed).toBe(0)
  expect(run.progress).not.toContain(1)
})
it('rejects cancellation at process close without finalizing a successful tail', async () => {
  const controller = new AbortController(),
    run = start(controller.signal),
    cancelled = new Error('CANCELLED_DURING_DECODE')
  run.decoder.stdout.emit('data', pcm(1115))
  controller.abort(cancelled)
  expect(run.decoder.kill).toHaveBeenCalledWith('SIGKILL')
  run.decoder.emit('close', 0)
  await expect(run.result).rejects.toBe(cancelled)
  expect(boundary.flushed).toBe(0)
  expect(run.progress).not.toContain(1)
})
