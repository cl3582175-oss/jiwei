import type { SourceRef } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import { currentRepresentationVault } from './requestReader'
import { createRequestReadSession, type RequestReadSession } from './requestReadSession'
import { lensSentences, transcriptRevision } from '../recordingContext'
import { captureCandidateEvidence } from '../discover/candidateEvidence'

/** Ephemeral input ownership, not a persistence grant or a second source registry.
 * Constructors below read the real business row themselves. Caller text/flags
 * cannot establish an inbox/feed/lens identity or relax its local-only policy. */
export interface SimilarityInput {
  readonly reader: RequestReadSession
  readonly text: string
  readonly textSnapshotHash: string
  readonly root?: SourceRef
  readonly sourceSnapshotHash?: string
  readonly localOnly: boolean
  readonly basis: 'page_visible_text' | 'inbox_text_and_recognition' | 'feed_title_and_summary' | 'captured_transcript_sentences'
  assertCurrent(): void
  release(): void
}
const owned = new WeakSet<SimilarityInput>()
export function assertSimilarityInput(input: SimilarityInput): void {
  if (!owned.has(input)) throw new Error('UNOWNED_SIMILARITY_INPUT')
  input.assertCurrent()
}

type Row = Record<string, unknown>
function rowInput(kind: 'inbox' | 'feed' | 'lens', id: string, operation: { guard: () => void; signal?: AbortSignal }): SimilarityInput {
  const opened = currentRepresentationVault(),
    db = opened.connection,
    access = createKnowledgeAccess(db, opened.vaultId),
    candidate = kind === 'feed' ? captureCandidateEvidence(id) : null
  if (kind === 'feed' && !candidate) throw new Error('SIMILARITY_INPUT_FORBIDDEN')
  const read = (): Row => {
    if (getSqlite() !== db) throw new Error('SIMILARITY_VAULT_CHANGED')
    operation.signal?.throwIfAborted()
    operation.guard()
    candidate?.assertCurrent()
    const row = db
      .prepare(
        `SELECT * FROM ${kind === 'inbox' ? 'inbox_items' : kind === 'feed' ? 'feed_items' : 'derivations'} WHERE id=? AND deleted_at IS NULL`
      )
      .get(id) as Row | undefined
    if (
      !row ||
      (kind === 'lens' && row.status !== 'running') ||
      (kind !== 'lens' && row.status !== 'new') ||
      (kind === 'inbox' && (row.filed_to || row.recognition_status === 'pending'))
    )
      throw new Error('SIMILARITY_OWNER_UNAVAILABLE')
    if (kind === 'inbox') {
      const sourceId = JSON.parse(String(row.origin)).recordingSourceId
      if (sourceId) {
        const source = db.prepare('SELECT ai_excluded,deleted_at FROM sources WHERE id=?').get(sourceId) as Row | undefined
        if (!source || source.ai_excluded || source.deleted_at) throw new Error('SIMILARITY_INPUT_FORBIDDEN')
      }
    }
    if (
      kind === 'feed' &&
      row.feed_id &&
      !db.prepare('SELECT 1 FROM feeds WHERE id=? AND enabled=1 AND deleted_at IS NULL').get(row.feed_id)
    )
      throw new Error('SIMILARITY_OWNER_UNAVAILABLE')
    return row
  }
  const initial = read(),
    stamp = payloadHash(JSON.stringify(initial))
  const assertInput = (): void => {
    if (payloadHash(JSON.stringify(read())) !== stamp) throw new Error('SIMILARITY_INPUT_CHANGED')
  }
  const root: SourceRef | undefined =
    kind === 'lens'
      ? Object.freeze({ vaultId: opened.vaultId, entityType: 'source' as const, entityId: String(initial.source_id) })
      : undefined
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
    { signal: operation.signal, reuseStableCorpus: true, ...(candidate ? { inputGuard: assertInput } : {}) }
  )
  const assertCurrent = () => {
    reader.assertCurrent()
    assertInput()
    if (root && transcriptRevision(root.entityId) !== initial.transcript_revision) throw new Error('SIMILARITY_TRANSCRIPT_CHANGED')
    if (
      root &&
      access.authorize({ rootRef: root, conversationId: null, purpose: 'local_embedding', sink: { type: 'local' } }).decision !== 'allowed'
    )
      throw new Error('SIMILARITY_INPUT_FORBIDDEN')
  }
  try {
    assertCurrent()
    let text: string
    if (root) {
      // The input is the actual job's deliberately captured current transcript,
      // independent of the selected candidate index. An older active manifest
      // cannot silently replace the job's frozen transcript revision.
      text = db.transaction(() => {
        assertCurrent()
        return lensSentences(root.entityId)
          .map((sentence) => sentence.text)
          .join('\n')
      })()
    } else
      text = kind === 'inbox' ? [initial.text, initial.recognized].filter(Boolean).join('\n\n') : `${initial.title}\n${initial.summary}`
    const basis =
      kind === 'inbox'
        ? ('inbox_text_and_recognition' as const)
        : kind === 'feed'
          ? ('feed_title_and_summary' as const)
          : ('captured_transcript_sentences' as const)
    const input = Object.freeze({
      reader,
      get text() {
        return text
      },
      textSnapshotHash: payloadHash(text),
      root,
      ...(root ? { sourceSnapshotHash: String(initial.transcript_revision) } : {}),
      localOnly: kind !== 'lens',
      basis,
      assertCurrent,
      release: () => {
        text = ''
        reader.release()
      }
    })
    owned.add(input)
    return input
  } catch (error) {
    reader.release()
    throw error
  }
}
export const captureInboxSimilarity = (id: string, operation: { guard: () => void; signal?: AbortSignal }): SimilarityInput =>
  rowInput('inbox', id, operation)
export const captureFeedSimilarity = (id: string, operation: { guard: () => void; signal?: AbortSignal }): SimilarityInput =>
  rowInput('feed', id, operation)
export const captureLensSimilarity = (id: string, operation: { guard: () => void; signal?: AbortSignal }): SimilarityInput =>
  rowInput('lens', id, operation)

/** Capture through the actual browser owner; no arbitrary page body argument. */
export async function capturePageSimilarity(tabId: string): Promise<SimilarityInput> {
  const manager = await import('../browser/manager'),
    { readPage } = await import('../browser/pages'),
    { getSettings } = await import('../settings'),
    opened = currentRepresentationVault(),
    tab = manager.getTab(tabId)
  if (!tab || tab.incognito || manager.isSensitive(tabId)) throw new Error('SIMILARITY_OWNER_UNAVAILABLE')
  const scope = tab.scope,
    url = tab.view.webContents.getURL()
  const guard = () => {
    if (
      getSqlite() !== opened.connection ||
      manager.getTab(tabId) !== tab ||
      tab.scope !== scope ||
      tab.incognito ||
      manager.isSensitive(tabId) ||
      tab.view.webContents.getURL() !== url ||
      (getSettings().browser?.proactivity ?? 'balanced') === 'quiet'
    )
      throw new Error('SIMILARITY_INPUT_CHANGED')
  }
  guard()
  const page = await readPage(tabId, Infinity)
  guard()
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
    { reuseStableCorpus: true }
  )
  let text = `${page.title}\n${page.text}`
  const input = Object.freeze({
    reader,
    get text() {
      return text
    },
    textSnapshotHash: payloadHash(text),
    localOnly: true,
    basis: 'page_visible_text' as const,
    assertCurrent: () => {
      reader.assertCurrent()
      guard()
    },
    release: () => {
      text = ''
      reader.release()
    }
  })
  owned.add(input)
  return input
}
