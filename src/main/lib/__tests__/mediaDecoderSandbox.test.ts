import { expect, it } from 'vitest'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const component = process.env.JIWEI_NATIVE_SPEECH_COMPONENT
it.runIf(process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec') && !!component)(
  'launches the actual fixed decoder while its source-only policy denies an actual loopback media request',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'jiwei-decoder-network-canary-')),
      wav = Buffer.alloc(32044)
    wav.write('RIFF')
    wav.writeUInt32LE(32036, 4)
    wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(16000, 24)
    wav.writeUInt32LE(32000, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write('data', 36)
    wav.writeUInt32LE(32000, 40)
    for (let i = 0; i < 16000; i++) wav.writeInt16LE(Math.round(Math.sin((i * Math.PI * 2 * 880) / 16000) * 4096), 44 + i * 2)
    let requests = 0
    const server = createServer((_request, response) => {
      requests++
      response.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length })
      response.end(wav)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const source = join(directory, 'authorized')
      await writeFile(source, 'Authorized original')
      const port = (server.address() as { port: number }).port,
        url = `http://127.0.0.1:${port}/canary.wav`,
        execute = promisify(execFile),
        ffmpeg = await realpath(join(component!, 'ffmpeg')),
        mediaArgs = [
          '-hide_banner',
          '-loglevel',
          'error',
          '-protocol_whitelist',
          'file,http,tcp,pipe',
          '-i',
          url,
          '-f',
          's16le',
          '-acodec',
          'pcm_s16le',
          'pipe:1'
        ],
        options = { encoding: 'buffer' as const, maxBuffer: 128 * 1024, timeout: 3000 }
      expect((await execute(ffmpeg, mediaArgs, options)).stdout.length).toBe(32000)
      expect(requests).toBeGreaterThan(0)
      const before = requests,
        prefix = [
          '-D',
          'EXECUTABLE=' + ffmpeg,
          '-D',
          'SOURCE=' + (await realpath(source)),
          '-f',
          resolve('resources/parsers/asr/controlled-decoder.sb'),
          ffmpeg
        ]
      expect((await execute('/usr/bin/sandbox-exec', [...prefix, '-version'], options)).stdout.toString()).toMatch(/^ffmpeg version /)
      const failure = await execute('/usr/bin/sandbox-exec', [...prefix, ...mediaArgs], options).then(
        () => null,
        (error: NodeJS.ErrnoException) => error
      )
      expect(failure).not.toBeNull()
      expect(requests).toBe(before)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    }
  },
  10_000
)
