import { test, expect, type Page, type ElectronApplication } from '@playwright/test'
import { build } from 'esbuild'
import { mkdir, readFile, writeFile, rename, mkdtemp } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join, relative, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { v7 as uuidv7 } from 'uuid'
import { launchRagApp } from './fixtures/ragApp'
import { jsonToYState } from '../src/main/lib/yjson'
import { createSemanticAssets } from './fixtures/ragSemanticAssets'
import {
  freezeSemanticCorpus,
  semanticReport,
  semanticDimensions,
  mayAnswerSemanticCase,
  verifySemanticDependencies,
  type SemanticCorpus,
  type SemanticObservation,
  type SemanticCase,
  type SemanticStatus
} from './fixtures/ragSemanticCorpus'
import {
  analyseSemanticOriginalSnapshot,
  semanticAnswerStatus,
  semanticSourceExecutionState,
  semanticFactIncludes,
  SEMANTIC_ANALYSIS_VERSION,
  type SemanticSnapshot
} from './fixtures/ragSemanticAnalysis'
import { askInApp, UnsettledAnswerError } from './fixtures/ragChat'
import { parseJudgement } from './fixtures/ragJudge'
import { createSemanticJudgeInput, parseSemanticOfficeJudgementV3 } from './fixtures/ragSemanticJudge'
import {
  prepareSemanticJudgeOwner,
  freezeSemanticJudgeRequest,
  runSemanticJudgeAttempt,
  closeSemanticJudgeOwner
} from './fixtures/ragSemanticJudgeClient'
import type { SourceRef, UnitMap } from '../src/shared/knowledgeHealth'
import type * as Evidence from './fixtures/ragSemanticEvidence'
import type { AnnotationInput } from '../src/shared/types'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const safeReason = (error: unknown) =>
  error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'SEMANTIC_EXECUTION_FAILED'
function outsideRepository(path: string) {
  const offset = relative(resolve('.'), resolve(path))
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('SEMANTIC_EVIDENCE_MUST_BE_EXTERNAL')
}
async function snapshot(page: Page, ref: SourceRef, revisionId: string): Promise<Omit<SemanticSnapshot, 'physical' | 'wire'>> {
  const view = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
    ref,
    revisionId,
    view: 'machine' as const
  })
  if (!view.ok || !view.data.sourceIR) throw new Error(view.ok ? 'SEMANTIC_SOURCE_IR_UNAVAILABLE' : view.error.code)
  const units: UnitMap['units']['items'] = [],
    projections = new Map<string, UnitMap['projections'][number]>(),
    texts = new Map<string, UnitMap['texts'][number]>(),
    unitTexts = new Map(view.data.unitTexts?.map((item) => [item.unitId, item]) ?? [])
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    const result = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), { ref, revisionId, pageSize: 100, cursor })
    if (!result.ok) throw new Error(result.error.code)
    units.push(...result.data.units.items)
    result.data.projections.forEach((item) => projections.set(item.projectionId, item))
    result.data.texts.forEach((item) => texts.set(JSON.stringify(item.span), item))
    const next = result.data.units.nextCursor
    if (next && seen.has(next)) throw new Error('SEMANTIC_CURSOR_REPEATED')
    if (next) seen.add(next)
    cursor = next ?? undefined
  } while (cursor)
  if (view.data.previewId)
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), view.data.previewId)
  return {
    revisionId,
    sourceIR: view.data.sourceIR,
    units,
    unitTexts: [...unitTexts.values()],
    texts: [...texts.values()],
    projections: [...projections.values()]
  }
}

test('Q10 and Q11 preserve every frozen format cell through actual entrypoints, resources, encoding and reparse', async () => {
  if (process.env.JIWEI_SEMANTIC_MODEL_TEST === '1') skipWithoutLlamaRuntime()
  test.setTimeout(3_600_000)
  const output = process.env.JIWEI_SEMANTIC_OUTPUT
    ? resolve(process.env.JIWEI_SEMANTIC_OUTPUT)
    : await mkdtemp(join(tmpdir(), 'rag-semantic-q3-'))
  outsideRepository(output)
  await mkdir(output, { recursive: true })
  const runId = uuidv7(),
    runtime = join(output, 'runtime'),
    corpusFile = join(output, 'corpus.json'),
    bindingsFile = join(output, 'bindings.json'),
    helper = join(output, 'semantic-evidence.cjs'),
    reportFile = join(output, runId + '.json')
  await mkdir(runtime, { recursive: true })
  await build({
    entryPoints: ['e2e/fixtures/ragSemanticEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  const judgeOwner = await prepareSemanticJudgeOwner(runtime)
  const mainBuild = join(process.env.JIWEI_RAG_APP_OUT ? resolve(process.env.JIWEI_RAG_APP_OUT) : resolve('out'), 'main/index.js'),
    mainBuildHash = hash(await readFile(mainBuild)),
    application = {
      workspaceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      workspaceDirty: !!execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim(),
      mainBuildHash
    },
    app = await launchRagApp(runtime, process.env.JIWEI_IMPORT_PROVIDERS_FROM ?? ''),
    page = await app.firstWindow()
  let corpus: SemanticCorpus | undefined,
    bindings: Record<string, SourceRef> = {},
    projectionIdleWindow: number | undefined,
    serial = 0
  const observations: SemanticObservation[] = [],
    details: Record<string, unknown> = {},
    setup: Record<string, unknown> = {},
    idleWireWindows: ReturnType<typeof Evidence.snapshotProjectionWireWindows> = [],
    modelRun = process.env.JIWEI_SEMANTIC_MODEL_TEST === '1'
  setup.projectionWireIdleWindows = idleWireWindows
  setup.application = application
  setup.judge = {
    selection: 'independent_original_by_source_family',
    transport: 'production-model-request',
    ownerSha256: judgeOwner.sha256,
    model: 'deepseek-flash',
    effort: 'off'
  }
  const atomic = async (path: string, value: unknown) => {
    const temporary = path + `.${runId}.${serial++}.tmp`
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
    await rename(temporary, path)
  }
  const persist = async () => {
    if (corpus)
      await atomic(reportFile, {
        ...semanticReport(corpus, observations),
        runId,
        setup,
        details,
        bindings,
        modelRun,
        evidenceKind: 'actual_pipeline_engineering_and_optional_real_answers',
        humanAcceptance: false
      })
  }
  const owner = async <T>(operation: string, args: unknown[]): Promise<T> => {
    const result = await app.evaluate(
      async (_electron, input) => {
        try {
          const evidence = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return { ok: true as const, value: await evidence[input.operation](...input.args) }
        } catch (error) {
          return {
            ok: false as const,
            reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'SEMANTIC_EXECUTION_FAILED'
          }
        }
      },
      { helper, operation, args }
    )
    if (!result.ok) throw new Error(result.reasonCode)
    return result.value as T
  }
  try {
    if (process.env.JIWEI_SEMANTIC_ANSWER_MODEL && process.env.JIWEI_SEMANTIC_ANSWER_MODEL !== 'deepseek-flash')
      throw new Error('SEMANTIC_ANSWER_MODEL_NOT_APPROVED')
    await page.waitForSelector('nav')
    const personalization = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      return {
        settings: await window.jiwei.memory.settings(),
        initialMemoryCount: (await window.jiwei.memory.list({})).length,
        hasProfile: Object.values(await window.jiwei.memory.profile()).some((value) => !!value?.trim())
      }
    })
    setup.personalization = personalization
    if (
      personalization.settings.autoLearn !== false ||
      personalization.settings.learnSkills !== false ||
      personalization.initialMemoryCount ||
      personalization.hasProfile
    )
      throw new Error('SEMANTIC_EMPTY_PERSONALIZATION_REQUIRED')
    const initialRuntime = await owner<ReturnType<typeof Evidence.inspectSemanticRuntimeState>>('inspectSemanticRuntimeState', [])
    setup.initialRuntime = initialRuntime
    if (
      !existsSync(corpusFile) &&
      !existsSync(bindingsFile) &&
      ['sources', 'notes', 'messages', 'representation_revisions', 'active_index', 'index_publications'].some(
        (table) => initialRuntime.knowledge[table] !== 0
      )
    )
      throw new Error('SEMANTIC_FRESH_RUNTIME_REQUIRED')
    if (!process.env.JIWEI_IMPORT_PROVIDERS_FROM && !process.env.JIWEI_SEMANTIC_ANSWER_MODEL && initialRuntime.knowledge.providers !== 0)
      throw new Error('SEMANTIC_EMPTY_PROVIDERS_REQUIRED')
    if (Object.values(initialRuntime.profile).some((count) => count !== 0)) throw new Error('SEMANTIC_EMPTY_PERSONALIZATION_REQUIRED')
    if (process.env.JIWEI_SEMANTIC_ANSWER_MODEL)
      setup.answerProvider = await page.evaluate(async (model) => {
        const provider = (await window.jiwei.providers.list()).find(
          (provider) => provider.enabled && provider.hasKey && provider.models.includes(model)
        )
        if (!provider) return { status: 'unavailable', reasonCode: 'ANSWER_PROVIDER_UNCONFIGURED' }
        const capabilities = provider.modelCaps?.[model]
        await window.jiwei.providers.save({
          id: provider.id,
          kind: provider.kind,
          name: provider.name,
          baseUrl: provider.baseUrl,
          enabled: true,
          models: [model],
          modelCaps: capabilities ? { [model]: capabilities } : {},
          sendEffort: provider.sendEffort
        })
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId: provider.id, model }, effort: 'off' } })
        return { status: 'configured', providerId: provider.id, model, effort: 'off' }
      }, process.env.JIWEI_SEMANTIC_ANSWER_MODEL)
    if (existsSync(bindingsFile)) bindings = JSON.parse(await readFile(bindingsFile, 'utf8'))
    if (existsSync(corpusFile)) {
      const previous = JSON.parse(await readFile(corpusFile, 'utf8')) as SemanticCorpus,
        { schemaVersion: _schema, corpusHash, ...input } = previous
      corpus = await freezeSemanticCorpus(input)
      if (corpus.corpusHash !== corpusHash) throw new Error('SEMANTIC_CORPUS_CHANGED')
    } else {
      await page.evaluate(async () => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...settings.ai, embedding: { mode: 'cloud', providerId: null, model: null } } })
      })
      const input = await createSemanticAssets(join(output, 'originals'), {
          say: process.env.JIWEI_SEMANTIC_SAY,
          ffmpeg: process.env.JIWEI_HEALTH_FFMPEG
        }),
        vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!
      for (const source of input.sources.filter((source) => source.kind === 'native_note')) {
        if (!source.path) continue
        const document = JSON.parse(await readFile(source.path, 'utf8')),
          update = jsonToYState(document),
          note = await page.evaluate(() => window.jiwei.notes.create({ title: 'Q10 controlled Cornell original' })),
          annotationOriginal = source.dependencies?.find((dependency) => dependency.kind === 'annotations')
        if (!annotationOriginal) throw new Error('ANNOTATION_ORIGINAL_UNFROZEN')
        const authoredAnnotations = JSON.parse(await readFile(annotationOriginal.path, 'utf8')) as Omit<AnnotationInput, 'targetId'>[]
        await page.evaluate(
          async (input) => {
            await window.jiwei.notes.pushUpdate(input.id, Uint8Array.from(input.bytes))
            for (const annotation of input.annotations)
              await window.jiwei.annotations.create({ ...annotation, targetType: 'note', targetId: input.id })
          },
          { id: note.id, bytes: [...update], annotations: authoredAnnotations }
        )
        const state = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)
        source.path = join(output, 'originals', source.key + '.yjs')
        await writeFile(source.path, Uint8Array.from(state), { flag: 'wx' })
        source.originalHash = hash(Uint8Array.from(state))
        source.format = 'native'
        // Freeze the actual input-owner rows before enabling the producer.
        // Yjs bytes alone do not bind independently stored annotations.
        const annotations = JSON.stringify(await page.evaluate((id) => window.jiwei.annotations.list('note', id), note.id))
        annotationOriginal.path = join(output, 'originals', source.key + '.annotations.applied.json')
        annotationOriginal.originalHash = hash(annotations)
        await writeFile(annotationOriginal.path, annotations, { flag: 'wx' })
        bindings[source.key] = { vaultId: vault.id, entityType: 'note', entityId: note.id }
      }
      corpus = await freezeSemanticCorpus(input)
      await writeFile(corpusFile, JSON.stringify(corpus, null, 2) + '\n', { flag: 'wx' })
      await atomic(bindingsFile, bindings)
    }
    setup.analysis = {
      version: SEMANTIC_ANALYSIS_VERSION,
      originalOccurrences: {
        version: 'original-occurrences-v1',
        scopes: ['native-yjs-and-annotations', 'xlsx-cell-occurrences'],
        wholeSourceCoverage: 'unproved'
      },
      policies: [...new Set(corpus.cases.flatMap((item) => item.gold.facts.map((fact) => fact.textMatching ?? 'literal-v1')))].sort()
    }
    const location = await app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('fs'),
        path = process.getBuiltinModule('path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
      return {
        dbPath: path.join(config.dataDir, 'jiwei.db'),
        vaultId: config.vaults.find((vault: { path: string }) => vault.path === config.dataDir).id as string
      }
    })
    // Native notes may start ordinary ingest as soon as the installed model is
    // selected. Observe those actual requests before enabling that selection.
    const setupWireWindow = await owner<number>('observeProjectionWire', [location.dbPath, '', null])
    await persist()
    if (modelRun) {
      setup.resources = await owner('prepareSemanticEmbeddingResources', [])
      const componentSource = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE
      if (componentSource) {
        try {
          await owner('installDocumentEvidenceComponents', [resolve(componentSource)])
          setup.documentComponent = 'verified_installed'
        } catch (error) {
          setup.documentComponent = { status: 'unavailable', reasonCode: safeReason(error) }
        }
      } else setup.documentComponent = { status: 'unavailable', reasonCode: 'DOCUMENT_COMPONENT_SOURCE_UNCONFIGURED' }
      const speechComponent = process.env.JIWEI_SEMANTIC_SPEECH_COMPONENT
      if (speechComponent) {
        try {
          await owner('prepareInstalledSpeechEvidence', [resolve(speechComponent), runtime])
          setup.speechComponent = { status: 'verified_installed', proof: await owner('assertSemanticSpeechResources', []) }
        } catch (error) {
          setup.speechComponent = { status: 'unavailable', reasonCode: safeReason(error) }
        }
      } else setup.speechComponent = { status: 'unavailable', reasonCode: 'SPEECH_COMPONENT_SOURCE_UNCONFIGURED' }
      await page.evaluate(
        async (resources) => {
          const settings = await window.jiwei.settings.get()
          await window.jiwei.settings.set({
            ai: {
              ...settings.ai,
              localCompute: 'cpu',
              embedding: { mode: 'local', providerId: null, model: null },
              recognition: {
                mode: resources.ocr ? 'local' : 'off',
                providerId: null,
                model: null,
                auto: resources.ocr,
                figures: resources.ocr,
                localModel: 'fast'
              },
              ...(resources.speech ? { transcription: { mode: 'local' as const, providerId: null, model: null } } : {})
            }
          })
          await window.jiwei.embedding.installLocal()
        },
        { ocr: process.env.JIWEI_OCR === '1', speech: !!speechComponent }
      )
    } else {
      await page.evaluate(async () => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...settings.ai, embedding: { mode: 'cloud', providerId: null, model: null } } })
      })
    }
    const selected = process.env.JIWEI_SEMANTIC_CASES ? new Set(process.env.JIWEI_SEMANTIC_CASES.split(',')) : null,
      selectedSources = corpus.sources.filter(
        (source) => !selected || corpus!.cases.some((item) => item.sourceKey === source.key && selected.has(item.id))
      )
    const beforeSources = await owner<ReturnType<typeof Evidence.sealProjectionWireWindows>>('sealProjectionWireWindows', [
      [setupWireWindow]
    ])
    setup.projectionWireBeforeSources = beforeSources.windows
    projectionIdleWindow = beforeSources.idleWindowId
    for (const source of selectedSources) {
      const group = corpus.cases.filter((item) => item.sourceKey === source.key && (!selected || selected.has(item.id))),
        sourceWireWindows: number[] = []
      const block = (
        reasonCode: string,
        dimensions: readonly (typeof semanticDimensions)[number][] = semanticDimensions,
        status: SemanticStatus = 'blocked'
      ) =>
        group.forEach((item) =>
          dimensions.forEach((dimension) => {
            if (!observations.some((row) => row.caseId === item.id && row.dimension === dimension))
              observations.push({
                caseId: item.id,
                dimension,
                status,
                originalHash: source.originalHash!,
                reasonCode,
                basis: 'real_pipeline',
                witnesses: []
              })
          })
        )
      try {
        sourceWireWindows.push(await owner<number>('observeProjectionWire', [location.dbPath, '', null]))
        if (!source.path || !source.originalHash) continue
        if (hash(await readFile(mainBuild)) !== mainBuildHash) throw new Error('SEMANTIC_APPLICATION_BUILD_CHANGED')
        if (source.kind === 'native_note' && !source.dependencies?.some((dep) => dep.kind === 'annotations')) {
          block('ANNOTATION_ORIGINAL_UNFROZEN')
          await persist()
          continue
        }
        if (hash(await readFile(source.path)) !== source.originalHash) throw new Error('SEMANTIC_ORIGINAL_HASH_MISMATCH')
        let ref = bindings[source.key]
        if (!ref) {
          const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), source.path)
          if (!imported.imported[0]) {
            block('FORMAT_IMPORT_UNAVAILABLE')
            await persist()
            continue
          }
          ref = { vaultId: location.vaultId, entityType: 'source', entityId: imported.imported[0].id }
          bindings[source.key] = ref
          await atomic(bindingsFile, bindings)
        }
        const readDependencies = async () => {
          const actual: Record<string, string> = {}
          for (const dependency of source.dependencies ?? []) {
            if (hash(await readFile(dependency.path)) !== dependency.originalHash) throw new Error('SEMANTIC_DEPENDENCY_CHANGED')
            if (dependency.kind !== 'annotations' || !['source', 'note'].includes(ref.entityType))
              throw new Error('SEMANTIC_DEPENDENCY_NOT_VERIFIED')
            actual[dependency.key] = JSON.stringify(
              await page.evaluate((ref) => window.jiwei.annotations.list(ref.entityType as 'source' | 'note', ref.entityId), ref)
            )
          }
          return verifySemanticDependencies(corpus!, source.key, actual)
        }
        await readDependencies()
        let attempts: { id: string; kind: string; status: string; error: string | null; createdAt: number; updatedAt: number }[] = []
        let pipeline: { state: string; elapsedMs: number; currentActiveRevision: string | null } | null = null
        if (modelRun) {
          const startedAt = Date.now(),
            deadline = startedAt + 180_000
          for (;;) {
            const jobs = await page.evaluate(() => window.jiwei.jobs.list())
            attempts = jobs
              .filter((job) => job.key?.endsWith(ref.entityId))
              .map((job) => ({
                id: job.id,
                kind: job.kind,
                status: job.status,
                error: job.error ?? null,
                createdAt: job.createdAt,
                updatedAt: job.updatedAt
              }))
            const current = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref, pageSize: 100 }), ref)
            if (!current.ok) throw new Error(current.error.code)
            const active = current.data.activeRevisionId,
              hasCurrent = !!active && current.data.revisions.items.some((revision) => revision.revisionId === active && revision.current),
              state = semanticSourceExecutionState(attempts, hasCurrent)
            pipeline = { state, elapsedMs: Date.now() - startedAt, currentActiveRevision: hasCurrent ? active : null }
            if (state !== 'waiting') break
            if (Date.now() >= deadline) {
              details[source.key] = { attempts, pipeline }
              throw new Error('SEMANTIC_SOURCE_JOBS_TIMEOUT')
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
          }
        }
        details[source.key] = { attempts, pipeline }
        const workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref, pageSize: 100 }), ref)
        if (!workspace.ok || !workspace.data.activeRevisionId) {
          block(modelRun ? 'NO_ACTIVE_SEMANTIC_REVISION' : 'MODEL_RUN_NOT_AUTHORIZED')
          await persist()
          continue
        }
        const revisionId = workspace.data.activeRevisionId,
          read = await snapshot(page, ref, revisionId),
          physical = await owner<ReturnType<typeof Evidence.inspectSemanticPhysical>>('inspectSemanticPhysical', [location.dbPath, ref]),
          captured = await owner<ReturnType<typeof Evidence.inspectProjectionEvidence>>('inspectProjectionEvidence', [location.dbPath, '']),
          dependencyHashes = await readDependencies(),
          observed: SemanticSnapshot = { ...read, physical, wire: captured.wire, dependencyHashes }
        details[source.key] = {
          attempts,
          pipeline,
          capabilities: observed.sourceIR.capabilities,
          inventory: observed.sourceIR.contentInventory,
          revisionId,
          physical,
          originalHash: observed.sourceIR.snapshotHash,
          dependencyHashes,
          inputWitnesses: captured.wire
        }
        if (source.format === 'pdf')
          (details[source.key] as Record<string, unknown>).nativePageFrames = await owner('inspectDocumentInputFrames', [
            location.dbPath,
            ref,
            revisionId
          ])
        for (const item of group) {
          const originalCheck = await analyseSemanticOriginalSnapshot(corpus, item.id, observed)
          observations.push(...originalCheck.observations)
          ;(details[source.key] as Record<string, unknown>).originalOccurrences = originalCheck.originalVerification
          // The encoding witness denies remote sends. A separately authorized
          // normal RAG answer uses the application's provider path after that
          // witness is closed; local-only cases are still rejected before send.
          const answerConfigured = !!process.env.JIWEI_SEMANTIC_ANSWER_MODEL
          if (answerConfigured) await owner('stopProjectionWire', [])
          try {
            await readDependencies()
            await answerCase(
              app,
              page,
              corpus,
              item,
              ref,
              revisionId,
              observations,
              details,
              persist,
              { directory: runtime, helper: judgeOwner.path },
              dependencyHashes
            )
          } finally {
            if (answerConfigured) sourceWireWindows.push(await owner<number>('observeProjectionWire', [location.dbPath, '', null]))
          }
          if (modelRun) await reparseCase(app, page, owner, corpus, item, ref, observed, observations, details)
          else block('MODEL_RUN_NOT_AUTHORIZED', ['reparse'])
          await readDependencies()
        }
      } catch (error) {
        const reasonCode = safeReason(error),
          drift = ['SEMANTIC_ORIGINAL_HASH_MISMATCH', 'SEMANTIC_DEPENDENCY_CHANGED'].includes(reasonCode)
        if (reasonCode === 'SEMANTIC_APPLICATION_BUILD_CHANGED') {
          for (const observation of observations) {
            observation.status = 'invalidated'
            observation.reasonCode = reasonCode
          }
          setup.applicationInvalidated = true
          throw error
        }
        if (drift)
          for (const observation of observations)
            if (group.some((item) => item.id === observation.caseId)) {
              observation.status = 'invalidated'
              observation.reasonCode = reasonCode
            }
        details[source.key] = { ...(details[source.key] as object), error: reasonCode }
        if (error instanceof UnsettledAnswerError) {
          details[source.key] = {
            ...(details[source.key] as object),
            pending: { conversationId: error.conversationId, messageId: error.messageId }
          }
          throw error
        }
        block(
          reasonCode,
          semanticDimensions,
          drift
            ? 'invalidated'
            : ['SEMANTIC_SOURCE_JOBS_TIMEOUT', 'SEMANTIC_DEPENDENCY_NOT_VERIFIED'].includes(reasonCode)
              ? 'blocked'
              : 'failed'
        )
      } finally {
        // This seals a global observation interval, never source ownership.
        // Every continue/failure retains its own captured dispatches. Pending
        // responses remain explicitly unknown at this snapshot and cannot
        // mutate the next window through the observer's old async closure.
        if (sourceWireWindows.length || projectionIdleWindow !== undefined) {
          const idleBeforeSource: number | undefined = projectionIdleWindow,
            sealed: ReturnType<typeof Evidence.sealProjectionWireWindows> = await owner('sealProjectionWireWindows', [
              [...sourceWireWindows, ...(idleBeforeSource === undefined ? [] : [idleBeforeSource])]
            ])
          idleWireWindows.push(...sealed.windows.filter((window) => window.window.id === idleBeforeSource))
          details[source.key] = {
            ...(details[source.key] as object),
            projectionWireWindows: sealed.windows.filter((window) => window.window.id !== idleBeforeSource)
          }
          projectionIdleWindow = sealed.idleWindowId
        }
        await persist()
      }
    }
    await persist()
    setup.finalMemoryCount = await page.evaluate(async () => (await window.jiwei.memory.list({})).length)
    if (setup.finalMemoryCount !== 0) throw new Error('SEMANTIC_PERSONALIZATION_CHANGED')
    const finalRuntime = await owner<ReturnType<typeof Evidence.inspectSemanticRuntimeState>>('inspectSemanticRuntimeState', []),
      finalLearning = await page.evaluate(() => window.jiwei.memory.settings())
    setup.finalRuntime = finalRuntime
    setup.finalLearning = finalLearning
    if (
      Object.values(finalRuntime.profile).some((count) => count !== 0) ||
      finalLearning.autoLearn !== false ||
      finalLearning.learnSkills !== false
    )
      throw new Error('SEMANTIC_PERSONALIZATION_CHANGED')
    if (
      !process.env.JIWEI_IMPORT_PROVIDERS_FROM &&
      !process.env.JIWEI_SEMANTIC_ANSWER_MODEL &&
      (finalRuntime.knowledge.providers !== 0 || finalRuntime.knowledge.messages !== 0)
    )
      throw new Error('SEMANTIC_UNEXPECTED_PROVIDER_OR_MESSAGE')
    const report = semanticReport(corpus, observations)
    expect(report.counts.expected).toBe(corpus.cases.length * 6)
    expect(report.counts.failed, `Actual format gaps retained in ${reportFile}`).toBe(0)
    if (corpus.cases.some((item) => item.gold.state === 'draft')) expect(report.qualityAccepted).toBe(false)
  } finally {
    const cleanupWindow = await owner<ReturnType<typeof Evidence.sealProjectionWireWindows>>('sealProjectionWireWindows', [
      projectionIdleWindow === undefined ? [] : [projectionIdleWindow]
    ])
    setup.projectionWireAtCleanup = cleanupWindow.windows
    projectionIdleWindow = cleanupWindow.idleWindowId
    if (!setup.finalRuntime) {
      try {
        setup.finalRuntime = await owner('inspectSemanticRuntimeState', [])
        setup.finalLearning = await page.evaluate(() => window.jiwei.memory.settings())
      } catch (error) {
        setup.finalRuntimeInspectionError = safeReason(error)
      }
    }
    await persist()
    await closeSemanticJudgeOwner(app, judgeOwner.path).catch((error) => {
      setup.judgeCleanupFailure = safeReason(error)
    })
    setup.projectionWireBeforeAppClose = await owner('snapshotProjectionWireWindows', [[projectionIdleWindow]])
    setup.projectionWireAfterFinalSnapshot =
      'Unknown after this cutoff; the idle remote-deny observer remains installed until the process exits. No complete terminal or source-owner claim.'
    await persist()
    await app.close()
  }
})

async function answerCase(
  app: ElectronApplication,
  page: Page,
  corpus: SemanticCorpus,
  item: SemanticCase,
  ref: SourceRef,
  revisionId: string,
  observations: SemanticObservation[],
  details: Record<string, unknown>,
  persist: () => Promise<void>,
  judgeOwner: { directory: string; helper: string },
  dependencyHashes?: SemanticObservation['dependencyHashes']
) {
  const source = corpus.sources.find((source) => source.key === item.sourceKey)!,
    model = process.env.JIWEI_SEMANTIC_ANSWER_MODEL,
    provider = model
      ? (await page.evaluate(() => window.jiwei.providers.list())).find(
          (provider) => provider.enabled && provider.hasKey && provider.models.includes(model)
        )
      : null
  const base = {
    caseId: item.id,
    dimension: 'semantics' as const,
    originalHash: source.originalHash!,
    dependencyHashes,
    witnesses: [] as string[]
  }
  if (!model || !provider) {
    observations.push({ ...base, status: 'blocked', reasonCode: 'ANSWER_PROVIDER_UNCONFIGURED', basis: 'real_pipeline' })
    return
  }
  if (!mayAnswerSemanticCase(corpus, item.id, 'cloud')) {
    observations.push({ ...base, status: 'blocked', reasonCode: 'SEMANTIC_CLOUD_NOT_AUTHORIZED', basis: 'real_pipeline' })
    return
  }
  const answer = (
      await askInApp(page, {
        providerId: provider.id,
        model,
        text: item.gold.question,
        scope: {
          type: 'items',
          sources: ref.entityType === 'source' ? [ref.entityId] : [],
          notes: ref.entityType === 'note' ? [ref.entityId] : []
        },
        incognito: false,
        effort: 'off'
      })
    ).message,
    response = answer.content || answer.uiText || ''
  const saved = {
    resultKind: 'normal_rag',
    model,
    answer: {
      id: answer.id,
      conversationId: answer.conversationId,
      content: response,
      status: answer.status,
      error: answer.error,
      citations: answer.citations,
      steps: answer.steps,
      usage: answer.usage,
      model: answer.model,
      effort: answer.effort
    },
    revisionId
  }
  details[item.id + ':answer'] = saved
  // The real answer is durable evidence even if original preparation, judge
  // transport or grading subsequently fails. Never regenerate to fill that gap.
  await persist()
  if (answer.status !== 'done') {
    observations.push({
      ...base,
      status: 'failed',
      reasonCode: 'ACTUAL_ANSWER_FAILED',
      basis: 'real_model',
      witnesses: [`answer:${answer.id}`]
    })
    return
  }
  const prepared = await createSemanticJudgeInput(corpus, item.id, saved.answer, { ref, revisionId })
  if (prepared.status !== 'ready') {
    details[item.id + ':answer'] = { ...saved, evaluation: { status: 'blocked', reasonCode: prepared.reasonCode }, score: null }
    if (prepared.reasonCode === 'ORIGINAL_HASH_CHANGED') throw new Error('SEMANTIC_ORIGINAL_HASH_MISMATCH')
    observations.push({
      ...base,
      status: 'blocked',
      reasonCode: prepared.reasonCode,
      basis: 'real_pipeline',
      witnesses: [`answer:${answer.id}`]
    })
    return
  }
  const input = await freezeSemanticJudgeRequest(judgeOwner.directory, provider.id, prepared),
    evaluation = {
      protocol: prepared.package.protocol,
      inputHash: prepared.packageHash,
      inputPath: input.inputPath,
      transport: 'production-model-request'
    }
  details[item.id + ':answer'] = { ...saved, evaluation }
  await persist()
  const attempt = await runSemanticJudgeAttempt(app, judgeOwner.helper, input, async (job) => {
    details[item.id + ':answer'] = { ...saved, evaluation, ownerJob: job }
    await persist()
  })
  if (attempt.status === 'blocked') {
    details[item.id + ':answer'] = {
      ...saved,
      evaluation: { ...evaluation, status: 'blocked', reasonCode: attempt.reasonCode },
      score: null
    }
    observations.push({
      ...base,
      status: 'blocked',
      reasonCode: attempt.reasonCode,
      basis: 'real_pipeline',
      witnesses: [`answer:${answer.id}`, `judge-input:${prepared.packageHash}`]
    })
    await persist()
    return
  }
  const job = attempt.job
  const judgement = {
      id: job.id,
      content: job.result?.text ?? '',
      status: job.status === 'done' ? ('done' as const) : ('error' as const),
      error: job.error,
      usage: job.result?.usage
    },
    score =
      prepared.package.protocol === 'q3-independent-office-judge-v3'
        ? parseSemanticOfficeJudgementV3(judgement.content)
        : parseJudgement(judgement.content)
  const originalStillMatches = !!source.path && hash(await readFile(source.path)) === source.originalHash
  details[item.id + ':answer'] = { ...saved, evaluation, ownerJob: job, judgement, score }
  if (!originalStillMatches) throw new Error('SEMANTIC_ORIGINAL_HASH_MISMATCH')
  observations.push({
    ...base,
    ...semanticAnswerStatus(answer.status, judgement.status, score),
    basis: 'real_model',
    model: { kind: 'cloud', id: model, responseHash: hash(response) },
    witnesses: [`answer:${answer.id}`, `judge:${judgement.id}`]
  })
}

async function reparseCase(
  app: ElectronApplication,
  page: Page,
  owner: <T>(operation: string, args: unknown[]) => Promise<T>,
  corpus: SemanticCorpus,
  item: SemanticCase,
  ref: SourceRef,
  snapshot: SemanticSnapshot,
  observations: SemanticObservation[],
  details: Record<string, unknown>
) {
  const source = corpus.sources.find((source) => source.key === item.sourceKey)!,
    text = snapshot.texts.find(
      (value) =>
        value.span.textRange &&
        semanticFactIncludes(value.text, item.gold.facts[0].quote, item.gold.facts[0]) &&
        value.span.location.validationStatus === 'verified' &&
        ['exact', 'unit'].includes(value.span.location.precision)
    )
  const base = {
    caseId: item.id,
    dimension: 'reparse' as const,
    originalHash: source.originalHash!,
    dependencyHashes: snapshot.dependencyHashes,
    basis: 'real_pipeline' as const
  }
  if (!text || !['source', 'note'].includes(ref.entityType)) {
    observations.push({ ...base, status: 'blocked', reasonCode: 'REPARSE_ANCHOR_OR_ENTRY_UNAVAILABLE', witnesses: [] })
    return
  }
  const loaded = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), { ref, baseRevisionId: snapshot.revisionId })
  if (!loaded.ok) throw new Error(loaded.error.code)
  const previous = loaded.data,
    operationId = uuidv7(),
    saved = await page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
      ref,
      baseRevisionId: snapshot.revisionId,
      expectedEditSequence: previous?.editSequence ?? 0,
      ...(previous ? { draftId: previous.draftId } : {}),
      patches: [
        ...(previous?.patches ?? []),
        {
          type: 'aux_edit' as const,
          operationId,
          baseRevisionId: snapshot.revisionId,
          anchor: text.span,
          unitRef: text.span,
          beforeHash: text.span.textRange!.rangeHash,
          field: 'label' as const,
          value: 'Q11 reviewed original constraint ' + item.id,
          origin: 'human' as const,
          reason: 'Q11_AUTHORED_REPARSE_CONTRACT'
        }
      ]
    })
  if (!saved.ok) {
    details[item.id + ':reparse'] = { stage: 'save', error: saved.error }
    observations.push({ ...base, status: 'failed', reasonCode: saved.error.code, witnesses: [] })
    return
  }
  const directory = await app.evaluate(({ app }) => app.getPath('userData')),
    jobId = await owner<string>('queueCandidate', [directory, ref.entityId, ref.entityType])
  await expect
    .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === jobId)?.status, { timeout: 180_000 })
    .toBe('done')
  const candidate = await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory, jobId]),
    target = candidate.candidateLineage.find((row) => (row as { root_id: string }).root_id === ref.entityId) as
      { revision_id: string } | undefined
  if (!target) throw new Error('REPARSE_CANDIDATE_UNAVAILABLE')
  const adopted = await page.evaluate((input) => window.jiwei.knowledgeHealth.prepareOverrideRebase(input), {
    ref,
    candidateRevisionId: target.revision_id,
    sourceDraft: { draftId: saved.data.draftId, expectedEditSequence: saved.data.editSequence }
  })
  if (!adopted.ok) throw new Error(adopted.error.code)
  const view = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
    ref,
    baseRevisionId: target.revision_id,
    draftId: adopted.data.draftId
  })
  const valid =
    view.ok &&
    !!view.data &&
    view.data.validity === 'valid' &&
    view.data.patches.some(
      (patch) =>
        patch.operationId === operationId && patch.type === 'aux_edit' && patch.value === 'Q11 reviewed original constraint ' + item.id
    )
  details[item.id + ':reparse'] = { jobId, targetRevisionId: target.revision_id, adopted: adopted.data, result: view }
  observations.push({
    ...base,
    status: valid ? 'passed' : 'failed',
    reasonCode: valid ? 'SAME_ORIGINAL_CONSTRAINT_INHERITED' : 'SAME_ORIGINAL_CONSTRAINT_NOT_INHERITED',
    witnesses: [`job:${jobId}`, `rebase:${adopted.data.rebase?.rebaseId}`]
  })
  const discarded = await page.evaluate((input) => window.jiwei.knowledgeHealth.discardDraft(input), {
    draftId: adopted.data.draftId,
    expectedEditSequence: adopted.data.editSequence
  })
  if (!discarded.ok) throw new Error(discarded.error.code)
}
