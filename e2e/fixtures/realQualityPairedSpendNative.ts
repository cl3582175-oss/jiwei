import { app, net, session } from 'electron'
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { assertKnowledgeConnection, openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { createPairedEvaluationSpend, type PairedEvaluationLimits, type PairedEvaluationOwner } from './realQualityPairedSpend'

export type PairedSpendJournalInput = {
  directory: string
  planId: string
  journalPath: string
  scopeProofHash: string
  limits: PairedEvaluationLimits
}

/** Read the registered protocol from the running build. A separately
 * transpiled parser can have a different identity. */
export function pairedJudgeSystemHash(promptHash: string, parserHash: string): string {
  const main = realpathSync(join(app.getAppPath(), 'out/main/index.js')),
    children = createRequire(main).cache[main]?.children ?? [],
    engines = children.filter((module) => typeof module.exports.resolveIndependentJudge === 'function')
  if (engines.length !== 1) throw new Error('PAIRED_ACTIVE_JUDGE_PROTOCOL_REQUIRED')
  const resolved = engines[0].exports.resolveIndependentJudge(promptHash, parserHash)
  if (!resolved || resolved.responseFormat !== 'json_object' || typeof resolved.system !== 'string')
    throw new Error('PAIRED_ACTIVE_JUDGE_PROTOCOL_REQUIRED')
  return createHash('sha256').update(resolved.system).digest('hex')
}

/** The transport must call reserve synchronously just before forwarding. A
 * renderer preview or a previously finished attempt never authorizes a send. */
export function openPairedSpendJournal({ directory, planId, journalPath, scopeProofHash, limits }: PairedSpendJournalInput) {
  const owner = realpathSync(directory),
    data = realpathSync(join(owner, 'data')),
    config = JSON.parse(readFileSync(join(owner, 'jiwei-config.json'), 'utf8'))
  if (
    app.isPackaged ||
    owner !== realpathSync(app.getPath('userData')) ||
    data !== join(owner, 'data') ||
    data !== realpathSync(config.dataDir) ||
    !config.vaults?.some((row: { path: string }) => realpathSync(row.path) === data) ||
    !isAbsolute(journalPath) ||
    !/^[a-f0-9]{64}$/.test(scopeProofHash)
  )
    throw new Error('PAIRED_ISOLATED_OWNER_REQUIRED')
  const connection = openKnowledgeConnection(join(data, 'jiwei.db'), { readonly: true })
  let journal: number | undefined
  try {
    const current = connection.prepare(
      `SELECT p.plan_hash AS planHash, p.matrix_hash AS matrixHash, r.id AS runId, j.id AS jobId,
        CASE WHEN r.active_execution_id IS NOT NULL THEN 'generation' ELSE 'judge' END AS purpose,
        m.id AS cellId, m.case_id AS caseId, m.configuration_id AS configurationId, m.source_bindings AS sourceBindings,
        coalesce(r.active_execution_id,r.active_scoring_id) AS attemptId,
        CASE WHEN r.active_execution_id IS NOT NULL THEN r.active_generation_reserved_calls ELSE r.active_judge_reserved_calls END AS reservedCalls,
        CASE WHEN r.active_execution_id IS NOT NULL THEN r.active_generation_reserved_usd ELSE r.active_judge_reserved_usd END AS reservedUsd
       FROM eval_runs r
       JOIN jobs j ON r.job_id=j.id AND j.status='running' AND j.kind='knowledge.evaluate'
       JOIN eval_plans p ON p.id=r.eval_plan_id AND p.frozen_at IS NOT NULL AND p.result_kind='normal_chain_answer'
       LEFT JOIN eval_execution_attempts e ON e.id=r.active_scoring_execution_id AND e.run_id=r.id AND e.status='complete'
       JOIN eval_expected_matrix m ON m.id=CASE WHEN r.active_execution_id IS NOT NULL THEN r.active_cell_id ELSE e.matrix_cell_id END
          AND m.plan_id=p.id AND m.repetition=1
       WHERE p.id=? AND r.status='running'
         AND ((r.active_execution_id IS NOT NULL AND r.active_message_id IS NOT NULL AND r.active_scoring_id IS NULL)
           OR (r.active_execution_id IS NULL AND r.active_scoring_id IS NOT NULL AND e.id IS NOT NULL))`
    )
    const fd = openSync(journalPath, 'wx', 0o600)
    journal = fd
    const { dev, ino } = fstatSync(fd)
    let length = 0,
      paymentRequired = false,
      poisoned = false,
      closed = false
    const append = (event: unknown) => {
      if (closed || poisoned) throw new Error('PAIRED_JOURNAL_CLOSED')
      try {
        const file = lstatSync(journalPath)
        if (!file.isFile() || file.nlink !== 1 || file.dev !== dev || file.ino !== ino || file.size !== length)
          throw new Error('PAIRED_JOURNAL_CHANGED')
        const bytes = Buffer.from(JSON.stringify(event) + '\n')
        if (writeSync(fd, bytes) !== bytes.length) throw new Error('PAIRED_JOURNAL_SHORT_WRITE')
        fsyncSync(fd)
        length += bytes.length
      } catch (error) {
        poisoned = true
        throw error
      }
    }
    const reserve = createPairedEvaluationSpend(limits, append)
    append({
      kind: 'armed',
      planId,
      planHash: limits.planHash,
      matrixHash: limits.matrixHash,
      scopeProofHash,
      perCell: limits.perCell,
      prior: limits.prior,
      cumulativeLimit: limits.cumulative
    })
    const parent = openSync(dirname(journalPath), 'r')
    try {
      fsyncSync(parent)
    } finally {
      closeSync(parent)
    }
    return {
      reserve(body: string) {
        if (closed || poisoned) throw new Error('PAIRED_JOURNAL_CLOSED')
        if (paymentRequired) throw new Error('PAIRED_PROVIDER_PAYMENT_REQUIRED')
        assertKnowledgeConnection(connection)
        const rows = current.all(planId) as (PairedEvaluationOwner & { sourceBindings: string })[]
        if (rows.length !== 1) throw new Error('PAIRED_ACTIVE_CELL_REQUIRED')
        const { sourceBindings, ...cell } = rows[0],
          approved = limits.cases.find(({ id }) => id === cell.caseId),
          hashes = new Set((JSON.parse(sourceBindings) as { originalHash: string }[]).map(({ originalHash }) => originalHash))
        if (!approved || hashes.size !== new Set(approved.originalHashes).size || approved.originalHashes.some((hash) => !hashes.has(hash)))
          throw new Error('PAIRED_CELL_ORIGINALS_CHANGED')
        return reserve(cell, body)
      },
      recordOutcome(sequence: number, status?: number) {
        if (status === 402) paymentRequired = true
        try {
          append(status === undefined ? { kind: 'transport-error', sequence } : { kind: 'http', sequence, status })
        } catch {
          throw new Error('PAIRED_JOURNAL_WRITE_FAILED')
        }
      },
      close() {
        if (closed) return
        closed = true
        try {
          connection.close()
        } finally {
          closeSync(fd)
        }
      }
    }
  } catch (error) {
    connection.close()
    if (journal !== undefined) closeSync(journal)
    throw error
  }
}

const completionsPath = /^\/(?:v1\/)?chat\/completions$/
const cleanUrl = (url: URL) => !url.username && !url.password && !url.search && !url.hash
const denied = (code = 'PAIRED_FORWARD_DENIED') => new Response(code, { status: 403 })

/** Activate one metered route in an already network-fenced evaluation profile. */
export function armPairedSpendTransport(input: PairedSpendJournalInput & { requestUrl: string; loopbackUrl?: string }) {
  const endpoint = new URL(input.requestUrl),
    target = input.loopbackUrl ? new URL(input.loopbackUrl) : endpoint,
    protocol = session.defaultSession.protocol
  if (
    endpoint.origin !== 'https://api.deepseek.com' ||
    !cleanUrl(endpoint) ||
    !completionsPath.test(endpoint.pathname) ||
    (input.loopbackUrl &&
      (target.protocol !== 'http:' ||
        target.hostname !== '127.0.0.1' ||
        !target.port ||
        !cleanUrl(target) ||
        !completionsPath.test(target.pathname)))
  )
    throw new Error('PAIRED_FORWARD_ENDPOINT_INVALID')
  if (!protocol.isProtocolHandled('https') || !protocol.isProtocolHandled('http')) throw new Error('PAIRED_STARTUP_FENCE_REQUIRED')
  const guard = openPairedSpendJournal(input),
    original = net.fetch.bind(net)
  net.fetch = async (resource, init) => {
    if (!init?.bypassCustomProtocolHandlers) return original(resource, init)
    if (
      String(resource) !== target.href ||
      init.method !== 'POST' ||
      init.redirect !== 'error' ||
      init.signal?.aborted ||
      !(init.body instanceof ArrayBuffer)
    )
      return denied()
    let sequence: number
    try {
      sequence = guard.reserve(Buffer.from(init.body).toString('utf8')).sequence
    } catch (error) {
      const code = error instanceof Error && /^PAIRED_[A-Z_]+$/.test(error.message) ? error.message : 'PAIRED_FORWARD_DENIED'
      return denied(code)
    }
    let response: Response
    try {
      response = await original(resource, init)
    } catch (error) {
      guard.recordOutcome(sequence)
      throw error
    }
    try {
      guard.recordOutcome(sequence, response.status)
    } catch (error) {
      void response.body?.cancel().catch(() => {})
      throw error
    }
    return response
  }
  try {
    protocol.unhandle('https')
    protocol.handle('https', async (request) => {
      if (request.url !== endpoint.href || request.method !== 'POST' || request.signal.aborted) return denied()
      const headers = new Headers({ 'content-type': 'application/json' })
      if (!input.loopbackUrl) {
        const authorization = request.headers.get('authorization')
        if (!authorization?.startsWith('Bearer ') || authorization.length <= 7) return denied()
        headers.set('authorization', authorization)
      }
      return net.fetch(target.href, {
        method: 'POST',
        headers,
        signal: request.signal,
        redirect: 'error',
        body: await request.arrayBuffer(),
        bypassCustomProtocolHandlers: true
      })
    })
  } catch (error) {
    guard.close()
    // Keep the default session closed even if installing the route fails.
    protocol.handle('https', () => denied())
    throw error
  }
  app.once('will-quit', guard.close)
  // Closing just retires this owner. The fence remains fail-closed until
  // the isolated Electron process exits.
  return guard.close
}
