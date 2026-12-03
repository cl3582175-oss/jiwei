/** Only prepares genuine immutable fixture revisions/plan in the isolated test
 * vault. Decisions, drafts and cursor reads exercise the actual generated IPC. */
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { RepresentationOverrides } from '../../src/main/services/knowledgeHealth/overrides'
import type { SourceRef } from '../../src/shared/knowledgeHealth'

export { prepareDraftEvidence, inspectSavedDraftEvidence } from './knowledgeHealthDraftEvidence'

export function prepareOverrideEvidence(
  dbPath: string,
  ref: SourceRef,
  candidateRevisionId: string,
  sourceDraft: { draftId: string; expectedEditSequence: number }
) {
  const connection = openKnowledgeConnection(dbPath)
  try {
    registerPayloadFunctions(connection)
    const actor = (connection.prepare("SELECT value FROM meta WHERE key='user_id'").get() as { value: string } | undefined)?.value
    if (!actor) throw new Error('ACTUAL_TEST_ACTOR_MISSING')
    return new RepresentationOverrides(connection, ref.vaultId, actor).prepare({ ref, candidateRevisionId, sourceDraft })
  } finally {
    connection.close()
  }
}

export function inspectOverrideEvidence(dbPath: string) {
  const connection = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    return {
      decisions: connection.prepare('SELECT id,original_constraint_id,state FROM override_rebase_decisions ORDER BY id').all(),
      planEdits: connection.prepare('SELECT id,rebase_id,version,content_hash FROM override_rebase_edits ORDER BY id').all(),
      draftEdits: connection.prepare('SELECT id,draft_id,edit_sequence,content_hash FROM representation_draft_edits ORDER BY id').all(),
      payloads: connection.prepare('SELECT id FROM derived_payloads ORDER BY id').all()
    }
  } finally {
    connection.close()
  }
}
