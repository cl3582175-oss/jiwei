import { afterEach, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, copyFile, rm, writeFile, chmod, cp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { v7 as uuidv7 } from 'uuid'
import { execFile as executeFile } from 'node:child_process'
import { promisify } from 'node:util'
import { nativeHash } from '../main/services/parsers/nativeDocument'

const mutation = vi.hoisted(() => ({
  packagePath: '',
  sourcePath: '',
  checks: 0,
  applied: false,
  asrFinished: false
}))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      if (String(args[0]) === mutation.packagePath && (args[1] as { bigint?: boolean } | undefined)?.bigint) {
        mutation.checks++
        // Extra resource preflights must not move this fault before recognition.
        // The first actual package stat after ASR has finished changes only our copy.
        if (mutation.asrFinished && !mutation.applied) {
          await actual.appendFile(mutation.sourcePath, 'changed during final resource validation')
          mutation.applied = true
        }
      }
      return actual.stat(...args)
    }
  }
})
const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  mutation.packagePath = ''
  mutation.sourcePath = ''
  mutation.checks = 0
  mutation.applied = false
  mutation.asrFinished = false
})
const component = process.env.JIWEI_NATIVE_SPEECH_COMPONENT,
  fixture = process.env.JIWEI_NATIVE_SPEECH_FIXTURE,
  evidenceDir = process.env.JIWEI_NATIVE_SPEECH_EVIDENCE_DIR,
  enabled = process.env.JIWEI_NATIVE_SPEECH_INTEGRATION === '1' && !!component && existsSync(component),
  recordingEnabled = enabled && !!fixture && existsSync(fixture)
it.runIf(enabled)(
  'refuses a local playlist that tries to decode a generated secondary input outside the authorized original',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'jiwei-native-secondary-canary-'))
    dirs.push(directory)
    const secondary = join(directory, 'ungranted.wav'),
      source = join(directory, 'authorized.mp4'),
      playlist = Buffer.from("ffconcat version 1.0\nfile 'ungranted.wav'\n")
    await promisify(executeFile)(join(component!, 'ffmpeg'), [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:duration=1',
      '-ar',
      '16000',
      '-ac',
      '1',
      secondary
    ])
    await writeFile(source, playlist)
    const { transcribeNative } = await import('./transcribe')
    await expect(
      transcribeNative(
        {
          file: source,
          runtime: join(component!, 'runtime'),
          ffmpeg: join(component!, 'ffmpeg'),
          vad: join(component!, 'vad.onnx'),
          model: join(component!, 'model.onnx'),
          tokens: join(component!, 'tokens.txt')
        },
        () => {},
        {
          nativeArtifact: true,
          mediaStructure: true,
          sourceIRContext: {
            rootRef: {
              vaultId: 'secondary-input-canary',
              entityType: 'source',
              entityId: 'playlist'
            },
            snapshotHash: nativeHash(playlist),
            parserProfileId: uuidv7(),
            revisionId: uuidv7()
          }
        }
      )
    ).rejects.toThrow('MEDIA_DECODE_UNAVAILABLE')
    expect(nativeHash(await readFile(source))).toBe(nativeHash(playlist))
    expect((await readFile(secondary)).length).toBeGreaterThan(32000)
  },
  120_000
)
it.runIf(recordingEnabled)(
  'rejects a changed installed runtime profile in an already loaded actual ASR module instead of silently using its cache',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'jiwei-native-warm-runtime-'))
    dirs.push(directory)
    const runtime = join(directory, 'runtime')
    await cp(join(component!, 'runtime'), runtime, { recursive: true })
    const script = join(runtime, 'node_modules/sherpa-onnx-node/sherpa-onnx.js')
    await chmod(script, 0o600)
    const original = await readFile(script),
      source = await readFile(fixture!),
      paths = {
        file: fixture!,
        runtime,
        ffmpeg: join(component!, 'ffmpeg'),
        vad: join(component!, 'vad.onnx'),
        model: join(component!, 'model.onnx'),
        tokens: join(component!, 'tokens.txt')
      },
      options = {
        nativeArtifact: true as const,
        mediaStructure: true as const,
        sourceIRContext: {
          rootRef: {
            vaultId: 'actual-warm-asr',
            entityType: 'source' as const,
            entityId: 'source'
          },
          snapshotHash: nativeHash(source),
          parserProfileId: uuidv7(),
          revisionId: uuidv7()
        }
      }
    const { transcribeNative } = await import('./transcribe')
    const result = await transcribeNative(paths, () => {}, options)
    expect(result.sourceIR?.nodes.some((node) => Boolean(node.text))).toBe(true)
    await writeFile(script, Buffer.concat([original, Buffer.from('\n')]))
    await expect(transcribeNative(paths, () => {}, options)).rejects.toThrow('MEDIA_RUNTIME_RESTART_REQUIRED')
    expect(nativeHash(await readFile(fixture!))).toBe(nativeHash(source))
  },
  120_000
)
it.runIf(recordingEnabled)(
  'rechecks the actual original after all late resource IO and native assembly before returning a body',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'jiwei-native-final-source-'))
    dirs.push(directory)
    const sourcePath = join(directory, 'source.mp4'),
      original = await readFile(fixture!)
    await copyFile(fixture!, sourcePath)
    await chmod(sourcePath, 0o600)
    mutation.sourcePath = sourcePath
    mutation.packagePath = join(component!, 'runtime/node_modules/sherpa-onnx-node/package.json')
    const { transcribeNative } = await import('./transcribe')
    let cause: unknown
    const reason = await transcribeNative(
      {
        file: sourcePath,
        runtime: join(component!, 'runtime'),
        ffmpeg: join(component!, 'ffmpeg'),
        vad: join(component!, 'vad.onnx'),
        model: join(component!, 'model.onnx'),
        tokens: join(component!, 'tokens.txt')
      },
      (progress) => {
        if (progress === 1) mutation.asrFinished = true
      },
      {
        nativeArtifact: true,
        mediaStructure: true,
        sourceIRContext: {
          rootRef: {
            vaultId: 'actual-transcribe',
            entityType: 'source',
            entityId: 'frozen-source'
          },
          snapshotHash: nativeHash(original),
          parserProfileId: uuidv7(),
          revisionId: uuidv7()
        }
      }
    ).then(
      () => 'UNEXPECTED_NATIVE_TRANSCRIPTION_SUCCESS',
      (error: unknown) => {
        cause = error
        return error instanceof Error ? error.message : String(error)
      }
    )
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true, mode: 0o700 })
      await writeFile(
        join(evidenceDir, 'task-30-final-source-diagnostic.json'),
        JSON.stringify(
          {
            reason,
            applied: mutation.applied,
            packageChecks: mutation.checks,
            asrFinished: mutation.asrFinished,
            cause:
              cause instanceof Error && cause.cause instanceof Error
                ? {
                    name: cause.cause.name,
                    message: cause.cause.message,
                    code: (cause.cause as NodeJS.ErrnoException).code
                  }
                : null
          },
          null,
          2
        ),
        { mode: 0o600 }
      )
    }
    expect(mutation.applied).toBe(true)
    expect(mutation.asrFinished).toBe(true)
    expect(reason).toBe('NATIVE_SOURCE_HASH_MISMATCH')
    expect(nativeHash(await readFile(fixture!))).toBe(nativeHash(original))
  },
  180000
)
