import { app } from 'electron'
import { join } from 'node:path'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { captureCompiledWorkerBuild } from '../../lib/workerBuild'
import { getSettings } from '../settings'

// Pin the build when this module is loaded. A later on-disk build must not be
// described as code already loaded in this process. Missing build resources
// disable evaluation controls only; ordinary chat remains available.
const loadedBuild = (() => {
  try {
    return captureCompiledWorkerBuild(join(app.getAppPath(), 'out/main/index.js'))
  } catch {
    return null
  }
})()

function currentLoadedBuild(streaming = false): NonNullable<typeof loadedBuild> {
  if (!loadedBuild) throw new Error('EVALUATION_CHAT_PIPELINE_UNAVAILABLE')
  try {
    if (streaming) loadedBuild.assertFileIdentity()
    else loadedBuild.assertCurrent()
  } catch {
    throw new Error('EVALUATION_CHAT_PIPELINE_CHANGED')
  }
  return loadedBuild
}

function environmentHash(connection: ReturnType<typeof getSqlite>): string {
  const settings = getSettings(connection)
  return payloadHash(
    JSON.stringify({
      language: settings.language,
      ai: settings.ai,
      retrieval: settings.retrieval,
      budget: settings.budget,
      money: settings.money,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      // These existing development switches affect the actual ordinary chat
      // prompt/input budget. They are controls, never a production capability.
      development: app.isPackaged
        ? null
        : {
            fullSourceExperiment: process.env.JIWEI_RAG_EVAL ? (process.env.JIWEI_RAG_FULL_SOURCE_MAX_TOKENS ?? null) : null,
            localFullUi: process.env.JIWEI_TEST_NETWORK === '1' && process.env.JIWEI_TEST_UI_FULL === '1'
          }
    })
  )
}

/** Main-owned reproducibility controls, not a model grant or a quality result.
 * The real evaluation queue separately owns the frozen cell and all sends. */
export function captureEvaluationChatControl(input: { referenceTime?: number } = {}) {
  const build = currentLoadedBuild(),
    connection = getSqlite(),
    referenceTime = input.referenceTime ?? Date.now()
  if (!Number.isSafeInteger(referenceTime) || referenceTime < 0 || !Number.isFinite(new Date(referenceTime).getTime()))
    throw new Error('EVALUATION_CHAT_REFERENCE_TIME_INVALID')
  const inputEnvironmentHash = environmentHash(connection),
    descriptor = Object.freeze({
      version: 'knowledge-chat-evaluation-v1' as const,
      conversation: 'fresh_persistent_per_cell' as const,
      history: 'frozen_case_questions_only' as const,
      userCard: 'excluded' as const,
      learner: 'excluded' as const,
      memory: 'excluded' as const,
      learningWrites: 'disabled' as const,
      knowledgeWrites: 'disabled' as const,
      externalActions: 'disabled' as const,
      mcp: 'disabled' as const,
      web: 'off' as const,
      nativeSupplements: 'none' as const,
      knowledgeRead: 'frozen_manifest' as const,
      citations: 'production_message_ledger' as const,
      pipelineHash: build.hash,
      inputEnvironmentHash,
      referenceTime
    })
  const assertCurrent = (streaming = false): void => {
    currentLoadedBuild(streaming)
    try {
      if (getSqlite() !== connection || !connection.open || environmentHash(connection) !== inputEnvironmentHash)
        throw new Error('EVALUATION_CHAT_ENVIRONMENT_CHANGED')
    } catch {
      throw new Error('EVALUATION_CHAT_ENVIRONMENT_CHANGED')
    }
  }
  return Object.freeze({
    descriptor,
    assertCurrent: () => assertCurrent(),
    // Rendering buffered output only. Reads, sends and settlement rehash the build.
    assertStreamCurrent: () => assertCurrent(true)
  })
}

export type EvaluationChatControl = ReturnType<typeof captureEvaluationChatControl>['descriptor']
