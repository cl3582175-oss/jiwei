import type Database from 'better-sqlite3'
import { directNoteAllowed, privateAttachmentsOf } from './notePrivacy'
import { directSourceAllowed } from './attachmentsAccess'
import { noteEvidenceDependencyGraphs, assertDependencyVault, assertDependencyWebInputs } from './ai/evidenceDependencies'
import { sourceEvidenceDependencyGraphs, sourceEvidenceInputAllowed } from './sourceEvidence'
import { evidenceRootReadableIn } from './dependencyPrivacyRead'

/** One live traversal for note/source cycles. Visited roots have already passed
 * their direct owner policy; no caller-supplied allow set or cached grant exists. */
export function evidenceRootReadable(
  type: 'note' | 'source',
  id: string,
  conversationId: string | null,
  connection: Database.Database
): boolean {
  return evidenceRootReadableIn(type, id, conversationId, connection, {
    directNoteAllowed,
    directSourceAllowed,
    privateAttachmentsOf,
    sourceEvidenceInputAllowed,
    noteEvidenceDependencyGraphs,
    sourceEvidenceDependencyGraphs,
    assertDependencyWebInputs,
    assertDependencyVault
  })
}
