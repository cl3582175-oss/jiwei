import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../db'
import { inboxItems } from '../db/schema'
import { payloadHash } from '../db/derivedPayloads'
import { newId } from '../lib/ids'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from './ai/requestReader'
import { captureRootMetadataDependencies, historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from './ai/evidenceDependencies'
import { canReadSource } from './attachmentsAccess'
import { isSensitiveUrl } from '../lib/browserPolicy'
import { getSettings } from './settings'

type Row = typeof inboxItems.$inferSelect
const sha = z.string().regex(/^[a-f0-9]{64}$/),
  InputSchema = z.strictObject({
    version: z.literal('inbox-input-evidence-v1'),
    vaultId: z.string().min(1),
    itemId: z.string().min(1),
    inputOrigin: z.enum(['user', 'ai', 'unknown']),
    payloadHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha
  }),
  SuggestionSchema = z.strictObject({
    version: z.literal('inbox-suggestion-evidence-v1'),
    vaultId: z.string().min(1),
    itemId: z.string().min(1),
    inputHash: sha,
    suggestionHash: sha,
    systemHash: sha,
    promptHash: sha,
    resultHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha
  }),
  hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  inputKey = (id: string) => 'inbox-input-evidence:' + id,
  suggestionKey = (id: string) => 'inbox-suggestion-evidence:' + id,
  row = (id: string) => getDb().select().from(inboxItems).where(eq(inboxItems.id, id)).get(),
  inputHash = (value: Row) =>
    hash([value.id, value.kind, value.text, value.recognized, value.recognitionStatus, value.assetId, value.origin, value.createdAt])
function stored(value: Row) {
  try {
    const raw = getSqlite().prepare('SELECT value FROM meta WHERE key=?').get(inputKey(value.id)) as { value: string } | undefined,
      saved = InputSchema.parse(JSON.parse(raw?.value ?? '{}'))
    return saved.itemId === value.id && saved.payloadHash === inputHash(value) && saved.graphHash === hash(saved.graph) ? saved : null
  } catch {
    return null
  }
}
export type InboxEvidenceWrite = { inputOrigin?: 'user' | 'ai' | 'unknown'; evidenceDependencies?: EvidenceDependencyGraph }

/** Raw capture and every edit/recognition retain their main-owned input record.
 * A legacy row, task result, or edited derived capture cannot turn into a new
 * user-authored input by losing its original dependency graph. */
export function sealInboxInputEvidence(id: string, input: InboxEvidenceWrite = {}, previous?: Row): void {
  const opened = currentRepresentationVault(),
    current = row(id)
  if (!opened.connection.inTransaction || !current) throw new Error('INBOX_INPUT_TRANSACTION_REQUIRED')
  const prior = previous ? stored(previous) : null,
    inputOrigin = previous
      ? prior?.vaultId === opened.vaultId
        ? prior.inputOrigin
        : 'unknown'
      : (input.inputOrigin ??
        (input.evidenceDependencies ? 'ai' : current.kind === 'task' || current.kind === 'pick' ? 'unknown' : 'user')),
    origin = JSON.parse(current.origin) as { recordingSourceId?: string; url?: string },
    graph = mergeEvidenceDependencies(newId(), [
      ...(previous
        ? [prior?.vaultId === opened.vaultId ? prior.graph : null]
        : inputOrigin === 'user' || input.evidenceDependencies
          ? []
          : [null]),
      ...(prior && prior.vaultId !== opened.vaultId ? [prior.graph] : []),
      ...(input.evidenceDependencies ? [input.evidenceDependencies] : []),
      ...(origin.recordingSourceId
        ? [
            captureRootMetadataDependencies(
              opened,
              newId(),
              {
                vaultId: opened.vaultId,
                entityType: 'source',
                entityId: origin.recordingSourceId
              },
              { view: 'inbox_recording_capture', itemId: id, inputHash: inputHash(current) }
            )
          ]
        : [])
    ]),
    saved = InputSchema.parse({
      version: 'inbox-input-evidence-v1',
      vaultId: opened.vaultId,
      itemId: id,
      inputOrigin,
      payloadHash: inputHash(current),
      graph,
      graphHash: hash(graph)
    })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(inputKey(id), JSON.stringify(saved))
}

/** Explicit local filing preserves unavailable historical provenance; it does
 * not grant permission to send an old capture or classification to AI. */
export function inboxInputDependencies(id: string): EvidenceDependencyGraph {
  const current = row(id),
    saved = current ? stored(current) : null
  return mergeEvidenceDependencies(newId(), [saved?.vaultId === currentRepresentationVault().vaultId ? saved.graph : null])
}
export function captureInboxEvidence(id: string) {
  try {
    const opened = currentRepresentationVault(),
      connection = opened.connection,
      current = row(id),
      saved = current ? stored(current) : null
    if (
      !current ||
      current.deletedAt !== null ||
      !saved ||
      saved.vaultId !== opened.vaultId ||
      saved.inputOrigin === 'unknown' ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', connection)
    )
      return null
    const origin = JSON.parse(current.origin) as { recordingSourceId?: string; url?: string }
    if (
      (origin.recordingSourceId && !canReadSource(origin.recordingSourceId, null, connection)) ||
      (origin.url && isSensitiveUrl(origin.url, getSettings().browser?.aiBlockedSites ?? []))
    )
      return null
    const snapshotHash = hash(saved)
    return {
      graph: saved.graph,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== connection) throw new Error('INBOX_INPUT_CHANGED')
        const actual = captureInboxEvidence(id)
        if (!actual || actual.snapshotHash !== snapshotHash) throw new Error('INBOX_INPUT_CHANGED')
      }
    }
  } catch {
    return null
  }
}

export function sealInboxSuggestionEvidence(
  id: string,
  graph: EvidenceDependencyGraph,
  generation: { system: string; prompt: string; result: unknown }
): void {
  const opened = currentRepresentationVault(),
    current = row(id)
  if (!opened.connection.inTransaction || !current?.suggestion) throw new Error('INBOX_SUGGESTION_TRANSACTION_REQUIRED')
  const saved = SuggestionSchema.parse({
    version: 'inbox-suggestion-evidence-v1',
    vaultId: opened.vaultId,
    itemId: id,
    inputHash: inputHash(current),
    suggestionHash: payloadHash(current.suggestion),
    systemHash: payloadHash(generation.system),
    promptHash: payloadHash(generation.prompt),
    resultHash: hash(generation.result),
    graph,
    graphHash: hash(graph)
  })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(suggestionKey(id), JSON.stringify(saved))
}
export function inboxSuggestionDependencies(id: string): EvidenceDependencyGraph {
  const opened = currentRepresentationVault(),
    current = row(id)
  if (!current?.suggestion) return mergeEvidenceDependencies(newId(), [null])
  const raw = opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(suggestionKey(id)) as { value: string } | undefined
  if (!raw) return mergeEvidenceDependencies(newId(), [null])
  const saved = SuggestionSchema.parse(JSON.parse(raw.value))
  if (
    saved.vaultId !== opened.vaultId ||
    saved.itemId !== id ||
    saved.inputHash !== inputHash(current) ||
    saved.suggestionHash !== payloadHash(current.suggestion) ||
    saved.graphHash !== hash(saved.graph)
  )
    throw new Error('INBOX_SUGGESTION_INPUT_CHANGED')
  return saved.graph
}
