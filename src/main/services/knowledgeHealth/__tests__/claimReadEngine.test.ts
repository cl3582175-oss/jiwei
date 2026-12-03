import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null,
  sends: 0
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getLocale: () => 'en',
    getVersion: () => '0.14.22',
    on() {},
    once() {}
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  net: {
    fetch() {
      fixture.sends++
      throw new Error('NO_MODEL_OR_NETWORK_EXPECTED')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => fixture.orm,
  assetsDir: () => join(fixture.directory, 'foreign', 'assets'),
  onDatabaseClosing: () => () => {}
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { closeProfileDb } from '../../../db/profile'
import { messageEvidenceDependencies, historyEvidenceDependenciesReadable } from '../../ai/evidenceDependencies'
import { createMessageEvidenceDependencyReader } from '../../ai/messageEvidenceDependencyRead'
import { assertDependencyWebInputsIn } from '../../ai/evidenceWebPolicy'
import { readStoredSettings } from '../../settingsRead'
import { assertReadableUrlIn, isExcludedSourceUrlIn } from '../../retrieval/pagePolicyRead'
import { readChatTrace } from '../traces'
import { readRetainedCitationLedger } from '../citationLedgerReadModel'
import { createRetainedCitationLedgerReader } from '../citationLedgerRead'
import { readRetainedRegisteredEvidence } from '../evidenceStore'
import { createRegisteredReadAccess } from '../registeredReadAccess'
import { createRegisteredChatRead } from '../registeredChatRead'
import { readHealthRegistry, registryDigest, assertRegisteredRead } from '../vaultRegistryRead'
import { healthPageStart, nextHealthCursor } from '../healthPages'
import { ClaimReviewService, previewConflictGovernanceIn, confirmConflictGovernanceIn } from '../claims'
import { createBackupClaim } from './backupClaimFixture'
import { ClaimReadEngine, type ClaimReadRuntime } from '../claimReadEngine'

let writer: Database.Database,
  current: Database.Database,
  reader: Database.Database,
  claim: Awaited<ReturnType<typeof createBackupClaim>>,
  secondClaimId: string,
  configFile: string,
  digest: string,
  engine: ClaimReadEngine,
  runtime: ClaimReadRuntime

function createReadRuntime(expectedDigest = digest): ClaimReadRuntime {
  const assert = () => {
      expect(fixture.connection).toBe(current)
      if (!reader.open || !reader.readonly || !reader.pragma('query_only', { simple: true })) throw new Error('READ_ONLY_SCOPE')
      assertRegisteredRead(reader, configFile, 'vault', expectedDigest)
    },
    access = createRegisteredReadAccess(reader, configFile, 'vault', expectedDigest),
    chat = createRegisteredChatRead(reader, assert, (id) => {
      assert()
      if (id !== 'vault') throw new Error('WRONG_VAULT')
    }),
    connectionId = uuidv7()
  // The ports read actual stored owners. Isolated-child integration belongs to
  // the registration owner; these tests exercise the shared read algorithm.
  return {
    assertNamespace: (db, id) => {
      assert()
      if (db !== reader || id !== 'vault') throw new Error('WRONG_VAULT')
    },
    createAccess: () => access,
    policy: () => ({ epoch: access.policyStamp().epoch, connectionId }),
    readMessage: (_db, id) => chat.message(id),
    contextOwner: (_db, id) => chat.contextOwner(id),
    messageDependencies: messageEvidenceDependencies,
    historyDependenciesReadable: historyEvidenceDependenciesReadable,
    readTrace: readChatTrace,
    readRegisteredEvidence: readRetainedRegisteredEvidence,
    readLedger: readRetainedCitationLedger,
    pageStart: healthPageStart,
    nextPage: nextHealthCursor
  }
}

function createPureStoredPorts() {
  const namespace = (vaultId: string) => runtime.assertNamespace(reader, vaultId),
    chat = createRegisteredChatRead(reader, () => namespace('vault'), namespace),
    access = (db: Database.Database, vaultId: string) => {
      runtime.assertNamespace(db, vaultId)
      return runtime.createAccess(db, vaultId)
    },
    canRead = (entityType: 'source' | 'note', id: string, conversationId: string, db: Database.Database) =>
      access(db, 'vault').authorize({
        rootRef: { vaultId: 'vault', entityType, entityId: id },
        conversationId,
        purpose: 'semantic_judgment',
        sink: { type: 'local' }
      }).decision === 'allowed',
    dependencies = createMessageEvidenceDependencyReader({
      message: (_db, id) => chat.message(id),
      assertDependencyVault: (_db, root) => namespace(root.vaultId),
      assertDependencyWebInputs: (db, graph) => {
        const blockedSites = () => readStoredSettings(db).browser?.aiBlockedSites ?? []
        assertDependencyWebInputsIn(db, graph, {
          assertNamespace: namespace,
          blockedSites,
          assertReadableUrl: (url) =>
            assertReadableUrlIn(url, {
              allowLocalFixture: false,
              blockedSites,
              isExcludedSourceUrl: (value) =>
                isExcludedSourceUrlIn(
                  value,
                  () => db.prepare('SELECT url FROM sources WHERE ai_excluded=1').all() as { url: string | null }[]
                )
            })
        })
      },
      canReadSource: (id, conversation, db) => canRead('source', id, conversation, db),
      canUseNote: (id, conversation, db) => canRead('note', id, conversation, db)
    }),
    readLedger = createRetainedCitationLedgerReader({
      message: (_db, id) => chat.message(id),
      createKnowledgeAccess: access,
      authorizedWebEvidenceScope: () => {
        throw new Error('REGISTERED_WEB_OWNER_UNAVAILABLE')
      }
    })
  return {
    messageDependencies: dependencies.messageEvidenceDependencies,
    historyDependenciesReadable: dependencies.historyEvidenceDependenciesReadable,
    readLedger
  }
}

function writeAsCurrent<T>(run: (owner: ClaimReviewService) => T): T {
  fixture.connection = writer
  fixture.orm = drizzle(writer)
  try {
    return run(new ClaimReviewService({ connection: writer, vaultId: 'vault' }, claim.actor))
  } finally {
    fixture.connection = current
    fixture.orm = drizzle(current)
  }
}

function createStoredConflict() {
  return writeAsCurrent((owner) => {
    const group = owner.confirm({
      previewToken: owner.preview({ action: 'compare_claims', claimIds: [claim.subjectId, secondClaimId] }).previewToken,
      idempotencyKey: uuidv7()
    })
    owner.confirm({
      previewToken: owner.preview({
        action: 'human_conclusion',
        subject: group.subject,
        expectedVersion: 0,
        verdict: 'pending',
        note: 'Independent evidence-support annotation.'
      }).previewToken,
      idempotencyKey: uuidv7()
    })
    const opened = { connection: writer, vaultId: 'vault' },
      preview = previewConflictGovernanceIn(opened, claim.actor, {
        type: 'conflict_review',
        vaultId: 'vault',
        groupId: group.subject.id,
        conclusion: 'deferred',
        expectedVersion: 0,
        reason: 'Human deferred adjudication of the two recorded contexts.'
      })
    confirmConflictGovernanceIn(opened, claim.actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7() })
    return group.subject.id
  })
}
beforeEach(async () => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-foreign-claim-read-'))
  fixture.sends = 0
  for (const name of ['foreign', 'current']) mkdirSync(join(fixture.directory, name))
  configFile = join(fixture.directory, 'jiwei-config.json')
  writeFileSync(
    configFile,
    JSON.stringify({
      dataDir: join(fixture.directory, 'foreign'),
      vaults: [
        { id: 'vault', name: 'Foreign ordinary claims', path: join(fixture.directory, 'foreign') },
        { id: 'current', name: 'Actual current Main', path: join(fixture.directory, 'current') }
      ]
    })
  )
  writer = openKnowledgeConnection(join(fixture.directory, 'foreign/jiwei.db'))
  fixture.connection = writer
  fixture.orm = drizzle(writer)
  writer.loadExtension(getLoadablePath())
  registerPayloadFunctions(writer)
  writer.pragma('foreign_keys=ON')
  migrate(drizzle(writer), { migrationsFolder: 'resources/migrations' })
  writer
    .prepare(
      "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('source','Ordinary original','file','library',1,1,1)"
    )
    .run()
  claim = await createBackupClaim(writer)
  const owner = new ClaimReviewService({ connection: writer, vaultId: 'vault' }, claim.actor),
    view = owner.read({ messageId: claim.answerId }),
    content = view.claims[0].content!
  const second = owner.preview({
    action: 'create_claim',
    messageId: claim.answerId,
    answerHash: view.answerHash!,
    range: content.range,
    context: content.context,
    evidence: content.evidence.map(({ citationNo, quoteRange }) => ({ citationNo, quoteRange }))
  })
  owner.confirm({ previewToken: second.previewToken, idempotencyKey: uuidv7() })
  secondClaimId = second.subject.id
  const conclusion = owner.preview({
    action: 'human_conclusion',
    subject: { kind: 'claim', id: claim.subjectId },
    expectedVersion: 0,
    verdict: 'pending',
    note: 'Actual recorded human conclusion; no automatic factual certification.'
  })
  owner.confirm({ previewToken: conclusion.previewToken, idempotencyKey: uuidv7() })
  current = openKnowledgeConnection(join(fixture.directory, 'current/jiwei.db'))
  fixture.connection = current
  fixture.orm = drizzle(current)
  digest = registryDigest(readHealthRegistry(configFile))
  reader = openKnowledgeConnection(join(fixture.directory, 'foreign/jiwei.db'), { readonly: true })
  reader.pragma('query_only=ON')
  reader.pragma('trusted_schema=OFF')
  runtime = createReadRuntime()
  runtime = { ...runtime, ...createPureStoredPorts() }
  engine = new ClaimReadEngine({ connection: reader, vaultId: 'vault' }, claim.actor, runtime)
})
afterEach(() => {
  closeProfileDb()
  reader?.close()
  writer?.close()
  current?.close()
  fixture.connection = null
  fixture.orm = null
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('reads actual ordinary claim/evidence/human content on a foreign read-only connection without changing current Main', () => {
  const before = writer.prepare('SELECT total_changes() n').get(),
    currentBefore = current.prepare('SELECT total_changes() n').get(),
    result = engine.read({ messageId: claim.answerId, pageSize: 1 })
  expect(result).toMatchObject({
    state: 'available',
    answer: 'Recorded response time.[1]',
    claims: [
      {
        id: claim.subjectId,
        state: 'available',
        conclusion: 'pending',
        content: { text: 'Recorded response time.' },
        humanConclusions: [{ note: 'Actual recorded human conclusion; no automatic factual certification.' }]
      }
    ]
  })
  expect(result.evidenceOptions[0].quote).toBe('Response time is 4 hours.')
  expect(result.pages.claims.nextCursor).toEqual(expect.any(String))
  expect(writer.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(reader.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
  expect(current.prepare('SELECT total_changes() n').get()).toEqual(currentBefore)
  expect(fixture.connection).toBe(current)
  expect(fixture.sends).toBe(0)
  expect(() => new ClaimReviewService({ connection: reader, vaultId: 'vault' }, claim.actor)).toThrow('WRONG_VAULT')
})

it('reads actual foreign message dependencies, history closure and citation ledger through pure stored-owner ports', () => {
  const ports = createPureStoredPorts(),
    message = runtime.readMessage(reader, claim.answerId)!,
    actual = ports.messageDependencies(message.context, claim.answerId, reader),
    ledger = ports.readLedger(reader, claim.answerId),
    pure = new ClaimReadEngine({ connection: reader, vaultId: 'vault' }, claim.actor, { ...runtime, ...ports })
  expect(actual).toMatchObject({ artifactRef: claim.answerId, completeness: 'complete', inputProtocol: 'input-lineage-v4' })
  expect(ports.historyDependenciesReadable(message.context, message.conversationId, reader)).toBe(true)
  expect(ledger).toMatchObject({ state: 'available', ledger: { nextCitationNo: 2, entries: [{ citationNo: 1, retired: false }] } })
  expect(pure.read({ messageId: claim.answerId, pageSize: 1 })).toMatchObject({
    state: 'available',
    claims: [{ state: 'available', content: { text: 'Recorded response time.' } }],
    evidenceOptions: [{ quote: 'Response time is 4 hours.' }]
  })
  expect(reader.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
  expect(fixture.connection).toBe(current)
})

it.each(['mcp_tool', 'mail_read', 'malformed'] as const)(
  'uses actual stored %s steps to downgrade old completeness while retaining known ancestors and enforcing local-copy revocation',
  (tool) => {
    const message = runtime.readMessage(reader, claim.answerId)!,
      before = runtime.messageDependencies(message.context, claim.answerId, reader)!,
      steps = tool === 'malformed' ? '{' : JSON.stringify([{ tool, status: 'done' }])
    writer.prepare('UPDATE messages SET steps=? WHERE id=?').run(steps, claim.answerId)
    const projected = runtime.messageDependencies(message.context, claim.answerId, reader)
    expect(projected?.completeness).toBe('legacy_unknown')
    expect(projected?.dependencies).toEqual(before.dependencies)
    expect(runtime.historyDependenciesReadable(message.context, message.conversationId, reader)).toBe(false)
    expect(runtime.historyDependenciesReadable(message.context, message.conversationId, reader, true)).toBe(true)
    expect(engine.read({ messageId: claim.answerId })).toMatchObject({ state: 'unavailable', claims: [], evidenceOptions: [] })
    writer.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    expect(runtime.historyDependenciesReadable(message.context, message.conversationId, reader, true)).toBe(false)
    expect(writer.prepare('SELECT steps FROM messages WHERE id=?').get(claim.answerId)).toEqual({ steps })
  }
)

it('retains namespace checks for inherited roots and never turns an invalid graph into a graph-free local save', () => {
  const message = runtime.readMessage(reader, claim.answerId)!,
    graph = runtime.messageDependencies(message.context, claim.answerId, reader)!,
    foreign = structuredClone(graph),
    dependency = foreign.dependencies[0]
  if (dependency.parent.type !== 'snapshot' || !dependency.authorizationContext) throw new Error('EXPECTED_ACTUAL_SNAPSHOT')
  dependency.parent.rootRef.vaultId = 'current'
  dependency.authorizationContext.rootRef.vaultId = 'current'
  const context = JSON.stringify({ evidenceDependencies: foreign }),
    invalid = JSON.stringify({ evidenceDependencies: { ...graph, unsupportedField: 'INVALID_RETAINED_CLOSURE' } })
  expect(runtime.historyDependenciesReadable(context, message.conversationId, reader)).toBe(false)
  expect(runtime.historyDependenciesReadable(context, message.conversationId, reader, true)).toBe(false)
  expect(runtime.messageDependencies(message.context, uuidv7(), reader)).toBeNull()
  expect(runtime.messageDependencies(invalid, claim.answerId, reader)).toBeNull()
  expect(runtime.historyDependenciesReadable(invalid, message.conversationId, reader, true)).toBe(false)
  expect(runtime.historyDependenciesReadable('{}', message.conversationId, reader)).toBe(false)
  expect(runtime.historyDependenciesReadable('{}', message.conversationId, reader, true)).toBe(true)
})

it.each(['changed-hash', 'missing-header', 'ended-owner'] as const)(
  'refuses a ledger with %s instead of reconstructing a successful namespace',
  (kind) => {
    const message = runtime.readMessage(reader, claim.answerId)!,
      context = JSON.parse(message.context!)
    expect(runtime.readLedger(reader, claim.answerId).state).toBe('available')
    if (kind === 'changed-hash') context.modelTransport.citationLedger.ledgerHash = '0'.repeat(64)
    if (kind === 'missing-header') delete context.modelTransport.citationLedger
    if (kind === 'ended-owner') writer.prepare('UPDATE conversations SET deleted_at=99 WHERE id=?').run(message.conversationId)
    else writer.prepare('UPDATE messages SET context=? WHERE id=?').run(JSON.stringify(context), claim.answerId)
    expect(runtime.readLedger(reader, claim.answerId)).toMatchObject(
      kind === 'changed-hash'
        ? { state: 'partial', ledger: null, reasonCode: 'LEDGER_BINDING_MISMATCH' }
        : {
            state: 'not_collected',
            ledger: null,
            reasonCode: kind === 'ended-owner' ? 'EVIDENCE_OWNER_ENDED' : 'LEDGER_METADATA_NOT_COLLECTED'
          }
    )
    expect(reader.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
  }
)

it('keeps actual conflict previews and confirmations behind the current Main authority after read extraction', () => {
  const groupId = createStoredConflict(),
    action = {
      type: 'conflict_review' as const,
      vaultId: 'vault',
      groupId,
      conclusion: 'conditional' as const,
      expectedVersion: 1,
      reason: 'A new recorded adjudication requires the actual Main owner.'
    },
    preview = writeAsCurrent(() => previewConflictGovernanceIn({ connection: writer, vaultId: 'vault' }, claim.actor, action)),
    confirmation = { previewToken: preview.previewToken, idempotencyKey: uuidv7() },
    foreign = { connection: reader, vaultId: 'vault' },
    before = writer.prepare('SELECT total_changes() n').get()
  expect(() => previewConflictGovernanceIn(foreign, claim.actor, action)).toThrow('WRONG_VAULT')
  expect(() => confirmConflictGovernanceIn(foreign, claim.actor, confirmation)).toThrow('WRONG_VAULT')
  expect(writer.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({ consumed_at: null })
  expect(writer.prepare('SELECT total_changes() n').get()).toEqual(before)
  writeAsCurrent(() => confirmConflictGovernanceIn({ connection: writer, vaultId: 'vault' }, claim.actor, confirmation))
  expect(engine.conflictGovernance(groupId)).toMatchObject({ version: 2, humanReview: { conclusion: 'conditional' } })
})

it('reports model jobs as unavailable with an unknown total when the actual model-job owner is absent', () => {
  expect(engine.modelJobs({ messageId: claim.answerId, claimId: claim.subjectId })).toMatchObject({
    state: 'unavailable',
    currentVersion: 1,
    jobs: [],
    reasonCodes: ['CLAIM_MODEL_JOB_OWNER_UNAVAILABLE'],
    reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE',
    total: { state: 'unknown', value: null, reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE' }
  })
})

it('pages actual human history per subject and keeps the recorded verdict distinct from factual support', () => {
  writeAsCurrent((owner) => {
    owner.confirm({
      previewToken: owner.preview({
        action: 'human_conclusion',
        subject: { kind: 'claim', id: claim.subjectId },
        expectedVersion: 1,
        verdict: 'supported',
        note: 'Later human annotation, still not automatic factual support.'
      }).previewToken,
      idempotencyKey: uuidv7()
    })
  })
  const selector = { messageId: claim.answerId, subject: { kind: 'claim' as const, id: claim.subjectId }, pageSize: 1 },
    first = engine.history(selector),
    second = engine.history({ ...selector, cursor: first.page.nextCursor })
  expect(first).toMatchObject({
    state: 'available',
    currentVersion: 2,
    events: [{ state: 'available', version: 2, event: { verdict: 'supported', semanticSupport: 'unverified' } }]
  })
  expect(second.events).toMatchObject([
    { state: 'available', version: 1, event: { note: 'Actual recorded human conclusion; no automatic factual certification.' } }
  ])
  expect(second.page.nextCursor).toBeNull()
  expect(() => engine.history({ ...selector, subject: { kind: 'claim', id: secondClaimId }, cursor: first.page.nextCursor })).toThrow(
    'STALE_INPUT'
  )
})

it('reads actual conflict adjudication independently of semantic support and revalidates both parent claims', () => {
  const groupId = createStoredConflict(),
    before = writer.prepare('SELECT total_changes() n').get(),
    governance = engine.conflictGovernance(groupId)
  expect(governance).toMatchObject({
    groupId,
    version: 1,
    semanticVersion: 1,
    refs: [{ vaultId: 'vault', entityType: 'source', entityId: 'source' }],
    humanReview: { conclusion: 'deferred', reason: 'Human deferred adjudication of the two recorded contexts.' }
  })
  expect(engine.read({ messageId: claim.answerId }).conflicts).toMatchObject([
    { id: groupId, state: 'available', claimIds: [claim.subjectId, secondClaimId], humanConclusions: [{ verdict: 'pending' }] }
  ])
  expect(writer.prepare('SELECT total_changes() n').get()).toEqual(before)
  writer.prepare('UPDATE claim_reviews SET claim_payload_id=NULL WHERE id=?').run(secondClaimId)
  expect(() => engine.conflictGovernance(groupId)).toThrow('CLAIM_REVIEW_UNAVAILABLE')
  expect(engine.read({ messageId: claim.answerId }).conflicts).toMatchObject([
    { id: groupId, state: 'unavailable', comparison: null, claimIds: [], humanConclusions: [] }
  ])
})

it('does not lend another actor a claim, its history, a model-job selector or an existing cursor', () => {
  const cursor = engine.read({ messageId: claim.answerId, pageSize: 1 }).pages.claims.nextCursor!,
    other = new ClaimReadEngine({ connection: reader, vaultId: 'vault' }, 'other-actor', runtime)
  expect(other.read({ messageId: claim.answerId })).toMatchObject({ state: 'available', claims: [], conflicts: [] })
  expect(() => other.read({ messageId: claim.answerId, pageSize: 1, claimsCursor: cursor })).toThrow('STALE_INPUT')
  expect(() => other.history({ messageId: claim.answerId, subject: { kind: 'claim', id: claim.subjectId } })).toThrow(
    'CLAIM_REVIEW_UNAVAILABLE'
  )
  expect(() => other.modelJobs({ messageId: claim.answerId, claimId: claim.subjectId })).toThrow('CLAIM_REVIEW_UNAVAILABLE')
})

it('rejects a claims cursor reused for another channel or page size and still resumes its exact original page', () => {
  const first = engine.read({ messageId: claim.answerId, pageSize: 1 }),
    cursor = first.pages.claims.nextCursor!
  expect(() => engine.read({ messageId: claim.answerId, pageSize: 1, evidenceCursor: cursor })).toThrow('STALE_INPUT')
  expect(() => engine.read({ messageId: claim.answerId, pageSize: 2, claimsCursor: cursor })).toThrow('STALE_INPUT')
  expect(() => engine.history({ messageId: claim.answerId, subject: { kind: 'claim', id: claim.subjectId }, pageSize: 1, cursor })).toThrow(
    'STALE_INPUT'
  )
  expect(() => engine.modelJobs({ messageId: claim.answerId, claimId: claim.subjectId, pageSize: 1, cursor })).toThrow('STALE_INPUT')
  expect(engine.read({ messageId: claim.answerId, pageSize: 1, claimsCursor: cursor }).claims).toMatchObject([
    { id: secondClaimId, state: 'available' }
  ])
})

it.each(['removed', 'path-alias', 'wrong-digest'] as const)('rejects %s registration before reading a body', (change) => {
  const registry = JSON.parse(readFileSync(configFile, 'utf8'))
  if (change === 'removed') registry.vaults = registry.vaults.filter((item: { id: string }) => item.id !== 'vault')
  if (change === 'path-alias') {
    registry.vaults.push({ id: 'alias', name: 'Same database alias', path: join(fixture.directory, 'foreign') })
  }
  writeFileSync(configFile, JSON.stringify(registry))
  const expectedDigest = change === 'wrong-digest' ? '0'.repeat(64) : registryDigest(readHealthRegistry(configFile))
  expect(() => {
    const ports = createReadRuntime(expectedDigest)
    ports.readMessage = () => {
      throw new Error('BODY_READ_BEFORE_REGISTRY_AUTHORITY')
    }
    return new ClaimReadEngine({ connection: reader, vaultId: 'vault' }, claim.actor, ports)
  }).toThrow(change === 'wrong-digest' ? 'PERMISSION_CHANGED' : 'VAULT_UNAVAILABLE')
  if (change === 'wrong-digest') expect(engine.read({ messageId: claim.answerId }).state).toBe('available')
  else expect(() => engine.read({ messageId: claim.answerId })).toThrow('PERMISSION_CHANGED')
})

it('revokes an existing reader and old cursor when its source is excluded without any retained claim or human-note output', () => {
  const cursor = engine.read({ messageId: claim.answerId, pageSize: 1 }).pages.claims.nextCursor!,
    message = runtime.readMessage(reader, claim.answerId)!
  writer.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(runtime.historyDependenciesReadable(message.context, message.conversationId, reader)).toBe(false)
  expect(runtime.readLedger(reader, claim.answerId)).toMatchObject({ state: 'restricted', ledger: null, reasonCode: 'EVIDENCE_RESTRICTED' })
  expect(engine.read({ messageId: claim.answerId })).toMatchObject({
    state: 'unavailable',
    answer: null,
    claims: [],
    conflicts: [],
    evidenceOptions: []
  })
  expect(() => engine.read({ messageId: claim.answerId, pageSize: 1, claimsCursor: cursor })).toThrow('STALE_INPUT')
  expect(() => engine.history({ messageId: claim.answerId, subject: { kind: 'claim', id: claim.subjectId } })).toThrow()
  expect(() => engine.modelJobs({ messageId: claim.answerId, claimId: claim.subjectId })).toThrow()
})

it.each(['claim-body', 'binding-body', 'snapshot-body'] as const)(
  'does not resurrect copied claim or human text after %s erasure',
  (body) => {
    expect(engine.read({ messageId: claim.answerId }).claims[0]).toMatchObject({
      state: 'available',
      humanConclusions: [{ verdict: 'pending' }]
    })
    const row =
      body === 'claim-body'
        ? writer.prepare('SELECT claim_payload_id id FROM claim_reviews WHERE id=?').get(claim.subjectId)
        : body === 'binding-body'
          ? writer.prepare('SELECT binding_payload_id id FROM semantic_review_bindings WHERE id=?').get(claim.subjectId)
          : writer.prepare('SELECT body_payload_id id FROM evidence_snapshots LIMIT 1').get()
    const id = (row as { id: string }).id
    if (body === 'claim-body') writer.prepare('UPDATE claim_reviews SET claim_payload_id=NULL WHERE id=?').run(claim.subjectId)
    else if (body === 'binding-body')
      writer
        .prepare("UPDATE semantic_review_bindings SET availability='unavailable',binding_payload_id=NULL WHERE id=?")
        .run(claim.subjectId)
    else writer.prepare('UPDATE evidence_snapshots SET body_payload_id=NULL').run()
    writer.prepare('DELETE FROM derived_payloads WHERE id=?').run(id)
    expect(writer.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(id)).toBeUndefined()
    const result = engine.read({ messageId: claim.answerId }),
      erased = result.claims.find((item) => item.id === claim.subjectId)
    if (erased) expect(erased).toMatchObject({ state: 'unavailable', content: null, humanConclusions: [], modelSuggestions: [] })
    else expect(result.state).toBe('unavailable')
    expect(JSON.stringify(result.claims)).not.toContain('Actual recorded human conclusion')
    expect(() => engine.history({ messageId: claim.answerId, subject: { kind: 'claim', id: claim.subjectId } })).toThrow()
  }
)

it('invalidates recorded claim content and an old cursor when the owning answer changes', () => {
  const cursor = engine.read({ messageId: claim.answerId, pageSize: 1 }).pages.claims.nextCursor!
  writer.prepare('UPDATE messages SET content=? WHERE id=?').run('Changed ordinary answer.[1]', claim.answerId)
  const result = engine.read({ messageId: claim.answerId })
  expect(result).toMatchObject({ state: 'available', answer: 'Changed ordinary answer.[1]' })
  expect(result.claims).toMatchObject([
    { state: 'unavailable', content: null, humanConclusions: [] },
    { state: 'unavailable', content: null, humanConclusions: [] }
  ])
  expect(() => engine.read({ messageId: claim.answerId, pageSize: 1, claimsCursor: cursor })).toThrow('STALE_INPUT')
})
