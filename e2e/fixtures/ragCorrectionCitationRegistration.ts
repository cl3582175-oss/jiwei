import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import type { RequestReadSession } from '../../src/main/services/ai/requestReadSession'
import type { ChatStorage } from '../../src/main/services/ai/chatStorage'
import type { createCitationSnapshotter } from '../../src/main/services/knowledgeHealth/evidence'
import { formulaRelationBody, stalePreviewLocation } from './ragStalePreview'

type Owner = {
  directory: string
  dbPath: string
  vaultId: string
  sourceId: string
  revisionId: string
  connection: Database.Database
  storage: ChatStorage
  reader: RequestReadSession
  capture: ReturnType<typeof createCitationSnapshotter>
  messageId: string
  stopOutput(): void
  next: number
}
const owners = new Map<string, Owner>()

/** Create the genuine output/read owners before preview captures its policy.
 * Registration deliberately does not seal message context: the namespace is
 * not_collected, and no model send, final answer or complete ledger is claimed. */
export async function prepareNativeCorrectionCitationRegistration(directory: string, sourceId: string, revisionId: string) {
  const { app } = await import('electron'),
    location = stalePreviewLocation(directory, app.getPath('userData')),
    { openKnowledgeConnection } = await import('../../src/main/db/knowledgeConnection'),
    { registerPayloadFunctions } = await import('../../src/main/db/derivedPayloads'),
    { RepresentationStore } = await import('../../src/main/services/ai/representationStore'),
    { chatStorage } = await import('../../src/main/services/ai/chatStorage'),
    { createRequestReadSession } = await import('../../src/main/services/ai/requestReadSession'),
    { createCitationSnapshotter } = await import('../../src/main/services/knowledgeHealth/evidence'),
    connection = openKnowledgeConnection(location.dbPath)
  let reader: RequestReadSession | undefined, storage: ChatStorage | undefined, stopOutput: (() => void) | undefined
  try {
    registerPayloadFunctions(connection)
    const store = new RepresentationStore({ connection, vaultId: location.vaultId }),
      active = store.active()
    if (
      !active ||
      !store
        .getManifest(active.manifest)
        .roots.some((row) => row.rootType === 'source' && row.rootId === sourceId && row.revisionId === revisionId)
    )
      throw new Error('CITATION_REGISTRATION_CURRENT_IMPORTED_REVISION_REQUIRED')
    storage = chatStorage(connection)
    const conversationId = uuidv7(),
      messageId = uuidv7(),
      now = Date.now()
    storage.insertConversation({
      id: conversationId,
      title: 'T034 unsent evidence preparation',
      incognito: false,
      createdAt: now,
      updatedAt: now
    })
    storage.insertMessage({
      id: messageId,
      conversationId,
      role: 'assistant',
      content: '',
      status: 'streaming',
      createdAt: now,
      updatedAt: now
    })
    stopOutput = storage.beginOutput(messageId, new AbortController())
    reader = createRequestReadSession(
      { connection, vaultId: location.vaultId },
      {
        requestedHardScope: [{ vaultId: location.vaultId, entityType: 'source', entityId: sourceId }],
        currentSupplements: [],
        conversationId,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      }
    )
    const binding = reader.bindings.find((row) => row.rootRef.entityType === 'source' && row.rootRef.entityId === sourceId)
    if (binding?.kind !== 'durable_manifest' || binding.revisionId !== revisionId)
      throw new Error('CITATION_REGISTRATION_SAME_DURABLE_REVISION_REQUIRED')
    const ownerId = uuidv7()
    owners.set(ownerId, {
      ...location,
      sourceId,
      revisionId,
      connection,
      storage,
      reader,
      capture: createCitationSnapshotter(reader),
      messageId,
      stopOutput,
      next: 1
    })
    return { ownerId, messageId, conversationId, revisionId, namespace: 'not_collected' as const }
  } catch (error) {
    reader?.release()
    stopOutput?.()
    storage?.close()
    connection.close()
    throw error
  }
}

/** Real selected evidence objects enter the production registration owner.
 * No message/context write occurs between the two stages, so an old preview
 * cannot be rejected merely because this fixture changed its policy epoch. */
export async function registerNativeCorrectionCitation(directory: string, ownerId: string) {
  const { app } = await import('electron'),
    location = stalePreviewLocation(directory, app.getPath('userData')),
    owner = owners.get(ownerId)
  if (!owner || owner.directory !== location.directory || owner.dbPath !== location.dbPath || owner.vaultId !== location.vaultId)
    throw new Error('CITATION_REGISTRATION_OWNER_REQUIRED')
  if (owner.next > 2) throw new Error('CITATION_REGISTRATION_STAGES_EXHAUSTED')
  const { readEvidenceText } = await import('../../src/main/services/ai/evidenceReader'),
    { selectedContextHit, selectedContextRangeHit } = await import('../../src/main/services/ai/selectedContext'),
    { retainRegisteredEvidence } = await import('../../src/main/services/knowledgeHealth/evidenceStore'),
    { readRetainedCitationLedger } = await import('../../src/main/services/knowledgeHealth/citationLedgerReadModel'),
    { readDraftImpactDependencies } = await import('../../src/main/services/knowledgeHealth/draftChangeImpact'),
    root = { vaultId: owner.vaultId, entityType: 'source' as const, entityId: owner.sourceId },
    view = readEvidenceText(owner.reader, root),
    unit = view.units.find((item) => item.projectionRole !== 'navigation' && item.text?.includes(formulaRelationBody))
  if (view.binding.kind !== 'durable_manifest' || view.binding.revisionId !== owner.revisionId || !unit?.text)
    throw new Error('CITATION_REGISTRATION_ACTUAL_A1_EVIDENCE_REQUIRED')
  const hit =
      owner.next === 1
        ? selectedContextHit(owner.reader, view, unit)
        : selectedContextRangeHit(owner.reader, view, unit, 0, Math.floor(unit.text.length / 2)),
    snapshot = owner.capture(hit),
    n = owner.next,
    retained = retainRegisteredEvidence(owner.reader, owner.messageId, [{ n, snapshot, retired: false, attempts: [] }]),
    evidenceId = snapshot.ref.type === 'evidence' ? snapshot.ref.evidenceId : null
  if (!evidenceId || !retained.has(evidenceId)) throw new Error('CITATION_REGISTRATION_NOT_RETAINED')
  owner.next++
  return {
    messageId: owner.messageId,
    n,
    evidenceId,
    revisionId: owner.revisionId,
    namespace: readRetainedCitationLedger(owner.connection, owner.messageId),
    impact: readDraftImpactDependencies(owner.connection, root, owner.revisionId)
  }
}

export async function closeNativeCorrectionCitationRegistrations(directory: string) {
  if (!owners.size) return []
  const { app } = await import('electron'),
    { directory: owned } = stalePreviewLocation(directory, app.getPath('userData')),
    closed: string[] = []
  for (const [id, owner] of owners) {
    if (owner.directory !== owned) continue
    try {
      owner.storage.finishOutput(owner.messageId, { content: '', citations: null, usage: null, status: 'stopped', updatedAt: Date.now() })
    } finally {
      owner.reader.release()
      owner.stopOutput()
      owner.storage.close()
      owner.connection.close()
      owners.delete(id)
    }
    closed.push(id)
  }
  return closed
}

/** Independent WAL observation contains metadata only and proves zero writes. */
export async function inspectNativeCorrectionCitationImpact(directory: string, sourceId: string, revisionId: string) {
  const { app } = await import('electron'),
    location = stalePreviewLocation(directory, app.getPath('userData')),
    { openKnowledgeConnection } = await import('../../src/main/db/knowledgeConnection'),
    { readDerivedPayload, parsePayloadScopeKey, payloadHash } = await import('../../src/main/db/derivedPayloads'),
    { jobConfigurationHash } = await import('../../src/main/services/knowledgeHealth/jobInput'),
    connection = openKnowledgeConnection(location.dbPath, { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get() as { n: number },
      entries = connection
        .prepare(
          `SELECT c.id,c.scope_id messageId,c.citation_no citationNo,c.retired,e.revision_id revisionId
        FROM citation_entries c JOIN evidence_snapshots e ON e.id=c.evidence_id
        WHERE e.vault_id=? AND e.root_type='source' AND e.root_id=? ORDER BY c.id`
        )
        .all(location.vaultId, sourceId) as {
        id: string
        messageId: string
        citationNo: number
        retired: number
        revisionId: string
      }[],
      count = (table: string) => (connection.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n,
      previews = (
        connection
          .prepare(
            `SELECT c.id,c.payload_scope_key scope,c.impact_payload_id payloadId
        FROM change_previews c JOIN draft_change_plans p ON p.preview_id=c.id JOIN representation_revisions r ON r.id=p.base_revision_id
        WHERE r.root_type='source' AND r.root_id=? ORDER BY c.created_at,c.id`
          )
          .all(sourceId) as { id: string; scope: string; payloadId: string }[]
      ).map((row) => {
        const [kind, ownerId, lifecycle] = parsePayloadScopeKey(row.scope)
        if (kind !== 'artifact' || ownerId !== `change_preview:${row.id}`) throw new Error('CITATION_IMPACT_PREVIEW_SCOPE_MISMATCH')
        const bytes = readDerivedPayload(connection, row.payloadId, {
          ownerType: 'artifact',
          ownerId: `change_preview:${row.id}`,
          lifecycle
        })
        if (!bytes) throw new Error('CITATION_IMPACT_PREVIEW_UNAVAILABLE')
        const value = JSON.parse(bytes.toString()) as { observedCitationCount?: number; citationCount: unknown; caseCount?: unknown }
        return {
          previewToken: row.id,
          observedCitationCount: value.observedCitationCount,
          citationCount: value.citationCount,
          caseCount: value.caseCount
        }
      }),
      bindings = {
        policy: connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get(),
        source: connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id=?").get(sourceId),
        base: connection
          .prepare('SELECT id,content_hash,source_epoch,recipe_id,availability FROM representation_revisions WHERE id=?')
          .get(revisionId),
        configurationHash: jobConfigurationHash(connection),
        recipeSelectionHash: payloadHash(
          JSON.stringify(connection.prepare('SELECT * FROM processing_recipe_selection ORDER BY selector').all())
        ),
        embeddingEpochHash: payloadHash(
          JSON.stringify(connection.prepare('SELECT * FROM embedding_compatibility_epochs ORDER BY profile_id,epoch').all())
        ),
        drafts: connection
          .prepare(
            'SELECT id,edit_sequence,state,availability,patches_payload_id FROM representation_drafts WHERE base_revision_id=? ORDER BY id'
          )
          .all(revisionId),
        active: connection.prepare('SELECT * FROM active_index ORDER BY key').all()
      },
      sends = {
        modelAttempts: count('model_evidence_attempts'),
        sendMembers: count('citation_send_members'),
        finalLinks: count('answer_evidence_links')
      },
      after = connection.prepare('SELECT total_changes() n').get() as { n: number }
    if (before.n !== after.n) throw new Error('CITATION_IMPACT_READER_WROTE')
    return {
      readonly: connection.readonly,
      totalChanges: { before: before.n, after: after.n },
      entries,
      observedCitationCount: entries.length,
      previews,
      bindings,
      sends
    }
  } finally {
    connection.close()
  }
}
