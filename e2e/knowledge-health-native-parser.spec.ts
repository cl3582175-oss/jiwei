import { test, expect } from './fixtures/knowledgeHealthApp'
import { build } from 'esbuild'
import { readFile, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { jsonToYState } from '../src/main/lib/yjson'
import { readNativeArtifact, type NativeDocumentArtifact } from '../src/main/services/parsers/nativeDocument'
import type { SourceIR, SemanticUnit } from '../src/shared/ragCore'
import { stagePrivateHealthFile } from './fixtures/knowledgeHealthAssets'
import { realManifestPath, speechRuntimePath } from './fixtures/externalResourcePaths'
import { skipWithoutRealManifest } from './fixtures/externalResources'
import type { NativeEvidenceFault } from './fixtures/knowledgeHealthNativeEvidence'

const cases: { family: 'note' | 'recognition'; fault: NativeEvidenceFault }[] = [
  { family: 'note', fault: null },
  { family: 'note', fault: 'annotation' },
  { family: 'note', fault: 'image' },
  { family: 'note', fault: 'revoke' },
  { family: 'recognition', fault: null },
  { family: 'recognition', fault: 'cache' }
]

test('actual asynchronous worker load rejects code A to B to A before accepting the restored capability reply', async ({ health }) => {
  const helper = join(health.directory, 'native-aba-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthNativeEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const result = await health.app.evaluate(
    (_electron, helper) => process.getBuiltinModule('node:module').createRequire(helper)(helper).probeWorkerBuildABA(),
    helper
  )
  expect(result.loadedB).toBe(true)
  expect(result.restored).toBe(true)
  expect(result.outcome).toBe('WORKER_BUILD_CHANGED')
})

test('actual original subtitle queue preserves separate original cues without installed ASR or transcript-cache relabeling', async ({
  health
}) => {
  const file = join(health.directory, 'original.srt'),
    helper = join(health.directory, 'subtitle-evidence.cjs'),
    repeated = '<b>Original cue😀</b>',
    original =
      '\uFEFF1\r\n00:00:01,000 --> 00:00:03,000\r\n' + repeated + '\r\n\r\n1\r\n00:00:03,000 --> 00:00:06,000\r\n' + repeated + '\r\n'
  await writeFile(file, original)
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthNativeEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const source = (await health.page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0]
  const prepared = await health.app.evaluate(
    async ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((item: { path: string }) => item.path === config.dataDir),
        dbPath = path.join(config.dataDir, 'jiwei.db'),
        owner = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      const result = await owner.prepareNativeEvidence(dbPath, vault.id, 'subtitles', input.id, null)
      owner.observeNativeEvidence(input.directory, dbPath, input.id, null, null)
      return { ...result, dbPath, asrModelExists: fs.existsSync(path.join(app.getPath('appData'), 'jiwei-models/asr')) }
    },
    { helper, directory: health.directory, id: source.id }
  )
  expect(prepared.asrModelExists).toBe(false)
  try {
    await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
    await expect
      .poll(() =>
        health.app.evaluate(
          (_electron, input) =>
            process
              .getBuiltinModule('node:module')
              .createRequire(input.helper)(input.helper)
              .inspectNativeEvidence(input.dbPath, input.jobId).job.status,
          { helper, dbPath: prepared.dbPath, jobId: prepared.jobId }
        )
      )
      .toBe('done')
    const inspected = await health.app.evaluate(
      (_electron, input) =>
        process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper).inspectNativeEvidence(input.dbPath, input.jobId),
      { helper, dbPath: prepared.dbPath, jobId: prepared.jobId }
    )
    expect(inspected.witness.error).toBeNull()
    expect(inspected.witness.results).toBe(1)
    expect(JSON.parse(inspected.proof.proof).speech).toBeUndefined()
    const metadata = JSON.parse(inspected.job.result)
    expect(metadata).toMatchObject({ status: 'partial', sourceHash: createHash('sha256').update(original).digest('hex') })
    const result = JSON.parse(await readFile(inspected.witness.bodyPaths[0], 'utf8')) as {
      sourceIR: SourceIR
      semanticUnits: SemanticUnit[]
    }
    const cues = result.semanticUnits.filter((unit) => unit.kind === 'media_segment')
    expect(cues).toHaveLength(2)
    expect(
      cues.map((unit) => unit.orderedSpans.map((span) => result.sourceIR.nodes.find((node) => node.id === span.unitId)?.text).join(''))
    ).toEqual([repeated, repeated])
    expect(cues.flatMap((unit) => unit.orderedSpans).every((span) => span.view === 'original')).toBe(true)
    expect(inspected.job.result).not.toContain(repeated)
  } finally {
    await health.app.evaluate(
      (_electron, helper) => process.getBuiltinModule('node:module').createRequire(helper)(helper).stopNativeEvidence(),
      helper
    )
  }
})
for (const sample of cases) {
  test(`real bridge runs the native ${sample.family} queue with ${sample.fault ?? 'unchanged inputs'} and metadata-only completion`, async ({
    health
  }) => {
    test.setTimeout(120_000)
    const helper = join(health.directory, 'native-evidence.cjs')
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthNativeEvidence.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': join(process.cwd(), 'src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
    })
    const location = await health.app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path')
      const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
      const vault = config.vaults.find((item: { path: string }) => item.path === config.dataDir)
      return { vaultId: vault.id as string, dbPath: path.join(config.dataDir, 'jiwei.db') }
    })
    // Observe before any import creates the shared production utility process.
    await health.app.evaluate(
      (_electron, input) => {
        process
          .getBuiltinModule('node:module')
          .createRequire(input.helper)(input.helper)
          .observeNativeEvidence(input.directory, input.dbPath, '', null, null)
      },
      { helper, directory: health.directory, dbPath: location.dbPath }
    )
    let rootId: string,
      imageId: string | null = null
    const long = '完整原生笔记😀\r\n'.repeat(12000) + 'NATIVE_QUEUED_LAST_FACT'
    if (sample.family === 'note') {
      const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'Native queue engineering note' }))
      rootId = note.id
      const image = await health.page.evaluate(() =>
        window.jiwei.assets.importBytes(
          'engineering.png',
          'image/png',
          Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yNf8AAAAASUVORK5CYII='), (value) =>
            value.charCodeAt(0)
          )
        )
      )
      imageId = image.id
      const update = jsonToYState({
        type: 'doc',
        content: [
          {
            type: 'cornellRow',
            attrs: { id: 'native-row' },
            content: [
              {
                type: 'cornellCue',
                content: [{ type: 'paragraph', attrs: { id: 'native-cue' }, content: [{ type: 'text', text: 'Engineering cue' }] }]
              },
              {
                type: 'cornellBody',
                content: [
                  { type: 'paragraph', attrs: { id: 'native-body' }, content: [{ type: 'text', text: long }] },
                  { type: 'image', attrs: { id: 'native-image', src: image.url } }
                ]
              }
            ]
          }
        ]
      })
      await health.page.evaluate(
        async ({ id, bytes }) => {
          await window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes))
          await window.jiwei.annotations.create({
            targetType: 'note',
            targetId: id,
            selector: { ownerId: 'native-body' },
            motivation: 'commenting',
            body: 'Engineering annotation'
          })
        },
        { id: rootId, bytes: Array.from(update) }
      )
    } else {
      rootId = (await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), health.files.pdf)).imported[0].id
      await expect
        .poll(() => health.page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), rootId))
        .toBeGreaterThan(0)
    }
    const prepare = () =>
      health.app.evaluate(
        async (_electron, input) => {
          const owner = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
          return owner.prepareNativeEvidence(input.dbPath, input.vaultId, input.family, input.rootId, input.imageId)
        },
        { helper, ...location, family: sample.family, rootId, imageId }
      )
    const prepared = await prepare()
    const beforeHash =
      sample.family === 'note'
        ? createHash('sha256')
            .update(
              await health.page
                .evaluate((id) => window.jiwei.notes.loadDoc(id).then((bytes) => Array.from(bytes)), rootId)
                .then((bytes) => Buffer.from(bytes))
            )
            .digest('hex')
        : createHash('sha256')
            .update(await readFile(health.files.pdf))
            .digest('hex')
    await health.app.evaluate(
      (_electron, input) => {
        process
          .getBuiltinModule('node:module')
          .createRequire(input.helper)(input.helper)
          .targetNativeEvidence(input.rootId, input.imageId, input.fault)
      },
      { helper, rootId, imageId, fault: sample.fault }
    )
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      let completion = { status: 'unknown', result: null as string | null, error: null as string | null }
      await expect
        .poll(
          async () => {
            completion = await health.app.evaluate(
              (_electron, { helper, dbPath, jobId }) =>
                process.getBuiltinModule('node:module').createRequire(helper)(helper).inspectNativeEvidence(dbPath, jobId).job,
              { helper, dbPath: location.dbPath, jobId: prepared.jobId }
            )
            return completion.status
          },
          { timeout: 60_000 }
        )
        .toBe(sample.fault ? 'failed' : 'done')
      const inspected = await health.app.evaluate(
        (_electron, { helper, dbPath, jobId }) =>
          process.getBuiltinModule('node:module').createRequire(helper)(helper).inspectNativeEvidence(dbPath, jobId),
        { helper, dbPath: location.dbPath, jobId: prepared.jobId }
      )
      expect(inspected.witness.error).toBeNull()
      expect(inspected.witness.applied).toBe(Boolean(sample.fault))
      expect(inspected.witness.results).toBe(1)
      expect(inspected.revisions).toBe(prepared.revisions)
      const proof = JSON.parse(inspected.proof.proof)
      expect(proof.original.snapshotHash).toBe(beforeHash)
      expect(proof.observation.hash).toMatch(/^[a-f0-9]{64}$/)
      expect(inspected.proof.proof).not.toContain('Engineering annotation')
      expect(inspected.proof.proof).not.toContain('Engineering linked OCR')
      if (sample.fault) {
        expect(completion.result).toBeNull()
        expect(completion.error).toMatch(/STALE_INPUT|SOURCE_UNAUTHORIZED/)
      } else {
        const metadata = JSON.parse(completion.result!)
        expect(metadata).toMatchObject({
          status: 'partial',
          reasonCode: 'NATIVE_SOURCE_COVERAGE_UNVERIFIED',
          sourceHash: beforeHash,
          parserProfileId: prepared.profileId
        })
        expect(metadata.nodes).toBeGreaterThan(0)
        expect(metadata.units).toBe(metadata.nodes)
        expect(completion.result).not.toContain('Engineering')
        expect(completion.result).not.toContain('NATIVE_QUEUED_LAST_FACT')
        const bodies = JSON.parse(await readFile(inspected.witness.bodyPaths[0], 'utf8')) as {
          nativeArtifact: Omit<NativeDocumentArtifact, 'bytes'> & { base64: string }
          sourceIR: SourceIR
          semanticUnits: SemanticUnit[]
        }
        const artifact = { ...bodies.nativeArtifact, bytes: new Uint8Array(Buffer.from(bodies.nativeArtifact.base64, 'base64')) }
        expect(artifact.hash).toBe(metadata.artifactHash)
        expect(createHash('sha256').update(artifact.bytes).digest('hex')).toBe(metadata.artifactHash)
        const raw = readNativeArtifact(artifact).raw
        if (sample.family === 'note') {
          expect(bodies.sourceIR.nodes.filter((node) => node.text === long)).toHaveLength(1)
          const root = bodies.sourceIR.nodes.find((node) => node.parentId === null)!,
            row = bodies.sourceIR.nodes.find(
              (node) =>
                node.parentId === root.id &&
                node.nativeRefs.some((ref) => ref.location.kind === 'native' && ref.location.blockId === 'native-row')
            )!,
            logical = bodies.semanticUnits.find((unit) => unit.unitId === row.id)!,
            sourceText = new Map(bodies.sourceIR.nodes.map((node) => [node.id, node.text]))
          expect(logical.kind).toBe('record')
          expect(logical.orderedSpans.map((span) => sourceText.get(span.unitId))).toEqual(['Engineering cue', long])
          const cue = logical.relations.find((edge) => edge.type === 'requires_context')!
          expect(cue).toMatchObject({ basis: 'parser', validationState: 'verified' })
          expect(
            bodies.semanticUnits.find((unit) => unit.unitId === cue.to.unitId)!.orderedSpans.map((span) => sourceText.get(span.unitId))
          ).toEqual(['Engineering cue'])
          expect(bodies.sourceIR.nodes.find((node) => node.text === 'Engineering annotation')?.nativeRefs[0].view).toBe('auxiliary')
          expect(bodies.sourceIR.nodes.find((node) => node.text === 'Engineering linked OCR')?.nativeRefs[0].view).toBe('machine')
          expect(raw).toMatchObject({ supplements: { recognizedTexts: [{ engine: 'local:engineering-observed' }] } })
          // The actual main worker is still loaded. A new on-disk build/config
          // must not silently reuse that process, even when its capability API exists.
          const probe = join(process.cwd(), 'out/main', `task-30-owned-build-${uuidv7()}.js`)
          try {
            await writeFile(probe, 'exports.ownedBuildProbe = true\n', { flag: 'wx', mode: 0o600 })
            const stale = await prepare()
            await health.page.evaluate((id) => window.jiwei.jobs.retry(id), stale.jobId)
            await expect
              .poll(() =>
                health.app.evaluate(
                  (_electron, input) =>
                    process
                      .getBuiltinModule('node:module')
                      .createRequire(input.helper)(input.helper)
                      .inspectNativeEvidence(input.dbPath, input.jobId).job.status,
                  { helper, dbPath: location.dbPath, jobId: stale.jobId }
                )
              )
              .toBe('failed')
            const rejected = await health.app.evaluate(
              (_electron, input) =>
                process
                  .getBuiltinModule('node:module')
                  .createRequire(input.helper)(input.helper)
                  .inspectNativeEvidence(input.dbPath, input.jobId),
              { helper, dbPath: location.dbPath, jobId: stale.jobId }
            )
            expect(rejected.job.error).toBe('WORKER_BUILD_CHANGED')
            expect(rejected.job.result).toBeNull()
            expect(rejected.witness.results).toBe(1)
          } finally {
            await rm(probe, { force: true })
          }
          const restored = await prepare()
          await health.page.evaluate((id) => window.jiwei.jobs.retry(id), restored.jobId)
          await expect
            .poll(() =>
              health.app.evaluate(
                (_electron, input) =>
                  process
                    .getBuiltinModule('node:module')
                    .createRequire(input.helper)(input.helper)
                    .inspectNativeEvidence(input.dbPath, input.jobId).job.status,
                { helper, dbPath: location.dbPath, jobId: restored.jobId }
              )
            )
            .toBe('failed')
          const beforeRestart = await health.app.evaluate(
            (_electron, input) =>
              process
                .getBuiltinModule('node:module')
                .createRequire(input.helper)(input.helper)
                .inspectNativeEvidence(input.dbPath, input.jobId).job,
            { helper, dbPath: location.dbPath, jobId: restored.jobId }
          )
          expect(beforeRestart.error).toBe('WORKER_BUILD_CHANGED')
          await health.app.evaluate(
            (_electron, helper) => process.getBuiltinModule('node:module').createRequire(helper)(helper).stopNativeEvidence(),
            helper
          )
          await health.restart()
          await health.app.evaluate(
            (_electron, input) =>
              process
                .getBuiltinModule('node:module')
                .createRequire(input.helper)(input.helper)
                .observeNativeEvidence(input.directory, input.dbPath, input.id, input.imageId, null),
            { helper, directory: health.directory, dbPath: location.dbPath, id: rootId, imageId }
          )
          const restarted = await prepare()
          await health.page.evaluate((id) => window.jiwei.jobs.retry(id), restarted.jobId)
          await expect
            .poll(() =>
              health.app.evaluate(
                (_electron, input) =>
                  process
                    .getBuiltinModule('node:module')
                    .createRequire(input.helper)(input.helper)
                    .inspectNativeEvidence(input.dbPath, input.jobId).job.status,
                { helper, dbPath: location.dbPath, jobId: restarted.jobId }
              )
            )
            .toBe('done')
        } else {
          expect(bodies.sourceIR.nodes.some((node) => node.text === 'Engineering full OCR')).toBe(true)
          expect(bodies.sourceIR.nodes.some((node) => node.text === 'Engineering grounded OCR')).toBe(true)
          expect(inspected.stage).toMatchObject({ status: 'partial', count: null, reason_code: 'NATIVE_SOURCE_COVERAGE_UNVERIFIED' })
        }
      }
    } finally {
      await health.app.evaluate(
        (_electron, helper) => process.getBuiltinModule('node:module').createRequire(helper)(helper).stopNativeEvidence(),
        helper
      )
    }
  })
}

const speechComponent = speechRuntimePath(),
  speechFixture = process.env.JIWEI_NATIVE_SPEECH_FIXTURE,
  largeSpeechFixture = process.env.JIWEI_NATIVE_SPEECH_CANCEL_FIXTURE,
  realManifest = realManifestPath()
for (const fault of [null, 'resource', 'transcript', 'revoke', 'cancel'] as const) {
  test(`real media queue uses the full installed ASR with ${fault ?? 'current inputs'} and refuses stale durable output`, async ({
    health
  }) => {
    const frozen = fault === 'cancel' ? largeSpeechFixture : speechFixture
    test.skip(
      !speechComponent || !frozen,
      'Requires the explicitly selected frozen media, authorized manifest, and speech component'
    )
    test.setTimeout(180_000)
    skipWithoutRealManifest(realManifest)
    const media = await stagePrivateHealthFile(health.directory, realManifest, frozen!),
      sourceBytes = await readFile(media),
      sourceHash = createHash('sha256').update(sourceBytes).digest('hex')
    const helper = join(health.directory, 'native-evidence.cjs')
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthNativeEvidence.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': join(process.cwd(), 'src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
    })
    const location = await health.app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path')
      const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
      const vault = config.vaults.find((item: { path: string }) => item.path === config.dataDir)
      return { dbPath: path.join(config.dataDir, 'jiwei.db'), vaultId: vault.id as string }
    })
    // Import before installing this test's ASR copy. Otherwise the existing
    // auto-transcription entry also runs and mutates the observed transcript
    // while the separate native queue is being configured.
    const source = (await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), media)).imported[0]
    await health.app.evaluate(
      async (_electron, input) => {
        const owner = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
        owner.observeNativeEvidence(input.directory, input.dbPath, '', null, null)
        await owner.prepareInstalledSpeechEvidence(input.component, input.directory)
      },
      { helper, directory: health.directory, dbPath: location.dbPath, component: resolve(speechComponent!) }
    )
    const prepared = await health.app.evaluate(
      async (_electron, input) => {
        const owner = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
        const result = await owner.prepareNativeEvidence(input.dbPath, input.vaultId, 'media', input.id, null)
        owner.targetNativeEvidence(input.id, null, input.fault)
        return result
      },
      { helper, ...location, id: source.id, fault: fault === 'cancel' ? null : fault }
    )
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      if (fault === 'cancel') {
        await expect
          .poll(
            () =>
              health.app.evaluate(
                (_electron, helper) => process.getBuiltinModule('node:module').createRequire(helper)(helper).nativeMediaProcesses().ffmpeg,
                helper
              ),
            { timeout: 90_000, intervals: [20, 50, 100] }
          )
          .toBeGreaterThan(0)
        await health.page.evaluate((id) => window.jiwei.jobs.cancel(id), prepared.jobId)
      }
      await expect
        .poll(
          () =>
            health.app.evaluate(
              (_electron, input) =>
                process
                  .getBuiltinModule('node:module')
                  .createRequire(input.helper)(input.helper)
                  .inspectNativeEvidence(input.dbPath, input.jobId).job.status,
              { helper, dbPath: location.dbPath, jobId: prepared.jobId }
            ),
          { timeout: 120_000 }
        )
        .toBe(fault === 'cancel' ? 'canceled' : fault ? 'failed' : 'done')
      if (fault === 'cancel')
        await expect
          .poll(
            () =>
              health.app.evaluate(
                (_electron, input) =>
                  process
                    .getBuiltinModule('node:module')
                    .createRequire(input.helper)(input.helper)
                    .inspectNativeEvidence(input.dbPath, input.jobId).witness.mediaTerminals,
                { helper, dbPath: location.dbPath, jobId: prepared.jobId }
              ),
            { timeout: 30_000 }
          )
          .toBe(1)
      const inspected = await health.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .inspectNativeEvidence(input.dbPath, input.jobId),
        { helper, dbPath: location.dbPath, jobId: prepared.jobId }
      )
      expect(inspected.witness.error).toBeNull()
      expect(inspected.witness.applied).toBe(Boolean(fault && fault !== 'cancel'))
      expect(inspected.witness.results).toBe(fault === 'cancel' ? 0 : 1)
      expect(inspected.revisions).toBe(prepared.revisions)
      const proof = JSON.parse(inspected.proof.proof)
      expect(proof.original.snapshotHash).toBe(sourceHash)
      expect(proof.speech.hash).toMatch(/^[a-f0-9]{64}$/)
      expect(inspected.proof.proof).not.toContain('Engineering cached transcript')
      if (fault) {
        expect(inspected.job.result).toBeNull()
        if (fault !== 'cancel') expect(inspected.job.error).toMatch(/STALE_INPUT|SOURCE_UNAUTHORIZED|MEDIA_RESOURCE_CHANGED/)
      } else {
        const metadata = JSON.parse(inspected.job.result)
        expect(metadata).toMatchObject({
          status: 'partial',
          reasonCode: 'NATIVE_SOURCE_COVERAGE_UNVERIFIED',
          sourceHash,
          parserProfileId: prepared.profileId
        })
        const bodies = JSON.parse(await readFile(inspected.witness.bodyPaths[0], 'utf8')) as {
          nativeArtifact: Omit<NativeDocumentArtifact, 'bytes'> & { base64: string }
          sourceIR: SourceIR
          semanticUnits: SemanticUnit[]
          resourceProfileHash: string
        }
        expect(bodies.resourceProfileHash).toBe(proof.speech.hash)
        const artifact = { ...bodies.nativeArtifact, bytes: new Uint8Array(Buffer.from(bodies.nativeArtifact.base64, 'base64')) }
        expect(createHash('sha256').update(artifact.bytes).digest('hex')).toBe(metadata.artifactHash)
        const utterances = bodies.semanticUnits.filter((unit) => unit.kind === 'media_segment')
        expect(utterances.length).toBeGreaterThan(0)
        expect(
          utterances
            .flatMap((unit) => unit.orderedSpans)
            .every((span) => span.location.kind === 'media' && span.location.precision === 'unit')
        ).toBe(true)
        expect(bodies.sourceIR.issues.some((issue) => issue.code === 'FRAME_ANALYSIS_UNAVAILABLE')).toBe(true)
        expect(bodies.sourceIR.issues.some((issue) => issue.code === 'SPEAKER_UNAVAILABLE')).toBe(true)
        expect(inspected.stage).toMatchObject({ status: 'partial', count: null, reason_code: 'NATIVE_SOURCE_COVERAGE_UNVERIFIED' })
      }
      expect(
        await health.app.evaluate(
          (_electron, helper) => process.getBuiltinModule('node:module').createRequire(helper)(helper).nativeMediaProcesses(),
          helper
        )
      ).toEqual({ captured: true, ffmpeg: 0 })
      expect(
        createHash('sha256')
          .update(await readFile(frozen!))
          .digest('hex')
      ).toBe(sourceHash)
    } finally {
      await health.app.evaluate(
        (_electron, helper) => process.getBuiltinModule('node:module').createRequire(helper)(helper).stopNativeEvidence(),
        helper
      )
    }
  })
}
