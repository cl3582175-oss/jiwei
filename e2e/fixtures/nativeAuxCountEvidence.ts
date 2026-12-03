import { app } from 'electron'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { z } from 'zod'
import { closeDatabase, getSqlite, openDatabase } from '../../src/main/db'
import { currentRepresentationVault } from '../../src/main/services/ai/requestReader'
import { RepresentationStore } from '../../src/main/services/ai/representationStore'
import { createRequestReadSession } from '../../src/main/services/ai/requestReadSession'
import { contextView, selectedContextHits } from '../../src/main/services/ai/selectedContext'
import { hitBudgetEvidence, type ContextPlanRecord } from '../../src/main/services/ai/contextPlan'
import type { ModelEvidenceAttempt } from '../../src/main/services/ai/evidenceCapture'
import { structured } from '../../src/main/services/ai/structured'
import { getProviderRow } from '../../src/main/services/ai/providers'
import { endpointIdentity } from '../../src/main/services/knowledgeHealth/access'
import { asExternalData, externalDataRule } from '../../src/main/services/agent/wrap'
import { withRun } from '../../src/main/services/agent/context'

export type NativeAuxMode = 'submit' | 'fallback' | 'cancel' | 'revoke'
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
function assertIsolated(directory: string): void {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('AUX_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('AUX_WRONG_DATABASE')
}
export type NativeAuxReport = {
  kind: 'controlled-native-auxiliary-engineering'
  mode: NativeAuxMode
  requestId: string
  vaultId: string
  sourceId: string
  conversationId: string
  cloudAuthorizedInitially: boolean
  selectedRawHashes: string[]
  selectedBudgetHashes: string[]
  actualBindings: ReturnType<typeof createRequestReadSession>['bindings']
  completed: boolean
  value: { ok: boolean } | null
  failure: string | null
  guardCalls: number
  guardRejected: boolean
  plans: ContextPlanRecord[]
  attempts: ModelEvidenceAttempt[]
  readerReleased: boolean
  retainedReaderBytes: number
  qualityEvaluation: false
  humanAcceptance: false
}
type Run = { controller: AbortController; result: Promise<NativeAuxReport>; finished: boolean }
const runs = new Map<string, Run>()

/** This fixture calls the actual current main services with a real isolated
 * read owner. It does not seed representations, fabricate grants, or replace
 * model/serializer/budget implementations. It is not a complete product UI test. */
export async function startNativeAuxCount(
  directory: string,
  input: { sourceId: string; conversationId: string; providerId: string; model: string; mode: NativeAuxMode }
): Promise<string> {
  assertIsolated(directory)
  await openDatabase()
  assertIsolated(directory)
  const opened = currentRepresentationVault(),
    provider = getProviderRow(input.providerId),
    root = { vaultId: opened.vaultId, entityType: 'source' as const, entityId: input.sourceId },
    sink = { type: 'cloud' as const, providerId: input.providerId, endpointIdentity: endpointIdentity(provider.baseUrl) },
    controller = new AbortController(),
    reader = createRequestReadSession(
      opened,
      {
        requestedHardScope: [root],
        currentSupplements: [root],
        conversationId: input.conversationId,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      { signal: controller.signal }
    )
  let guardCalls = 0,
    guardRejected = false
  const guard = () => {
    guardCalls++
    try {
      assertIsolated(directory)
      if (getSqlite() !== opened.connection || reader.connection !== opened.connection) throw new Error('AUX_DATABASE_OWNER_CHANGED')
      controller.signal.throwIfAborted()
      reader.assertCurrent()
      if (reader.authorize(root, 'generation', sink).decision !== 'allowed') throw new Error('AUX_SOURCE_UNAUTHORIZED')
    } catch (error) {
      guardRejected = true
      throw error
    }
  }
  let cloudAuthorizedInitially = false
  try {
    const store = new RepresentationStore(opened),
      active = store.active(),
      manifest = active ? store.getManifest(active.manifest) : null,
      observed = opened.connection.prepare('SELECT total_changes() n').get(),
      observeGrant = (purpose: 'generation' | 'semantic_judgment', target: typeof sink | { type: 'local' }) => {
        try {
          const grant = reader.authorize(root, purpose, target)
          return { state: 'observed', decision: grant.decision, reasonCode: grant.reasonCode, sourceClass: grant.sourceClass }
        } catch (error) {
          const safe = new Set(['ROOT_OUTSIDE_REQUEST_SCOPE', 'REQUEST_READER_RELEASED', 'READER_PIN_RELEASED', 'SOURCE_UNAUTHORIZED'])
          return {
            state: 'unavailable',
            errorCode: error instanceof Error && safe.has(error.message) ? error.message : 'AUX_AUTHORIZATION_OBSERVATION_FAILED'
          }
        }
      },
      conversation = opened.connection
        .prepare('SELECT id,scope,project_id,incognito,deleted_at FROM conversations WHERE id=?')
        .get(input.conversationId) as
        { id: string; scope: string; project_id: string | null; incognito: number; deleted_at: number | null } | undefined,
      source = opened.connection.prepare('SELECT id,space,ai_excluded,deleted_at FROM sources WHERE id=?').get(input.sourceId)
    const setup = {
      kind: 'native-aux-real-reader-setup',
      mode: input.mode,
      requestId: reader.requestId,
      source,
      conversation: conversation ? { ...conversation, scope: JSON.parse(conversation.scope) } : null,
      reader: {
        bindings: reader.bindings,
        unavailable: reader.unavailable,
        domainRoots: reader.domainRoots,
        durableStatus: reader.durableStatus,
        emptyDomain: reader.emptyDomain,
        emptyScope: reader.emptyScope,
        narrowed: reader.narrowed
      },
      activeManifest: manifest
        ? {
            id: manifest.ref.id,
            state: manifest.state,
            rootCount: manifest.roots.length,
            selectedRoots: manifest.roots.filter((member) => member.rootType === root.entityType && member.rootId === root.entityId)
          }
        : null,
      selectedRecipes: opened.connection.prepare('SELECT selector,recipe_id FROM processing_recipe_selection ORDER BY selector').all(),
      ingestionJobStates: opened.connection.prepare('SELECT kind,status,attempts FROM jobs ORDER BY created_at,id').all(),
      purposeDecisions: {
        oldSemanticCloudCombination: observeGrant('semantic_judgment', sink),
        actualLocalReading: observeGrant('semantic_judgment', { type: 'local' }),
        actualCloudGeneration: observeGrant('generation', sink)
      },
      observationChangesBefore: observed,
      observationChangesAfter: opened.connection.prepare('SELECT total_changes() n').get(),
      qualityEvaluation: false,
      humanAcceptance: false
    }
    writeFileSync(join(directory, `native-aux-setup-${input.mode}.json`), JSON.stringify(setup, null, 2) + '\n', { flag: 'wx' })
    guard()
    cloudAuthorizedInitially = reader.authorize(root, 'generation', sink).decision === 'allowed'
    const view = contextView(reader, 'source', input.sourceId)
    if (!view) throw new Error('AUX_SELECTED_VIEW_UNAVAILABLE')
    const hits = selectedContextHits(reader, view)
    if (!hits.length || hits.some((hit) => !hit.evidence || !hit.text)) throw new Error('AUX_REAL_SELECTED_TEXT_REQUIRED')
    const selectedRawHashes = hits.map((hit) => sha(hit.text)),
      selectedBudgetHashes = hits.map((hit) => sha(JSON.stringify(hit.text))),
      evidence = hitBudgetEvidence(hits),
      actualBindings = reader.bindings,
      plans: ContextPlanRecord[] = [],
      attempts = new Map<string, ModelEvidenceAttempt>(),
      id = randomUUID()
    let finished = false
    const result = withRun({ purpose: 'native-aux-evidence', caller: 'app' }, async (): Promise<NativeAuxReport> => {
      let value: { ok: boolean } | null = null,
        failure: string | null = null
      try {
        value = await structured({
          providerId: input.providerId,
          model: input.model,
          effort: 'off',
          signal: controller.signal,
          purpose: 'native-aux-evidence',
          sensitive: true,
          guard,
          system: 'Submit the requested boolean result. ' + externalDataRule(false),
          prompt:
            `AUX_NATIVE_MODE:${input.mode}\n` +
            hits.map((hit) => asExternalData('selected-source', hit.text, { maxChars: hit.text.length, overflow: 'reject' })).join('\n'),
          schema: z.object({ ok: z.boolean() }),
          evidence,
          manifestId: reader.durable?.context.manifestId ?? null,
          onContextPlan: (record) => {
            plans.push(record)
          },
          onModelEvidence: (attempt) => {
            attempts.set(attempt.id, attempt)
          }
        })
      } catch (error) {
        failure = controller.signal.aborted
          ? 'CALL_CANCELED'
          : guardRejected
            ? 'OWNER_GUARD_REJECTED'
            : error instanceof Error && error.message === 'BUDGET_UNVERIFIABLE'
              ? error.message
              : 'MODEL_REQUEST_FAILED'
      } finally {
        reader.release()
        finished = true
      }
      return {
        kind: 'controlled-native-auxiliary-engineering',
        mode: input.mode,
        requestId: reader.requestId,
        vaultId: reader.vaultId,
        sourceId: input.sourceId,
        conversationId: input.conversationId,
        cloudAuthorizedInitially,
        selectedRawHashes,
        selectedBudgetHashes,
        actualBindings,
        completed: failure === null,
        value,
        failure,
        guardCalls,
        guardRejected,
        plans,
        attempts: [...attempts.values()],
        readerReleased: reader.released,
        retainedReaderBytes: reader.retainedBytes,
        qualityEvaluation: false,
        humanAcceptance: false
      }
    })
    runs.set(id, {
      controller,
      result,
      get finished() {
        return finished
      }
    })
    return id
  } catch (error) {
    reader.release()
    throw error
  }
}
export function cancelNativeAuxCount(directory: string, id: string): void {
  assertIsolated(directory)
  const run = runs.get(id)
  if (!run || run.finished) throw new Error('AUX_ACTIVE_RUN_REQUIRED')
  run.controller.abort(new Error('AUX_EXPLICIT_CANCELLATION'))
}
export async function finishNativeAuxCount(directory: string, id: string): Promise<NativeAuxReport> {
  assertIsolated(directory)
  const run = runs.get(id)
  if (!run) throw new Error('AUX_RUN_REQUIRED')
  const report = await run.result
  runs.delete(id)
  return report
}
export async function closeNativeAuxCountEvidence(directory: string): Promise<void> {
  assertIsolated(directory)
  for (const run of runs.values()) if (!run.finished) run.controller.abort(new Error('AUX_FIXTURE_ENDED'))
  await Promise.allSettled([...runs.values()].map((run) => run.result))
  runs.clear()
  closeDatabase()
}
