import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fixture = vi.hoisted(() => ({ directory: '', connection: null as Database.Database | null }))
vi.mock('electron', () => ({
  app: { getAppPath: () => fixture.directory, getLocale: () => 'en' },
  nativeTheme: {},
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('../../../db', () => ({ getSqlite: () => fixture.connection, getDb: () => drizzle(fixture.connection!) }))
vi.mock('electron-log/main', () => ({ default: { warn() {} } }))

beforeEach(async () => {
  vi.resetModules()
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-evaluation-chat-control-'))
  mkdirSync(join(fixture.directory, 'out/main/chunks'), { recursive: true })
  // These are build-identity inputs, not a fake executed chat/model or a quality
  // result. The control owner uses the actual filesystem receipt implementation.
  writeFileSync(join(fixture.directory, 'out/main/index.js'), 'require("./chunks/pipeline.js")')
  writeFileSync(join(fixture.directory, 'out/main/chunks/pipeline.js'), 'exports.version = "engineering-build-A"')
  const { openKnowledgeConnection } = await import('../../../db/knowledgeConnection')
  fixture.connection = openKnowledgeConnection(join(fixture.directory, 'settings.db'))
  fixture.connection.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
})
afterEach(() => {
  fixture.connection?.close()
  fixture.connection = null
  rmSync(fixture.directory, { recursive: true, force: true })
})

const api = () => import('../evaluationChatControl')
const referenceTime = 1794153600000

it('captures frozen real chat controls without a write, a clock refresh or any private environment body', async () => {
  const { captureEvaluationChatControl } = await api(),
    before = fixture.connection!.prepare('SELECT total_changes() n').get(),
    capture = captureEvaluationChatControl({ referenceTime })
  expect(capture.descriptor).toMatchObject({
    version: 'knowledge-chat-evaluation-v1',
    conversation: 'fresh_persistent_per_cell',
    history: 'frozen_case_questions_only',
    userCard: 'excluded',
    learner: 'excluded',
    memory: 'excluded',
    learningWrites: 'disabled',
    knowledgeWrites: 'disabled',
    externalActions: 'disabled',
    mcp: 'disabled',
    web: 'off',
    nativeSupplements: 'none',
    knowledgeRead: 'frozen_manifest',
    citations: 'production_message_ledger',
    referenceTime
  })
  expect(capture.descriptor.pipelineHash).toMatch(/^[a-f0-9]{64}$/)
  expect(capture.descriptor.inputEnvironmentHash).toMatch(/^[a-f0-9]{64}$/)
  expect(JSON.stringify(capture.descriptor)).not.toContain(fixture.directory)
  capture.assertCurrent()
  expect(captureEvaluationChatControl({ referenceTime }).descriptor).toEqual(capture.descriptor)
  expect(fixture.connection!.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('invalidates a captured environment after an actual language or AI setting changes', async () => {
  const { captureEvaluationChatControl } = await api(),
    { getSettings, setSettings } = await import('../../settings'),
    before = captureEvaluationChatControl({ referenceTime })
  setSettings({ language: 'zh-CN' })
  expect(() => before.assertCurrent()).toThrow('EVALUATION_CHAT_ENVIRONMENT_CHANGED')
  const language = captureEvaluationChatControl({ referenceTime })
  expect(language.descriptor.inputEnvironmentHash).not.toBe(before.descriptor.inputEnvironmentHash)
  setSettings({ ai: { ...getSettings().ai, effort: 'low' } })
  expect(() => language.assertCurrent()).toThrow('EVALUATION_CHAT_ENVIRONMENT_CHANGED')
})

it('keeps cosmetic settings outside the frozen generation environment', async () => {
  const { captureEvaluationChatControl } = await api(),
    { setSettings } = await import('../../settings'),
    capture = captureEvaluationChatControl({ referenceTime })
  setSettings({ theme: 'dark', sidebarCollapsed: true })
  capture.assertCurrent()
  expect(captureEvaluationChatControl({ referenceTime }).descriptor).toEqual(capture.descriptor)
})

it('does not certify replaced compiled code as this already loaded pipeline, including A-to-B-to-A restoration', async () => {
  const { captureEvaluationChatControl } = await api(),
    capture = captureEvaluationChatControl({ referenceTime }),
    chunk = join(fixture.directory, 'out/main/chunks/pipeline.js')
  writeFileSync(chunk, 'exports.version = "engineering-build-B"')
  expect(() => capture.assertCurrent()).toThrow('EVALUATION_CHAT_PIPELINE_CHANGED')
  expect(() => captureEvaluationChatControl({ referenceTime })).toThrow('EVALUATION_CHAT_PIPELINE_CHANGED')
  writeFileSync(chunk, 'exports.version = "engineering-build-A"')
  expect(() => captureEvaluationChatControl({ referenceTime })).toThrow('EVALUATION_CHAT_PIPELINE_CHANGED')
})

it('refuses evaluation when its compiled pipeline was unavailable at module loading', async () => {
  rmSync(join(fixture.directory, 'out'), { recursive: true })
  const { captureEvaluationChatControl } = await api()
  expect(() => captureEvaluationChatControl({ referenceTime })).toThrow('EVALUATION_CHAT_PIPELINE_UNAVAILABLE')
  mkdirSync(join(fixture.directory, 'out/main'), { recursive: true })
  writeFileSync(join(fixture.directory, 'out/main/index.js'), 'exports.lateBuild = true')
  expect(() => captureEvaluationChatControl({ referenceTime })).toThrow('EVALUATION_CHAT_PIPELINE_UNAVAILABLE')
})
