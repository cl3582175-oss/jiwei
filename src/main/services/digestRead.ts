import type Database from 'better-sqlite3'
import { getSqlite, onDatabaseClosing } from '../db'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload } from '../db/derivedPayloads'
import { currentRepresentationVault } from './ai/requestReader'
import { createRequestReadSession, assertOwnedReadSession, type RequestReadSession } from './ai/requestReadSession'
import { contextView } from './ai/selectedContext'
import { type EvidenceTextView } from './ai/evidenceReader'
import { authorizedPayloadScope, endpointIdentity } from './knowledgeHealth/access'
import { getSettings } from './settings'
import { captureOriginal, StaleInputError } from './knowledgeHealth/sourceInput'
import { captureOpenedSourceText } from './segments'
import { getProviderRow } from './ai/providers'
import { quickModel } from './ai/structured'
import type { DigestInput } from './digest'
import type { JobContext } from './jobs'

/** Metadata describes a selection; only the fresh owned reader grants access. */
export interface DigestDispatch {
  version: 1
  vaultId: string
  stage: 'selected' | 'prepare'
  original: string
  selection: string
  config: string
  quick: string
  unitIds?: string[]
}
export function openDigestReader(input: DigestInput, signal?: AbortSignal): RequestReadSession {
  const opened = currentRepresentationVault()
  const root = { vaultId: opened.vaultId, entityType: 'source' as const, entityId: input.sourceId }
  return createRequestReadSession(
    opened,
    {
      requestedHardScope: [root],
      conversationId: input.conversationId ?? null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: [root]
    },
    { signal }
  )
}
export function digestView(input: Pick<DigestInput, 'sourceId'>, reader: RequestReadSession): EvidenceTextView {
  assertOwnedReadSession(reader)
  if (getSqlite() !== reader.connection) throw new StaleInputError('DIGEST_OWNER_ENDED')
  const view = contextView(reader, 'source', input.sourceId)
  if (!view) throw new StaleInputError('DIGEST_SELECTED_INPUT_UNAVAILABLE')
  return view
}
export function withDigestReader<T>(input: DigestInput, reader: RequestReadSession | undefined, fn: (reader: RequestReadSession) => T): T {
  const selected = reader ?? openDigestReader(input)
  try {
    return fn(selected)
  } finally {
    if (!reader) selected.release()
  }
}
function original(connection: Database.Database, sourceId: string): string {
  const row = connection
    .prepare(
      `SELECT s.asset_id,s.url,s.original_name,s.title,s.kind,s.space,s.web_origin,e.epoch
    FROM sources s JOIN source_input_epochs e ON e.root_type='source' AND e.root_id=s.id
    WHERE s.id=? AND s.deleted_at IS NULL`
    )
    .get(sourceId)
  if (!row) throw new StaleInputError('SOURCE_UNAVAILABLE')
  return payloadHash(JSON.stringify(row))
}
export function digestRange(input: Pick<DigestInput, 'fromPage' | 'toPage'>, view: EvidenceTextView) {
  if (input.fromPage == null && input.toPage == null) return [...view.units]
  return view.units.filter((unit) => {
    const pages = unit.nativeRefs.flatMap((ref) =>
      ref.location.kind === 'page' ? [{ from: ref.location.page, to: ref.location.pageEnd ?? ref.location.page }] : []
    )
    if (!pages.length) {
      const match = /^page=(\d+)/.exec(String(unit.locator.value ?? ''))
      if (match)
        pages.push({ from: Number(match[1]), to: typeof unit.locator.pageEnd === 'number' ? unit.locator.pageEnd : Number(match[1]) })
    }
    return pages.some((page) => page.from <= (input.toPage ?? Number.MAX_SAFE_INTEGER) && page.to >= (input.fromPage ?? 1))
  })
}
function narrow(view: EvidenceTextView, unitIds?: string[]): EvidenceTextView {
  if (!unitIds) return view
  const ids = new Set(unitIds),
    units = view.units.filter((unit) => ids.has(unit.identity.id))
  if (units.length !== ids.size) throw new StaleInputError('DIGEST_SELECTED_MEMBERS_UNAVAILABLE')
  return { ...view, units, excludedUnitCount: view.excludedUnitCount + view.units.length - units.length }
}
function selection(input: DigestInput, view: EvidenceTextView, connection: Database.Database): string {
  const binding =
    view.binding.kind === 'durable_manifest'
      ? view.binding
      : {
          kind: view.binding.kind,
          rootRef: view.binding.rootRef,
          nativeStateHash: view.binding.nativeStateHash
        }
  // The requested processing range is fixed, including real native identities,
  // locators and unknown text. OCR outside that range is not part of this input.
  const range = digestRange(input, view)
  const ids = new Set(range.map((u) => u.identity.id))
  const native =
    view.binding.kind === 'transient_snapshot'
      ? {
          coverage: connection
            .prepare(`SELECT page,need,status,engine,text FROM source_pages WHERE source_id=? AND page>=? AND page<=? ORDER BY page,need`)
            .all(input.sourceId, input.fromPage ?? 1, input.toPage ?? Number.MAX_SAFE_INTEGER)
            .map((row) => {
              const r = row as { page: number; need: string; status: string; engine: string | null; text: string | null }
              return { ...r, text: r.text === null ? null : payloadHash(r.text) }
            }),
          aliases: (
            connection.prepare('SELECT old_id,new_id FROM segment_aliases WHERE source_id=? ORDER BY old_id').all(input.sourceId) as {
              old_id: string
              new_id: string
            }[]
          ).filter((a) => ids.has(a.old_id) || ids.has(a.new_id)),
          originalCoverage: 'unknown'
        }
      : view.coverage
  return payloadHash(
    JSON.stringify({
      binding,
      coverage: native,
      units: digestRange(input, view).map(({ identity, text, heading, nativeRefs, nativeId, locator }) => ({
        identity,
        text,
        heading,
        nativeRefs,
        nativeId,
        locator
      }))
    })
  )
}
function config(input: DigestInput, connection: Database.Database): { hash: string; quick: string } {
  const row = getProviderRow(input.providerId, connection)
  if (!row.enabled) throw new StaleInputError('DIGEST_PROVIDER_UNAVAILABLE')
  const quick = quickModel(input.providerId, input.model)
  const settings = getSettings()
  const recognition = settings.ai.recognition
  let recognitionProvider: ReturnType<typeof getProviderRow> | null = null
  if (recognition?.mode === 'cloud' && recognition.providerId) {
    try {
      recognitionProvider = getProviderRow(recognition.providerId, connection)
    } catch {
      /* Missing OCR config stays unavailable; existing text can still be digested. */
    }
  }
  // Explicit allow-list: never serialize/hash encrypted credentials or keys.
  return {
    quick,
    hash: payloadHash(
      JSON.stringify({
        providerId: input.providerId,
        kind: row.kind,
        baseUrl: row.baseUrl,
        enabled: row.enabled,
        modelCaps: row.modelCaps,
        models: row.models,
        sendEffort: row.sendEffort,
        quick,
        language: settings.language,
        recognition: {
          mode: recognition?.mode,
          auto: recognition?.auto,
          figures: recognition?.figures,
          providerId: recognition?.providerId,
          model: recognition?.model,
          provider: recognitionProvider
            ? {
                kind: recognitionProvider.kind,
                baseUrl: recognitionProvider.baseUrl,
                enabled: recognitionProvider.enabled,
                modelCaps: recognitionProvider.modelCaps
              }
            : null
        },
        reduce: input.model,
        task: input.task,
        fromPage: input.fromPage ?? null,
        toPage: input.toPage ?? null
      })
    )
  }
}
export function captureDigestDispatch(
  input: DigestInput,
  reader: RequestReadSession,
  prepare: boolean,
  unitIds?: string[]
): DigestDispatch {
  return reader.connection.transaction(() => {
    const view = narrow(digestView(input, reader), unitIds),
      model = config(input, reader.connection)
    return {
      version: 1 as const,
      vaultId: reader.vaultId,
      stage: prepare && view.binding.kind === 'transient_snapshot' ? ('prepare' as const) : ('selected' as const),
      original: original(reader.connection, input.sourceId),
      selection: selection(input, view, reader.connection),
      ...(view.binding.kind === 'durable_manifest' ? { unitIds: view.units.map((unit) => unit.identity.id) } : {}),
      config: model.hash,
      quick: model.quick
    }
  })()
}
export function checkDigestDispatch(input: DigestInput, dispatch: DigestDispatch, reader: RequestReadSession): void {
  if (!dispatch || dispatch.version !== 1) throw new StaleInputError('DIGEST_UNBOUND_LEGACY_JOB')
  const now = captureDigestDispatch(input, reader, dispatch.stage === 'prepare', dispatch.unitIds)
  if (
    now.vaultId !== dispatch.vaultId ||
    now.original !== dispatch.original ||
    now.config !== dispatch.config ||
    (dispatch.stage === 'selected' && now.selection !== dispatch.selection) ||
    (dispatch.stage === 'prepare' && digestView(input, reader).binding.kind !== 'transient_snapshot')
  )
    throw new StaleInputError('DIGEST_INPUT_CHANGED')
}

/** One processing attempt. Resume compares fresh captures with the one recorded
 * fingerprint; cached steps contain scoped refs only, never Points/ops/body. */
export async function digestProcessing(input: DigestInput, dispatch: DigestDispatch, reader: RequestReadSession, ctx: JobContext) {
  checkDigestDispatch(input, dispatch, reader)
  const view = narrow(digestView(input, reader), dispatch.unitIds),
    connection = reader.connection
  const frozen = captureDigestDispatch(input, reader, false, dispatch.unitIds)
  const originalReceipt = await captureOriginal({ connection, vaultId: reader.vaultId }, view.rootRef, ctx.signal)
  const fingerprint = payloadHash(JSON.stringify({ frozen, original: originalReceipt.proof }))
  const memory = new Map<string, unknown>()
  const policyEpoch = (connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }).epoch
  let firstFailure: StaleInputError | null = null
  const check = () => {
    ctx.signal?.throwIfAborted()
    if (ctx.isCanceled() || getSqlite() !== connection) throw new StaleInputError('DIGEST_OWNER_ENDED')
    const job = ctx.jobId
      ? (connection.prepare('SELECT kind,status,payload FROM jobs WHERE id=?').get(ctx.jobId) as
          { kind: string; status: string; payload: string } | undefined)
      : undefined
    if (
      !job ||
      job.kind !== 'source.digest' ||
      job.status !== 'running' ||
      JSON.stringify(JSON.parse(job.payload)) !== JSON.stringify(input)
    )
      throw new StaleInputError('DIGEST_JOB_OWNER_CHANGED')
    if (original(connection, input.sourceId) !== frozen.original || config(input, connection).hash !== frozen.config)
      throw new StaleInputError('DIGEST_INPUT_CHANGED')
    if ((connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }).epoch !== policyEpoch)
      throw new StaleInputError('DIGEST_POLICY_CHANGED')
    originalReceipt.assertCurrent()
    reader.assertCurrent()
    if (view.binding.kind === 'transient_snapshot')
      connection.transaction(() => {
        const snapshot = captureOpenedSourceText(connection, input.sourceId)
        const fresh = {
          ...view,
          units: snapshot.segments.map((s) => ({
            identity: { kind: 'native_segment' as const, id: s.id },
            ordinal: s.ordinal,
            text: s.text,
            heading: s.heading ?? '',
            nativeRefs: [],
            nativeId: s.id,
            locator: s.locator
          }))
        }
        if (selection(input, fresh, connection) !== frozen.selection) throw new StaleInputError('DIGEST_INPUT_CHANGED')
      })()
    const provider = getProviderRow(input.providerId, connection)
    const grant = reader.authorize(view.rootRef, 'generation', {
      type: 'cloud',
      providerId: input.providerId,
      endpointIdentity: endpointIdentity(provider.baseUrl)
    })
    if (grant.decision !== 'allowed') throw new StaleInputError(grant.reasonCode)
  }
  const guard = () => {
    if (firstFailure) throw firstFailure
    try {
      check()
    } catch (error) {
      memory.clear()
      firstFailure =
        error instanceof StaleInputError ? error : new StaleInputError(error instanceof Error ? error.message : 'DIGEST_OWNER_ENDED')
      throw firstFailure
    }
  }
  guard()
  const saved = await ctx.step('digest:v3:processing', input.sourceId, async () => ({ version: 1, fingerprint }), guard)
  guard()
  if (saved.version !== 1 || saved.fingerprint !== fingerprint) throw new StaleInputError('DIGEST_INPUT_CHANGED')
  const scope = () => {
    guard()
    return authorizedPayloadScope(reader.authorize(view.rootRef, 'persistence', { type: 'local' }))
  }
  const step = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const initial = scope(),
      initialKey = initial ? payloadScopeKey(initial) : null
    const cacheGuard = () => {
      const current = scope()
      if ((current ? payloadScopeKey(current) : null) !== initialKey) throw new StaleInputError('DIGEST_CACHE_OWNER_CHANGED')
    }
    cacheGuard()
    const ref = await ctx.step(
      `digest:v3:${key}`,
      input.sourceId,
      async () => {
        cacheGuard()
        const value = await work()
        cacheGuard()
        const bytes = Buffer.from(JSON.stringify(value))
        if (!initial) {
          memory.set(key, value)
          return { version: 1, fingerprint, hash: payloadHash(bytes), payloadId: null }
        }
        return connection.transaction(() => {
          cacheGuard()
          return { version: 1, fingerprint, hash: payloadHash(bytes), payloadId: putDerivedPayload(connection, initial, bytes) }
        })()
      },
      cacheGuard
    )
    cacheGuard()
    if (ref.version !== 1 || ref.fingerprint !== fingerprint) throw new StaleInputError('DIGEST_CACHE_UNBOUND')
    if (!initial) {
      if (ref.payloadId !== null || !memory.has(key)) throw new StaleInputError('DIGEST_EPHEMERAL_RESUME_UNAVAILABLE')
      const value = memory.get(key) as T
      if (payloadHash(JSON.stringify(value)) !== ref.hash) throw new StaleInputError('DIGEST_CACHE_CHANGED')
      return value
    }
    if (!ref.payloadId) throw new StaleInputError('DIGEST_CACHE_OWNER_CHANGED')
    const bytes = readDerivedPayload(connection, ref.payloadId, initial)
    if (!bytes || payloadHash(bytes) !== ref.hash) throw new StaleInputError('DIGEST_CACHE_UNAVAILABLE')
    cacheGuard()
    return JSON.parse(bytes.toString('utf8')) as T
  }
  const clear = () => memory.clear()
  const stopClosing = onDatabaseClosing((closing) => {
    if (closing === connection) clear()
  })
  ctx.signal?.addEventListener('abort', clear, { once: true })
  return {
    view,
    guard,
    step,
    quick: frozen.quick,
    fingerprint,
    release: () => {
      clear()
      stopClosing()
      ctx.signal?.removeEventListener('abort', clear)
    }
  }
}
