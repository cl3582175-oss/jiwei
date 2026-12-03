import { renameSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { validContext } from '../../src/shared/ai'
import type { ChatScope } from '../../src/shared/schemas'
import { UI_DEFAULTS } from '../../src/shared/ui/settings'
import { askInApp } from './ragChat'
import { scoreBaselineCitations, type BaselineAtom, type BaselineSource } from './ragBaselineCitations'
import { BASELINE_DEEPSEEK_MODEL, BASELINE_TRANSPORT_KEY, prepareBaselineDeepSeek } from './ragBaselineDeepSeek'
import type { Q0Question } from './ragQ0'

type AnswerCase = { question: Q0Question; atoms: readonly BaselineAtom[]; scope: ChatScope }
const countProvider = 'https://api.anthropic.com'
const localTransportModel = 'claude-sonnet-4-5-20250929'

export function baselineAnswerConfig(env: NodeJS.ProcessEnv) {
  const endpoint = env.JIWEI_RAG_ANSWER_ENDPOINT
  const model = env.JIWEI_RAG_ANSWER_MODEL
  const only = env.JIWEI_RAG_ANSWER_CASE?.split(',')
  const providerDb = env.JIWEI_RAG_ANSWER_PROVIDER_DB
  if (!endpoint && !model && !only && !providerDb) return null
  if (only && (only.some((id) => !/^case-\d{3}$/u.test(id)) || new Set(only).size !== only.length))
    throw new Error('BASELINE_ANSWER_CASE_SELECTION_INVALID')
  if (providerDb) {
    if (!isAbsolute(providerDb) || endpoint || model) throw new Error('BASELINE_ANSWER_SAVED_FLASH_CONFIGURATION_INVALID')
    return { kind: 'deepseek' as const, providerDb, model: BASELINE_DEEPSEEK_MODEL, only }
  }
  const url = new URL(endpoint ?? '')
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/v1' ||
    url.search ||
    url.hash ||
    !model
  )
    throw new Error('BASELINE_ANSWER_LOOPBACK_CONFIGURATION_REQUIRED')
  return { kind: 'anthropic' as const, endpoint: url.origin, model, only }
}

async function prepareLoopback(app: ElectronApplication, endpoint: string) {
  const properties = await fetch(endpoint + '/props', { redirect: 'error', signal: AbortSignal.timeout(5_000) })
  if (!properties.ok) throw new Error('BASELINE_ANSWER_RUNTIME_PROPERTIES_UNAVAILABLE')
  const runtime = (await properties.json()) as { model_alias?: string; default_generation_settings?: { n_ctx?: number } }
  const context = runtime.default_generation_settings?.n_ctx
  if (!validContext(context) || runtime.model_alias !== localTransportModel) throw new Error('BASELINE_ANSWER_RUNTIME_IDENTITY_UNVERIFIED')

  // The isolated app exercises Main's native count and send path. Both
  // requests go verbatim to the same real local model, using its transport alias.
  await app.evaluate(
    ({ session, net }, { origin, loopback }) => {
      for (const scheme of ['http', 'https'])
        session.defaultSession.protocol.handle(scheme, async (request) => {
          const target = new URL(request.url)
          if (
            target.origin !== origin ||
            request.method !== 'POST' ||
            !['/v1/messages', '/v1/messages/count_tokens'].includes(target.pathname)
          )
            return new Response('BASELINE_ANSWER_NETWORK_DENIED', { status: 403 })
          return net.fetch(loopback + target.pathname, {
            method: request.method,
            headers: request.headers,
            body: await request.arrayBuffer(),
            redirect: 'error',
            bypassCustomProtocolHandlers: true
          })
        })
    },
    { origin: countProvider, loopback: endpoint }
  )
  return { endpoint: countProvider + '/v1', context, transportModel: localTransportModel, transport: 'loopback_anthropic_messages' }
}

export async function runBaselineAnswers(
  app: ElectronApplication,
  page: Page,
  cases: readonly AnswerCase[],
  sources: Readonly<Record<string, BaselineSource>>,
  config: NonNullable<ReturnType<typeof baselineAnswerConfig>>,
  evidence: { datasetHash: string; appMainHash: string; directory: string; output: string }
) {
  const only = config.only
  const selected = only ? cases.filter(({ question }) => only.includes(question.id)) : cases
  if (!selected.length || (only && selected.length !== only.length)) throw new Error('BASELINE_ANSWER_UNKNOWN_CASE')
  const expectedAtoms = selected.reduce((total, { atoms }) => total + atoms.length, 0)
  const { endpoint, context, transportModel, transport } =
    config.kind === 'deepseek'
      ? {
          endpoint: await prepareBaselineDeepSeek(app, config.providerDb, evidence.directory),
          context: null,
          transportModel: BASELINE_DEEPSEEK_MODEL,
          transport: 'native_deepseek_chat_completions'
        }
      : await prepareLoopback(app, config.endpoint)
  const setup = await page.evaluate(
    async ({ endpoint, model, context, kind, marker, defaultUi }) => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const provider = await window.jiwei.providers.save({
        kind,
        name: 'Fixed corpus answer benchmark',
        baseUrl: endpoint,
        apiKey: marker,
        models: [model],
        ...(context === null ? { sendEffort: true } : { modelCaps: { [model]: { context, tools: false } } })
      })
      const settings = await window.jiwei.settings.get()
      const applied = await window.jiwei.settings.set({
        ai: {
          ...settings.ai,
          chat: { providerId: provider.id, model },
          ui: { ...(settings.ai.ui ?? defaultUi), density: 'off' }
        }
      })
      if (applied.ai.ui?.density !== 'off') throw new Error('BASELINE_ANSWER_UI_DENSITY_UNCONFIRMED')
      const vault = (await window.jiwei.vaults.list()).find(({ active }) => active)
      if (!vault) throw new Error('BASELINE_ANSWER_NO_ACTIVE_VAULT')
      return { providerId: provider.id, vaultId: vault.id }
    },
    { endpoint, model: transportModel, context, kind: config.kind, marker: BASELINE_TRANSPORT_KEY, defaultUi: UI_DEFAULTS }
  )

  const results = []
  for (const { question, atoms, scope } of selected) {
    const input = { providerId: setup.providerId, model: transportModel, scope }
    const previous = question.prev ? await askInApp(page, { ...input, text: question.prev }, undefined, 60_000) : null
    const response =
      !previous || previous.message.status === 'done'
        ? await askInApp(page, { ...input, text: question.q, conversationId: previous?.conversationId }, undefined, 60_000)
        : null
    const message = response?.message
    const view =
      message?.status === 'done'
        ? await page.evaluate((request) => window.jiwei.knowledgeHealth.answerEvidence(request), {
            vaultId: setup.vaultId,
            messageId: message.id
          })
        : null
    const citations = view?.ok && view.data.answer === message?.content ? view.data.citations : []
    const score = scoreBaselineCitations(message?.status === 'done' ? message.content : '', citations, atoms, sources)
    results.push({
      id: question.id,
      category: question.category,
      status: message?.status ?? 'prev_incomplete',
      error: message?.error ?? (view && !view.ok ? view.error.code : null),
      question: question.q,
      previousQuestion: question.prev ?? null,
      previous: previous?.message.content ?? null,
      answer: message?.content ?? null,
      usage: message?.usage ?? null,
      goldEvidence: atoms,
      citations,
      score
    })

    const markers = results.flatMap(({ score }) => score.markers)
    const goldMarkers = markers.filter(({ state }) => state === 'gold').length
    const summary = {
      completed: results.length,
      expected: selected.length,
      answered: results.filter(({ status }) => status === 'done').length,
      citedAnswers: results.filter(({ score }) => score.markers.length > 0).length,
      totalMarkers: markers.length,
      goldMarkers,
      incorrectMarkers: markers.filter(({ state }) => state === 'incorrect').length,
      unverifiedMarkers: markers.filter(({ state }) => state === 'unverified').length,
      goldCitationRate: markers.length ? goldMarkers / markers.length : null,
      expectedAtoms,
      coveredAtoms: results.reduce((total, row) => total + row.score.coveredAtoms, 0)
    }
    const report = {
      protocol: 'fixed-gold-sent-citation-v1',
      datasetHash: evidence.datasetHash,
      appMainHash: evidence.appMainHash,
      model: config.model,
      transport,
      transportModel,
      context,
      scope: only?.join(',') ?? 'full_corpus',
      uiDensity: 'off',
      sources,
      summary,
      cases: results
    }
    writeFileSync(evidence.output + '.tmp', JSON.stringify(report, null, 2) + '\n')
    renameSync(evidence.output + '.tmp', evidence.output)
    if (results.length === selected.length)
      return { protocol: report.protocol, model: report.model, transport: report.transport, scope: report.scope, ...summary }
  }
  throw new Error('BASELINE_ANSWER_RUN_EMPTY')
}
