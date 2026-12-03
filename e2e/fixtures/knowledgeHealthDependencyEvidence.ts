import { app } from 'electron'
import Database from 'better-sqlite3'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash } from '../../src/main/db/derivedPayloads'
import { readOpenedNoteState } from '../../src/main/services/noteStoredState'
import { decodeNoteState } from '../../src/main/services/noteReadSnapshot'
import { canUseNote } from '../../src/main/services/notePrivacy'
import { noteEvidenceDependencyGraphs, messageEvidenceDependencies } from '../../src/main/services/ai/evidenceDependencies'
import type { DocNode } from '../../src/shared/types'
import { EvidenceDependencyGraphSchema } from '../../src/shared/ragCore'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { eq } from 'drizzle-orm'
import {
  actions,
  insights,
  derivations,
  aiTaskRuns,
  mistakes,
  mistakeVariants,
  goals,
  goalPhases,
  goalMilestones,
  planEvents,
  feedItems
} from '../../src/main/db/schema'
import { readLensEvidenceReceipt } from '../../src/main/services/lensEvidence'
import { loadHarvestReceipt } from '../../src/main/services/reflectionHarvestEvidence'
import { historyEvidenceDependenciesReadable } from '../../src/main/services/ai/evidenceDependencies'
import { actionLensOrigin } from '../../src/main/services/actionEvidence'
import { canReadSource } from '../../src/main/services/attachmentsAccess'
import type { CourseGenerationStep } from '../../src/main/services/browser/courseEvidence'
import type { Anchor } from '../../src/shared/context'

/** Read-only observation of the actual Today cache, receipts and chat owners. */
export function inspectLearningStatusDependencies(directory: string, noteIds: string[]) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      read = (key: string) => {
        const raw = connection.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined
        return raw ? JSON.parse(raw.value) : null
      },
      briefing = read('today.briefing') as import('../../src/shared/activity').TodayBriefing | null,
      receipt = read('today.briefing-evidence'),
      messages = (
        connection.prepare('SELECT id,conversation_id,role,content,context,status FROM messages ORDER BY created_at,id').all() as {
          id: string
          conversation_id: string
          role: string
          content: string
          context: string | null
          status: string
        }[]
      ).map((row) => ({
        ...row,
        graph: messageEvidenceDependencies(row.context),
        readable: historyEvidenceDependenciesReadable(row.context, '', connection)
      })),
      noteStates = noteIds.map((id) => {
        const state = readOpenedNoteState(connection, id)
        return { id, stateHash: payloadHash(Buffer.from(state).toString('base64')), usable: canUseNote(id, null, connection) }
      })
    return {
      briefing,
      receipt,
      graphMatches: !!receipt && receipt.graphHash === payloadHash(JSON.stringify(receipt.graph)),
      payloadMatches: !!receipt && receipt.payloadHash === payloadHash(JSON.stringify(briefing)),
      receiptReadable:
        !!receipt && historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: receipt.graph }), '', connection),
      messages,
      noteStates,
      readonly: connection.readonly,
      changesBefore,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Read-only review observation. Card/FSRS writes still belong to the normal
 * renderer IPC path; this observer neither changes cards nor certifies input. */
export function inspectReviewDependencies(directory: string, noteIds: string[]) {
  const learning = inspectLearningStatusDependencies(directory, noteIds),
    connection = openKnowledgeConnection(join(directory, 'data', 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get()
    return {
      ...learning,
      reviewChecks: (connection.prepare("SELECT count(*) n FROM ai_usage WHERE purpose='review'").get() as { n: number }).n,
      cards: connection
        .prepare('SELECT id,note_id,block_id,state,reps,lapses,suspended,deleted_at FROM cards ORDER BY created_at,id')
        .all(),
      logs: connection.prepare('SELECT id,card_id,rating,state,reviewed_at FROM review_logs ORDER BY reviewed_at,id').all(),
      observerChangesBefore: before,
      observerChangesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Observes the real schedule store without any writer or receipt capability. */
export function inspectScheduleDependencies(directory: string, goalId: string, messageIds: string[]) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      db = drizzle(connection),
      read = (kind: string, row: { id: string }) => {
        const raw = connection.prepare('SELECT value FROM meta WHERE key=?').get(`${kind}-evidence:${row.id}`) as
          { value: string } | undefined
        if (!raw) return { row, receipt: null }
        const receipt = JSON.parse(raw.value),
          graph = EvidenceDependencyGraphSchema.parse(receipt.graph)
        return {
          row,
          receipt,
          graphMatches: receipt.graphHash === payloadHash(JSON.stringify(graph)),
          payloadMatches: receipt.payloadHash === payloadHash(JSON.stringify(row)),
          readable: historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)
        }
      },
      messages = messageIds.map((id) => {
        const row = connection.prepare('SELECT id,content,context FROM messages WHERE id=?').get(id) as {
          id: string
          content: string
          context: string | null
        }
        const graph = messageEvidenceDependencies(row.context)
        return { ...row, graph, readable: historyEvidenceDependenciesReadable(row.context, '', connection) }
      })
    return {
      phases: db
        .select()
        .from(goalPhases)
        .where(eq(goalPhases.goalId, goalId))
        .all()
        .filter((r) => r.deletedAt === null)
        .map((r) => read('phase', r)),
      milestones: db
        .select()
        .from(goalMilestones)
        .where(eq(goalMilestones.goalId, goalId))
        .all()
        .filter((r) => r.deletedAt === null)
        .map((r) => read('milestone', r)),
      events: db
        .select()
        .from(planEvents)
        .where(eq(planEvents.goalId, goalId))
        .all()
        .filter((r) => r.deletedAt === null)
        .map((r) => read('event', r)),
      messages,
      readonly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

export function inspectCalendarDependencies(directory: string, feedId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      records = drizzle(connection)
        .select()
        .from(planEvents)
        .where(eq(planEvents.feedId, feedId))
        .all()
        .filter((r) => r.deletedAt === null)
        .map((row) => {
          const raw = connection.prepare('SELECT value FROM meta WHERE key=?').get('event-evidence:' + row.id) as
              { value: string } | undefined,
            receipt = raw ? JSON.parse(raw.value) : null
          return {
            row,
            receipt,
            payloadMatches: receipt?.payloadHash === payloadHash(JSON.stringify(row)),
            readable: historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: receipt?.graph }), '', connection)
          }
        })
    return {
      records,
      readonly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Read-only observations of an actual remedy publication and local source
 * copy. This helper has no ingestion, scoring or receipt-writing capability. */
export function inspectDiscoveryRemedyDependencies(directory: string, itemId: string, sourceId: string, noteId: string, mistakeId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      pick = connection.prepare('SELECT * FROM feed_items WHERE id=?').get(itemId) as { inbox_id: string },
      read = (key: string) => {
        const raw = connection.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined
        if (!raw) return null
        const saved = JSON.parse(raw.value),
          graph = EvidenceDependencyGraphSchema.parse(saved.graph)
        return {
          ...saved,
          graph,
          graphMatches: saved.graphHash === payloadHash(JSON.stringify(graph)),
          readable: historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)
        }
      },
      receipt = read('discover-item-evidence:' + itemId),
      inbox = pick?.inbox_id
        ? {
            row: connection.prepare('SELECT * FROM inbox_items WHERE id=?').get(pick.inbox_id),
            input: read('inbox-input-evidence:' + pick.inbox_id)
          }
        : null,
      source = sourceId
        ? {
            row: connection.prepare('SELECT * FROM sources WHERE id=?').get(sourceId),
            receipt: read('source-evidence:' + sourceId),
            readable: canReadSource(sourceId, null, connection)
          }
        : null,
      originalNote = { stateHash: payloadHash(readOpenedNoteState(connection, noteId)), usable: canUseNote(noteId, null, connection) },
      mistake = {
        row: drizzle(connection).select().from(mistakes).where(eq(mistakes.id, mistakeId)).get(),
        receipt: read('mistake-evidence:' + mistakeId)
      }
    return {
      pick,
      receipt,
      inbox,
      source,
      similarityAudit: connection.prepare("SELECT summary,status,detail FROM agent_audit WHERE tool='discover.similarity'").all(),
      candidates: drizzle(connection)
        .select()
        .from(feedItems)
        .all()
        .map((row) => {
          const receipt = read('discover-candidate-evidence:' + row.id)
          return {
            row,
            receipt,
            payloadMatches:
              receipt?.payloadHash ===
              payloadHash(
                JSON.stringify([
                  row.id,
                  row.feedId,
                  row.origin,
                  row.url,
                  row.title,
                  row.summary,
                  row.author,
                  row.publishedAt,
                  row.audioUrl,
                  row.pdfUrl
                ])
              ),
            stepsMatch: receipt?.stepsHash === payloadHash(JSON.stringify(receipt?.steps))
          }
        }),
      originalNote,
      mistake,
      readonly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Stored path/phase receipts only. No producer, apply or provenance writer is
 * available to this observer. Raw row hashes use the same persisted DTO shape. */
export function inspectDiscoveryPathDependencies(directory: string, goalId: string, noteId: string, proposalId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      read = (key: string, row: unknown) => {
        const raw = connection.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined
        if (!raw) return null
        const saved = JSON.parse(raw.value),
          graph = EvidenceDependencyGraphSchema.parse(saved.graph)
        return {
          ...saved,
          graph,
          payloadMatches: saved.payloadHash === payloadHash(JSON.stringify(row)),
          graphMatches: saved.graphHash === payloadHash(JSON.stringify(graph)),
          readable: historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)
        }
      },
      goal = drizzle(connection).select().from(goals).where(eq(goals.id, goalId)).get(),
      phases = drizzle(connection).select().from(goalPhases).where(eq(goalPhases.goalId, goalId)).all(),
      proposal = connection.prepare('SELECT ops FROM proposals WHERE id=?').get(proposalId) as { ops: string } | undefined
    return {
      goal,
      goalReceipt: read('goal-evidence:' + goalId, goal),
      phases: phases.map((row) => ({ row, receipt: read('phase-evidence:' + row.id, row) })),
      proposal: proposal ? JSON.parse(proposal.ops) : null,
      note: {
        stateHash: payloadHash(readOpenedNoteState(connection, noteId)),
        plainText: (connection.prepare('SELECT plain_text FROM notes WHERE id=?').get(noteId) as { plain_text: string } | undefined)
          ?.plain_text,
        sourceEpoch: (
          connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id=?").get(noteId) as
            { epoch: number } | undefined
        )?.epoch,
        publishedEpoch: (
          connection
            .prepare(
              "SELECT r.source_epoch epoch FROM active_index a JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id JOIN representation_revisions r ON r.id=e.revision_id WHERE a.key='retrieval' AND e.root_type='note' AND e.root_id=?"
            )
            .get(noteId) as { epoch: number } | undefined
        )?.epoch,
        graph: noteEvidenceDependencyGraphs(connection, noteId),
        usable: canUseNote(noteId, null, connection)
      },
      readonly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Observes frozen-frame receipts and stored turn ownership only. No capture
 * registry, mutation, generated result or replacement provenance is exposed. */
export function inspectBrowserCaptureDependencies(directory: string, noteId: string, messageIds: string[]) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      proposals = (
        connection.prepare('SELECT id,ops,status FROM proposals WHERE note_id=? ORDER BY created_at,id').all(noteId) as {
          id: string
          ops: string
          status: string
        }[]
      ).flatMap((row) => {
        const ops = JSON.parse(row.ops)
        return ops.browserCapture ? [{ ...row, ops }] : []
      }),
      messages = messageIds.map((id) => {
        const row = connection.prepare('SELECT content,context FROM messages WHERE id=?').get(id) as { content: string; context: string }
        return {
          id,
          content: row.content,
          context: JSON.parse(row.context) as { browserCaptureId?: string; targets?: Anchor[] },
          graph: messageEvidenceDependencies(row.context, id)
        }
      }),
      index = connection
        .prepare(
          `SELECT e.revision_id AS revisionId,r.source_epoch AS sourceEpoch,s.epoch AS currentEpoch
        FROM active_index a JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id
        JOIN representation_revisions r ON r.id=e.revision_id
        JOIN source_input_epochs s ON s.root_type=e.root_type AND s.root_id=e.root_id
        WHERE a.key='retrieval' AND e.root_type='note' AND e.root_id=?`
        )
        .get(noteId) as { revisionId: string; sourceEpoch: number; currentEpoch: number } | undefined
    return {
      proposals,
      messages,
      index: index ?? null,
      readonly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Actual committed course proposal generations; this observer cannot insert a
 * transcript, apply a proposal, or manufacture a reusable dependency graph. */
export function inspectCourseDependencies(directory: string, noteId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      proposals = (
        connection
          .prepare('SELECT id,note_id,title,model,sources,ops,status FROM proposals WHERE note_id=? ORDER BY created_at,id')
          .all(noteId) as {
          id: string
          note_id: string
          title: string
          model: string | null
          sources: string | null
          ops: string
          status: string
        }[]
      ).flatMap((row) => {
        const payload = JSON.parse(row.ops),
          generation = payload.courseGeneration as
            | undefined
            | {
                version: string
                vaultId: string
                sourceId: string
                payloadHash: string
                graphHash: string
                steps: CourseGenerationStep[]
                stepsHash: string
              }
        if (!generation) return []
        const { courseGeneration: _generation, ...originalPayload } = payload,
          original = {
            note_id: row.note_id,
            title: row.title,
            model: row.model,
            sources: row.sources,
            ops: JSON.stringify(originalPayload)
          },
          graph = EvidenceDependencyGraphSchema.parse(payload.evidenceDependencies)
        return [
          {
            id: row.id,
            status: row.status,
            generation,
            graph,
            payloadMatches: generation.payloadHash === payloadHash(JSON.stringify(original)),
            graphMatches: generation.graphHash === payloadHash(JSON.stringify(graph)),
            stepsMatch: generation.stepsHash === payloadHash(JSON.stringify(generation.steps))
          }
        ]
      }),
      cards = connection.prepare('SELECT * FROM cards WHERE note_id=? ORDER BY id').all(noteId),
      index = connection
        .prepare(
          `SELECT e.revision_id AS revisionId,r.source_epoch AS sourceEpoch,s.epoch AS currentEpoch
        FROM active_index a JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id
        JOIN representation_revisions r ON r.id=e.revision_id
        JOIN source_input_epochs s ON s.root_type=e.root_type AND s.root_id=e.root_id
        WHERE a.key='retrieval' AND e.root_type='note' AND e.root_id=?`
        )
        .get(noteId) as { revisionId: string; sourceEpoch: number; currentEpoch: number } | undefined
    return {
      proposals,
      cards,
      index: index ?? null,
      readonly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Observes actual cache rows and logical generation receipts. This probe has no
 * writer, model substitute or permission to certify a legacy cache. */
export function inspectReadingDependencies(directory: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      vaultId = config.vaults.find((vault: { path: string }) => realpathSync(vault.path) === realpathSync(config.dataDir))?.id,
      caches = (
        connection
          .prepare(
            'SELECT id,text_hash,target_language,style_version,translation,annotations,model,created_at FROM translation_cache ORDER BY id'
          )
          .all() as { id: string; translation: string; annotations: string }[]
      ).map((row) => {
        const raw = connection.prepare('SELECT value FROM meta WHERE key=?').get('reading-cache-evidence:' + row.id) as { value: string },
          saved = JSON.parse(raw.value) as {
            vaultId: string
            cacheId: string
            receiptId: string
            payloadHash: string
            graph: unknown
            graphHash: string
            inputUrls: string[]
            inputUrlsHash: string
            inputHash: string
            logicalStep: { id: string; systemHash: string; promptHash: string; resultHash: string }
          },
          graph = EvidenceDependencyGraphSchema.parse(saved.graph)
        return {
          row,
          saved: { ...saved, graph },
          ownerMatches: saved.vaultId === vaultId && saved.cacheId === row.id,
          payloadMatches: saved.payloadHash === payloadHash(JSON.stringify(row)),
          graphMatches: saved.graphHash === payloadHash(JSON.stringify(graph)),
          inputUrlsMatch: saved.inputUrlsHash === payloadHash(JSON.stringify(saved.inputUrls)),
          readable: historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)
        }
      }),
      proposals = connection
        .prepare(
          "SELECT id,note_id,ops,status FROM proposals WHERE json_extract(ops,'$.skill')='vocabulary-landing' ORDER BY created_at,id"
        )
        .all()
    return {
      vaultId,
      caches,
      proposals,
      readonly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Observes real inbox-filed sources and their receipts, never writes a graph. */
export function inspectFiledSourceDependencies(directory: string, ids: string[]) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      vaultId = config.vaults.find((vault: { path: string }) => realpathSync(vault.path) === realpathSync(config.dataDir))?.id,
      sources = ids.map((id) => {
        const row = connection.prepare('SELECT * FROM sources WHERE id=?').get(id),
          payload = connection
            .prepare('SELECT id,title,kind,asset_id,original_name,url,author,published_at,web_origin FROM sources WHERE id=?')
            .get(id),
          readMeta = (key: string) =>
            JSON.parse((connection.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string }).value),
          saved = readMeta('source-evidence:' + id),
          owner = readMeta('source-evidence-owner:' + id),
          graph = EvidenceDependencyGraphSchema.parse(saved.graph)
        return {
          id,
          row,
          graph,
          inputUrls: saved.inputUrls as string[],
          ownerMatches:
            owner.sourceId === id &&
            saved.sourceId === id &&
            owner.vaultId === vaultId &&
            saved.vaultId === vaultId &&
            owner.receiptId === saved.receiptId,
          payloadMatches: saved.payloadHash === payloadHash(JSON.stringify(payload)),
          graphMatches: saved.graphHash === payloadHash(JSON.stringify(graph)),
          inputUrlsMatch: saved.inputUrlsHash === payloadHash(JSON.stringify(saved.inputUrls)),
          readable: canReadSource(id, null, connection),
          segments: connection.prepare('SELECT id,text,hash FROM source_segments WHERE source_id=? ORDER BY ordinal').all(id)
        }
      })
    return {
      vaultId,
      sources,
      readonly: connection.readonly,
      changesBefore,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Observes the real question row and generation receipt without a writer. */
export function inspectMistakeDependencies(directory: string, id: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      row = drizzle(connection).select().from(mistakes).where(eq(mistakes.id, id)).get()!,
      raw = connection.prepare('SELECT value FROM meta WHERE key=?').get('mistake-evidence:' + id) as { value: string },
      saved = JSON.parse(raw.value) as {
        mistakeId: string
        vaultId: string
        payloadHash: string
        graph: unknown
        graphHash: string
        stepsHash: string
        steps: { id: string; kind: string; inputHash: string; outputHash: string; parents: string[] }[]
      },
      graph = EvidenceDependencyGraphSchema.parse(saved.graph),
      payload = [
        row.id,
        row.sourceKind,
        row.sourceRef,
        row.assetId,
        row.cropAssetId,
        row.question,
        row.myAnswer,
        row.correctAnswer,
        row.solution,
        row.answerOrigin,
        row.verified,
        row.cause,
        row.causeReason,
        row.concepts,
        row.subject
      ]
    return {
      row,
      graph,
      steps: saved.steps,
      ownerMatches:
        saved.mistakeId === id &&
        saved.vaultId === config.vaults.find((vault: { path: string }) => realpathSync(vault.path) === realpathSync(config.dataDir))?.id,
      payloadMatches: saved.payloadHash === payloadHash(JSON.stringify(payload)),
      graphMatches: saved.graphHash === payloadHash(JSON.stringify(graph)),
      stepsMatch: saved.stepsHash === payloadHash(JSON.stringify(saved.steps)),
      readable: historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection),
      readonly: connection.readonly,
      changesBefore,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Read-only inspection of the actual pool and its generating main receipts. */
export function inspectMistakeVariantDependencies(directory: string, mistakeId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      vaultId = config.vaults.find((vault: { path: string }) => realpathSync(vault.path) === realpathSync(config.dataDir))?.id,
      variants = drizzle(connection)
        .select()
        .from(mistakeVariants)
        .where(eq(mistakeVariants.mistakeId, mistakeId))
        .all()
        .map((row) => {
          const raw = connection.prepare('SELECT value FROM meta WHERE key=?').get('mistake-variant-evidence:' + row.id) as {
              value: string
            },
            saved = JSON.parse(raw.value),
            graph = EvidenceDependencyGraphSchema.parse(saved.graph)
          return {
            row,
            graph,
            steps: saved.steps as { id: string; kind: string; inputHash: string; outputHash: string; parents: string[] }[],
            ownerMatches: saved.variantId === row.id && saved.mistakeId === mistakeId && saved.vaultId === vaultId,
            payloadMatches:
              saved.payloadHash ===
              payloadHash(JSON.stringify([row.id, row.mistakeId, row.question, row.answer, row.solution, row.model, row.createdAt])),
            graphMatches: saved.graphHash === payloadHash(JSON.stringify(graph)),
            stepsMatch: saved.stepsHash === payloadHash(JSON.stringify(saved.steps)),
            readable: historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)
          }
        })
    return { variants, readonly: connection.readonly, changesBefore, changesAfter: connection.prepare('SELECT total_changes() n').get() }
  } finally {
    connection.close()
  }
}

/** Reads the actual terminal task receipt; never creates its input closure. */
export function inspectTaskDependencies(directory: string, runId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      row = drizzle(connection).select().from(aiTaskRuns).where(eq(aiTaskRuns.id, runId)).get(),
      raw = connection.prepare('SELECT value FROM meta WHERE key=?').get('task-run-evidence:' + runId) as { value: string },
      saved = JSON.parse(raw.value),
      graph = EvidenceDependencyGraphSchema.parse(saved.graph)
    return {
      row,
      graph,
      readable: historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection),
      payloadMatches: saved.payloadHash === payloadHash(JSON.stringify(row)),
      graphMatches: saved.graphHash === payloadHash(JSON.stringify(graph)),
      readonly: connection.readonly,
      changesBefore,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Reads persisted trigger producers alongside the actual queued payload. */
export function inspectTaskTriggerDependencies(directory: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      receipts = (
        connection.prepare("SELECT value FROM meta WHERE key LIKE 'task-trigger-evidence:%' ORDER BY key").all() as { value: string }[]
      ).map(({ value }) => {
        const saved = JSON.parse(value),
          job = connection.prepare('SELECT id,status,payload FROM jobs WHERE id=?').get(saved.jobId) as
            { id: string; status: string; payload: string } | undefined
        return {
          saved,
          job,
          valueMatches: saved.valueHash === payloadHash(JSON.stringify(saved.value)),
          graphMatches: saved.graphHash === payloadHash(JSON.stringify(saved.graph)),
          jobMatches: !!job && saved.jobPayloadHash === payloadHash(job.payload)
        }
      })
    return {
      receipts,
      events: connection.prepare('SELECT id,title,start_at,end_at,deleted_at FROM plan_events ORDER BY id').all(),
      readonly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Observes only records written by the real capture/classifier. No receipt or
 * graph is constructed by this read-only native probe. */
export function inspectInboxDependencies(directory: string, itemIds: string[]) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      items = itemIds.map((id) => {
        const row = connection.prepare('SELECT * FROM inbox_items WHERE id=?').get(id),
          read = (prefix: string) => {
            const raw = connection.prepare('SELECT value FROM meta WHERE key=?').get(prefix + id) as { value: string } | undefined
            if (!raw) return null
            const saved = JSON.parse(raw.value),
              graph = EvidenceDependencyGraphSchema.parse(saved.graph)
            return {
              graph,
              payloadHash: saved.payloadHash as string | undefined,
              inputHash: saved.inputHash as string | undefined,
              suggestionHash: saved.suggestionHash as string | undefined,
              systemHash: saved.systemHash as string | undefined,
              promptHash: saved.promptHash as string | undefined,
              resultHash: saved.resultHash as string | undefined,
              readable: historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)
            }
          }
        return { id, row, input: read('inbox-input-evidence:'), suggestion: read('inbox-suggestion-evidence:') }
      })
    return { items, readonly: connection.readonly, changesBefore, changesAfter: connection.prepare('SELECT total_changes() n').get() }
  } finally {
    connection.close()
  }
}

/** Observes real Lens generations and logical model-step hashes without any
 * writer, migration, result seeding, or provenance reconstruction. */
export function inspectLensDependencies(directory: string, derivationIds: string[]) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const vault = (config.vaults as { id: string; path: string }[]).find((vault) => realpathSync(vault.path) === realpathSync(config.dataDir))
  if (!vault) throw new Error('DEPENDENCY_VAULT_UNAVAILABLE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      values = derivationIds.map((id) => {
        const row = drizzle(connection).select().from(derivations).where(eq(derivations.id, id)).get()
        if (!row) throw new Error('LENS_INSPECTION_OUTPUT_UNAVAILABLE')
        const receipt = readLensEvidenceReceipt({ connection, vaultId: vault.id }, id)
        return {
          row,
          receipt,
          readable:
            !!receipt && historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: receipt.graph }), '', connection)
        }
      })
    return {
      derivations: values,
      readonly: connection.readonly,
      changesBefore,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Reads main-owned harvest inputs/results and confirmed insight provenance.
 * It never creates a receipt, manufactures a graph, or applies an output. */
export function inspectHarvestDependencies(directory: string, reflectionId: string, insightIds: string[]) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const vault = (config.vaults as { id: string; path: string }[]).find((vault) => realpathSync(vault.path) === realpathSync(config.dataDir))
  if (!vault) throw new Error('DEPENDENCY_VAULT_UNAVAILABLE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      pointer = connection.prepare('SELECT value FROM meta WHERE key=?').get('reflection-harvest-latest:' + reflectionId) as
        { value: string } | undefined,
      receipt = pointer ? loadHarvestReceipt({ connection, vaultId: vault.id }, pointer.value, reflectionId) : null,
      values = insightIds.map((id) => {
        const row = drizzle(connection).select().from(insights).where(eq(insights.id, id)).get()
        if (!row) throw new Error('INSIGHT_INSPECTION_OUTPUT_UNAVAILABLE')
        const stored = JSON.parse(row.origin ?? '{}').evidence,
          graph = EvidenceDependencyGraphSchema.parse(stored.graph)
        return {
          row,
          graph,
          payloadMatches: stored.payloadHash === payloadHash(JSON.stringify({ ...row, origin: actionLensOrigin(row.origin) })),
          readable: historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection),
          versions: connection
            .prepare('SELECT version,statement,confidence,reason FROM insight_versions WHERE insight_id=? ORDER BY version')
            .all(id)
        }
      })
    return {
      receipt,
      insights: values,
      readonly: connection.readonly,
      changesBefore,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Read-only inspection of the real action producer's sealed row and graph. */
export function inspectActionDependencies(directory: string, actionIds: string[]) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      values = actionIds.map((id) => {
        const row = drizzle(connection).select().from(actions).where(eq(actions.id, id)).get()
        if (!row) throw new Error('ACTION_INSPECTION_OUTPUT_UNAVAILABLE')
        const saved = JSON.parse(row.origin ?? '{}').evidence,
          graph = EvidenceDependencyGraphSchema.parse(saved.graph)
        return {
          id,
          row,
          graph,
          payloadMatches: saved.payloadHash === payloadHash(JSON.stringify({ ...row, origin: actionLensOrigin(row.origin) })),
          readable:
            saved.inputOrigin !== 'unknown' &&
            historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)
        }
      })
    return {
      actions: values,
      readonly: connection.readonly,
      changesBefore,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Observes actual saved/apply results with an attested readonly connection.
 * No writer, proposal applicator, seeded provenance or permission substitute. */
export function inspectDerivedDependencies(directory: string, noteIds: string[], messageIds: string[]) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get(),
      flatten = (nodes: DocNode[]): DocNode[] => nodes.flatMap((node) => [node, ...flatten(node.content ?? [])]),
      notes = noteIds.map((id) => {
        const state = readOpenedNoteState(connection, id),
          content = decodeNoteState(state),
          document = content.doc,
          nodes = flatten(document.content ?? [])
        return {
          id,
          stateHash: payloadHash(state),
          document,
          embeds: content.embeds,
          paragraphs: nodes
            .filter((node) => node.type === 'paragraph' && typeof node.attrs?.id === 'string')
            .map((node) => ({
              id: String(node.attrs!.id),
              text: flatten(node.content ?? [])
                .map((part) => part.text ?? '')
                .join('')
            })),
          graphs: noteEvidenceDependencyGraphs(connection, id),
          usable: canUseNote(id, null, connection),
          proposals: connection.prepare('SELECT id,status,op_status FROM proposals WHERE note_id=? ORDER BY created_at,id').all(id)
        }
      }),
      messages = messageIds.map((id) => {
        const row = connection.prepare('SELECT content,context FROM messages WHERE id=?').get(id) as
          { content: string; context: string | null } | undefined
        return {
          id,
          content: row?.content,
          graph: row ? messageEvidenceDependencies(row.context, id) : null,
          omissions: row?.context ? (JSON.parse(row.context).historyDependencyOmissions ?? null) : null
        }
      })
    return {
      notes,
      messages,
      readonly: connection.readonly,
      changesBefore: before,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}

/** Reads the actual personal-store event records without opening its migration
 * owner, manufacturing lineage, or writing any producer result. */
export function inspectConceptDependencies(directory: string, conceptId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const connection = new Database(join(directory, 'profile', 'memory.db'), { readonly: true, fileMustExist: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      events = (
        connection.prepare('SELECT id,evidence FROM concept_events WHERE concept_id=? ORDER BY id').all(conceptId) as {
          id: string
          evidence: string | null
        }[]
      ).map((event) => ({
        id: event.id,
        graph: EvidenceDependencyGraphSchema.parse(JSON.parse(event.evidence ?? '{}').evidenceDependencies)
      }))
    return { events, readonly: connection.readonly, changesBefore, changesAfter: connection.prepare('SELECT total_changes() n').get() }
  } finally {
    connection.close()
  }
}

/** Observes the actual report producer record; never manufactures provenance. */
export function inspectFeynmanDependencies(directory: string, conversationId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DEPENDENCY_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DEPENDENCY_WRONG_DATABASE')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const changesBefore = connection.prepare('SELECT total_changes() n').get(),
      row = connection
        .prepare("SELECT meta FROM conversations WHERE id=? AND kind='feynman' AND deleted_at IS NULL")
        .get(conversationId) as { meta: string },
      meta = JSON.parse(row.meta),
      graph = EvidenceDependencyGraphSchema.parse(meta.reportDependencies)
    return {
      reportId: meta.reportId as string,
      report: meta.report,
      graph,
      hashMatches: meta.reportHash === payloadHash(JSON.stringify(meta.report)),
      readonly: connection.readonly,
      changesBefore,
      changesAfter: connection.prepare('SELECT total_changes() n').get()
    }
  } finally {
    connection.close()
  }
}
