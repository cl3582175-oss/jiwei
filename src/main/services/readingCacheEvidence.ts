import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { READING_STYLE_VERSION, type ReadingTarget, type ReadingBatch, type VocabularyInput } from '@shared/reading'
import { EvidenceDependencyGraphSchema } from '@shared/ragCore'
import { getDb, getSqlite } from '../db'
import { translationCache } from '../db/schema'
import { payloadHash } from '../db/derivedPayloads'
import { isSensitiveUrl } from '../lib/browserPolicy'
import { newId } from '../lib/ids'
import { readingAccess, readingError } from './readingPrivacy'
import { getSettings } from './settings'
import { sourceEvidenceDependencyGraphs } from './sourceEvidence'
import { currentRepresentationVault } from './ai/requestReader'
import {
  captureRootMetadataDependencies,
  captureWebMetadataDependencies,
  historyEvidenceDependenciesReadable,
  mergeEvidenceDependencies
} from './ai/evidenceDependencies'
import { freeze } from './ai/representationEncoding'
import { readingCacheKey } from '../lib/reading'

const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  key = (id: string) => 'reading-cache-evidence:' + id,
  StepSchema = z.strictObject({ id: z.uuidv7(), systemHash: sha, promptHash: sha, resultHash: sha }),
  RecordSchema = z.strictObject({
    version: z.literal('reading-cache-evidence-v1'),
    vaultId: z.string().min(1),
    cacheId: sha,
    receiptId: z.uuidv7(),
    payloadHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha,
    inputUrls: z.array(z.string().max(4096)),
    inputUrlsHash: sha,
    inputHash: sha,
    logicalStep: StepSchema
  }),
  payload = (id: string) =>
    getSqlite()
      .prepare(
        'SELECT id,text_hash,target_language,style_version,translation,annotations,model,created_at FROM translation_cache WHERE id=?'
      )
      .get(id)

/** Explicit visible input; source metadata is not certified as an immutable
 * quotation. Browser batches retain their actual main-owned URL policy too. */
export function captureReadingInput(target: ReadingTarget, paragraphs: ReadingBatch['paragraphs']) {
  const opened = currentRepresentationVault(),
    access = readingAccess(target)
  access.guard()
  const inputUrls = access.url ? [access.url] : [],
    inputHash = hash({ target, paragraphs, inputUrls }),
    sourceStamp = () =>
      target.kind === 'source'
        ? hash([
            opened.connection.prepare('SELECT id,asset_id,url,kind FROM sources WHERE id=?').get(target.id),
            sourceEvidenceDependencyGraphs(opened.connection, target.id)
          ])
        : null,
    initialStamp = sourceStamp(),
    sourceGraph =
      target.kind === 'source'
        ? captureRootMetadataDependencies(
            opened,
            newId(),
            { vaultId: opened.vaultId, entityType: 'source', entityId: target.id },
            { view: 'visible_reading_batch', paragraphs }
          )
        : mergeEvidenceDependencies(newId(), []),
    graph = mergeEvidenceDependencies(newId(), [
      sourceGraph,
      ...inputUrls.map((url) => captureWebMetadataDependencies(opened, newId(), url, { view: 'visible_reading_batch', paragraphs }))
    ]),
    input = Object.freeze({
      ...opened,
      inputUrls: Object.freeze(inputUrls),
      inputHash,
      graph,
      assertCurrent(): void {
        if (getSqlite() !== opened.connection || !opened.connection.open) throw new Error(readingError('changed'))
        access.guard()
        if (sourceStamp() !== initialStamp) throw new Error(readingError('changed'))
      }
    })
  owned.add(input)
  return input
}
type ReadingInput = ReturnType<typeof captureReadingInput>
const owned = new WeakSet<ReadingInput>()

/** Called with the actual logical structured request/result, in the cache's
 * write transaction. This is not a transport-attempt or quotation attestation. */
export function sealReadingCache(id: string, input: ReadingInput, logicalStep: z.infer<typeof StepSchema>): string {
  if (!owned.has(input) || getSqlite() !== input.connection || !input.connection.inTransaction || !payload(id))
    throw new Error('READING_CACHE_TRANSACTION_REQUIRED')
  input.assertCurrent()
  const saved = RecordSchema.parse({
      version: 'reading-cache-evidence-v1',
      vaultId: input.vaultId,
      cacheId: id,
      receiptId: newId(),
      payloadHash: hash(payload(id)),
      graph: input.graph,
      graphHash: hash(input.graph),
      inputUrls: input.inputUrls,
      inputUrlsHash: hash(input.inputUrls),
      inputHash: input.inputHash,
      logicalStep
    }),
    raw = JSON.stringify(saved)
  input.connection.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key(id), raw)
  // Charge provenance to the existing byte budget rather than keeping a second,
  // unbounded metadata cache alongside it. used_at is deliberately not payload.
  input.connection.prepare('UPDATE translation_cache SET bytes=bytes+? WHERE id=?').run(Buffer.byteLength(raw, 'utf8'), id)
  return saved.receiptId
}
function inputAllowed(saved: z.infer<typeof RecordSchema>): boolean {
  return (
    saved.inputUrls.every((url) => !isSensitiveUrl(url, getSettings(getSqlite()).browser?.aiBlockedSites ?? [])) &&
    historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', getSqlite())
  )
}

/** A legacy, mismatched or revoked cache is a miss, never a new original. The
 * retained row stays local until ordinary replacement/eviction/explicit clearing. */
export function captureReadingCache(id: string) {
  try {
    const opened = currentRepresentationVault(),
      row = getDb().select().from(translationCache).where(eq(translationCache.id, id)).get(),
      raw = (opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(key(id)) as { value: string } | undefined)?.value,
      saved = RecordSchema.parse(JSON.parse(raw ?? '{}'))
    if (
      !row ||
      saved.cacheId !== id ||
      saved.vaultId !== opened.vaultId ||
      saved.payloadHash !== hash(payload(id)) ||
      saved.graphHash !== hash(saved.graph) ||
      saved.inputUrlsHash !== hash(saved.inputUrls) ||
      !inputAllowed(saved)
    )
      return null
    return freeze({
      row,
      graph: saved.graph,
      inputUrls: saved.inputUrls,
      receiptId: saved.receiptId,
      logicalStep: saved.logicalStep,
      assertCurrent(): void {
        if (getSqlite() !== opened.connection || !opened.connection.open) throw new Error(readingError('changed'))
        const current = (opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(key(id)) as { value: string } | undefined)
          ?.value
        if (current !== raw || saved.payloadHash !== hash(payload(id))) throw new Error(readingError('changed'))
        if (!inputAllowed(saved)) throw new Error(readingError('privacy'))
      }
    })
  } catch {
    return null
  }
}

export function removeReadingCacheEvidence(ids?: string[]): void {
  const connection = getSqlite()
  if (!connection.inTransaction) throw new Error('READING_CACHE_TRANSACTION_REQUIRED')
  if (!ids) {
    connection.prepare("DELETE FROM meta WHERE key LIKE 'reading-cache-evidence:%'").run()
    return
  }
  const remove = connection.prepare('DELETE FROM meta WHERE key=?')
  ids.forEach((id) => remove.run(key(id)))
}

/** The result reference binds the actual cached word/gloss/context. It cannot
 * supply caller-created dependencies or authorize another cache owner. */
export function captureReadingWordEvidence(input: VocabularyInput, lemma: string) {
  if (!input.readingReceiptId) return null
  const saved = captureReadingCache(readingCacheKey(input.sentence, 'zh', READING_STYLE_VERSION, lemma))
  if (
    !saved ||
    saved.receiptId !== input.readingReceiptId ||
    !(JSON.parse(saved.row.annotations) as { word: string; gloss: string }[]).some(
      (annotation) => annotation.word.toLowerCase() === input.word.toLowerCase() && annotation.gloss === input.gloss
    )
  )
    throw new Error(readingError('changed'))
  saved.assertCurrent()
  return saved
}
