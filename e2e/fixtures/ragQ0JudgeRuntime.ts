import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import {
  DomainIdSchema,
  Sha256Schema,
  INPUT_LINEAGE_PROTOCOL,
  type EvidenceDependencyGraph,
  type SourceRef
} from '../../src/shared/ragCore'
import { currentRepresentationVault } from '../../src/main/services/ai/requestReader'
import { freeze } from '../../src/main/services/ai/representationEncoding'
import {
  createKnowledgeAccess,
  createEvaluationJudgeAccess,
  readKnowledgeContextOwner
} from '../../src/main/services/knowledgeHealth/access'
import type { EvaluationJudgeSlot } from '../../src/main/services/knowledgeHealth/evaluationJudgeGrant'
import { chatStorage } from '../../src/main/services/ai/chatStorage'
import {
  messageEvidenceDependencies,
  graphEvidenceRoots,
  noteEvidenceDependencyGraphs
} from '../../src/main/services/ai/evidenceDependencies'
import { sourceEvidenceDependencyGraphs } from '../../src/main/services/sourceEvidence'
import { storedReadiness } from '../../src/main/services/readiness'
import { hashQ0, readQ0Dataset } from './ragQ0'
import { q0JudgePrompt, Q0_JUDGE_RUNTIME_PROTOCOL, type q0JudgeRequest, type Q0JudgeCitation } from './ragQ0Judge'
import { q0JudgeReferences, readQ0JudgeCorpus } from './ragQ0JudgeReferences'

/** Runtime identity only, never a permission or a change to the gold rubric. */
export { Q0_JUDGE_RUNTIME_PROTOCOL } from './ragQ0Judge'
const bindingSchema = z.strictObject({
  protocol: z.literal(Q0_JUDGE_RUNTIME_PROTOCOL),
  dataset: z.strictObject({ path: z.string().min(1), sha256: Sha256Schema, datasetHash: Sha256Schema }),
  sources: z.record(z.string(), z.strictObject({ sourceId: z.string().min(1), revisionId: DomainIdSchema })),
  answer: z.strictObject({ conversationId: z.string().min(1), messageId: z.string().min(1) }).nullable()
})
export type Q0JudgeRuntimeBinding = z.infer<typeof bindingSchema>
type Request = Pick<ReturnType<typeof q0JudgeRequest>, 'data' | 'inputHash'>
export interface Q0JudgeInputSnapshot {
  request: ReturnType<typeof q0JudgeRequest>
  runtimeBinding: Q0JudgeRuntimeBinding
  vaultId: string
  roots: SourceRef[]
  sources: { rootRef: SourceRef & { entityType: 'source' }; revisionId: string; original: { path: string; sha256: string } }[]
  messageHash: string
}
interface PreparedInputBinding {
  connection: Database.Database
  frozen: ReturnType<typeof readQ0Dataset>
  questionId: string
  factsHash: string
}
const preparedInputs = new WeakMap<Q0JudgeInputSnapshot, PreparedInputBinding>()
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
  key = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId]),
  unverified = () => new Error('Q0_JUDGE_RUNTIME_BINDING_UNVERIFIED')

/** Reconstruct the entire input from frozen independent originals and actual
 * local message/source owners. Aliases, old grants and fixture privacy are not
 * authority. Current cloud policy rejects before original reference bodies,
 * a judge job or a provider request is constructed. Re-run on every send. */
export function assertQ0JudgeRuntime(
  connection: Database.Database,
  providerId: string,
  endpointIdentity: string,
  rawBinding: unknown,
  request?: Request,
  evaluationJudgeSlot?: EvaluationJudgeSlot
): void {
  try {
    inspectQ0JudgeRuntime(connection, providerId, endpointIdentity, rawBinding, request, undefined, evaluationJudgeSlot)
  } catch (error) {
    if (error instanceof Error && error.message === 'Q0_JUDGE_RUNTIME_NOT_AUTHORIZED') throw error
    throw unverified()
  }
}
/** Preparation is an ordinary authorized local read, never a cloud grant.
 * The later Main run owner keeps its own unforgeable identity and revalidates
 * this exact input again before any request or native permission receipt. */
export function prepareQ0JudgeInputSnapshot(connection: Database.Database, rawBinding: unknown, questionId: string): Q0JudgeInputSnapshot {
  try {
    const prepared = inspectQ0JudgeRuntime(connection, '', '', rawBinding, undefined, questionId)
    if (!prepared) throw unverified()
    return prepared
  } catch (error) {
    if (error instanceof Error && error.message === 'Q0_JUDGE_RUNTIME_NOT_AUTHORIZED') throw error
    throw unverified()
  }
}
/** Re-read the real local owners, provenance closure and permissions through
 * the very same inspection path. Only immutable parsing/prompt construction is
 * reused. The run owner separately rehashes every original/reference file;
 * this binding check grants no cloud permission and accepts no copied proof. */
export function assertQ0JudgeInputSnapshotBindings(connection: Database.Database, snapshot: Q0JudgeInputSnapshot): void {
  const prepared = preparedInputs.get(snapshot)
  if (!prepared || prepared.connection !== connection) throw unverified()
  inspectQ0JudgeRuntime(connection, '', '', snapshot.runtimeBinding, undefined, prepared.questionId, undefined, prepared)
}
function inspectQ0JudgeRuntime(
  connection: Database.Database,
  providerId: string,
  endpointIdentity: string,
  rawBinding: unknown,
  request?: Request,
  planQuestionId?: string,
  evaluationJudgeSlot?: EvaluationJudgeSlot,
  prepared?: PreparedInputBinding
) {
  const parsed = bindingSchema.safeParse(rawBinding)
  if (!parsed.success) throw unverified()
  const binding = parsed.data,
    opened = currentRepresentationVault()
  if (opened.connection !== connection) throw unverified()
  const datasetBytes = readFileSync(binding.dataset.path)
  if (hash(datasetBytes) !== binding.dataset.sha256) throw unverified()
  const frozen = prepared?.frozen ?? readQ0Dataset(binding.dataset.path)
  if (
    frozen.datasetHash !== binding.dataset.datasetHash ||
    JSON.stringify(Object.keys(binding.sources).sort()) !== JSON.stringify(frozen.payload.sources.map((source) => source.id).sort())
  )
    throw unverified()
  const roots = new Map<string, SourceRef>(),
    queue: SourceRef[] = [],
    bindings: Record<string, string> = {},
    sourceFacts: unknown[] = [],
    graphs: EvidenceDependencyGraph[] = []
  const add = (root: SourceRef) => {
    if (root.vaultId !== opened.vaultId || !['source', 'note'].includes(root.entityType)) throw unverified()
    if (!roots.has(key(root))) queue.push(root)
    roots.set(key(root), root)
  }
  for (const source of frozen.payload.sources) {
    const mapped = binding.sources[source.id],
      row = connection.prepare('SELECT asset_id,deleted_at FROM sources WHERE id=?').get(mapped.sourceId) as
        { asset_id: string | null; deleted_at: number | null } | undefined,
      revision = connection
        .prepare('SELECT root_type,root_id,original_content_hash,deleted_at,availability FROM representation_revisions WHERE id=?')
        .get(mapped.revisionId) as
        | { root_type: string; root_id: string; original_content_hash: string | null; deleted_at: number | null; availability: string }
        | undefined
    if (
      !row ||
      row.deleted_at !== null ||
      row.asset_id !== source.sha256 ||
      !revision ||
      revision.deleted_at !== null ||
      revision.availability !== 'available' ||
      revision.root_type !== 'source' ||
      revision.root_id !== mapped.sourceId ||
      revision.original_content_hash !== source.sha256
    )
      throw unverified()
    sourceFacts.push({ mapped, row, revision })
    bindings[source.id] = mapped.sourceId
    add({ vaultId: opened.vaultId, entityType: 'source', entityId: mapped.sourceId })
  }
  let answer: ReturnType<ReturnType<typeof chatStorage>['message']>,
    contextOwner: ReturnType<typeof readKnowledgeContextOwner> = null,
    citations: Q0JudgeCitation[] = [],
    readiness: unknown = []
  const addGraph = (graph: EvidenceDependencyGraph) => {
    if (
      graph.inputProtocol !== INPUT_LINEAGE_PROTOCOL ||
      graph.completeness !== 'complete' ||
      graph.dependencies.some(
        (dependency) =>
          dependency.state !== 'valid' ||
          ['web_input', 'web_metadata'].includes(dependency.parent.type) ||
          (dependency.parent.type === 'snapshot' && dependency.parent.bindingKind === 'captured_web')
      )
    )
      throw unverified()
    graphs.push(graph)
    for (const root of graphEvidenceRoots(graph)) add(root as SourceRef)
  }
  if (binding.answer) {
    answer = chatStorage(connection).message(binding.answer.messageId)
    contextOwner = answer ? readKnowledgeContextOwner(connection, answer.conversationId) : null
    if (
      !answer ||
      answer.role !== 'assistant' ||
      answer.status !== 'done' ||
      answer.conversationId !== binding.answer.conversationId ||
      !contextOwner
    )
      throw unverified()
    const graph = messageEvidenceDependencies(answer.context, answer.id, connection)
    if (!graph) throw unverified()
    addGraph(graph)
    const recorded: unknown = JSON.parse(answer.citations ?? '[]')
    if (
      !Array.isArray(recorded) ||
      recorded.some(
        (citation) =>
          !citation ||
          !Number.isSafeInteger(citation.n) ||
          citation.n < 1 ||
          !['source', 'note'].includes(citation.parentType) ||
          typeof citation.parentId !== 'string' ||
          typeof citation.title !== 'string' ||
          typeof citation.snippet !== 'string'
      )
    )
      throw unverified()
    citations = recorded
    const answerRoots = new Set(graphEvidenceRoots(graph).map((root) => key(root as SourceRef)))
    for (const citation of citations) {
      const root: SourceRef = { vaultId: opened.vaultId, entityType: citation.parentType as 'source' | 'note', entityId: citation.parentId }
      if (!answerRoots.has(key(root))) throw unverified()
      add(root)
    }
    readiness = storedReadiness(answer.context, answer.conversationId)
    for (const item of readiness as { sourceId: string }[]) add({ vaultId: opened.vaultId, entityType: 'source', entityId: item.sourceId })
  } else if (request) throw unverified()
  // Existing provenance owners can add ancestors, but cannot drop an already
  // recorded parent. Unknown or non-local dependencies remain blocked.
  const visited = new Set<string>()
  for (let index = 0; index < queue.length; index++) {
    const root = queue[index],
      id = key(root)
    if (visited.has(id)) continue
    if (visited.size >= 10_000) throw unverified()
    visited.add(id)
    const graphs =
      root.entityType === 'source'
        ? sourceEvidenceDependencyGraphs(connection, root.entityId)
        : noteEvidenceDependencyGraphs(connection, root.entityId)
    for (const graph of graphs) addGraph(graph)
  }
  const access = evaluationJudgeSlot
      ? createEvaluationJudgeAccess(connection, opened.vaultId, evaluationJudgeSlot)
      : createKnowledgeAccess(connection, opened.vaultId),
    sink = planQuestionId ? { type: 'local' as const } : { type: 'cloud' as const, providerId, endpointIdentity }
  for (const rootRef of roots.values()) {
    const grant = access.authorize({ rootRef, conversationId: binding.answer?.conversationId ?? null, purpose: 'evaluation_judge', sink })
    if (
      grant.decision !== 'allowed' ||
      (planQuestionId &&
        (grant.sourceClass !== 'knowledge' || grant.retention.class !== 'source' || grant.retention.bodyStorage !== 'persistent'))
    )
      throw new Error('Q0_JUDGE_RUNTIME_NOT_AUTHORIZED')
  }
  if (!request && !planQuestionId) return // A source preflight is not a future-send grant.
  const question = frozen.payload.questions.find((question) => question.id === (planQuestionId ?? request!.data.question.id))
  if (!question || !answer) throw unverified()
  const user = connection
    .prepare(
        `SELECT rowid sequence,id,conversation_id conversationId,role,content FROM messages WHERE conversation_id=? AND role='user'
    AND rowid<(SELECT rowid FROM messages WHERE id=?) ORDER BY rowid DESC LIMIT 1`
    )
    .get(answer.conversationId, answer.id) as
    | { sequence: number; id: string; conversationId: string; role: string; content: string }
    | undefined
  if (!user || user.content !== question.q) throw unverified()
  let previous: typeof user | undefined = undefined
  if (question.prev) {
    previous = connection
      .prepare(
        `SELECT rowid sequence,id,conversation_id conversationId,role,content FROM messages WHERE conversation_id=? AND role='user'
      AND rowid<(SELECT rowid FROM messages WHERE id=?) ORDER BY rowid DESC LIMIT 1`
      )
      .get(answer.conversationId, user.id) as typeof user | undefined
    if (previous?.content !== question.prev) throw unverified()
  }
  const originalRoots = new Set(
    frozen.payload.sources.map((source) => key({ vaultId: opened.vaultId, entityType: 'source', entityId: binding.sources[source.id].sourceId }))
  )
  if (planQuestionId && [...roots.keys()].some((root) => !originalRoots.has(root))) throw unverified()
  const factsHash = hashQ0({
    vaultId: opened.vaultId,
    binding,
    sourceFacts,
    answer,
    contextOwner,
    graphs,
    roots: [...roots.values()],
    citations,
    readiness,
    user,
    previous
  })
  if (prepared) {
    if (factsHash !== prepared.factsHash) throw unverified()
    return
  }
  const corpus = readQ0JudgeCorpus(frozen.payload),
    references = q0JudgeReferences(question, citations, bindings, corpus),
    expected = q0JudgePrompt(question, { content: answer.content || answer.uiText || '', citations, readiness }, references, bindings)
  if (request && (expected.inputHash !== request.inputHash || hashQ0(request.data) !== expected.inputHash)) throw unverified()
  if (planQuestionId) {
    const originalSources = new Map<string, Q0JudgeInputSnapshot['sources'][number]>()
    for (const source of frozen.payload.sources) {
      const mapped = binding.sources[source.id],
        rootRef = { vaultId: opened.vaultId, entityType: 'source' as const, entityId: mapped.sourceId }
      originalSources.set(key(rootRef), { rootRef, revisionId: mapped.revisionId, original: { path: source.path, sha256: source.sha256 } })
    }
    const snapshot: Q0JudgeInputSnapshot = freeze({
      request: expected,
      runtimeBinding: binding,
      vaultId: opened.vaultId,
      roots: [...roots.values()],
      sources: [...originalSources.values()],
      messageHash: hashQ0({
        conversationId: answer.conversationId,
        role: answer.role,
        status: answer.status,
        content: answer.content,
        uiText: answer.uiText,
        citations: answer.citations,
        context: answer.context
      })
    })
    preparedInputs.set(snapshot, { connection, frozen: freeze(frozen), questionId: planQuestionId, factsHash })
    return snapshot
  }
}
