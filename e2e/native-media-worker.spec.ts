import { test, expect } from './fixtures/knowledgeHealthApp'
import { createHash } from 'node:crypto'
import { readFile, copyFile, chmod, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { speechRuntimePath } from './fixtures/externalResourcePaths'
import type { NativeParseResult } from '../src/main/services/parsers/nativeDocument'

test('compiled worker rejects a media semantic flag on an unrelated task before handler dispatch', async ({ health }) => {
  const result = await health.app.evaluate(async ({ app, utilityProcess }) => {
    const path = process.getBuiltinModule('node:path'),
      worker = utilityProcess.fork(path.join(app.getAppPath(), 'out/main/worker.js'))
    const closed = new Promise<void>((resolve) => worker.once('exit', () => resolve()))
    try {
      return await new Promise<{ ok: boolean; error?: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('media-option-guard-timeout')), 5000)
        worker.on('message', (value: { id: string; ok: boolean; error?: string; progress?: number }) => {
          if (value.id !== 'guard' || 'progress' in value) return
          clearTimeout(timer)
          resolve(value)
        })
        worker.postMessage({ id: 'guard', task: 'sleep', payload: { ms: 1, mediaStructure: true } })
      })
    } finally {
      worker.kill()
      await closed
    }
  })
  expect(result).toMatchObject({ ok: false, error: 'NATIVE_PROTOCOL_OPTIONS_INVALID' })
})

const component = speechRuntimePath()
const cancelFixture = process.env.JIWEI_NATIVE_SPEECH_CANCEL_FIXTURE
const completeFixture = process.env.JIWEI_NATIVE_SPEECH_FIXTURE
const testLiveFault = component && cancelFixture ? test : test.skip
const testCompleteTranscription = component && completeFixture ? test : test.skip

for (const fault of ['cancel', 'source', 'resource'] as const) {
  testLiveFault(`actual native transcription rejects live ${fault} without body or ffmpeg child`, async ({ health }) => {
    test.setTimeout(600000)
    const root = resolve(component!)
    const original = resolve(cancelFixture!),
      file = join(health.directory, 'whole-source-copy.mp4'),
      originalBytes = await readFile(original),
      sourceHash = createHash('sha256').update(originalBytes).digest('hex')
    await copyFile(original, file)
    await chmod(file, 0o600)
    const originalTokens = join(root, 'tokens.txt'),
      tokenPath = join(health.directory, 'fault-tokens.txt'),
      tokenStat = await stat(originalTokens, { bigint: true }),
      tokens = await readFile(originalTokens)
    await writeFile(tokenPath, tokens, { mode: 0o600, flag: 'wx' })
    const payload = {
      file,
      runtime: join(root, 'runtime'),
      ffmpeg: join(root, 'ffmpeg'),
      vad: join(root, 'vad.onnx'),
      model: join(root, 'model.onnx'),
      tokens: tokenPath,
      nativeArtifact: true,
      mediaStructure: true,
      sourceIRContext: {
        rootRef: { vaultId: 'native-speech-e2e', entityType: 'source', entityId: 'fault-source' },
        snapshotHash: sourceHash,
        parserProfileId: uuidv7(),
        revisionId: uuidv7()
      }
    }
    try {
      const result = await health.app.evaluate(
        async ({ app, utilityProcess }, { payload, fault }) => {
          const path = process.getBuiltinModule('node:path'),
            fs = process.getBuiltinModule('node:fs'),
            worker = utilityProcess.fork(path.join(app.getAppPath(), 'out/main/worker.js'))
          const closed = new Promise<void>((resolve) => worker.once('exit', () => resolve()))
          let workerPid = worker.pid
          worker.once('spawn', () => {
            workerPid = worker.pid
          })
          let applied = false
          const childRows = async () => {
            const output = await new Promise<string>((resolve, reject) =>
              process
                .getBuiltinModule('node:child_process')
                .execFile('/bin/ps', ['-axo', 'pid=,ppid=,command='], (error, stdout) => (error ? reject(error) : resolve(stdout)))
            )
            return output.split('\n').flatMap((line) => {
              const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
              if (!row) return []
              const pid = Number(row[1]),
                parent = Number(row[2]),
                ownedArguments = row[3].includes(payload.ffmpeg) && row[3].includes(payload.file)
              return parent === workerPid || ownedArguments ? [pid] : []
            })
          }
          try {
            return await new Promise<{ ok: boolean; error?: string; applied: boolean; hasBody: boolean; childrenAfterTerminal: number }>(
              (resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('native-live-fault-timeout')), 540000)
                worker.once('exit', (code) => {
                  clearTimeout(timer)
                  reject(new Error('native-worker-exit-' + code))
                })
                worker.on('message', async (message: { id: string; ok?: boolean; error?: string; result?: unknown; progress?: number }) => {
                  if (message.id !== 'fault') return
                  if ('progress' in message) {
                    if (!applied && (message.progress ?? 0) > 0 && (message.progress ?? 1) < 1) {
                      try {
                        if (fault === 'cancel') worker.postMessage({ cancel: 'fault' })
                        else if (fault === 'source') fs.appendFileSync(payload.file, Buffer.from('changed after real decode began'))
                        else fs.appendFileSync(payload.tokens, '\n')
                        applied = true
                      } catch (error) {
                        clearTimeout(timer)
                        reject(error)
                      }
                    }
                    return
                  }
                  clearTimeout(timer)
                  try {
                    resolve({
                      ok: message.ok === true,
                      error: message.error,
                      applied,
                      hasBody: message.result !== undefined,
                      childrenAfterTerminal: (await childRows()).length
                    })
                  } catch (error) {
                    reject(error)
                  }
                })
                worker.postMessage({ id: 'fault', task: 'transcribe', payload })
              }
            )
          } finally {
            // Only freshly verified worker children or this unique private executable+input pair are task-owned.
            for (const pid of await childRows()) {
              try {
                process.kill(pid, 'SIGKILL')
              } catch {
                /* child already exited */
              }
            }
            worker.kill()
            await closed
          }
        },
        { payload, fault }
      )
      expect(result.applied).toBe(true)
      expect(result).toMatchObject({ ok: false, hasBody: false, childrenAfterTerminal: 0 })
      expect(result.error).toMatch(
        fault === 'cancel'
          ? /abort|cancel/i
          : fault === 'source'
            ? /NATIVE_SOURCE_HASH_MISMATCH|MEDIA_DECODE_UNAVAILABLE/
            : /MEDIA_RESOURCE_HASH_MISMATCH/
      )
      await test.info().attach('actual-native-fault-metadata', {
        body: JSON.stringify({ fault, sourceHash, ...result }),
        contentType: 'application/json'
      })
    } finally {
      expect(await stat(originalTokens, { bigint: true })).toMatchObject({
        ino: tokenStat.ino,
        mode: tokenStat.mode,
        mtimeNs: tokenStat.mtimeNs,
        ctimeNs: tokenStat.ctimeNs
      })
      expect((await readFile(originalTokens)).equals(tokens)).toBe(true)
      expect(
        createHash('sha256')
          .update(await readFile(original))
          .digest('hex')
      ).toBe(sourceHash)
    }
  })
}

testCompleteTranscription('actual compiled ASR emits source-bound cues and flags unavailable abilities', async ({ health }) => {
  test.setTimeout(240000)
  const file = resolve(completeFixture!),
    bytes = await readFile(file),
    sourceHash = createHash('sha256').update(bytes).digest('hex')
  const payload = {
    file,
    runtime: join(resolve(component!), 'runtime'),
    ffmpeg: join(resolve(component!), 'ffmpeg'),
    vad: join(resolve(component!), 'vad.onnx'),
    model: join(resolve(component!), 'model.onnx'),
    tokens: join(resolve(component!), 'tokens.txt'),
    nativeArtifact: true,
    mediaStructure: true,
    sourceIRContext: {
      rootRef: { vaultId: 'native-speech-e2e', entityType: 'source', entityId: 'frozen-source' },
      snapshotHash: sourceHash,
      parserProfileId: uuidv7(),
      revisionId: uuidv7()
    }
  }
  const result = await health.app.evaluate(async ({ app, utilityProcess }, payload) => {
    const path = process.getBuiltinModule('node:path'),
      worker = utilityProcess.fork(path.join(app.getAppPath(), 'out/main/worker.js'))
    const closed = new Promise<void>((resolve) => worker.once('exit', () => resolve()))
    try {
      return await new Promise<{ ok: boolean; result?: NativeParseResult; error?: string; wire?: { base64: string; hash: string } }>(
        (resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('native-transcription-timeout')), 180000)
          worker.on('message', (value: { id: string; ok: boolean; result?: NativeParseResult; error?: string; progress?: number }) => {
            if (value.id !== 'transcribe' || 'progress' in value) return
            clearTimeout(timer)
            const artifact = value.result?.nativeArtifact
            resolve({
              ...value,
              ...(artifact
                ? {
                    wire: {
                      base64: Buffer.from(artifact.bytes).toString('base64'),
                      hash: process.getBuiltinModule('node:crypto').createHash('sha256').update(artifact.bytes).digest('hex')
                    }
                  }
                : {})
            })
          })
          worker.postMessage({ id: 'transcribe', task: 'transcribe', payload })
        }
      )
    } finally {
      worker.kill()
      await closed
    }
  }, payload)
  expect(result.error).toBeUndefined()
  expect(result.ok).toBe(true)
  const output = result.result!,
    ir = output.sourceIR!,
    units = output.semanticUnits!
  expect(output.nativeArtifact).toMatchObject({ version: 'native-input-v2', format: 'media', sourceHash })
  expect(result.wire?.hash).toBe(output.nativeArtifact.hash)
  expect(createHash('sha256').update(Buffer.from(result.wire!.base64, 'base64')).digest('hex')).toBe(output.nativeArtifact.hash)
  expect(ir).toMatchObject({ formatFamily: 'media', snapshotHash: sourceHash, capabilities: { parse: { status: 'partial' } } })
  const cues = units.filter((unit) => unit.kind === 'media_segment')
  expect(cues.length).toBeGreaterThan(0)
  for (const cue of cues) {
    expect(cue.nativeRefs[0]).toMatchObject({ view: 'machine', location: { kind: 'media', precision: 'unit' } })
    expect(ir.nodes.find((node) => node.id === cue.unitId)?.text?.length).toBeGreaterThan(0)
  }
  expect(ir.issues.map((issue) => issue.code)).toEqual(
    expect.arrayContaining(['FRAME_ANALYSIS_UNAVAILABLE', 'SPEAKER_UNAVAILABLE', 'SCENE_UNAVAILABLE'])
  )
  expect(
    createHash('sha256')
      .update(await readFile(file))
      .digest('hex')
  ).toBe(sourceHash)
  const evidence = {
    sourceHash,
    bytes: bytes.length,
    cues: cues.length,
    nodes: ir.nodes.length,
    artifactHash: output.nativeArtifact.hash,
    parserProfileId: ir.parserProfileId,
    issues: [...new Set(ir.issues.map((issue) => issue.code))],
    boundaryQuality: 'unverified',
    formalQualityAcceptance: false
  }
  await writeFile(test.info().outputPath('task-30-actual-native-asr-result.json'), JSON.stringify(evidence, null, 2) + '\n', {
    mode: 0o600
  })
  await writeFile(
    test.info().outputPath('task-30-actual-native-asr-bodies.json'),
    JSON.stringify({
      result: { ...output, nativeArtifact: { ...output.nativeArtifact, bytes: undefined } },
      artifactWire: { encoding: 'base64', ...result.wire }
    }),
    { mode: 0o600 }
  )
  await test.info().attach('native-asr-metadata-only', { body: JSON.stringify(evidence), contentType: 'application/json' })
})
