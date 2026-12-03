import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { controlledContextProfile } from '../ai/__tests__/contextBudgetFixture'

interface Tab {
  id: string
  sourceId: string
  captureScope: string
  pageScope: string
  scope: string
  url: string
  incognito: boolean
  view: { webContents: { getURL(): string; getTitle(): string; isDestroyed(): boolean } }
}
const fixture = vi.hoisted(() => ({
  directory: '',
  db: null as ReturnType<typeof drizzle> | null,
  connection: null as Database.Database | null,
  tabs: [] as Tab[],
  active: '',
  calls: [] as string[],
  beforeReturn: null as null | (() => void),
  beforeOcrReturn: null as null | (() => void),
  chat: false,
  chatReply: 'ACTUAL_SCREENSHOT_REPLY_SENTINEL'
}))
vi.mock('../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => fixture.db,
  getSqlite: () => fixture.connection,
  dataDir: () => join(fixture.directory, 'data'),
  assetsDir: () => join(fixture.directory, 'data/assets'),
  onDatabaseClosing: () => () => {}
}))
vi.mock('electron', () => {
  const pixels = (bytes: Buffer) => ({
    getSize: () => ({ width: 800, height: 600 }),
    getScaleFactors: () => [1],
    toPNG: () => bytes,
    toDataURL: () => 'data:image/png;base64,' + bytes.toString('base64'),
    crop: () => pixels(Buffer.concat([bytes, Buffer.from(':actual-crop')])),
    isEmpty: () => false
  })
  return {
    app: {
      getPath: () => fixture.directory,
      getAppPath: () => process.cwd(),
      getLocale: () => 'en',
      isPackaged: false,
      on() {},
      once() {}
    },
    nativeImage: { createFromBuffer: pixels, createFromDataURL: (value: string) => pixels(Buffer.from(value.split(',')[1], 'base64')) },
    nativeTheme: {},
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { on() {}, handle() {} }
  }
})
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../browser/manager', () => ({
  getTab: (id?: string) => fixture.tabs.find((tab) => tab.id === (id ?? fixture.active)),
  isSensitive: (id: string) => {
    const tab = fixture.tabs.find((tab) => tab.id === id)
    return !tab || tab.incognito
  },
  beginCaptureFreeze: async () => ({ getScaleFactors: () => [1], toPNG: () => Buffer.from('retained-pixels:' + fixture.active) }),
  endCaptureFreeze: async () => {},
  browserState: () => ({ tabs: [] })
}))
vi.mock('../browser/pages', () => ({ saveTab: async (id: string) => fixture.tabs.find((tab) => tab.id === id)!.sourceId }))
vi.mock('../recognize', () => ({
  recognizingSources: () => [],
  recognizeRegion: async () => null,
  recognizeRegionDetailed: async () => {
    fixture.beforeOcrReturn?.()
    return { text: 'ACTUAL_OCR_RESULT_SENTINEL', blocks: [], engine: 'isolated-local-region-fixture' }
  }
}))
vi.mock('../ai/model', async (original) => {
  const actual = await original<typeof import('../ai/model')>()
  return {
    buildModel: (options: Parameters<typeof actual.buildModel>[0]) => ({
      ...actual.buildModel({
        ...options,
        fetch: async (_input, init) => {
          fixture.calls.push(JSON.stringify(JSON.parse(String(init?.body)).messages))
          fixture.beforeReturn?.()
          const chunk = {
              id: 'capture-' + fixture.calls.length,
              object: 'chat.completion.chunk',
              created: 1,
              model: 'fixture',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'capture-cue',
                        type: 'function',
                        function: { name: 'submit', arguments: JSON.stringify({ cue: 'ACTUAL_CAPTURE_CUE' }) }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            },
            end = {
              ...chunk,
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
            }
          if (fixture.chat) {
            chunk.choices[0].delta = { role: 'assistant', content: fixture.chatReply } as never
            end.choices[0].finish_reason = 'stop'
          }
          return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, {
            headers: { 'content-type': 'text/event-stream' }
          })
        }
      }),
      contextProfile: controlledContextProfile('fixture')
    })
  }
})
vi.mock('../ai/embedding', async (original) => ({ ...(await original<object>()), isReady: async () => false }))

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../db/derivedPayloads'
import { closeProfileDb } from '../../db/profile'
import { onMainEvent } from '../../events'
import { getSettings, setSettings } from '../settings'
import { newId } from '../../lib/ids'
import * as capture from '../browser/capture'
import { recordPageReadingOutput } from '../browser/pageEvidence'
import { captureRootMetadataDependencies, noteEvidenceDependencyGraphs } from '../ai/evidenceDependencies'
import { currentRepresentationVault } from '../ai/requestReader'
import { protectSourceEvidence } from '../sourceEvidence'
import { canUseNote } from '../notePrivacy'
import { loadDoc } from '../docs'
import { stopJobsAndWait } from '../jobs'
import { fromBrowserCapture } from '../mistakeEntries'
import { captureMistakeEvidence } from '../mistakesPrivacy'
import { send, stopAll, listMessages } from '../ai/chat'
import { listConcepts, conceptEvidenceGraph } from '../learner'
import { setMemorySettings } from '../memory'
import { stopMemoryLearning } from '../memoryLearn'

let db: Database.Database
const ids: string[] = [],
  stops: (() => void)[] = [],
  rect = { x: 0, y: 0, w: 0.5, h: 0.5 }
function source(id: string, url: string | null = null): void {
  db.prepare("INSERT INTO sources(id,title,kind,url,accessed_at,created_at,updated_at) VALUES(?,?,'web',?,1,1,1)").run(id, id, url)
}
function setParent(id: string, parent: string): void {
  const graph = captureRootMetadataDependencies(
    currentRepresentationVault(),
    newId(),
    { vaultId: 'capture-fixture', entityType: 'source', entityId: parent },
    { view: 'real_stored_capture_source' }
  )
  db.transaction(() => protectSourceEvidence(id, graph))()
}
function tab(id: string): void {
  const t: Tab = {
    id,
    sourceId: id,
    url: `https://${id}.example.test/page`,
    scope: 'media-' + id,
    captureScope: 'frame-' + id,
    pageScope: newId(),
    incognito: false,
    view: { webContents: { getURL: () => t.url, getTitle: () => id, isDestroyed: () => false } }
  }
  fixture.tabs.push(t)
  source(id, t.url)
  source(id + '-parent')
  setParent(id, id + '-parent')
  fixture.active = id
}
async function excerpt(id: string) {
  fixture.active = id
  const frame = await capture.begin()
  ids.push(frame.id)
  const result = await capture.recognize(frame.id, rect)
  capture.prepare(frame.id, true)
  return { frame, result, entry: { id: frame.id, text: 'USER_EDITED_CAPTURE_' + id } }
}
function snapshot() {
  return ['notes', 'note_docs', 'note_updates', 'proposals', 'activity'].map((name) => db.prepare(`SELECT * FROM ${name}`).all())
}
function revoke(id: string) {
  db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(id)
}

beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-browser-capture-deps-'))
  mkdirSync(join(fixture.directory, 'data'))
  db = openKnowledgeConnection(join(fixture.directory, 'data/jiwei.db'))
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  fixture.connection = db
  fixture.db = drizzle(db)
  migrate(fixture.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'data'),
      vaults: [{ id: 'capture-fixture', name: 'Capture', path: join(fixture.directory, 'data') }]
    })
  )
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,models,model_caps,created_at,updated_at) VALUES('fixture','ollama','Fixture','http://127.0.0.1:1','[\"fixture\"]','{\"fixture\":{\"reportedContext\":1000000}}',1,1)"
  ).run()
  setSettings({ ai: { ...getSettings().ai, chat: { providerId: 'fixture', model: 'fixture' } } })
  fixture.tabs = []
  fixture.active = ''
  fixture.calls = []
  fixture.beforeReturn = null
  fixture.beforeOcrReturn = null
  fixture.chat = false
  fixture.chatReply = 'ACTUAL_SCREENSHOT_REPLY_SENTINEL'
})
afterEach(async () => {
  stopAll()
  stopMemoryLearning()
  for (const id of ids.splice(0)) await capture.release(id)
  for (const stop of stops.splice(0)) stop()
  await stopJobsAndWait()
  closeProfileDb()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('T056 screenshot capture checks an existing source ancestor before local OCR starts', async () => {
  tab('first')
  const frame = await capture.begin()
  ids.push(frame.id)
  revoke('first-parent')
  await expect(capture.recognize(frame.id, rect)).rejects.toThrow()
})

it('T056 screenshot origins survive same-document navigation and expire only with the actual document', async () => {
  tab('first')
  source('generated-parent')
  const current = fixture.tabs[0],
    opened = currentRepresentationVault(),
    graph = captureRootMetadataDependencies(
      opened,
      newId(),
      { vaultId: opened.vaultId, entityType: 'source', entityId: 'generated-parent' },
      { view: 'delivered_reading_pixels' }
    )
  recordPageReadingOutput({ tabId: current.id, scope: current.pageScope, url: current.url }, opened, graph)
  current.captureScope = newId()
  current.url += '#later'
  revoke('generated-parent')
  await expect(capture.begin()).rejects.toThrow()
  current.pageScope = newId()
  const fresh = await capture.begin()
  ids.push(fresh.id)
})

it('T056 screenshot capture discards an OCR result when its frozen source ancestry is revoked', async () => {
  tab('first')
  const frame = await capture.begin()
  ids.push(frame.id)
  fixture.beforeOcrReturn = () => revoke('first-parent')
  await expect(capture.recognize(frame.id, rect)).rejects.toThrow()
})

it('T056 switching the actual vault while capturePage is pending cannot bind old pixels to the new owner', async () => {
  tab('first')
  const other = openKnowledgeConnection(join(fixture.directory, 'other.db')),
    pending = capture.begin()
  fixture.connection = other
  try {
    await expect(pending).rejects.toThrow()
  } finally {
    fixture.connection = db
    other.close()
  }
})

it('T056 released screenshots discard late OCR without saving a source', async () => {
  tab('first')
  const frame = await capture.begin()
  ids.push(frame.id)
  fixture.beforeOcrReturn = () => {
    void capture.release(frame.id)
  }
  await expect(capture.recognize(frame.id, rect)).rejects.toThrow()
  expect(() => capture.prepare(frame.id)).toThrow()
})

it('T056 screenshot chat pins main-owned pixels and ancestors while retaining edited OCR text across release', async () => {
  tab('first')
  const first = await excerpt('first'),
    edited = { ...first.result.anchor, quote: 'User corrected OCR' },
    input = capture.inputForChat(first.frame.id, { images: [first.result.image], anchor: edited, context: { targets: [edited] } })
  fixture.tabs[0].captureScope = newId()
  fixture.tabs[0].url += '#next'
  await capture.release(first.frame.id)
  expect(() => input.assertCurrent()).not.toThrow()
  expect(
    input.graph.dependencies.some((edge) => edge.parent.type === 'root_metadata' && edge.parent.rootRef.entityId === 'first-parent')
  ).toBe(true)
  revoke('first-parent')
  expect(() => input.assertCurrent()).toThrow()
})

it.each(['pixels', 'anchor', 'target', 'extra-image', 'missing-image'])(
  'T056 screenshot chat rejects a mismatched %s before accepting a proof',
  async (kind) => {
    tab('first')
    const first = await excerpt('first'),
      other = { ...first.result.anchor, parentId: 'unrelated' },
      request = {
        images:
          kind === 'missing-image'
            ? []
            : kind === 'extra-image'
              ? [first.result.image, first.result.image]
              : [kind === 'pixels' ? 'data:image/png;base64,Zm9yZ2Vk' : first.result.image],
        anchor: kind === 'anchor' ? other : first.result.anchor,
        context: { targets: [kind === 'target' ? other : first.result.anchor] }
      }
    expect(() => capture.inputForChat(first.frame.id, request)).toThrow('BROWSER_CAPTURE_REQUEST_MISMATCH')
  }
)

it('T056 screenshot mistake input preserves delivered reading ancestors independently of the page source', async () => {
  tab('first')
  source('generated-parent')
  const current = fixture.tabs[0],
    opened = currentRepresentationVault()
  recordPageReadingOutput(
    { tabId: current.id, scope: current.pageScope, url: current.url },
    opened,
    captureRootMetadataDependencies(
      opened,
      newId(),
      { vaultId: opened.vaultId, entityType: 'source', entityId: 'generated-parent' },
      { view: 'actual-delivered-reading' }
    )
  )
  const first = await excerpt('first'),
    result = await fromBrowserCapture(first.frame.id),
    input = captureMistakeEvidence(result.items[0].id)
  expect(input).not.toBeNull()
  expect(
    input!.graph.dependencies.some((edge) => edge.parent.type === 'root_metadata' && edge.parent.rootRef.entityId === 'generated-parent')
  ).toBe(true)
  revoke('generated-parent')
  expect(captureMistakeEvidence(result.items[0].id)).toBeNull()
})

it('T056 screenshot sends actual pixels through chat and omits the quoted user turn and reply after ancestor revocation', async () => {
  tab('first')
  db.prepare('UPDATE providers SET model_caps=?').run(JSON.stringify({ fixture: { reportedContext: 1000000, vision: true } }))
  const first = await excerpt('first')
  fixture.chat = true
  const base = { providerId: 'fixture', model: 'fixture', effort: 'off' as const, scope: { type: 'none' as const }, web: 'off' as const }
  fixture.chatReply = 'Independent general reply'
  const general = send({ ...base, conversationId: null, text: 'Open an independent conversation' })
  await vi.waitFor(() =>
    expect((db.prepare('SELECT status FROM messages WHERE id=?').get(general.assistantMessageId) as { status: string }).status).toBe('done')
  )
  fixture.calls = []
  fixture.chatReply = 'ACTUAL_SCREENSHOT_REPLY_SENTINEL'
  const turn = send({
    ...base,
    conversationId: general.conversation.id,
    text: 'QUOTED_CAPTURE_USER_SENTINEL',
    images: [first.result.image],
    anchor: first.result.anchor,
    context: { targets: [first.result.anchor], browserCaptureId: first.frame.id }
  })
  await vi.waitFor(() =>
    expect(db.prepare('SELECT status,error FROM messages WHERE id=?').get(turn.assistantMessageId)).toEqual({ status: 'done', error: null })
  )
  expect(fixture.calls).toHaveLength(1)
  expect(fixture.calls[0]).toContain(first.result.image)
  const raw = db.prepare('SELECT context FROM messages WHERE id IN (?,?)').all(turn.userMessage.id, turn.assistantMessageId) as {
    context: string
  }[]
  for (const message of raw) expect(message.context).toContain('first-parent')
  await capture.release(first.frame.id)
  revoke('first-parent')
  const next = send({ ...base, conversationId: turn.conversation.id, text: 'Start a separate topic.', context: { targets: [] } })
  await vi.waitFor(() =>
    expect((db.prepare('SELECT status FROM messages WHERE id=?').get(next.assistantMessageId) as { status: string }).status).toBe('done')
  )
  expect(fixture.calls).toHaveLength(2)
  expect(fixture.calls[1]).not.toContain('QUOTED_CAPTURE_USER_SENTINEL')
  expect(fixture.calls[1]).not.toContain('ACTUAL_SCREENSHOT_REPLY_SENTINEL')
  expect(fixture.calls[1].includes('Some earlier messages were omitted')).toBe(true)
  expect(listMessages(turn.conversation.id).find((message) => message.id === next.assistantMessageId)).toMatchObject({
    historyOmissions: { omittedMessages: 2, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }
  })
  expect(db.prepare('SELECT content FROM messages WHERE id=?').get(turn.assistantMessageId)).toEqual({
    content: 'ACTUAL_SCREENSHOT_REPLY_SENTINEL'
  })
})

it('T056 screenshot chat discards a late reply when a frozen ancestor is revoked during model transport', async () => {
  tab('first')
  db.prepare('UPDATE providers SET model_caps=?').run(JSON.stringify({ fixture: { reportedContext: 1000000, vision: true } }))
  const first = await excerpt('first')
  fixture.chat = true
  fixture.beforeReturn = () => revoke('first-parent')
  const turn = send({
    conversationId: null,
    kind: 'inline',
    text: 'Inspect this frame',
    providerId: 'fixture',
    model: 'fixture',
    effort: 'off',
    scope: { type: 'none' },
    web: 'off',
    images: [first.result.image],
    anchor: first.result.anchor,
    context: { targets: [first.result.anchor], browserCaptureId: first.frame.id }
  })
  await vi.waitFor(() =>
    expect((db.prepare('SELECT status FROM messages WHERE id=?').get(turn.assistantMessageId) as { status: string }).status).toBe('error')
  )
  expect(fixture.calls).toHaveLength(1)
  expect(db.prepare('SELECT content FROM messages WHERE id=?').get(turn.assistantMessageId)).toEqual({ content: '' })
})

it.each(['before', 'during', 'allowed'] as const)(
  'T056 screenshot query-planning input is guarded when ancestor access changes %s the followup',
  async (timing) => {
    tab('first')
    fixture.chat = true
    db.prepare('UPDATE providers SET model_caps=?').run(JSON.stringify({ fixture: { reportedContext: 1000000, vision: true } }))
    const base = { providerId: 'fixture', model: 'fixture', effort: 'off' as const, scope: { type: 'none' as const }, web: 'off' as const },
      first = await excerpt('first'),
      general = send({ ...base, conversationId: null, text: 'An independent conversation.' })
    await vi.waitFor(() =>
      expect((db.prepare('SELECT status FROM messages WHERE id=?').get(general.assistantMessageId) as { status: string }).status).toBe(
        'done'
      )
    )
    const captured = send({
      ...base,
      conversationId: general.conversation.id,
      text: 'Explain Epistemology from this screenshot.',
      images: [first.result.image],
      anchor: first.result.anchor,
      context: { targets: [first.result.anchor], browserCaptureId: first.frame.id }
    })
    await vi.waitFor(() =>
      expect((db.prepare('SELECT status FROM messages WHERE id=?').get(captured.assistantMessageId) as { status: string }).status).toBe(
        'done'
      )
    )
    const sent = fixture.calls.length
    if (timing === 'before') revoke('first-parent')
    if (timing === 'during') fixture.beforeReturn = () => revoke('first-parent')
    const next = send({ ...base, conversationId: general.conversation.id, text: '刚才的内容再解释一下。', context: { targets: [] } })
    await vi.waitFor(() =>
      expect((db.prepare('SELECT status FROM messages WHERE id=?').get(next.assistantMessageId) as { status: string }).status).toBe(
        timing === 'allowed' ? 'done' : 'error'
      )
    )
    expect(fixture.calls).toHaveLength(sent + (timing === 'before' ? 0 : 1))
    if (timing === 'allowed')
      expect((db.prepare('SELECT context FROM messages WHERE id=?').get(next.assistantMessageId) as { context: string }).context).toContain(
        'first-parent'
      )
  }
)

it('T056 screenshot explanation concept signals inherit the actual reading pixels rather than only the saved page', async () => {
  tab('first')
  source('generated-parent')
  const current = fixture.tabs[0],
    opened = currentRepresentationVault()
  recordPageReadingOutput(
    { tabId: current.id, scope: current.pageScope, url: current.url },
    opened,
    captureRootMetadataDependencies(
      opened,
      newId(),
      { vaultId: opened.vaultId, entityType: 'source', entityId: 'generated-parent' },
      { view: 'delivered-reading-concept' }
    )
  )
  const first = await excerpt('first'),
    anchor = { ...first.result.anchor, quote: 'Epistemology' }
  setMemorySettings({ autoLearn: true })
  fixture.chat = true
  db.prepare('UPDATE providers SET model_caps=?').run(JSON.stringify({ fixture: { reportedContext: 1000000, vision: true } }))
  const turn = send({
    conversationId: null,
    kind: 'inline',
    text: 'Explain this concept',
    skill: 'explain-concept',
    providerId: 'fixture',
    model: 'fixture',
    effort: 'off',
    scope: { type: 'none' },
    web: 'off',
    images: [first.result.image],
    anchor,
    context: { targets: [anchor], browserCaptureId: first.frame.id }
  })
  await vi.waitFor(() =>
    expect((db.prepare('SELECT status FROM messages WHERE id=?').get(turn.assistantMessageId) as { status: string }).status).toBe('done')
  )
  const concept = listConcepts().find((concept) => concept.name === 'Epistemology')!
  expect(concept).toBeDefined()
  const graph = conceptEvidenceGraph(concept.id)!
  expect(
    graph.dependencies.some((edge) => edge.parent.type === 'root_metadata' && edge.parent.rootRef.entityId === 'generated-parent')
  ).toBe(true)
  revoke('generated-parent')
  expect(conceptEvidenceGraph(concept.id)).toBeNull()
})

it('T056 screenshot saving denies a revoked second input before generating a cue', async () => {
  tab('first')
  tab('second')
  const first = await excerpt('first'),
    second = await excerpt('second'),
    before = snapshot()
  revoke('second-parent')
  await expect(capture.save([first.entry, second.entry], null)).rejects.toThrow()
  expect(fixture.calls).toEqual([])
  expect(snapshot()).toEqual(before)
})

it('T056 screenshot saving drops a late cue after any actual input ancestor is revoked', async () => {
  tab('first')
  tab('second')
  const first = await excerpt('first'),
    second = await excerpt('second'),
    before = snapshot()
  fixture.beforeReturn = () => revoke('second-parent')
  await expect(capture.save([first.entry, second.entry], null)).rejects.toThrow()
  expect(fixture.calls).toHaveLength(1)
  expect(snapshot()).toEqual(before)
})

it('T056 screenshot cue authorization is rechecked before its first transport starts', async () => {
  tab('first')
  const first = await excerpt('first'),
    before = snapshot(),
    pending = capture.save([first.entry], null)
  revoke('first-parent')
  await expect(pending).rejects.toThrow()
  expect(fixture.calls).toEqual([])
  expect(snapshot()).toEqual(before)
})

it('T056 a saved multi-page excerpt has complete ancestry from every frozen input and retains each original site', async () => {
  tab('first')
  tab('second')
  const first = await excerpt('first'),
    second = await excerpt('second'),
    saved = await capture.save([first.entry, second.entry], null)
  expect(canUseNote(saved.noteId, null, db)).toBe(true)
  const graphs = noteEvidenceDependencyGraphs(db, saved.noteId),
    local = payloadHash(loadDoc(saved.noteId)),
    roots = graphs.flatMap((graph) =>
      graph.dependencies.flatMap((edge) => (edge.parent.type === 'root_metadata' ? [edge.parent.rootRef.entityId] : []))
    )
  expect(roots).toEqual(expect.arrayContaining(['first', 'second', 'first-parent', 'second-parent']))
  const ops = JSON.parse((db.prepare('SELECT ops FROM proposals WHERE id=?').get(saved.proposalId) as { ops: string }).ops),
    receipt = ops.browserCapture,
    answer = [first, second]
      .map(
        (item) =>
          `${item.entry.text}\n\n[${item.result.title}](jiwei://source/${item.result.sourceId}) · ${item.result.url} · ${new Date(item.result.capturedAt).toISOString()}`
      )
      .join('\n\n---\n\n')
  expect(receipt.snapshots.map((item: { sourceId: string }) => item.sourceId)).toEqual(['first', 'second'])
  for (const [i, item] of [first, second].entries())
    expect(receipt.snapshots[i]).toMatchObject({
      captureId: item.frame.id,
      url: item.result.url,
      capturedAt: item.result.capturedAt,
      frameHash: payloadHash(Buffer.from('retained-pixels:' + item.result.tabId)),
      cropHash: payloadHash(Buffer.from(item.result.image.split(',')[1], 'base64')),
      recognitionHash: payloadHash(JSON.stringify(item.result.recognition)),
      editedTextHash: payloadHash(item.entry.text)
    })
  const wire = JSON.parse(fixture.calls[0]) as { role: string; content: string }[]
  expect(receipt.cueStep).toEqual({
    systemHash: payloadHash(wire.find((message) => message.role === 'system')!.content),
    promptHash: payloadHash(wire.find((message) => message.role === 'user')!.content),
    resultHash: payloadHash(JSON.stringify({ cue: 'ACTUAL_CAPTURE_CUE' }))
  })
  expect(ops.browserCapturePayloadHash).toBe(
    payloadHash(JSON.stringify({ noteId: saved.noteId, cue: 'ACTUAL_CAPTURE_CUE', answer, receipt }))
  )
  source('independent')
  setParent('second', 'independent')
  revoke('second-parent')
  expect(canUseNote(saved.noteId, null, db)).toBe(false)
  expect(payloadHash(loadDoc(saved.noteId))).toBe(local)
})

it.each(['graph', 'commit'])(
  'T056 screenshot %s failure rolls output and success events back while retaining retryable captures',
  async (failure) => {
    tab('first')
    const first = await excerpt('first'),
      before = snapshot(),
      events: string[] = []
    for (const name of ['notes:changed', 'docs:updated', 'proposals:changed'] as const)
      stops.push(onMainEvent(name, () => events.push(name)))
    if (failure === 'graph')
      db.exec(
        "CREATE TEMP TRIGGER fail_capture BEFORE UPDATE ON proposals WHEN json_type(NEW.ops,'$.evidenceDependencies') IS NOT NULL BEGIN SELECT RAISE(ABORT,'capture graph failure'); END"
      )
    else
      db.exec(
        "CREATE TABLE failed_capture(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_capture AFTER INSERT ON note_updates BEGIN INSERT INTO failed_capture VALUES('missing'); END"
      )
    await expect(capture.save([first.entry], null)).rejects.toThrow()
    expect(snapshot()).toEqual(before)
    expect(events).toEqual([])
    expect(capture.prepare(first.frame.id)).toBeTruthy()
    db.exec('DROP TRIGGER fail_capture')
    const retry = await capture.save([first.entry], null)
    expect(canUseNote(retry.noteId, null, db)).toBe(true)
    expect(db.prepare('SELECT sum(input_tokens) n FROM ai_usage').get()).toEqual({ n: 20 })
  }
)
