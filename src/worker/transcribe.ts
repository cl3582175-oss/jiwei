import { execFile } from 'child_process'
import { join, sep, resolve } from 'path'
import { createRequire } from 'module'
import { open, stat, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { realpathSync, existsSync, type BigIntStats } from 'node:fs'
import type { Cue } from '../main/lib/subtitles'
import { ASR_MODELS, ASR_RUNTIME_VERSION } from '../main/lib/asrArtifacts'
import { captureSpeechResources, captureSpeechRuntime } from '../main/lib/speechResources'
import { buildMediaUnits, createMediaSnapshotArtifact, validateMediaOptions } from '../main/services/parsers/mediaUnits'
import type { NativeParseOptions, NativeParseResult } from '../main/services/parsers/nativeDocument'
import { localSpeechConfig } from './localSpeechConfig'
import { probeWaveContainer } from '../main/lib/waveContainer'

// 转写：ffmpeg 流式解码为 16 kHz 单声道 → Silero VAD 切出语音段 → SenseVoice 识别。
// 流式处理，长视频也不会占用大量内存；进度按已处理时长 / 总时长计算。

const SR = 16000
const WINDOW = 512
// The pinned Silero V5 model needs 64 lookahead samples per 512-sample shift.
const VAD_LOOKAHEAD = 64

interface Paths {
  file: string
  runtime: string
  ffmpeg: string
  vad: string
  model: string
  tokens: string
  resourceProfileHash?: string
  decoderSandbox?: string
}

interface OfflineStream {
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void
}
interface OfflineRecognizer {
  createStream(): OfflineStream
  decode(stream: OfflineStream): void
  getResult(stream: OfflineStream): { text: string }
}
interface Vad {
  isEmpty(): boolean
  front(external: boolean): { start: number; samples: Float32Array }
  pop(): void
  acceptWaveform(samples: Float32Array): void
  flush(): void
}
interface Sherpa {
  Vad: new (
    config: {
      sileroVad: {
        model: string
        threshold: number
        minSpeechDuration: number
        minSilenceDuration: number
        maxSpeechDuration: number
        windowSize: number
      }
      sampleRate: number
      numThreads: number
      provider: string
      debug: boolean
    },
    seconds: number
  ) => Vad
  OfflineRecognizer: new (config: {
    featConfig: { sampleRate: number; featureDim: number }
    modelConfig: {
      senseVoice: { model: string; language: string; useInverseTextNormalization: number }
      tokens: string
      numThreads: number
      provider: string
      debug: boolean
    }
  }) => OfflineRecognizer
}
const loadedRuntimeHashes = new Map<string, string>()
export async function transcribe(
  p: Paths,
  progress: (n: number) => void,
  signal?: AbortSignal,
  sealedRuntime?: Awaited<ReturnType<typeof captureSpeechRuntime>>
): Promise<Cue[]> {
  signal?.throwIfAborted()
  const runtime = sealedRuntime ?? (await captureSpeechRuntime(p.runtime, signal)),
    canonical = realpathSync(p.runtime)
  const req = createRequire(join(p.runtime, 'index.js'))
  const cached = Object.keys(req.cache).some((path) => path.startsWith(canonical + sep)),
    loadedHash = loadedRuntimeHashes.get(canonical)
  if (cached && loadedHash !== runtime.proof.hash && (sealedRuntime || loadedHash !== undefined))
    throw new Error('MEDIA_RUNTIME_RESTART_REQUIRED')
  runtime.assertCurrentSync()
  // A legacy module loaded elsewhere has no receipt; do not attest it merely
  // because the disk now looks current. Bound native work requires a restart.
  if (!cached || loadedHash === runtime.proof.hash) loadedRuntimeHashes.set(canonical, runtime.proof.hash)
  const sherpa = req(join(p.runtime, 'node_modules/sherpa-onnx-node')) as Sherpa
  runtime.assertCurrentSync()
  const vad = new sherpa.Vad(
    {
      sileroVad: {
        model: p.vad,
        threshold: 0.5,
        minSpeechDuration: 0.25,
        minSilenceDuration: 0.5,
        maxSpeechDuration: 20,
        windowSize: WINDOW
      },
      sampleRate: SR,
      ...localSpeechConfig('vad')
    },
    60
  )
  const rec = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: SR, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: p.model, language: '', useInverseTextNormalization: 1 },
      tokens: p.tokens,
      ...localSpeechConfig('transcribe')
    }
  })

  const cues: Cue[] = []
  let decodedSamples = 0
  const drain = (): void => {
    while (!vad.isEmpty()) {
      signal?.throwIfAborted()
      // Electron 的 V8 内存沙箱不允许外部 ArrayBuffer：必须让原生模块复制数据（false）
      const seg = vad.front(false),
        samples = seg.samples.subarray(0, Math.max(0, decodedSamples - seg.start))
      if (samples.length) {
        const stream = rec.createStream()
        stream.acceptWaveform({ sampleRate: SR, samples })
        rec.decode(stream)
        signal?.throwIfAborted()
        const text = String(rec.getResult(stream).text ?? '').trim()
        if (text) cues.push({ start: seg.start / SR, end: (seg.start + samples.length) / SR, text })
      }
      vad.pop()
    }
  }

  await new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted()
    const decoderArgs = [
      '-hide_banner',
      '-nostdin',
      ...(sealedRuntime ? ['-protocol_whitelist', 'file,pipe'] : []),
      '-i',
      p.file,
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(SR),
      '-f',
      'f32le',
      'pipe:1'
    ]
    const ff = execFile(
      sealedRuntime ? '/usr/bin/sandbox-exec' : p.ffmpeg,
      sealedRuntime
        ? [
            '-D',
            'EXECUTABLE=' + realpathSync(p.ffmpeg),
            '-D',
            'SOURCE=' + realpathSync(p.file),
            '-f',
            p.decoderSandbox!,
            realpathSync(p.ffmpeg),
            ...decoderArgs
          ]
        : decoderArgs,
      { windowsHide: true, encoding: 'buffer' }
    )
    // PCM 必须是 Buffer，不能让 execFile 默认 UTF-8 解码破坏采样。
    // 默认收集器不适用于数小时 PCM；只保留下面的有界流式处理。
    ff.stdout!.removeAllListeners('data')
    ff.stderr!.removeAllListeners('data')
    let failure: unknown = null
    const fail = (error: unknown): void => {
      if (!failure) failure = error
      ff.kill('SIGKILL')
    }
    const cancel = (): void => fail(signal!.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    let duration = 0
    let processed = 0
    let err = ''
    ff.stderr!.on('data', (d: Buffer) => {
      const s = d.toString()
      err = (err + s).slice(-2000)
      const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(s)
      if (m) duration = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
    })
    let pending = Buffer.alloc(0)
    let buf = new Float32Array(0)
    ff.stdout!.on('data', (chunk: Buffer) => {
      if (failure) return
      try {
        signal?.throwIfAborted()
        pending = Buffer.concat([pending, chunk])
        const n = Math.floor(pending.length / 4)
        const f = new Float32Array(pending.buffer.slice(pending.byteOffset, pending.byteOffset + n * 4))
        pending = pending.subarray(n * 4)
        const merged = new Float32Array(buf.length + f.length)
        merged.set(buf)
        merged.set(f, buf.length)
        buf = merged
        let off = 0
        while (buf.length - off >= WINDOW) {
          vad.acceptWaveform(buf.subarray(off, off + WINDOW))
          off += WINDOW
        }
        buf = buf.slice(off)
        decodedSamples += n
        processed += n / SR
        drain()
        if (duration) progress(Math.min(0.99, processed / duration))
      } catch (error) {
        fail(error)
      }
    })
    ff.on('error', (error) => {
      failure ??= error
    })
    ff.on('close', (code) => {
      signal?.removeEventListener('abort', cancel)
      // A terminal reply follows close/reaping, including canceled and failed decode.
      try {
        signal?.throwIfAborted()
        if (failure) throw failure
        if (code !== 0)
          throw Object.assign(new Error(`ffmpeg 解码失败（${code}）：${err.split('\n').slice(-3).join(' ')}`), {
            code: 'MEDIA_DECODE_UNAVAILABLE'
          })
        if (pending.length) throw Object.assign(new Error('ffmpeg PCM 数据不完整'), { code: 'MEDIA_DECODE_UNAVAILABLE' })
        if (decodedSamples) {
          if (buf.length) vad.acceptWaveform(buf)
          // Sherpa 1.13.8 Flush ignores its partial last_ buffer. Complete the
          // V5 analysis boundary; drain clips all padding before recognition.
          let padding = ((WINDOW - (decodedSamples % WINDOW)) % WINDOW) + VAD_LOOKAHEAD
          while (padding > 0) {
            const count = Math.min(WINDOW, padding)
            vad.acceptWaveform(new Float32Array(count))
            padding -= count
          }
        }
        vad.flush()
        drain()
        resolve()
      } catch (error) {
        reject(error)
      }
    })
  })
  signal?.throwIfAborted()
  progress(1)
  return cues
}

const identity = (s: BigIntStats): string => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
/** Worker-side content check only, independent of the main owner's grant. Never buffers a full media file. */
async function capturedFile(path: string, mismatch: string, signal?: AbortSignal, expectedHash?: string, inspectWave = false) {
  signal?.throwIfAborted()
  const file = await open(path, 'r')
  try {
    const before = await file.stat({ bigint: true }),
      hash = createHash('sha256'),
      buffer = Buffer.allocUnsafe(256 * 1024)
    for (;;) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null)
      if (!bytesRead) break
      hash.update(buffer.subarray(0, bytesRead))
    }
    const wave = inspectWave ? await probeWaveContainer(file, Number(before.size), signal) : null,
      after = await file.stat({ bigint: true }),
      stamp = identity(before),
      digest = hash.digest('hex')
    if (
      !before.isFile() ||
      stamp !== identity(after) ||
      stamp !== identity(await stat(path, { bigint: true })) ||
      (expectedHash && digest !== expectedHash)
    )
      throw new Error(mismatch)
    return {
      hash: digest,
      originalContainer: wave ? { snapshotHash: digest, bytes: Number(before.size), wave } : null,
      assertCurrent: async () => {
        signal?.throwIfAborted()
        try {
          if (identity(await stat(path, { bigint: true })) !== stamp) throw new Error(mismatch)
        } catch {
          throw new Error(mismatch)
        }
      }
    }
  } finally {
    await file.close()
  }
}

/** Actual existing ASR entry with explicit native output. No installer, host fallback or new execution authority. */
export async function transcribeNative(
  p: Paths,
  progress: (n: number) => void,
  options: NativeParseOptions,
  signal?: AbortSignal
): Promise<NativeParseResult & { resourceProfileHash: string }> {
  signal?.throwIfAborted()
  if (p.resourceProfileHash !== undefined && !/^[a-f0-9]{64}$/.test(p.resourceProfileHash))
    throw new Error('NATIVE_PROTOCOL_OPTIONS_INVALID')
  const context = validateMediaOptions(options),
    source = await capturedFile(p.file, 'NATIVE_SOURCE_HASH_MISMATCH', signal, context.snapshotHash, true)
  const application = resolve(__dirname, '../..')
  p = {
    ...p,
    decoderSandbox:
      p.decoderSandbox ??
      join(application.endsWith('.asar') ? application + '.unpacked' : application, 'resources/parsers/asr/controlled-decoder.sb')
  }
  const resources = await captureSpeechResources(p, signal)
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) throw new Error('MEDIA_ISOLATION_UNAVAILABLE')
  if (p.resourceProfileHash !== undefined && p.resourceProfileHash !== resources.proof.hash) throw new Error('MEDIA_RESOURCE_HASH_MISMATCH')
  const receipts: Awaited<ReturnType<typeof capturedFile>>[] = []
  try {
    for (const path of [p.ffmpeg, p.model, p.tokens, p.vad]) if (!(await stat(path)).isFile()) throw new Error('MEDIA_ENGINE_UNAVAILABLE')
    const name = 'sherpa-onnx-node',
      pkgPath = join(p.runtime, 'node_modules', name, 'package.json'),
      pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { name?: unknown; version?: unknown }
    if (pkg.name !== name || pkg.version !== ASR_RUNTIME_VERSION) throw new Error('MEDIA_ENGINE_PROFILE_UNAVAILABLE')
    receipts.push(await capturedFile(pkgPath, 'MEDIA_RESOURCE_HASH_MISMATCH', signal))
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && error.message === 'MEDIA_ENGINE_PROFILE_UNAVAILABLE') throw error
    throw new Error('MEDIA_ENGINE_UNAVAILABLE', { cause: error })
  }
  for (const [key, info] of Object.entries(ASR_MODELS))
    receipts.push(await capturedFile(p[key as 'model' | 'tokens' | 'vad'], 'MEDIA_RESOURCE_HASH_MISMATCH', signal, info.sha256))
  let cues: Cue[]
  try {
    cues = await transcribe(p, progress, signal, resources.runtime)
  } catch (error) {
    signal?.throwIfAborted()
    throw new Error(
      error instanceof Error &&
        /^(?:MEDIA_RUNTIME_RESTART_REQUIRED|MEDIA_RESOURCE_CHANGED|MEDIA_ENGINE_UNAVAILABLE|MEDIA_ENGINE_PROFILE_UNAVAILABLE)$/.test(
          error.message
        )
        ? error.message
        : (error as NodeJS.ErrnoException).code === 'MEDIA_DECODE_UNAVAILABLE'
          ? 'MEDIA_DECODE_UNAVAILABLE'
          : 'MEDIA_TRANSCRIPTION_FAILED',
      { cause: error }
    )
  }
  signal?.throwIfAborted()
  const artifact = createMediaSnapshotArtifact(source.hash, {
    origin: 'asr',
    engine: { name: 'sherpa-onnx-sensevoice', version: ASR_RUNTIME_VERSION + '/sensevoice-2024-07-17/silero-vad' },
    capabilities: { audio: 'available', transcript: 'available', frames: source.originalContainer ? 'not_applicable' : 'unavailable' },
    ...(source.originalContainer ? { originalContainer: source.originalContainer } : {}),
    cues: cues.map((cue, index) => ({
      key: 'asr:' + index,
      text: cue.text,
      startMs: cue.start * 1000,
      endMs: cue.end * 1000,
      timePrecision: 'segment'
    }))
  })
  const result = { nativeArtifact: artifact, ...buildMediaUnits(artifact, context), resourceProfileHash: resources.proof.hash }
  for (const receipt of receipts) await receipt.assertCurrent()
  await resources.assertCurrent()
  // Source currentness follows every other await and all native assembly.
  // The guarded main consumer must still recheck its own grant before persistence.
  await source.assertCurrent()
  signal?.throwIfAborted()
  return result
}
