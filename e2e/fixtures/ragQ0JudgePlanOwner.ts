import type Database from 'better-sqlite3'
import { app, BrowserWindow } from 'electron'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, dataDir, getSqlite } from '../../src/main/db'
import { currentRepresentationVault } from '../../src/main/services/ai/requestReader'
import { createModelRequest } from '../../src/main/services/ai/request'
import { getProviderRow } from '../../src/main/services/ai/providers'
import { assertPreparedContextPlan, type ContextPlanRecord } from '../../src/main/services/ai/contextPlan'
import { endpointIdentity } from '../../src/main/services/knowledgeHealth/access'
import { chatStorage, type MessageRow } from '../../src/main/services/ai/chatStorage'
import { freeze } from '../../src/main/services/ai/representationEncoding'
import { currentRun } from '../../src/main/services/agent/context'
import { checkBudget } from '../../src/main/services/agent/usage'
import { assertQ0FrozenIndex, hashQ0, type Q0IndexState, type Q0Question } from './ragQ0'
import { q0JudgePrompt, Q0_JUDGE_MODEL, Q0_JUDGE_PROTOCOL } from './ragQ0Judge'
import {
  prepareQ0JudgeInputSnapshot,
  assertQ0JudgeInputSnapshotBindings,
  Q0_JUDGE_RUNTIME_PROTOCOL,
  type Q0JudgeInputSnapshot
} from './ragQ0JudgeRuntime'
import {
  Q0_JUDGE_PLAN_PROTOCOL,
  readQ0JudgeCollection,
  readQ0JudgeFile,
  type Q0JudgeCollection,
  type Q0JudgeFileRef,
  type Q0JudgePlanMetadata
} from './ragQ0JudgePlan'

type Case = {
  caseId: string
  conversationId: string
  messageId: string
  inputHash: string
  systemHash: string
  userHash: string
  plan: ContextPlanRecord
}
export interface Q0JudgeMainRunSnapshot {
  connection: Database.Database
  vaultId: string
  planRef: Q0JudgeFileRef
  dataset: Q0JudgeCollection['manifest']['dataset'] & { caseIds: readonly string[] }
  ownerHash: string
  rubricHash: string
  providerId: string
  endpointIdentity: string
  model: 'deepseek-flash'
  effort: 'high'
  cases: readonly Case[]
  sources: readonly Q0JudgeInputSnapshot['sources'][number][]
  signal: AbortSignal
  expiresAt: number
}
interface OwnedCase {
  input: Q0JudgeInputSnapshot
  grantCase: Case
  previousHash: string | null
}
interface OwnedRun {
  directory: string
  collection: Q0JudgeFileRef
  ownerFile: Q0JudgeFileRef
  collectionData: Q0JudgeCollection
  files: readonly BoundFile[]
  dependencyHash: string
  planRealPath?: string
  metadata: Q0JudgePlanMetadata
  snapshot: Q0JudgeMainRunSnapshot
  cases: Map<string, OwnedCase>
  close(): void
}
interface BoundFile {
  ref: Q0JudgeFileRef
  realPath: string
  immutable: boolean
}
const owners = new WeakMap<object, OwnedRun>(),
  sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex'),
  changed = () => new Error('Q0_JUDGE_MAIN_RUN_CHANGED')
function isolate(directory: string) {
  const real = realpathSync(directory),
    expectedData = realpathSync(join(real, 'data')),
    config = JSON.parse(readFileSync(join(real, 'jiwei-config.json'), 'utf8')) as { dataDir?: unknown },
    actualData = typeof config.dataDir === 'string' ? realpathSync(config.dataDir) : null,
    data = relative(real, realpathSync(dataDir()))
  if (
    real !== realpathSync(app.getPath('userData')) ||
    !real.startsWith(realpathSync(tmpdir()) + sep) ||
    !data ||
    data.startsWith('..') ||
    isAbsolute(data) ||
    actualData !== expectedData ||
    realpathSync(dataDir()) !== expectedData ||
    realpathSync(getSqlite().name) !== realpathSync(join(expectedData, 'jiwei.db'))
  )
    throw changed()
  return real
}
function indexState(connection: Database.Database): Q0IndexState {
  const selected = connection
    .prepare(
      `SELECT m.id manifestId,m.member_hash memberHash,m.embedding_profile_id profileId,m.compatibility_epoch compatibilityEpoch
    FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id WHERE a.key='retrieval'`
    )
    .get() as Omit<Q0IndexState, 'roots'> | undefined
  if (!selected) throw changed()
  const roots = connection
    .prepare(
      `SELECT r.root_type type,r.root_id id,r.id revisionId FROM index_manifest_entries e
    JOIN representation_revisions r ON r.id=e.revision_id WHERE e.manifest_id=? ORDER BY r.root_type,r.root_id`
    )
    .all(selected.manifestId) as Q0IndexState['roots']
  return { ...selected, roots }
}
function bindFiles(collectionRef: Q0JudgeFileRef, ownerFile: Q0JudgeFileRef, collection: Q0JudgeCollection, directory: string): BoundFile[] {
  const refs: [Q0JudgeFileRef, boolean][] = [
    [collectionRef, true],
    [collection.manifest.answers, true],
    [collection.manifest.dataset, false],
    [collection.manifest.library, false],
    [collection.manifest.indexSnapshot, false],
    [ownerFile, false],
    [{ path: join(directory, 'jiwei-config.json'), sha256: sha(readFileSync(join(directory, 'jiwei-config.json'))) }, false],
    ...collection.frozen.payload.sources.flatMap((source): [Q0JudgeFileRef, boolean][] => [
      [{ path: source.path, sha256: source.sha256 }, false],
      [{ path: source.referencePath, sha256: source.referenceSha256 }, false]
    ])
  ]
  return freeze(refs.map(([ref, immutable]) => ({ ref: { path: ref.path, sha256: ref.sha256 }, realPath: realpathSync(ref.path), immutable })))
}
function assertFiles(files: readonly BoundFile[]) {
  for (const file of files) {
    if (realpathSync(file.ref.path) !== file.realPath) throw changed()
    readQ0JudgeFile(file.ref, file.immutable)
  }
}
/** Reusing a prepared plan requires all of its mutable planner/provider inputs
 * to match. Secrets are hashed in Main and never copied to metadata or logs. */
function dependencyHash(connection: Database.Database, providerId: string) {
  return hashQ0({
    provider: getProviderRow(providerId),
    budget: connection.prepare("SELECT value FROM settings WHERE key='budget'").get() ?? null,
    perRun: currentRun()?.perRun ?? null
  })
}
function databaseStamp(connection: Database.Database) {
  return hashQ0({
    changes: connection.prepare('SELECT total_changes() value').get(),
    schema: connection.pragma('schema_version', { simple: true }),
    tempSchema: connection.pragma('temp.schema_version', { simple: true }),
    data: connection.pragma('data_version', { simple: true })
  })
}
function planHash(record: ContextPlanRecord) {
  assertPreparedContextPlan(record)
  return hashQ0({
    model: record.model,
    contextSource: record.contextSource,
    inputHash: record.inputHash,
    reasoning: record.reasoning,
    budget: record.budget,
    capabilitySource: record.plan.capabilitySource,
    contextCapacity: record.plan.contextCapacity,
    budgetState: record.plan.budgetState,
    tokenLedger: record.plan.tokenLedger,
    pendingProviderInputCount: record.pendingProviderInputCount
  })
}
function preview(providerId: string, input: Q0JudgeInputSnapshot, signal: AbortSignal, guard: () => void) {
  return createModelRequest({
    providerId,
    model: Q0_JUDGE_MODEL,
    effort: 'high',
    system: input.request.system,
    prompt: input.request.user,
    signal,
    guard,
    purpose: 'rag-q0-judge',
    sensitive: true
  }).preview()
}
function messageHash(message: MessageRow) {
  return hashQ0({
    id: message.id,
    conversationId: message.conversationId,
    role: message.role,
    status: message.status,
    content: message.content,
    uiText: message.uiText,
    citations: message.citations,
    context: message.context,
    providerId: message.providerId,
    model: message.model
  })
}
/** All five preceding messages are still genuine stored owners in the same
 * conversation. Captured JSON can identify them, never replace their content. */
function preceding(
  connection: Database.Database,
  question: Q0Question,
  row: Q0JudgeCollection['rows'][number],
  providerId: string
): string | null {
  if (!question.prev) {
    if (row.previousResponse || row.pendingPreviousAnswer) throw changed()
    return null
  }
  const captured = row.previousResponse,
    id = captured?.message.id,
    stored = id ? chatStorage(connection).message(id) : undefined,
    before = connection
      .prepare(
        `SELECT id FROM messages WHERE conversation_id=? AND role='assistant'
      AND rowid<(SELECT rowid FROM messages WHERE id=?) ORDER BY rowid DESC LIMIT 1`
      )
      .get(row.response!.conversationId, row.response!.message.id) as { id: string } | undefined,
    user = id
      ? (connection
          .prepare(
            `SELECT content FROM messages WHERE conversation_id=? AND role='user'
      AND rowid<(SELECT rowid FROM messages WHERE id=?) ORDER BY rowid DESC LIMIT 1`
          )
          .get(captured!.conversationId, id) as { content: string } | undefined)
      : undefined
  if (
    !stored ||
    !captured ||
    before?.id !== id ||
    stored.conversationId !== row.response!.conversationId ||
    stored.role !== 'assistant' ||
    stored.status !== 'done' ||
    stored.providerId !== providerId ||
    stored.model !== Q0_JUDGE_MODEL ||
    user?.content !== question.prev ||
    (stored.content || stored.uiText || '') !== (captured.message.content || captured.message.uiText || '')
  )
    throw changed()
  return messageHash(stored)
}
function inspectCase(
  connection: Database.Database,
  collection: Q0JudgeCollection,
  question: Q0Question,
  providerId: string
): { input: Q0JudgeInputSnapshot; previousHash: string | null } {
  const row = collection.rows.find((row) => row.id === question.id)!,
    input = prepareQ0JudgeInputSnapshot(
      connection,
      {
        protocol: Q0_JUDGE_RUNTIME_PROTOCOL,
        dataset: collection.manifest.dataset,
        sources: collection.runtimeSources,
        answer: { conversationId: row.response!.conversationId, messageId: row.response!.message.id }
      },
      question.id
    ),
    captured = row.response!.message,
    stored = chatStorage(connection).message(captured.id),
    capturedRequest = q0JudgePrompt(
      question,
      { content: captured.content || captured.uiText || '', citations: captured.citations, readiness: captured.readiness ?? [] },
      input.request.data.references,
      collection.bindings
    )
  if (
    !stored ||
    stored.providerId !== providerId ||
    stored.model !== Q0_JUDGE_MODEL ||
    capturedRequest.inputHash !== input.request.inputHash
  )
    throw changed()
  return { input, previousHash: preceding(connection, question, row, providerId) }
}

/** The only owner constructor. It reads the live registered Main database,
 * reconstructs every input, and obtains actual production previews before
 * creating immutable metadata. No model generation or cloud grant occurs. */
export async function prepareQ0JudgeRunOwner(input: {
  directory: string
  collection: Q0JudgeFileRef
  ownerFile: Q0JudgeFileRef
  providerId: string
  planPath: string
  signal: AbortSignal
  expiresAt: number
}) {
  await openDatabase()
  input.signal.throwIfAborted()
  const controller = new AbortController(),
    signal = controller.signal
  const directory = isolate(input.directory),
    { connection, vaultId } = currentRepresentationVault(),
    collection = freeze(readQ0JudgeCollection(input.collection)),
    provider = getProviderRow(input.providerId)
  input.signal.throwIfAborted()
  if (
    getSqlite() !== connection ||
    realpathSync(collection.manifest.userData) !== directory ||
    !provider.enabled ||
    provider.kind !== 'deepseek' ||
    !provider.sendEffort ||
    !(JSON.parse(provider.models) as string[]).includes(Q0_JUDGE_MODEL) ||
    !Number.isSafeInteger(input.expiresAt) ||
    input.expiresAt <= Date.now() ||
    input.expiresAt > Date.now() + 2 * 60 * 60_000 ||
    !isAbsolute(input.planPath) ||
    realpathSync(dirname(input.planPath)) !== directory
  )
    throw changed()
  readQ0JudgeFile(input.ownerFile)
  const files = bindFiles(input.collection, input.ownerFile, collection, directory),
    dependencies = dependencyHash(connection, input.providerId)
  assertFiles(files)
  assertQ0FrozenIndex(indexState(connection), collection.bindings, collection.manifest.indexFingerprint)
  const prepared = collection.frozen.payload.questions.map((question) => ({
      question,
      ...inspectCase(connection, collection, question, input.providerId)
    })),
    guard = () => {
      signal.throwIfAborted()
      isolate(directory)
      if (getSqlite() !== connection || currentRepresentationVault().vaultId !== vaultId) throw changed()
    },
    cases = new Map<string, OwnedCase>(),
    caseMetadata: Q0JudgePlanMetadata['cases'] = []
  for (const item of prepared) {
    const request = item.input.request,
      plan = freeze(preview(input.providerId, item.input, signal, guard)),
      grantCase = {
        caseId: item.question.id,
        conversationId: item.input.runtimeBinding.answer!.conversationId,
        messageId: item.input.runtimeBinding.answer!.messageId,
        inputHash: request.inputHash,
        systemHash: sha(request.system),
        userHash: sha(request.user),
        plan
      }
    cases.set(item.question.id, { input: item.input, grantCase, previousHash: item.previousHash })
    caseMetadata.push({
      caseId: grantCase.caseId,
      conversationId: grantCase.conversationId,
      messageId: grantCase.messageId,
      inputHash: grantCase.inputHash,
      systemHash: grantCase.systemHash,
      userHash: grantCase.userHash,
      messageHash: item.input.messageHash,
      contextPlanHash: planHash(plan),
      ...(item.previousHash
        ? {
            previous: {
              messageId: collection.rows.find((row) => row.id === item.question.id)!.previousResponse!.message.id,
              messageHash: item.previousHash
            }
          }
        : {})
    })
  }
  const sources = prepared[0].input.sources,
    systemHash = sha(prepared[0].input.request.system),
    rubricHash = hashQ0({ protocol: Q0_JUDGE_PROTOCOL, systemHash })
  if (
    prepared.some(
      (item) =>
        item.input.vaultId !== vaultId || hashQ0(item.input.sources) !== hashQ0(sources) || sha(item.input.request.system) !== systemHash
    )
  )
    throw changed()
  const metadata: Q0JudgePlanMetadata = {
    protocol: Q0_JUDGE_PLAN_PROTOCOL,
    collection: { ...input.collection },
    dataset: { ...collection.manifest.dataset },
    library: { ...collection.manifest.library },
    indexSnapshot: { ...collection.manifest.indexSnapshot },
    indexFingerprint: collection.manifest.indexFingerprint,
    applicationCommit: collection.manifest.applicationCommit,
    label: collection.manifest.label,
    userData: directory,
    vaultId,
    ownerHash: input.ownerFile.sha256,
    rubricHash,
    providerId: input.providerId,
    endpointIdentity: endpointIdentity(provider.baseUrl),
    model: Q0_JUDGE_MODEL,
    effort: 'high',
    expected: 35,
    cases: caseMetadata,
    sources: structuredClone(sources),
    createdAt: new Date().toISOString(),
    expiresAt: input.expiresAt,
    authority: 'Metadata only. A private Main owner and a current native permission receipt are required for every physical send.'
  }
  const bytes = JSON.stringify(metadata, null, 2),
    planRef = { path: input.planPath, sha256: sha(bytes) },
    snapshot: Q0JudgeMainRunSnapshot = {
      connection,
      vaultId,
      planRef,
      dataset: { ...collection.manifest.dataset, caseIds: caseMetadata.map((item) => item.caseId) },
      ownerHash: metadata.ownerHash,
      rubricHash,
      providerId: input.providerId,
      endpointIdentity: metadata.endpointIdentity,
      model: Q0_JUDGE_MODEL,
      effort: 'high',
      cases: [...cases.values()].map((item) => item.grantCase),
      sources,
      signal,
      expiresAt: input.expiresAt
    },
    record: OwnedRun = {
      directory,
      collection: { ...input.collection },
      ownerFile: { ...input.ownerFile },
      collectionData: collection,
      files,
      dependencyHash: dependencies,
      metadata,
      snapshot,
      cases,
      close: () => controller.abort()
    }
  // Verify again before persistence; no earlier rejected input leaves a plan.
  inspect(record, false)
  writeFileSync(input.planPath, bytes, { flag: 'wx', mode: 0o444 })
  record.planRealPath = realpathSync(input.planPath)
  const owner = Object.freeze(
    Object.defineProperty(Object.create(null), 'toJSON', {
      value() {
        throw new Error('Q0_JUDGE_MAIN_OWNER_NOT_SERIALIZABLE')
      }
    })
  )
  const invalidate = () => controller.abort(),
    windows = BrowserWindow.getAllWindows()
  app.once('before-quit', invalidate)
  app.once('window-all-closed', invalidate)
  for (const window of windows) window.once('closed', invalidate)
  input.signal.addEventListener('abort', invalidate, { once: true })
  if (input.signal.aborted) invalidate()
  record.close = () => {
    invalidate()
    app.removeListener('before-quit', invalidate)
    app.removeListener('window-all-closed', invalidate)
    for (const window of windows) window.removeListener('closed', invalidate)
    input.signal.removeEventListener('abort', invalidate)
  }
  owners.set(owner, record)
  return { owner, metadata: structuredClone(metadata), planRef: { ...planRef } }
}
function inspect(record: OwnedRun, checkPlan = true): Q0JudgeMainRunSnapshot {
  const { snapshot } = record,
    stamp = databaseStamp(snapshot.connection)
  snapshot.signal.throwIfAborted()
  if (
    snapshot.expiresAt <= Date.now() ||
    isolate(record.directory) !== record.directory ||
    getSqlite() !== snapshot.connection ||
    currentRepresentationVault().vaultId !== snapshot.vaultId
  )
    throw changed()
  assertFiles(record.files)
  if (checkPlan) {
    if (realpathSync(snapshot.planRef.path) !== record.planRealPath) throw changed()
    readQ0JudgeFile(snapshot.planRef, true)
  }
  const collection = record.collectionData,
    current = getProviderRow(snapshot.providerId)
  if (
    !current.enabled ||
    current.kind !== 'deepseek' ||
    !current.sendEffort ||
    endpointIdentity(current.baseUrl) !== snapshot.endpointIdentity ||
    !(JSON.parse(current.models) as string[]).includes(snapshot.model)
  )
    throw changed()
  if (dependencyHash(snapshot.connection, snapshot.providerId) !== record.dependencyHash) throw changed()
  checkBudget()
  assertQ0FrozenIndex(indexState(snapshot.connection), collection.bindings, record.metadata.indexFingerprint)
  for (const question of collection.frozen.payload.questions) {
    const expected = record.cases.get(question.id),
      row = collection.rows.find((row) => row.id === question.id)!
    if (!expected) throw changed()
    assertQ0JudgeInputSnapshotBindings(snapshot.connection, expected.input)
    if (
      preceding(snapshot.connection, question, row, snapshot.providerId) !== expected.previousHash ||
      planHash(expected.grantCase.plan) !== record.metadata.cases.find((item) => item.caseId === question.id)!.contextPlanHash
    )
      throw changed()
  }
  // No permission, DB row or filesystem observation survives an await. Catch
  // reentrant writes/restoration, schema changes, external commits, boot/vault
  // switches and file replacement before returning this synchronous proof.
  assertFiles(record.files)
  if (checkPlan) {
    if (realpathSync(snapshot.planRef.path) !== record.planRealPath) throw changed()
    readQ0JudgeFile(snapshot.planRef, true)
  }
  if (
    databaseStamp(snapshot.connection) !== stamp ||
    dependencyHash(snapshot.connection, snapshot.providerId) !== record.dependencyHash ||
    getSqlite() !== snapshot.connection ||
    currentRepresentationVault().vaultId !== snapshot.vaultId ||
    isolate(record.directory) !== record.directory ||
    snapshot.signal.aborted ||
    snapshot.expiresAt <= Date.now()
  )
    throw changed()
  return {
    ...snapshot,
    planRef: { ...snapshot.planRef },
    dataset: { ...snapshot.dataset, caseIds: [...snapshot.dataset.caseIds] },
    cases: snapshot.cases.map((item) => ({ ...item })),
    sources: snapshot.sources.map((item) => ({ ...item, rootRef: { ...item.rootRef }, original: { ...item.original } }))
  }
}
/** A parsed plan, cloned owner or caller-provided approved flag has no entry. */
export function verifyQ0JudgeRunOwner(owner: object): Q0JudgeMainRunSnapshot {
  const record = owners.get(owner)
  if (!record) throw new Error('Q0_JUDGE_MAIN_OWNER_REQUIRED')
  try {
    return inspect(record)
  } catch {
    throw changed()
  }
}
export function readQ0JudgeRunCase(owner: object, caseId: string) {
  verifyQ0JudgeRunOwner(owner)
  const item = owners.get(owner)!.cases.get(caseId)
  if (!item) throw changed()
  return {
    request: structuredClone(item.input.request),
    runtimeBinding: structuredClone(item.input.runtimeBinding),
    systemHash: item.grantCase.systemHash,
    userHash: item.grantCase.userHash
  }
}
export function closeQ0JudgeRunOwner(owner: object) {
  const record = owners.get(owner)
  if (!record) return
  record.close()
  owners.delete(owner)
}
