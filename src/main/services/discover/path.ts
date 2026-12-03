import { z } from 'zod'
import { PathDraft, type LearningPath, type DiscoveryScore, type RemedyResult } from '@shared/discover'
import { addDays, dayStart, localDay, type SchedulePreview } from '@shared/plan'
import { withRun } from '../agent/context'
import { perRunLimit } from '../agent/usage'
import { listGoals } from '../progress'
import { retrieve, requireKnowledgeSearchResult } from '../ai/retrieve'
import { currentRepresentationVault } from '../ai/requestReader'
import { createRequestReadSession, type RequestReadSession } from '../ai/requestReadSession'
import { createNote } from '../notes'
import { createProposal } from '../proposals'
import { markdownToNodes } from '../../lib/markdown'
import { newId } from '../../lib/ids'
import { getSettings } from '../settings'
import { getDb, getSqlite } from '../../db'
import { feedItems } from '../../db/schema'
import { eq } from 'drizzle-orm'
import { emit, onMainEvent } from '../../events'
import { requireMistake, requireMistakeCloud, captureMistakeEvidence } from '../mistakesPrivacy'
import { audit } from '../agent/audit'
import { previewPathPhases } from '../plan/schedule'
import { tr } from '../../lib/messages'
import { hasWebBackend, searchWeb } from '../retrieval/gateway'
import { checkDiscoveryBudget, discoveryModel } from './daily'
import { discoveryContext, allowedCandidate } from './context'
import { upsertCandidate } from './feeds'
import { publishPick } from './items'
import { privacyFingerprint } from '../ai/privacy'
import type { EvidenceDependencyGraph } from '@shared/ragCore'
import {
  captureEvidenceDependencies,
  captureWebMetadataDependencies,
  historyEvidenceDependenciesReadable,
  mergeEvidenceDependencies
} from '../ai/evidenceDependencies'
import { createCitationSnapshotter } from '../knowledgeHealth/evidence'
import type { DiscoveryGeneration } from './itemEvidence'
import { captureGoalEvidence } from '../goalEvidence'
import { protectProposalEvidence } from '../attachmentDerived'

type Resource = LearningPath['steps'][number]['resources'][number] & { text: string }
async function resources(
  query: string,
  guard: () => void,
  reader: RequestReadSession,
  onEvidence?: (graph: EvidenceDependencyGraph) => void
): Promise<{ pool: Resource[]; searchNotice: string | null }> {
  guard()
  const result = await retrieve(query, { type: 'all' }, 15, {}, null, undefined, { readSession: reader })
  const { hits, searchNotice } = requireKnowledgeSearchResult(result)
  guard()
  const map = new Map<string, Resource>(),
    graphs = new Map<string, EvidenceDependencyGraph>(),
    snapshot = createCitationSnapshotter(reader)
  for (const h of hits) {
    const id = `${h.parentType}:${h.parentId}`
    if (!map.has(id)) {
      map.set(id, { id, title: h.title, type: h.parentType, text: h.text.slice(0, 800) })
      if (onEvidence) graphs.set(id, captureEvidenceDependencies(reader, newId(), [snapshot(h)]))
    }
  }
  if (getSettings().discover.useSearch && hasWebBackend())
    for (const { url, title, snippet } of (await searchWeb(query, { count: 8, guard })).results) {
      if (!allowedCandidate(url)) continue
      map.set(url, { id: url, title, type: 'web', url, text: snippet })
      if (onEvidence)
        graphs.set(
          url,
          captureWebMetadataDependencies(currentRepresentationVault(), newId(), url, { title, snippet, view: 'discovery_resource_snippet' })
        )
    }
  guard()
  const resultPool = [...map.values()].slice(0, 12)
  onEvidence?.(
    mergeEvidenceDependencies(
      newId(),
      resultPool.map((r) => graphs.get(r.id) ?? null)
    )
  )
  return { pool: resultPool, searchNotice }
}
const paths = new Map<
  string,
  { path: LearningPath; signature: string; graph: EvidenceDependencyGraph; connection: ReturnType<typeof getSqlite> }
>()
export async function path(goalId: string): Promise<LearningPath> {
  const goalInput = captureGoalEvidence(goalId)
  if (!goalInput)
    throw new Error(
      tr(
        '无法核验方向的来源权限，请检查相关资料与隐私设置。',
        'The direction’s source permissions cannot be verified. Check its materials and privacy settings.'
      )
    )
  const goal = listGoals().find((g) => g.id === goalId && g.status === 'active')
  if (!goal) throw new Error('Active direction not found')
  const context = discoveryContext(goalId)
  const opened = currentRepresentationVault()
  const controller = new AbortController()
  const reader = createRequestReadSession(
    opened,
    {
      requestedHardScope: null,
      conversationId: null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: []
    },
    { signal: controller.signal, inputGuard: goalInput.assertCurrent }
  )
  let poolGraph: EvidenceDependencyGraph | null = null
  const guard = (): void => {
    reader.assertCurrent()
    if (getSqlite() !== opened.connection) throw new Error('REQUEST_VAULT_CHANGED')
    goalInput.assertCurrent()
    if (poolGraph && !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: poolGraph }), '', opened.connection))
      throw new Error('DISCOVERY_RESOURCE_INPUT_UNAVAILABLE')
    checkDiscoveryBudget()
    if (discoveryContext(goalId).signature !== context.signature) throw new Error('Path context changed')
  }
  const stopOwner = onMainEvent('plan:changed', () => {
    try {
      guard()
    } catch {
      controller.abort()
    }
  })
  try {
    return await withRun({ purpose: 'discover.path', caller: 'app', perRun: perRunLimit() }, async () => {
      const { pool, searchNotice } = await resources(`${goal.title} ${goal.description ?? ''}`, guard, reader, (graph) => {
        poolGraph = graph
      })
      if (!pool.length)
        throw new Error(searchNotice ?? tr('没有可用资源，请补充知识库内容或配置搜索服务', 'No resources found; add knowledge or configure search'))
      let generation: DiscoveryGeneration | undefined
      const draft = await discoveryModel(
        'discover.path',
        PathDraft,
        'Create a progressive 4–8 step learning path, from foundations to advanced practice. Each step has a question (Cornell cue), objective, and 1–3 resourceIds exclusively from the supplied pool. Distinguish knowledge-base resources from web resources. Do not invent resources or claims about them.',
        { context: context.facts, resources: pool, searchNotice },
        guard,
        controller.signal,
        (step) => {
          generation = {
            ...step,
            parents: [goalInput.graph.artifactRef, context.evidenceDependencies.artifactRef, ...(poolGraph ? [poolGraph.artifactRef] : [])]
          }
        }
      )
      guard()
      if (!generation || !poolGraph) throw new Error('DISCOVERY_GENERATION_UNAVAILABLE')
      const generated = generation,
        graph = mergeEvidenceDependencies(generated.id, [goalInput.graph, context.evidenceDependencies, poolGraph]),
        effects: (() => void)[] = [],
        afterCommit = (effect: () => void) => effects.push(effect)
      const steps = draft.steps.map((s) => {
        const selected = [...new Set(s.resourceIds)].map((id) => pool.find((r) => r.id === id)).filter((r): r is Resource => !!r)
        if (!selected.length || selected.some((r) => r.url && !allowedCandidate(r.url))) throw new Error('Invalid learning path resources')
        return {
          title: s.title,
          question: s.question,
          objective: s.objective,
          resources: selected.map((r) => ({ id: r.id, title: r.title, type: r.type, ...(r.url ? { url: r.url } : {}) }))
        }
      })
      const title = `${goal.title} · ${tr('学习路径', 'Learning path')}`
      let noteId = '',
        proposalId = ''
      getDb().transaction(() => {
        guard()
        const note = createNote({ title, categoryId: goal.categoryId }),
          proposal = createProposal(
            {
              noteId: note.id,
              title,
              model: generated.model,
              ops: steps.map((s) => ({
                op: 'insert_row' as const,
                afterRowId: null,
                cue: markdownToNodes(`${s.title}：${s.question}`),
                body: markdownToNodes(
                  `${s.objective}\n\n${s.resources.map((r) => `- [${r.title}](${r.type === 'web' ? r.url : `jiwei://${r.type}/${r.id.split(':').slice(1).join(':')}`})（${r.type === 'web' ? tr('网上', 'Web') : tr('知识库', 'Knowledge base')}）`).join('\n')}`
                )
              }))
            },
            afterCommit
          )
        protectProposalEvidence(proposal.id, graph, afterCommit)
        const stored = opened.connection.prepare('SELECT ops FROM proposals WHERE id=?').get(proposal.id) as { ops: string }
        opened.connection
          .prepare('UPDATE proposals SET ops=? WHERE id=?')
          .run(JSON.stringify({ ...JSON.parse(stored.ops), discoveryGeneration: generated }), proposal.id)
        noteId = note.id
        proposalId = proposal.id
      })
      effects.forEach((effect) => effect())
      audit({ caller: 'app', tool: 'discover.path', level: 'write', status: 'ok', summary: 'Learning path proposed in a new note' })
      emit('notes:changed', { ids: [noteId] })
      const result: LearningPath = {
        id: newId(),
        noteId,
        proposalId,
        goalId,
        steps,
        expiresAt: Date.now() + 30 * 60000,
        ...(searchNotice ? { searchNotice } : {})
      }
      for (const [id, entry] of paths) if (entry.path.expiresAt < Date.now()) paths.delete(id)
      if (paths.size >= 20) paths.delete(paths.keys().next().value!)
      // The output note is not an input to its own generation. Its later
      // proposal acceptance must not retire an otherwise current phase preview.
      paths.set(result.id, { path: result, signature: context.signature, graph, connection: opened.connection })
      emit('discover:changed', {})
      return result
    })
  } finally {
    stopOwner()
    reader.release()
  }
}
export function pathPhases(id: string): SchedulePreview {
  const entry = paths.get(id),
    now = Date.now()
  if (!entry || entry.path.expiresAt < now) throw new Error('Path preview expired')
  const p = entry.path,
    goal = listGoals().find((g) => g.id === p.goalId && g.status === 'active')
  if (!goal) throw new Error('Active direction not found')
  const guard = (): void => {
    if (
      getSqlite() !== entry.connection ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: entry.graph }), '', entry.connection) ||
      discoveryContext(p.goalId, { excludeNoteIds: [p.noteId] }).signature !== entry.signature
    )
      throw new Error('Path context changed; regenerate')
  }
  guard()
  const start = Math.max(dayStart(now), dayStart(goal.startAt ?? now)),
    end = goal.targetAt ?? addDays(start, 60),
    days = Math.round((dayStart(end) - start) / 86400000) + 1
  if (days < p.steps.length)
    throw new Error(tr('截止日前的天数不足，请先调整方向日期', 'Not enough days before the deadline; adjust the direction dates'))
  const total = goal.weeklyMinutes ?? 180
  return previewPathPhases(
    {
      goalId: goal.id,
      startAt: start,
      targetAt: end,
      weekdayMinutes: goal.weekdayMinutes ?? Array.from({ length: 7 }, (_, i) => Math.floor(total / 7) + (i < total % 7 ? 1 : 0))
    },
    {
      phases: p.steps.map((s, i) => ({
        title: s.title,
        objective: s.objective,
        start: localDay(addDays(start, Math.floor((i * days) / p.steps.length))),
        end: localDay(addDays(start, Math.floor(((i + 1) * days) / p.steps.length) - 1))
      })),
      milestones: [],
      sessions: [],
      tradeoffs: tr(
        '仅追加学习路径阶段；已有阶段、里程碑与日程均保留',
        'Append path phases; preserve existing phases, milestones and events'
      )
    },
    p.steps.map((s) => ({
      noteIds: s.resources.filter((r) => r.type === 'note').map((r) => r.id.slice(5)),
      sourceIds: s.resources.filter((r) => r.type === 'source').map((r) => r.id.slice(7))
    })),
    guard,
    entry.graph
  )
}
const Remedies = z.object({
  resources: z
    .array(
      z.object({ id: z.string(), reason: z.string().min(1).max(800), gap: z.string().max(500), minutes: z.number().int().min(1).max(240) })
    )
    .max(3)
})
export async function remedy(mistakeId: string): Promise<string[]> {
  return (await remedyWithStatus(mistakeId)).ids
}

export async function remedyWithStatus(mistakeId: string): Promise<RemedyResult> {
  requireMistakeCloud(mistakeId)
  const captured = captureMistakeEvidence(mistakeId)
  if (!captured) throw new Error('MISTAKE_INPUT_UNAVAILABLE')
  const m = captured.row,
    context = discoveryContext()
  const opened = currentRepresentationVault()
  const controller = new AbortController()
  const reader = createRequestReadSession(
    opened,
    {
      requestedHardScope: null,
      conversationId: null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: []
    },
    { signal: controller.signal, inputGuard: captured.assertCurrent }
  )
  let poolGraph: EvidenceDependencyGraph | null = null
  const guard = (): void => {
    reader.assertCurrent()
    if (getSqlite() !== opened.connection) throw new Error('REQUEST_VAULT_CHANGED')
    requireMistakeCloud(mistakeId)
    captured.assertCurrent()
    if (poolGraph && !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: poolGraph }), '', opened.connection))
      throw new Error('DISCOVERY_RESOURCE_INPUT_UNAVAILABLE')
    checkDiscoveryBudget()
    if (discoveryContext().signature !== context.signature || requireMistake(mistakeId).updatedAt !== m.updatedAt)
      throw new Error('Mistake context changed')
  }
  const stopOwner = onMainEvent('mistakes:changed', () => {
    try {
      guard()
    } catch {
      controller.abort()
    }
  })
  try {
    return await withRun({ purpose: 'discover.remedy', caller: 'app', perRun: perRunLimit() }, async () => {
      const concepts = JSON.parse(m.concepts) as string[],
        { pool, searchNotice } = await resources(`${concepts.join(' ')} ${m.cause} ${m.question}`, guard, reader, (graph) => {
          poolGraph = graph
        })
      if (!pool.length)
        throw new Error(
          searchNotice ?? tr('没有找到讲解与练习，请补充知识库或配置搜索', 'No explanations or practice found; add knowledge or configure search')
        )
      let generation: DiscoveryGeneration | undefined
      const result = await discoveryModel(
        'discover.remedy',
        Remedies,
        'Select up to three explanations and practice resources for the supplied mistake concepts and cause. Use only supplied resource IDs; explain a specific gap and mention the concept. No daily quota applies to this explicit remedy request.',
        { concepts, cause: m.cause, causeReason: m.causeReason, resources: pool, searchNotice },
        guard,
        controller.signal,
        (step) => {
          generation = { ...step, parents: [captured.graph.artifactRef, ...(poolGraph ? [poolGraph.artifactRef] : [])] }
        }
      )
      guard()
      if (!generation || !poolGraph) throw new Error('DISCOVERY_GENERATION_UNAVAILABLE')
      const graph = mergeEvidenceDependencies(generation.id, [captured.graph, poolGraph]),
        effects: (() => void)[] = [],
        afterCommit = (effect: () => void): void => {
          effects.push(effect)
        }
      const ids: string[] = [],
        seen = new Set<string>()
      getDb().transaction(() => {
        guard()
        for (const choice of result.resources) {
          const r = pool.find((r) => r.id === choice.id)
          if (!r || seen.has(r.id)) continue
          seen.add(r.id)
          const related = r.type === 'web' ? [] : [{ type: r.type, id: r.id.slice(r.type.length + 1) }],
            url = r.url ?? `jiwei://${r.type}/${r.id.slice(r.type.length + 1)}`,
            id = upsertCandidate(
              { url, title: r.title, summary: r.text.slice(0, 4000), author: null, publishedAt: null, audioUrl: null, pdfUrl: null },
              null,
              'search'
            ),
            score: DiscoveryScore = {
              privacySignature: privacyFingerprint(),
              relevance: 5,
              novelty: 0,
              credibility: 3,
              depth: 3,
              minutes: choice.minutes,
              reason: choice.reason,
              gap: choice.gap,
              related,
              goalIds: [],
              diverse: false,
              news: false
            }
          const current = getDb().select().from(feedItems).where(eq(feedItems.id, id)).get()!
          if (current.status === 'saved') continue
          publishPick(
            id,
            score,
            mistakeId,
            false,
            {
              graph,
              generation,
              candidate: {
                url,
                title: r.title,
                summary: r.text.slice(0, 4000),
                author: null,
                publishedAt: null,
                audioUrl: null,
                pdfUrl: null
              }
            },
            afterCommit
          )
          ids.push(id)
        }
        guard()
      })
      effects.forEach((effect) => effect())
      return { ids, searchNotice }
    })
  } finally {
    stopOwner()
    reader.release()
  }
}
