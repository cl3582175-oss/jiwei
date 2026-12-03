import { BudgetSchema, sameSource, SourceRefSchema } from '@shared/ragCore'
import { payloadHash, payloadScopeKey, readDerivedPayload } from '../../db/derivedPayloads'
import type { LocalEmbeddingSession } from '../ai/localEmbedding'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { assertJobExecution, type JobContext, type JobExecutionLease } from '../jobs'
import { assertParserJobInput } from './jobInput'

type Owner = {
  opened: OpenedRepresentationVault
  ctx: JobContext
  previewId: string
  contentHash: string
  budget: ReturnType<typeof BudgetSchema.parse>
  calls: number
  tokens: number
}
const owners = new WeakMap<JobExecutionLease, Owner>()
function current(owner: Owner) {
  const { ctx, opened } = owner
  if (!ctx.executionLease || !ctx.inputGuard) throw new Error('RESTRICTED')
  ctx.signal?.throwIfAborted()
  assertJobExecution(ctx.executionLease, opened.connection, opened.vaultId)
  assertParserJobInput(ctx.inputGuard, opened.connection, opened.vaultId, ctx.executionLease)
  const row = opened.connection
    .prepare(
      `SELECT 1 FROM jobs j JOIN knowledge_work_confirmations c ON c.job_id=j.id
    JOIN change_previews p ON p.id=c.preview_id WHERE j.id=? AND j.kind='knowledge.reprocess' AND j.status='running'
    AND c.preview_id=? AND c.request_hash=? AND p.content_hash=c.request_hash AND p.availability='available' AND p.consumed_at IS NOT NULL`
    )
    .get(ctx.jobId, owner.previewId, owner.contentHash)
  if (!row) throw new Error('RESTRICTED')
}
/** Restricts one actual confirmed parser execution. Payloads, copied guards and
 * callbacks cannot install a reservation owner for an unrelated queue job. */
export function attachStrategyProjectionBudget(opened: OpenedRepresentationVault, ctx: JobContext, previewId: string): () => void {
  if (!ctx.executionLease || !ctx.inputGuard || owners.has(ctx.executionLease)) throw new Error('RESTRICTED')
  assertParserJobInput(ctx.inputGuard, opened.connection, opened.vaultId, ctx.executionLease)
  const row = opened.connection
      .prepare(
        `SELECT p.content_hash,p.payload_scope_key,p.impact_payload_id,j.payload,c.actor FROM knowledge_work_confirmations c
    JOIN change_previews p ON p.id=c.preview_id JOIN jobs j ON j.id=c.job_id WHERE c.job_id=? AND p.id=? AND p.action='reprocess'
    AND j.kind='knowledge.reprocess' AND j.status='running' AND p.availability='available' AND p.consumed_at IS NOT NULL AND c.request_hash=p.content_hash`
      )
      .get(ctx.jobId, previewId) as
      { content_hash: string; payload_scope_key: string; impact_payload_id: string; payload: string; actor: string } | undefined,
    scope = { ownerType: 'artifact' as const, ownerId: `change_preview:${previewId}` as const, lifecycle: 'work-preview-v1' }
  if (!row || row.payload_scope_key !== payloadScopeKey(scope)) throw new Error('RESTRICTED')
  const bytes = readDerivedPayload(opened.connection, row.impact_payload_id, scope)
  if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('RESTRICTED')
  const plan = JSON.parse(bytes.toString()),
    payload = JSON.parse(row.payload),
    budget = BudgetSchema.parse(plan.preview?.budget)
  if (
    plan.version !== 'strategy-reprocess-v1' ||
    plan.actor !== row.actor ||
    plan.vaultId !== opened.vaultId ||
    payload.vaultId !== opened.vaultId ||
    payload.actor !== row.actor ||
    payload.previewId !== previewId ||
    plan.preview?.previewToken !== previewId ||
    plan.preview?.budgetScope !== 'projection' ||
    budget.currency !== 'USD' ||
    budget.maxCost !== 0 ||
    budget.maxTokens > 8_388_608 ||
    budget.maxModelCalls > 4096 ||
    budget.maxDurationMs > 900_000 ||
    plan.request?.recipeId !== (ctx.inputGuard.proof.recipe as { id: string }).id ||
    !sameSource(SourceRefSchema.parse(plan.root), ctx.inputGuard.proof.original.root)
  )
    throw new Error('RESTRICTED')
  const owner: Owner = { opened, ctx, previewId, contentHash: row.content_hash, budget, calls: 0, tokens: 0 }
  current(owner)
  owners.set(ctx.executionLease, owner)
  return () => {
    if (ctx.executionLease && owners.get(ctx.executionLease) === owner) owners.delete(ctx.executionLease)
  }
}
export function strategyBudgetSession(ctx: JobContext, session: LocalEmbeddingSession): LocalEmbeddingSession {
  const owner = ctx.executionLease ? owners.get(ctx.executionLease) : undefined
  if (!owner) return session
  if (ctx.inputGuard !== owner.ctx.inputGuard) throw new Error('RESTRICTED')
  const check = () => {
    current(owner)
    session.assertCurrent()
  }
  return {
    ...session,
    assertCurrent: check,
    count: async (text) => {
      check()
      const result = await session.count(text)
      check()
      return result
    },
    embed: async (texts) => {
      check()
      let tokens = 0
      for (const text of texts) {
        const measured = await session.count(text)
        check()
        if (measured.state !== 'known') throw new Error('BUDGET_UNVERIFIABLE')
        tokens += measured.value
      }
      if (owner.calls + 1 > owner.budget.maxModelCalls || owner.tokens + tokens > owner.budget.maxTokens) throw new Error('RESOURCE_LIMIT')
      owner.calls++
      owner.tokens += tokens
      const result = await session.embed(texts)
      check()
      return result
    }
  }
}
