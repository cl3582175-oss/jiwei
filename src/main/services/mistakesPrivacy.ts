import { eq } from 'drizzle-orm'
import { getDb } from '../db'
import { mistakes, notes } from '../db/schema'
import type { Mistake } from '@shared/mistakes'
import { mistakeText } from './mistakesMessages'
import { captureStoredMistakeEvidence } from './mistakeEvidence'
import { canUseNote } from './notePrivacy'
import { currentRepresentationVault } from './ai/requestReader'
import { captureRootMetadataDependencies, mergeEvidenceDependencies } from './ai/evidenceDependencies'
import { newId } from '../lib/ids'

type SourceIdentity = Pick<Mistake, 'id' | 'sourceKind' | 'sourceRef' | 'assetId'>
let sourceGuard: (source: SourceIdentity) => void = () => undefined
/** 入口所属服务解析服务器保留的来源身份，不能相信 renderer 传入的允许标记。 */
export function setMistakePrivacyGuard(guard: (source: SourceIdentity) => void): void {
  sourceGuard = guard
}
export function requireMistake(id: string): typeof mistakes.$inferSelect {
  const row = getDb().select().from(mistakes).where(eq(mistakes.id, id)).get()
  if (!row || row.deletedAt) throw new Error(mistakeText('missing'))
  return row
}
function requirePolicy(row: typeof mistakes.$inferSelect): void {
  if ((JSON.parse(row.flags) as string[]).includes('local-only')) throw new Error(mistakeText('localOnly'))
  if (row.noteId) {
    const note = getDb().select().from(notes).where(eq(notes.id, row.noteId)).get()
    if (!note || note.deletedAt || note.aiExcluded || !canUseNote(row.noteId, null)) throw new Error(mistakeText('localOnly'))
  }
  sourceGuard(row)
}
export function captureMistakeEvidence(id: string) {
  try {
    const input = captureStoredMistakeEvidence(id)
    if (!input) return null
    requirePolicy(input.row)
    const opened = currentRepresentationVault(),
      graph = mergeEvidenceDependencies(newId(), [
        input.graph,
        ...(input.row.noteId
          ? [
              captureRootMetadataDependencies(
                opened,
                newId(),
                { vaultId: opened.vaultId, entityType: 'note', entityId: input.row.noteId },
                { view: 'mistake_read', mistakeId: id, rowId: input.row.rowId }
              )
            ]
          : [])
      ])
    return {
      ...input,
      graph,
      assertCurrent(): void {
        requirePolicy(requireMistake(id))
        input.assertCurrent()
      }
    }
  } catch {
    return null
  }
}
export function requireMistakeCloud(id: string): void {
  requirePolicy(requireMistake(id))
  if (!captureStoredMistakeEvidence(id)) throw new Error(mistakeText('localOnly'))
}
export type MistakeEvidenceInput = NonNullable<ReturnType<typeof captureMistakeEvidence>>
export type MistakeEvidenceScope = {
  onEvidence?(input: MistakeEvidenceInput): void
  onOmission?(): void
}
