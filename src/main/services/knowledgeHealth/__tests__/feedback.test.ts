import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({
  dir: '',
  connection: null as Database.Database | null,
  close: new Set<(db: Database.Database) => void>()
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getAppPath: () => process.cwd(), getLocale: () => 'en-US', isPackaged: false, on() {}, once() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => drizzle(fixture.connection!),
  dataDir: () => join(fixture.dir, 'vault'),
  assetsDir: () => join(fixture.dir, 'vault', 'assets'),
  onDatabaseClosing: (listener: (db: Database.Database) => void) => {
    fixture.close.add(listener)
    return () => fixture.close.delete(listener)
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'
import { chatStorage } from '../../ai/chatStorage'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { readEvidenceText } from '../../ai/evidenceReader'
import { selectedContextHit, selectedContextRangeHit } from '../../ai/selectedContext'
import { createMessageCitationLedger } from '../../ai/evidenceLedger'
import { createContextPlanner } from '../../ai/contextPlan'
import { controlledContextProfile } from '../../ai/__tests__/contextBudgetFixture'
import { createModelEvidenceCapture } from '../../ai/evidenceCapture'
import { capabilities } from '@shared/capabilities'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { emit, onMainEvent } from '../../../events'
import { enforceFeedbackLifetime, readAnswerFeedback } from '../feedback'
import { submitFeedback } from '../evidenceService'
import * as answerOperations from '../evidenceService'
import { inspectReadingEvidence } from '../evidence'
import { AnswerReadingInspectionSchema } from '@shared/answerEvidence'
import { captureEvidenceDependencies, messageEvidenceDependencies } from '../../ai/evidenceDependencies'
import { captureWebInput } from '../../ai/webInputEvidence'
import { snippetHit } from '../../ai/webTools'
import { assertReadableUrl } from '../../retrieval/pagePolicy'
import type { EvidenceDependencyGraph } from '@shared/ragCore'
import { readAnswerEvidence } from '../answerEvidence'
import { readFeedbackEvaluationDraft } from '../datasets'

const vaultId = 'feedback-vault',
  root = { vaultId, entityType: 'source' as const, entityId: 'source' }
let connection: Database.Database
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-feedback-'))
  mkdirSync(join(fixture.dir, 'vault'))
  connection = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  fixture.connection = connection
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.dir, 'vault'),
      vaults: [{ id: vaultId, name: 'Fixture', path: join(fixture.dir, 'vault') }]
    })
  )
  connection.prepare("INSERT INTO meta(key,value) VALUES('user_id','feedback-actor')").run()
  connection.exec(`INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('chat',0,1,1);
    INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('question','chat','user','Question sentinel','done',1,1);
    INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('answer','chat','assistant','Answer body sentinel','done',2,2);
    INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('source','Source title sentinel','file','library',0,1,1,1)`)
  publishSelectedCorpus(connection, vaultId, [
    {
      root,
      units: [
        {
          nativeId: 'paragraph',
          text: 'Original evidence sentinel.',
          location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' }
        }
      ]
    }
  ])
})
afterEach(() => {
  for (const close of [...fixture.close]) close(connection)
  fixture.close.clear()
  connection.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})
const input = (extra: Partial<Parameters<typeof submitFeedback>[0]> = {}) => ({
  vaultId,
  messageId: 'answer',
  type: 'other' as const,
  ...extra
})
function count(table: string): number {
  return (connection.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n
}
it('does not scan representation metadata for empty feedback maintenance after ordinary progress writes', () => {
  connection
    .prepare("INSERT INTO jobs(id,kind,payload,status,run_after,created_at,updated_at) VALUES('ordinary','ordinary','{}','done',1,1,1)")
    .run()
  const queries = vi.spyOn(connection, 'prepare')
  try {
    for (const progress of [0.25, 0.5, 1]) {
      connection.prepare("UPDATE jobs SET progress=? WHERE id='ordinary'").run(progress)
      const before = connection.prepare('SELECT total_changes() n').get()
      connection.transaction(() => enforceFeedbackLifetime(connection, vaultId))()
      expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
    }
    expect(
      queries.mock.calls.filter(([sql]) =>
        /\bFROM (retrieval_projections|retrieval_chunk_revisions|source_content_inventory)\s*$/i.test(sql)
      )
    ).toEqual([])
  } finally {
    queries.mockRestore()
  }
})
it.each(['unattested', 'closed', 'wrong vault', 'canonical alias'] as const)(
  'rejects empty feedback maintenance on a %s connection before reading reports',
  async (mutation) => {
    const { readBootConfig, writeBootConfig } = await import('../../../lib/config'),
      config = readBootConfig()
    let target = connection
    if (mutation === 'unattested') target = new (await import('better-sqlite3')).default(connection.name, { readonly: true })
    else if (mutation === 'closed') {
      target = openKnowledgeConnection(connection.name, { readonly: true })
      target.close()
    } else if (mutation === 'canonical alias') {
      const alias = join(fixture.dir, 'vault-alias')
      symlinkSync(join(fixture.dir, 'vault'), alias, 'dir')
      writeBootConfig({ ...config, vaults: [...config.vaults!, { id: 'alias', name: 'Alias', path: alias }] })
    }
    const queries = vi.spyOn(target, 'prepare')
    try {
      expect(() => enforceFeedbackLifetime(target, mutation === 'wrong vault' ? 'wrong-vault' : vaultId)).toThrow('UNTRUSTED_VAULT')
      expect(queries.mock.calls.some(([sql]) => sql.includes('FROM answer_feedback'))).toBe(false)
    } finally {
      queries.mockRestore()
      writeBootConfig(config)
      if (target !== connection && target.open) target.close()
    }
  }
)
it('rejects source-free feedback and destroys its notes immediately when the owning project is tombstoned', async () => {
  connection.prepare("INSERT INTO chat_projects(id,name,created_at,updated_at) VALUES('feedback-project','Feedback project',1,1)").run()
  connection.prepare("UPDATE conversations SET project_id='feedback-project' WHERE id='chat'").run()
  expect(await submitFeedback(input({ note: 'PROJECT_FEEDBACK_SENTINEL' }))).toMatchObject({ ok: true })
  connection.prepare("UPDATE chat_projects SET deleted_at=3 WHERE id='feedback-project'").run()
  expect(await submitFeedback(input({ note: 'DENIED_PROJECT_FEEDBACK' }))).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  enforceFeedbackLifetime(connection, vaultId)
  expect(readAnswerFeedback(connection, vaultId, 'answer')).toMatchObject([{ state: 'restricted', note: null }])
  expect(
    connection.prepare("SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[1]') LIKE 'answer_feedback:%'").get()
  ).toEqual({ n: 0 })
  connection.prepare("UPDATE chat_projects SET deleted_at=NULL WHERE id='feedback-project'").run()
  expect(readAnswerFeedback(connection, vaultId, 'answer')).toMatchObject([{ state: 'restricted', note: null }])
})
async function retainedEvidence(messageId = 'answer') {
  if (messageId !== 'answer')
    connection
      .prepare(
        "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES(?,'chat','assistant','Answer body sentinel','done',2,2)"
      )
      .run(messageId)
  const reader = createRequestReadSession(
      { connection, vaultId },
      {
        requestedHardScope: [root],
        currentSupplements: [],
        conversationId: 'chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      { query: { text: 'Does MISSING-ID-022 occur?' } }
    ),
    stop = chatStorage(connection).beginOutput(messageId, new AbortController()),
    ledger = createMessageCitationLedger(messageId, reader)
  try {
    const view = readEvidenceText(reader, root)
    ledger.register(selectedContextHit(reader, view, view.units[0]))
    ledger.register(selectedContextRangeHit(reader, view, view.units[0], 0, 8))
    const evidence = ledger.evidence(),
      messages = [{ role: 'user' as const, content: ledger.text(1) + '\n' + ledger.text(2) }],
      record = createContextPlanner(controlledContextProfile('fixture')).prepare({
        system: 'Controlled evidence',
        manifestId: reader.durable?.context.manifestId,
        messages,
        evidence,
        built: { maxOutputTokens: 1024 }
      }),
      capture = createModelEvidenceCapture({
        prepared: () => ({ record, evidence, citationScopeId: messageId }),
        guard: reader.assertCurrent,
        onAttempt: ledger.observe
      })
    await capture.wrap(async () => new Response('', { status: 200 }), 'openai')('https://example.org/model', {
      method: 'POST',
      body: JSON.stringify({ messages })
    })
    const inspection = inspectReadingEvidence(reader, ledger.acceptedSnapshots(), null)
    const dependencies = messageId === 'answer' ? null : captureEvidenceDependencies(reader, messageId, ledger.acceptedSnapshots())
    const citations = ledger.retain(ledger.citations('Original evidence.[1][2]', () => true))
    chatStorage(connection).updateMessage(messageId, {
      content: 'Original evidence.[2] Then the first range.[1]',
      citations: JSON.stringify(citations),
      status: 'done',
      context: JSON.stringify({
        ...JSON.parse(chatStorage(connection).message(messageId)!.context ?? '{}'),
        ...(dependencies ? { evidenceDependencies: dependencies } : {}),
        evidenceCoverage: { inputBasis: 'accepted_transport', readingInspection: inspection }
      })
    })
    chatStorage(connection).finishOutput(messageId, { status: 'done' })
    const ref = evidence[0].citation!.evidenceRef
    const next = evidence[1].citation!.evidenceRef
    return {
      evidenceId: ref.type === 'evidence' ? ref.evidenceId : '',
      nextEvidenceId: next.type === 'evidence' ? next.evidenceId : '',
      manifestId: reader.durable!.context.manifestId
    }
  } finally {
    ledger.close()
    stop()
    reader.release()
  }
}

async function sentWebEvidence(inherited: readonly EvidenceDependencyGraph[] = []) {
  const messageId = uuidv7()
  connection
    .prepare(
      "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES(?,'chat','assistant','Web answer','done',3,3)"
    )
    .run(messageId)
  const reader = createRequestReadSession(
      { connection, vaultId },
      {
        requestedHardScope: [],
        currentSupplements: [],
        conversationId: 'chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      }
    ),
    stop = chatStorage(connection).beginOutput(messageId, new AbortController()),
    ledger = createMessageCitationLedger(messageId, reader),
    result = {
      url: 'https://public.example.org/report',
      title: 'Public report',
      snippet: 'PUBLIC_WEB_REFERENCE_SENTINEL',
      backend: 'tavily' as const,
      rank: 1
    }
  try {
    captureWebInput(reader, result, 'search_result', [result.url], () => assertReadableUrl(result.url, connection), inherited)
    ledger.register(snippetHit(result))
    const evidence = ledger.evidence(),
      messages = [{ role: 'user' as const, content: ledger.text(1) }],
      record = createContextPlanner(controlledContextProfile('fixture')).prepare({
        system: 'Controlled web feedback',
        messages,
        evidence,
        built: { maxOutputTokens: 1024 }
      }),
      capture = createModelEvidenceCapture({
        prepared: () => ({ record, evidence, citationScopeId: messageId }),
        guard: reader.assertCurrent,
        onAttempt: ledger.observe
      })
    await capture.wrap(async () => new Response('', { status: 200 }), 'openai')('https://example.org/model', {
      method: 'POST',
      body: JSON.stringify({ messages })
    })
    const graph = ledger.dependencies(),
      citations = ledger.retain(ledger.citations('Public report.[1]', () => true))
    chatStorage(connection).updateMessage(messageId, {
      content: 'Public report.[1]',
      citations: JSON.stringify(citations),
      status: 'done',
      context: JSON.stringify({ ...JSON.parse(chatStorage(connection).message(messageId)!.context ?? '{}'), evidenceDependencies: graph })
    })
    chatStorage(connection).finishOutput(messageId, { status: 'done' })
    const ref = citations[0].binding
    if (ref?.state !== 'sent' || ref.evidenceRef.type !== 'evidence') throw new Error('SENT_WEB_EVIDENCE_REQUIRED')
    return { messageId, evidenceId: ref.evidenceRef.evidenceId, graph: structuredClone(graph), citations: structuredClone(citations) }
  } finally {
    ledger.close()
    stop()
    reader.release()
  }
}

it('accepts an actual sent web reference without fabricating native retention and keeps an evaluation case as a pending user draft', async () => {
  const { messageId, evidenceId, citations } = await sentWebEvidence(),
    before = chatStorage(connection).message(messageId)!,
    report = await submitFeedback(input({ messageId, note: 'Human web citation correction', evidenceRefs: [evidenceId] }))
  expect(citations[0].binding).toMatchObject({ state: 'sent', snapshotState: 'not_retained' })
  expect(report).toMatchObject({ ok: true })
  if (!report.ok) throw new Error('FEEDBACK_REQUIRED')
  expect(readAnswerFeedback(connection, vaultId, messageId)).toMatchObject([
    { state: 'available', persistence: 'local', evidenceRefs: [evidenceId] }
  ])
  const draft = await answerOperations.saveFeedbackEvaluationDraft({
    vaultId,
    messageId,
    feedbackId: report.data.feedbackId,
    question: 'User authored public question',
    expectedAnswer: 'User proposed answer; not gold',
    evidenceRefs: [evidenceId]
  })
  expect(draft).toMatchObject({
    ok: true,
    data: {
      state: 'available',
      draft: { state: 'draft', annotationProvenance: 'user_draft', confirmation: 'pending', evidenceRefs: [evidenceId], scope: [] }
    }
  })
  expect(chatStorage(connection).message(messageId)).toEqual(before)
  expect(count('eval_runs')).toBe(0)
})

it.each(['unknown', 'old_protocol', 'unrecorded_url', 'unobserved_send', 'foreign_vault'] as const)(
  'rejects %s web reference provenance without writing feedback',
  async (mode) => {
    const { messageId, evidenceId, graph, citations } = await sentWebEvidence()
    if (mode === 'unknown') graph.completeness = 'legacy_unknown'
    else if (mode === 'old_protocol') Object.assign(graph, { inputProtocol: 'input-lineage-v3' })
    else if (mode === 'unrecorded_url') citations[0].url = 'https://other.example.org/unrecorded'
    else if (mode === 'unobserved_send' && citations[0].binding?.state === 'sent') citations[0].binding.attempts = []
    else for (const dependency of graph.dependencies) if (dependency.parent.type === 'web_input') dependency.parent.vaultId = 'other-vault'
    connection
      .prepare('UPDATE messages SET context=?,citations=? WHERE id=?')
      .run(JSON.stringify({ evidenceDependencies: graph }), JSON.stringify(citations), messageId)
    const before = connection.prepare('SELECT total_changes() n').get()
    expect(await submitFeedback(input({ messageId, note: 'Must not be saved', evidenceRefs: [evidenceId] }))).toMatchObject({
      ok: false,
      error: { code: 'RESTRICTED' }
    })
    expect(count('answer_feedback')).toBe(0)
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  }
)

it('preserves all local ancestors of a sent web reference and rejects another message borrowing its ID', async () => {
  const ancestorId = uuidv7()
  await retainedEvidence(ancestorId)
  const ancestor = messageEvidenceDependencies(chatStorage(connection).message(ancestorId)!.context, ancestorId, connection)!,
    { messageId, evidenceId } = await sentWebEvidence([ancestor])
  connection
    .prepare(
      "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('other-answer','chat','assistant','Other answer','done',3,3)"
    )
    .run()
  expect(await submitFeedback(input({ messageId: 'other-answer', evidenceRefs: [evidenceId] }))).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(await submitFeedback(input({ messageId, evidenceRefs: [evidenceId] }))).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(count('answer_feedback')).toBe(0)
})

it('purges web feedback and pending draft bytes on actual browser exclusion and never revives them after regrant', async () => {
  const { messageId, evidenceId } = await sentWebEvidence(),
    report = await submitFeedback(input({ messageId, note: 'WEB_FEEDBACK_REVOKE_SENTINEL', evidenceRefs: [evidenceId] }))
  if (!report.ok) throw new Error('FEEDBACK_REQUIRED')
  const owner = { vaultId, messageId, feedbackId: report.data.feedbackId },
    draft = await answerOperations.saveFeedbackEvaluationDraft({
      ...owner,
      question: 'USER_WEB_DRAFT_QUESTION',
      expectedAnswer: 'USER_WEB_DRAFT_EXPECTED',
      evidenceRefs: [evidenceId]
    })
  expect(draft).toMatchObject({ ok: true, data: { state: 'available' } })
  const { installKnowledgeLifecycle } = await import('../lifecycle'),
    stop = installKnowledgeLifecycle(connection, vaultId)
  let invalidations = 0
  const off = onMainEvent('knowledge:invalidated', () => invalidations++)
  try {
    connection.prepare("INSERT INTO settings(key,value) VALUES('browser',?)").run(JSON.stringify({ proactivity: 'quiet' }))
    emit('settings:changed', {})
    expect(invalidations).toBe(0)
    expect(readAnswerFeedback(connection, vaultId, messageId)).toMatchObject([{ state: 'available' }])
    connection
      .prepare("INSERT INTO settings(key,value) VALUES('browser',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify({ aiBlockedSites: ['public.example.org'] }))
    emit('settings:changed', {})
    expect(invalidations).toBe(1)
    expect(readAnswerFeedback(connection, vaultId, messageId)).toMatchObject([{ state: 'restricted', note: null, evidenceRefs: [] }])
    expect(readFeedbackEvaluationDraft(connection, vaultId, owner)).toEqual({ state: 'restricted', draft: null })
    expect(
      connection
        .prepare(
          "SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%answer_feedback:%' OR scope_key LIKE '%feedback-evaluation-draft-v1%'"
        )
        .get()
    ).toEqual({ n: 0 })
    connection.prepare("UPDATE settings SET value='{}' WHERE key='browser'").run()
    emit('settings:changed', {})
    expect(readAnswerFeedback(connection, vaultId, messageId)).toMatchObject([{ state: 'restricted', note: null }])
    expect(readFeedbackEvaluationDraft(connection, vaultId, owner).draft).toBeNull()
  } finally {
    off()
    stop()
  }
})

it('exposes feedback only through the existing user bridge', () => {
  expect(capabilities.knowledgeHealth).toHaveProperty('submitFeedback')
  expect(capabilities.knowledgeHealth.submitFeedback).not.toHaveProperty('ai')
})

it('T061 opens the real legacy answer without inventing a ledger, source reading, or a model attempt', async () => {
  const before = connection.prepare('SELECT total_changes() n').get()
  const result = await answerOperations.answerEvidence({ vaultId, messageId: 'answer' })
  expect(result).toMatchObject({
    ok: true,
    data: {
      messageId: 'answer',
      conversationId: 'chat',
      answer: 'Answer body sentinel',
      state: 'partial',
      ledger: null,
      citations: [],
      readingInspection: null,
      attempts: [],
      supportState: 'unverified',
      feedback: []
    }
  })
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('reads frozen evaluation answer coverage from its actual transport diagnostics without changing retained evidence', async () => {
  await retainedEvidence()
  const storage = chatStorage(connection),
    metadata = JSON.parse(storage.message('answer')!.context!),
    original = readAnswerEvidence(connection, vaultId, 'answer')
  expect(original.readingInspection).not.toBeNull()
  const { evidenceCoverage, ...rest } = metadata
  storage.updateMessage('answer', {
    context: JSON.stringify({ ...rest, modelTransport: { ...rest.modelTransport, evaluationEvidenceCoverage: evidenceCoverage } })
  })
  const before = connection.prepare('SELECT total_changes() n').get(),
    actual = readAnswerEvidence(connection, vaultId, 'answer')
  expect(actual.readingInspection).toEqual(original.readingInspection)
  expect(actual.assessment).toEqual(original.assessment)
  expect(actual.citations).toEqual(original.citations)
  expect(actual.ledger).toEqual(original.ledger)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('T061 reads actual immutable citation ranges in their original answer order and reports only checked-range absence', async () => {
  const { evidenceId } = await retainedEvidence()
  await submitFeedback(input({ type: 'citation_error', note: 'My correction', evidenceRefs: [evidenceId] }))
  AnswerReadingInspectionSchema.parse(JSON.parse(chatStorage(connection).message('answer')!.context!).evidenceCoverage.readingInspection)
  const before = connection.prepare('SELECT total_changes() n').get()
  const result = await answerOperations.answerEvidence({ vaultId, messageId: 'answer' })
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('ACTUAL_ANSWER_REQUIRED')
  expect(result.data.answer).toBe('Original evidence.[2] Then the first range.[1]')
  expect(result.data.citations.map((item) => item.citation.n)).toEqual([2, 1])
  expect(result.data.citations.every((item) => item.state === 'available')).toBe(true)
  expect(result.data.citations.find((item) => item.citation.n === 1)?.snapshot).toMatchObject({
    originalText: 'Original evidence sentinel.',
    sentText: 'Original evidence sentinel.',
    sendCertification: 'message_receipt_only'
  })
  expect(result.data.ledger?.entries.map((item) => item.citationNo)).toEqual([1, 2])
  expect(result.data.readingInspection).toMatchObject({
    version: 'answer-reading-inspection-v2',
    inputs: [{ reading: { state: 'read' }, lookup: { state: 'not_searched' } }],
    checks: expect.arrayContaining([
      expect.objectContaining({
        scope: 'checked_text_range',
        sourceAbsence: 'unverified',
        identifiers: expect.arrayContaining([expect.objectContaining({ normalized: 'missing-id-022', state: 'not_contained' })])
      })
    ])
  })
  expect(result.data.supportState).toBe('unverified')
  expect(result.data.coverage[0].title).toBe('Source title sentinel')
  expect(result.data.attempts).toEqual([])
  expect(result.data.feedback).toMatchObject([{ note: 'My correction', evidenceRefs: [evidenceId] }])
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('T061 revocation clears answer, citation text, range checks and feedback from the new read surface', async () => {
  const { evidenceId } = await retainedEvidence()
  await submitFeedback(input({ note: 'REPORT_PRIVATE_SENTINEL', evidenceRefs: [evidenceId] }))
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  const before = connection.prepare('SELECT total_changes() n').get()
  const result = await answerOperations.answerEvidence({ vaultId, messageId: 'answer' })
  expect(result).toMatchObject({
    ok: true,
    data: { state: 'restricted', answer: null, ledger: null, citations: [], readingInspection: null, feedback: [] }
  })
  expect(JSON.stringify(result)).not.toMatch(/Original evidence|REPORT_PRIVATE_SENTINEL|MISSING-ID-022/i)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(chatStorage(connection).message('answer')!.content).toBe('Original evidence.[2] Then the first range.[1]')
})

it('T061 does not substitute current text or a wrong citation owner for unavailable historical evidence', async () => {
  await retainedEvidence()
  const message = chatStorage(connection).message('answer')!,
    citations = JSON.parse(message.citations!)
  citations[0].ownerId = 'wrong-current-owner'
  chatStorage(connection).updateMessage('answer', { citations: JSON.stringify(citations) })
  const result = await answerOperations.answerEvidence({ vaultId, messageId: 'answer' })
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('ACTUAL_ANSWER_REQUIRED')
  expect(result.data.citations.find((item) => item.citation.n === citations[0].n)).toMatchObject({ state: 'unavailable', snapshot: null })
})

it('T061 validates a stored reading receipt rather than exposing arbitrary context or accepting malformed completeness', async () => {
  chatStorage(connection).updateMessage('answer', {
    context: JSON.stringify({
      privatePrompt: 'CONTEXT_PRIVATE_SENTINEL',
      evidenceCoverage: {
        inputBasis: 'accepted_transport',
        readingInspection: { version: 'answer-reading-inspection-v2', inputs: [], complete: true }
      }
    })
  })
  const result = await answerOperations.answerEvidence({ vaultId, messageId: 'answer' })
  expect(result).toMatchObject({ ok: true, data: { state: 'partial', readingInspection: null } })
  expect(JSON.stringify(result)).not.toContain('CONTEXT_PRIVATE_SENTINEL')
})
it('T061 rechecks actual inherited evidence even when an answer has no final citation or inspection', async () => {
  const messageId = uuidv7()
  await retainedEvidence(messageId)
  const context = JSON.parse(chatStorage(connection).message(messageId)!.context!)
  delete context.evidenceCoverage
  chatStorage(connection).updateMessage(messageId, { citations: '[]', context: JSON.stringify(context) })
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(await answerOperations.answerEvidence({ vaultId, messageId })).toMatchObject({
    ok: true,
    data: { state: 'restricted', answer: null, citations: [] }
  })
})
it('T061 reopens immutable evidence through a genuine readonly connection without adding pins or repairing records', async () => {
  await retainedEvidence()
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  const readonlyOwner = chatStorage(readonly)
  try {
    const before = readonly.prepare('SELECT total_changes() n').get(),
      pins = readonly.prepare('SELECT count(*) n FROM index_pins').get()
    expect(readonly.readonly).toBe(true)
    const view = readAnswerEvidence(readonly, vaultId, 'answer')
    expect(view.answer).toBe('Original evidence.[2] Then the first range.[1]')
    expect(view.citations.map((item) => item.state)).toEqual(['available', 'available'])
    expect(view.readingInspection?.inputs[0].reading.state).toBe('read')
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(readonly.prepare('SELECT count(*) n FROM index_pins').get()).toEqual(pins)
  } finally {
    for (const close of [...fixture.close]) close(readonly)
    readonlyOwner.close()
    readonly.close()
  }
})

it.each([
  { vaultId: 'wrong', messageId: 'answer', code: 'VAULT_UNAVAILABLE' },
  { vaultId, messageId: 'question', code: 'NOT_FOUND' },
  { vaultId, messageId: 'missing', code: 'NOT_FOUND' }
])('T061 rejects non-owned answer reads: $code', async ({ code, ...request }) => {
  expect(await answerOperations.answerEvidence(request)).toMatchObject({ ok: false, error: { code, message: code } })
})
it.each(['citation_error', 'retrieval_omission', 'incomplete_answer', 'outdated', 'source_not_allowed', 'other'] as const)(
  'records %s on an actual answer and an unreviewed diagnostic issue without knowledge/config changes',
  async (type) => {
    const before = connection.prepare('SELECT id,title,ai_excluded,updated_at FROM sources').all(),
      settings = connection.prepare('SELECT * FROM settings').all()
    const result = await submitFeedback(input({ type, note: 'User-authored correction' }))
    expect(result).toMatchObject({ ok: true, data: { runRef: null } })
    if (!result.ok) throw new Error('EXPECTED_FEEDBACK')
    expect(
      connection
        .prepare('SELECT root_type,root_id,detector_origin,review_status,resolution FROM health_issues WHERE id=?')
        .get(result.data.issueId)
    ).toEqual({
      root_type: 'message',
      root_id: 'answer',
      detector_origin: 'human',
      review_status: 'unreviewed',
      resolution: 'open'
    })
    expect(readAnswerFeedback(connection, vaultId, 'answer')).toMatchObject([
      { ...result.data, type, note: 'User-authored correction', evidenceRefs: [], state: 'available', persistence: 'local' }
    ])
    expect(connection.prepare('SELECT id,title,ai_excluded,updated_at FROM sources').all()).toEqual(before)
    expect(connection.prepare('SELECT * FROM settings').all()).toEqual(settings)
    expect(count('rag_runs')).toBe(0)
    expect(count('eval_datasets')).toBe(0)
    expect(count('jobs')).toBe(0)
    const bytes = (
      connection.prepare("SELECT bytes FROM derived_payloads WHERE scope_key LIKE '%answer_feedback:%'").all() as { bytes: Buffer }[]
    )
      .map((row) => row.bytes.toString())
      .join('')
    expect(JSON.parse(bytes)).toBe('User-authored correction')
    for (const sentinel of ['Answer body sentinel', 'Question sentinel', 'Source title sentinel', 'Original evidence sentinel'])
      expect(bytes).not.toContain(sentinel)
    validateRagStorageUpgrade(connection)
  }
)
it('deduplicates exact repeat submissions including repeated/ref-order variations, while keeping a changed note', async () => {
  const { evidenceId, nextEvidenceId } = await retainedEvidence(),
    first = await submitFeedback(input({ note: 'correction', evidenceRefs: [evidenceId, nextEvidenceId, evidenceId] })),
    next = await submitFeedback(input({ note: 'correction', evidenceRefs: [nextEvidenceId, evidenceId] }))
  expect(first.ok).toBe(true)
  expect(next).toEqual(first)
  expect(count('answer_feedback')).toBe(1)
  expect(count('health_issues')).toBe(1)
  expect(await submitFeedback(input({ note: 'different correction', evidenceRefs: [evidenceId] }))).toMatchObject({ ok: true })
  expect(count('answer_feedback')).toBe(2)
})
it('links only a real stored run belonging to this answer', async () => {
  const { manifestId } = await retainedEvidence(),
    runId = uuidv7(),
    otherRunId = uuidv7(),
    hash = payloadHash('run fixture')
  const add =
    connection.prepare(`INSERT INTO rag_runs(id,conversation_id,message_id,original_query_hash,scope_hash,manifest_id,config_hash,intent,status,retention,availability,created_at,updated_at)
    VALUES(?,'chat',?,?,?, ?,?,'chat','complete','{}','unavailable',1,1)`)
  add.run(otherRunId, 'question', hash, hash, manifestId, hash)
  add.run(runId, 'answer', hash, hash, manifestId, hash)
  expect(await submitFeedback(input())).toMatchObject({ ok: true, data: { runRef: runId } })
  expect(count('rag_runs')).toBe(2)
})
it.each([
  ['other vault', { vaultId: 'other-vault' }],
  ['missing message', { messageId: 'missing' }],
  ['user message', { messageId: 'question' }],
  ['unknown type', { type: 'incorrect' }],
  ['oversize note', { note: 'x'.repeat(8001) }],
  ['oversize ref list', { evidenceRefs: Array(51).fill('018e0000-0000-7000-8000-000000000001') }]
])('rejects %s atomically', async (_name, extra) => {
  expect(await submitFeedback(input(extra as Parameters<typeof input>[0]))).toMatchObject({ ok: false })
  expect(count('answer_feedback')).toBe(0)
  expect(count('health_issues')).toBe(0)
})
it('accepts the exact note/ref caps and never returns unknown or revoked evidence bodies in errors', async () => {
  const { evidenceId } = await retainedEvidence()
  expect(await submitFeedback(input({ note: 'x'.repeat(8000), evidenceRefs: Array(50).fill(evidenceId) }))).toMatchObject({ ok: true })
  expect(await submitFeedback(input({ evidenceRefs: [evidenceId, uuidv7()], note: 'PRIVATE_ERROR_SENTINEL' }))).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED', message: 'RESTRICTED' }
  })
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  const denied = await submitFeedback(input({ evidenceRefs: [evidenceId], note: 'PRIVATE_ERROR_SENTINEL' }))
  expect(denied).toMatchObject({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED' } })
  expect(JSON.stringify(denied)).not.toMatch(/PRIVATE_ERROR_SENTINEL|Original evidence|Source title/)
  expect(count('answer_feedback')).toBe(1)
  expect(readAnswerFeedback(connection, vaultId, 'answer')).toMatchObject([{ state: 'restricted', note: null, evidenceRefs: [] }])
})
it('rechecks ref authority after writes and rolls back both feedback and a concurrent permission change', async () => {
  const { evidenceId } = await retainedEvidence()
  connection.exec(
    "CREATE TRIGGER feedback_revoke_probe AFTER INSERT ON answer_feedback BEGIN UPDATE sources SET ai_excluded=1 WHERE id='source'; END"
  )
  expect(await submitFeedback(input({ note: 'atomic correction', evidenceRefs: [evidenceId] }))).toMatchObject({ ok: false })
  expect(count('answer_feedback')).toBe(0)
  expect(count('health_issues')).toBe(0)
  expect(connection.prepare("SELECT ai_excluded FROM sources WHERE id='source'").get()).toEqual({ ai_excluded: 0 })
})
it('keeps incognito feedback in the actual conversation lifetime with no durable issue/note/reference rows', async () => {
  connection.prepare("UPDATE conversations SET incognito=1 WHERE id='chat'").run()
  const before = count('derived_payloads'),
    result = await submitFeedback(input({ note: 'INCOGNITO_FEEDBACK_SENTINEL' }))
  expect(result.ok).toBe(true)
  expect(readAnswerFeedback(connection, vaultId, 'answer')).toMatchObject([
    { note: 'INCOGNITO_FEEDBACK_SENTINEL', persistence: 'memory_only' }
  ])
  expect(count('answer_feedback')).toBe(0)
  expect(count('health_issues')).toBe(0)
  expect(count('derived_payloads')).toBe(before)
  chatStorage(connection).deleteConversation('chat')
  emit('chat:conversations-ended', undefined)
  expect(readAnswerFeedback(connection, vaultId, 'answer')).toEqual([])
})
it('keeps private attachment feedback memory-only even in an ordinary conversation', async () => {
  connection.exec(
    "UPDATE sources SET space='attachment',ai_excluded=1 WHERE id='source'; INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('chat','source',1)"
  )
  expect(await submitFeedback(input({ note: 'PRIVATE_ATTACHMENT_FEEDBACK' }))).toMatchObject({ ok: true })
  expect(readAnswerFeedback(connection, vaultId, 'answer')).toMatchObject([
    { persistence: 'memory_only', note: 'PRIVATE_ATTACHMENT_FEEDBACK' }
  ])
  expect(count('answer_feedback')).toBe(0)
  expect(count('health_issues')).toBe(0)
})
it('accepts a stopped answer and preserves its feedback during a later in-flight retry', async () => {
  connection.prepare("UPDATE messages SET status='stopped' WHERE id='answer'").run()
  expect(await submitFeedback(input({ note: 'Stopped before all points were covered' }))).toMatchObject({ ok: true })
  connection.prepare("UPDATE messages SET status='streaming' WHERE id='answer'").run()
  const { installKnowledgeLifecycle } = await import('../lifecycle'),
    stop = installKnowledgeLifecycle(connection, vaultId)
  try {
    expect(readAnswerFeedback(connection, vaultId, 'answer')).toMatchObject([
      { state: 'available', note: 'Stopped before all points were covered' }
    ])
    expect(await submitFeedback(input({ note: 'Still generating' }))).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  } finally {
    stop()
  }
})
it('retires feedback bytes on actual source revocation and message deletion while preserving safe receipts', async () => {
  const { evidenceId } = await retainedEvidence(),
    { installKnowledgeLifecycle } = await import('../lifecycle'),
    stop = installKnowledgeLifecycle(connection, vaultId)
  try {
    expect(await submitFeedback(input({ note: 'REVOKED_FEEDBACK_SENTINEL', evidenceRefs: [evidenceId] }))).toMatchObject({ ok: true })
    connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    emit('sources:changed', undefined)
    expect(readAnswerFeedback(connection, vaultId, 'answer')).toMatchObject([{ state: 'restricted', note: null, evidenceRefs: [] }])
    expect(connection.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%answer_feedback:%'").get()).toEqual({ n: 0 })
    expect(await submitFeedback(input({ note: 'DELETED_OWNER_FEEDBACK_SENTINEL' }))).toMatchObject({ ok: true })
    chatStorage(connection).deleteConversation('chat')
    emit('chat:conversations-ended', undefined)
    expect(readAnswerFeedback(connection, vaultId, 'answer')).toEqual([])
    expect(connection.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%answer_feedback:%'").get()).toEqual({ n: 0 })
  } finally {
    stop()
  }
})
it('reads persisted feedback on a separate readonly connection with zero writes', async () => {
  const result = await submitFeedback(input({ note: 'survives reopening' }))
  expect(result.ok).toBe(true)
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const before = readonly.prepare('SELECT total_changes() n').get()
    expect(readAnswerFeedback(readonly, vaultId, 'answer')).toMatchObject([{ note: 'survives reopening', persistence: 'local' }])
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
  } finally {
    for (const close of [...fixture.close]) close(readonly)
    readonly.close()
  }
})
it('retains the strict public input caps and has no implicit evaluation/freeze action', () => {
  expect(healthInputs.submitFeedback.safeParse({ ...input(), importToDataset: true }).success).toBe(false)
})
it('creates a feedback evaluation case only as a user-authored pending draft without gold, plans or publication', async () => {
  const save = answerOperations.saveFeedbackEvaluationDraft
  const { evidenceId } = await retainedEvidence(),
    report = await submitFeedback(input({ note: 'Review this omission', evidenceRefs: [evidenceId] }))
  if (!report.ok) throw new Error('FEEDBACK_REQUIRED')
  const before = count('eval_evidence_atoms'),
    publications = count('index_publications'),
    result = await save({
      vaultId,
      messageId: 'answer',
      feedbackId: report.data.feedbackId,
      question: 'USER_DRAFT_QUESTION',
      expectedAnswer: 'USER_DRAFT_EXPECTATION',
      evidenceRefs: [evidenceId]
    })
  expect(result).toMatchObject({
    ok: true,
    data: {
      state: 'available',
      draft: {
        state: 'draft',
        annotationProvenance: 'user_draft',
        confirmation: 'pending',
        question: 'USER_DRAFT_QUESTION',
        expectedAnswer: 'USER_DRAFT_EXPECTATION',
        evidenceRefs: [evidenceId]
      }
    }
  })
  if (!result.ok || result.data.state !== 'available') throw new Error('ACTUAL_DRAFT_REQUIRED')
  const manualForms = await import('../manualFormAuthority'),
    actor = (await import('../../device')).readCurrentUserId()!,
    manualSelector = {
      kind: 'feedbackCase',
      vaultId,
      messageId: 'answer',
      feedbackId: report.data.feedbackId,
      seed: { versionId: result.data.draft.versionId, contentHash: result.data.draft.contentHash }
    },
    manualData = { question: 'Unfinished manual question', expectedAnswer: '', evidenceRefs: [evidenceId], retained: true },
    beforeManual = (connection.prepare('SELECT total_changes() n').get() as { n: number }).n,
    captured = await manualForms.captureManualFormAuthority({ connection, vaultId }, actor, manualSelector, manualData)
  manualForms.assertManualFormLifetime({ connection, vaultId }, actor, manualSelector, captured.lifetime)
  expect(captured.parentIds.length).toBeGreaterThan(1)
  expect((connection.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(beforeManual)
  expect(count('eval_cases')).toBe(1)
  expect(count('eval_evidence_atoms')).toBe(before)
  expect(count('eval_plans')).toBe(0)
  expect(count('eval_runs')).toBe(0)
  expect(count('index_publications')).toBe(publications)
  expect(connection.prepare('SELECT state,frozen_at FROM eval_dataset_versions').all()).toEqual([{ state: 'draft', frozen_at: null }])
  expect(connection.prepare('SELECT status,expected_atom_refs,must_pass FROM eval_cases').all()).toEqual([
    { status: 'user_draft', expected_atom_refs: '[]', must_pass: 0 }
  ])
  await save({
    vaultId,
    messageId: 'answer',
    feedbackId: report.data.feedbackId,
    question: 'A separately saved new version',
    expectedAnswer: 'New expectation',
    evidenceRefs: [evidenceId]
  })
  expect((await manualForms.captureManualFormAuthority({ connection, vaultId }, actor, manualSelector, manualData)).signature).toBe(
    captured.signature
  )
})
async function evaluationDraftInput() {
  const { evidenceId, nextEvidenceId } = await retainedEvidence(),
    report = await submitFeedback(input({ evidenceRefs: [evidenceId] }))
  if (!report.ok) throw new Error('FEEDBACK_REQUIRED')
  return {
    vaultId,
    messageId: 'answer',
    feedbackId: report.data.feedbackId,
    question: 'Draft question',
    expectedAnswer: 'Human proposed answer',
    evidenceRefs: [evidenceId, nextEvidenceId]
  }
}
const evaluationDraftOwner = (input: { vaultId: string; messageId: string; feedbackId: string }) => ({
  vaultId: input.vaultId,
  messageId: input.messageId,
  feedbackId: input.feedbackId
})
it('keeps repeated draft creation idempotent and changed user text in a new version of the same dataset', async () => {
  const request = await evaluationDraftInput(),
    first = await answerOperations.saveFeedbackEvaluationDraft(request)
  if (!first.ok || first.data.state !== 'available') throw new Error('DRAFT_REQUIRED')
  const repeat = await answerOperations.saveFeedbackEvaluationDraft({ ...request, evidenceRefs: [...request.evidenceRefs].reverse() })
  expect(repeat).toEqual(first)
  expect(count('eval_cases')).toBe(1)
  const changed = await answerOperations.saveFeedbackEvaluationDraft({ ...request, expectedAnswer: 'Revised human proposal' })
  if (!changed.ok || changed.data.state !== 'available') throw new Error('DRAFT_REQUIRED')
  expect(changed.data.draft.datasetId).toBe(first.data.draft.datasetId)
  expect(changed.data.draft.version).toBe(2)
  expect(changed.data.draft.versionId).not.toBe(first.data.draft.versionId)
  expect(count('eval_cases')).toBe(2)
  expect(connection.prepare('SELECT state,frozen_at FROM eval_dataset_versions ORDER BY version').all()).toEqual([
    { state: 'draft', frozen_at: null },
    { state: 'draft', frozen_at: null }
  ])
})
it('reopens a user draft on a readonly connection without changing original questions, answers, sources or configuration', async () => {
  const request = await evaluationDraftInput(),
    before = ['messages', 'sources', 'settings'].map((table) => connection.prepare(`SELECT * FROM ${table}`).all()),
    saved = await answerOperations.saveFeedbackEvaluationDraft(request)
  expect(saved.ok).toBe(true)
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const writes = readonly.prepare('SELECT total_changes() n').get()
    expect(readFeedbackEvaluationDraft(readonly, vaultId, evaluationDraftOwner(request))).toEqual(saved.ok ? saved.data : null)
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(writes)
    expect(['messages', 'sources', 'settings'].map((table) => connection.prepare(`SELECT * FROM ${table}`).all())).toEqual(before)
  } finally {
    for (const close of [...fixture.close]) close(readonly)
    readonly.close()
  }
})
it('rejects foreign feedback owners, arbitrary references and caller freeze flags before retaining any evaluation text', async () => {
  const request = await evaluationDraftInput()
  for (const patch of [
    { vaultId: 'other' },
    { messageId: 'question' },
    { feedbackId: uuidv7() },
    { evidenceRefs: [uuidv7()] },
    { frozen: true }
  ])
    expect(await answerOperations.saveFeedbackEvaluationDraft({ ...request, ...patch })).toMatchObject({ ok: false })
  expect(count('eval_cases')).toBe(0)
  expect(count('eval_datasets')).toBe(0)
  expect(connection.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%feedback-evaluation-draft-v1%'").get()).toEqual(
    { n: 0 }
  )
})
it('never promotes memory-only feedback from incognito or a private attachment conversation to a persistent case', async () => {
  const request = await evaluationDraftInput()
  connection.prepare("UPDATE conversations SET incognito=1 WHERE id='chat'").run()
  expect(await answerOperations.saveFeedbackEvaluationDraft(request)).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  connection.prepare("UPDATE conversations SET incognito=0 WHERE id='chat'").run()
  connection.exec(
    "UPDATE sources SET space='attachment',ai_excluded=1 WHERE id='source'; INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('chat','source',1)"
  )
  expect(await answerOperations.saveFeedbackEvaluationDraft(request)).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(count('eval_cases')).toBe(0)
})
it('rolls back all draft rows and bytes if a write-time source revocation invalidates the final authorization check', async () => {
  const request = await evaluationDraftInput()
  connection.exec(
    "CREATE TRIGGER revoke_during_eval_draft AFTER INSERT ON eval_cases BEGIN UPDATE sources SET ai_excluded=1 WHERE id='source'; END"
  )
  expect(await answerOperations.saveFeedbackEvaluationDraft(request)).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(count('eval_cases')).toBe(0)
  expect(count('eval_dataset_versions')).toBe(0)
  expect(count('eval_datasets')).toBe(0)
  expect(connection.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%feedback-evaluation-draft-v1%'").get()).toEqual(
    { n: 0 }
  )
})
it('erases pending draft text after source revocation, preserves safe identities and never revives text after regrant', async () => {
  const request = await evaluationDraftInput(),
    saved = await answerOperations.saveFeedbackEvaluationDraft(request)
  if (!saved.ok || saved.data.state !== 'available') throw new Error('DRAFT_REQUIRED')
  const { installKnowledgeLifecycle } = await import('../lifecycle'),
    stop = installKnowledgeLifecycle(connection, vaultId)
  try {
    connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    emit('sources:changed', undefined)
    expect(readFeedbackEvaluationDraft(connection, vaultId, evaluationDraftOwner(request))).toEqual({ state: 'restricted', draft: null })
    expect(connection.prepare('SELECT id,availability FROM eval_cases').all()).toEqual([
      { id: saved.data.draft.caseId, availability: 'restricted' }
    ])
    expect(
      connection.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%feedback-evaluation-draft-v1%'").get()
    ).toEqual({ n: 0 })
    connection.prepare("UPDATE sources SET ai_excluded=0 WHERE id='source'").run()
    emit('sources:changed', undefined)
    expect(readFeedbackEvaluationDraft(connection, vaultId, evaluationDraftOwner(request)).draft).toBeNull()
    expect(count('eval_cases')).toBe(1)
  } finally {
    stop()
  }
})
it('clears case text when its feedback message owner ends', async () => {
  const request = await evaluationDraftInput()
  expect(await answerOperations.saveFeedbackEvaluationDraft(request)).toMatchObject({ ok: true })
  const { installKnowledgeLifecycle } = await import('../lifecycle'),
    stop = installKnowledgeLifecycle(connection, vaultId)
  try {
    chatStorage(connection).deleteConversation('chat')
    emit('chat:conversations-ended', undefined)
    expect(readFeedbackEvaluationDraft(connection, vaultId, evaluationDraftOwner(request))).toEqual({ state: 'restricted', draft: null })
    expect(
      connection.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%feedback-evaluation-draft-v1%'").get()
    ).toEqual({ n: 0 })
  } finally {
    stop()
  }
})
it('does not expose case text when the stored draft content hash cannot be verified', async () => {
  const request = await evaluationDraftInput()
  expect(await answerOperations.saveFeedbackEvaluationDraft(request)).toMatchObject({ ok: true })
  connection.prepare('UPDATE eval_dataset_versions SET collection_hash=?').run('0'.repeat(64))
  expect(readFeedbackEvaluationDraft(connection, vaultId, evaluationDraftOwner(request))).toEqual({ state: 'unavailable', draft: null })
})
it('still erases a soft-deleted dataset draft when its source is revoked', async () => {
  const request = await evaluationDraftInput()
  expect(await answerOperations.saveFeedbackEvaluationDraft(request)).toMatchObject({ ok: true })
  connection.prepare('UPDATE eval_datasets SET deleted_at=3').run()
  const { installKnowledgeLifecycle } = await import('../lifecycle'),
    stop = installKnowledgeLifecycle(connection, vaultId)
  try {
    connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    emit('sources:changed', undefined)
    expect(
      connection.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%feedback-evaluation-draft-v1%'").get()
    ).toEqual({ n: 0 })
  } finally {
    stop()
  }
})
it('preserves all submitted UTF-16 units including the exact 8000-unit JSON-escape boundary', async () => {
  const note = '\ud800'.repeat(8000)
  expect(await submitFeedback(input({ note }))).toMatchObject({ ok: true })
  expect(readAnswerFeedback(connection, vaultId, 'answer')[0].note).toBe(note)
})
it('validates metadata once per synchronous feedback batch while retaining live per-ref authorization', async () => {
  const { evidenceId } = await retainedEvidence()
  for (let index = 0; index < 6; index++)
    expect(await submitFeedback(input({ note: `Separate report ${index}`, evidenceRefs: [evidenceId] }))).toMatchObject({ ok: true })
  const observed = vi.spyOn(connection, 'prepare'),
    scans = () => observed.mock.calls.filter(([sql]) => /\bFROM retrieval_projections\s*$/i.test(sql)).length
  try {
    expect(connection.transaction(() => readAnswerFeedback(connection, vaultId, 'answer'))()).toHaveLength(6)
    expect(scans()).toBe(1)
    observed.mockClear()
    connection.transaction(() => enforceFeedbackLifetime(connection, vaultId))()
    expect(scans()).toBe(1)
    connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    expect(readAnswerFeedback(connection, vaultId, 'answer').every((record) => record.state === 'restricted' && record.note === null)).toBe(
      true
    )
  } finally {
    observed.mockRestore()
  }
})
