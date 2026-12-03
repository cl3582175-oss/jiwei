import { afterEach, expect, it } from 'vitest'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseWaveContainer, probeWaveContainer } from './waveContainer'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
function chunk(id: string, body: Buffer) {
  const header = Buffer.alloc(8)
  header.write(id)
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body, ...(body.length % 2 ? [Buffer.alloc(1)] : [])])
}
function format(audioFormat = 1, channels = 1, sampleRate = 16000, bits = 16) {
  const body = Buffer.alloc(16),
    align = channels * (bits / 8)
  body.writeUInt16LE(audioFormat)
  body.writeUInt16LE(channels, 2)
  body.writeUInt32LE(sampleRate, 4)
  body.writeUInt32LE(sampleRate * align, 8)
  body.writeUInt16LE(align, 12)
  body.writeUInt16LE(bits, 14)
  return body
}
function wave(chunks = [chunk('fmt ', format()), chunk('data', Buffer.alloc(10))]) {
  const body = Buffer.concat([Buffer.from('WAVE'), ...chunks]),
    header = Buffer.alloc(8)
  header.write('RIFF')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

it('measures exact PCM frames and fractional duration from original chunks without interpreting speech', () => {
  const bytes = wave([chunk('JUNK', Buffer.from('odd')), chunk('fmt ', format()), chunk('data', Buffer.alloc(187574))])
  expect(parseWaveContainer(bytes)).toEqual({
    version: 'wave-container-v1',
    container: 'RIFF/WAVE',
    audioOnly: true,
    encoding: 'pcm',
    audioFormat: 1,
    channels: 1,
    sampleRate: 16000,
    sampleWidthBytes: 2,
    frames: 93787,
    durationMs: 5861.6875,
    dataOffset: 56,
    dataBytes: 187574
  })
})

it('reads an unaligned byte view and validates multichannel IEEE float audio', () => {
  const original = wave([chunk('fmt ', format(3, 2, 48000, 32)), chunk('data', Buffer.alloc(16))]),
    backing = Buffer.concat([Buffer.alloc(3), original, Buffer.alloc(5)]),
    bytes = new Uint8Array(backing.buffer, backing.byteOffset + 3, original.length)
  expect(parseWaveContainer(bytes)).toMatchObject({
    encoding: 'ieee_float',
    audioFormat: 3,
    frames: 2,
    channels: 2,
    sampleWidthBytes: 4,
    durationMs: 0.041666666666666664
  })
})

it('accepts a padded odd-size 8-bit PCM data chunk', () => {
  expect(parseWaveContainer(wave([chunk('fmt ', format(1, 1, 8000, 8)), chunk('data', Buffer.alloc(1))]))).toMatchObject({
    frames: 1,
    sampleWidthBytes: 1,
    durationMs: 0.125
  })
})

it.each([
  ['not WAVE', () => Buffer.from('RIFF0000AVI ')],
  ['truncated header', () => wave().subarray(0, 11)],
  ['trailing bytes outside RIFF', () => Buffer.concat([wave(), Buffer.from('foreign')])],
  ['truncated payload', () => wave().subarray(0, -1)],
  ['missing format', () => wave([chunk('data', Buffer.alloc(10))])],
  ['missing data', () => wave([chunk('fmt ', format())])],
  ['empty data', () => wave([chunk('fmt ', format()), chunk('data', Buffer.alloc(0))])],
  ['duplicate format', () => wave([chunk('fmt ', format()), chunk('fmt ', format()), chunk('data', Buffer.alloc(10))])],
  ['duplicate data', () => wave([chunk('fmt ', format()), chunk('data', Buffer.alloc(10)), chunk('data', Buffer.alloc(10))])],
  ['partial PCM frame', () => wave([chunk('fmt ', format()), chunk('data', Buffer.alloc(3))])],
  ['unsupported encoding', () => wave([chunk('fmt ', format(6)), chunk('data', Buffer.alloc(10))])],
  ['nonbyte PCM width', () => wave([chunk('fmt ', format(1, 1, 16000, 12)), chunk('data', Buffer.alloc(10))])],
  ['unsupported float width', () => wave([chunk('fmt ', format(3, 1, 16000, 16)), chunk('data', Buffer.alloc(10))])],
  ['invalid zero sample rate', () => wave([chunk('fmt ', format(1, 1, 0)), chunk('data', Buffer.alloc(10))])],
  ['RIFF with truncated chunk header', () => wave([Buffer.from('JUNK')])],
  [
    'chunk payload outside original',
    () => {
      const value = wave()
      value.writeUInt32LE(0xffffffff, 40)
      return value
    }
  ],
  [
    'inconsistent byte rate',
    () => {
      const fmt = format()
      fmt.writeUInt32LE(1, 8)
      return wave([chunk('fmt ', fmt), chunk('data', Buffer.alloc(10))])
    }
  ],
  [
    'inconsistent block alignment',
    () => {
      const fmt = format()
      fmt.writeUInt16LE(1, 12)
      return wave([chunk('fmt ', fmt), chunk('data', Buffer.alloc(10))])
    }
  ]
] as const)('returns unknown for %s rather than declaring an audio-only original', (_name, make) => {
  expect(parseWaveContainer(make())).toBeNull()
})

it('does not certify a prefix using an independently supplied whole-file size', () => {
  const bytes = wave()
  expect(parseWaveContainer(bytes, bytes.length + 2)).toBeNull()
  expect(parseWaveContainer(bytes, Number.MAX_SAFE_INTEGER + 1)).toBeNull()
})

it('does not omit waveform audio hidden in a LIST/wavl container from a whole-original duration', () => {
  const additionalAudio = chunk('LIST', Buffer.concat([Buffer.from('wavl'), chunk('data', Buffer.alloc(20))]))
  expect(parseWaveContainer(wave([chunk('fmt ', format()), chunk('data', Buffer.alloc(10)), additionalAudio]))).toBeNull()
  expect(
    parseWaveContainer(wave([chunk('LIST', Buffer.from('INFO')), chunk('fmt ', format()), chunk('data', Buffer.alloc(10))]))
  ).toMatchObject({
    frames: 5,
    dataOffset: 56
  })
})

it('bounds metadata traversal for adversarial numbers of empty chunks', () => {
  expect(
    parseWaveContainer(wave([...Array.from({ length: 10001 }, () => chunk('JUNK', Buffer.alloc(0))), chunk('fmt ', format())]))
  ).toBeNull()
})

it('probes the same original file descriptor without changing its sequential read position', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-wave-container-'))
  directories.push(directory)
  const path = join(directory, 'extension-is-not-used'),
    bytes = wave()
  await writeFile(path, bytes)
  const file = await open(path, 'r')
  try {
    const next = Buffer.alloc(1)
    await file.read(next, 0, 1, null)
    expect(await probeWaveContainer(file, bytes.length)).toMatchObject({ frames: 5, durationMs: 0.3125, audioOnly: true })
    await file.read(next, 0, 1, null)
    expect(next.toString()).toBe('I')
    expect(await probeWaveContainer(file, bytes.length + 1)).toBeNull()
    const controller = new AbortController()
    controller.abort()
    await expect(probeWaveContainer(file, bytes.length, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    await file.close()
  }
})
