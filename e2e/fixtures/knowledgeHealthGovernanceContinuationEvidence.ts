import { app } from 'electron'
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { SourceRef } from '../../src/shared/knowledgeHealth'
import { storedAssetPath } from '../../src/main/services/assetPaths'
import { captureCompiledWorkerBuild } from '../../src/main/lib/workerBuild'
import { inspectFinalBuildTerminalRows } from './knowledgeHealthFinalBuildTerminalEvidence'
import { getLoadablePath } from 'sqlite-vec'
import { parseTracePayload, MAX_TRACE_RUN_BYTES } from '../../src/main/services/knowledgeHealth/tracePayloadRead'
import { SourceIRSchema, type SourceIR } from '../../src/shared/ragCore'
import { qualifyIR } from '../../src/main/services/ai/representationEncoding'
import type { OrdinaryEdition } from './knowledgeHealthGovernanceOrdinaryChat'

type Row = Record<string, unknown>
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

/** Runs in the test preload before compiled Main is imported. The original
 * frozen plan is read through a closed readonly connection; the pure file
 * observer uses the actual Electron runtime in the production build digest. */
export function inspectGovernanceContinuationPipeline(
  directory: string,
  mainEntry: string,
  expected: { planId: string; planHash: string; mainHash: string }
) {
  const db = new Database(join(realpathSync(directory), 'data/jiwei.db'), { readonly: true, fileMustExist: true })
  try {
    db.pragma('query_only=ON')
    db.pragma('trusted_schema=OFF')
    return db.transaction(() => {
      const changes = () => (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
        changesBefore = changes(),
        plan = db.prepare('SELECT id,plan_hash,execution_policy FROM eval_plans WHERE id=?').get(expected.planId) as
          { id: string; plan_hash: string; execution_policy: string | null } | undefined
      if (!plan?.execution_policy || plan.plan_hash !== expected.planHash) throw new Error('GOVERNANCE_FROZEN_Q8_PLAN_REQUIRED')
      const policy = JSON.parse(plan.execution_policy) as { version?: string; pipelineHash?: string },
        build = captureCompiledWorkerBuild(mainEntry),
        mainHash = hash(readFileSync(mainEntry))
      if (
        policy.version !== 'knowledge-chat-evaluation-v1' ||
        !/^[a-f0-9]{64}$/.test(policy.pipelineHash ?? '') ||
        policy.pipelineHash !== build.hash ||
        mainHash !== expected.mainHash
      )
        throw new Error('GOVERNANCE_FROZEN_Q8_PIPELINE_MISMATCH')
      return {
        readonly: db.readonly,
        changesBefore,
        changesAfter: changes(),
        planId: plan.id,
        planHash: plan.plan_hash,
        pipelineHash: build.hash,
        mainHash,
        electronRuntime: process.versions.electron,
        checkedBeforeMain: true
      }
    })()
  } finally {
    db.close()
  }
}

/** Observations only. No Main module graph, identity initialization, queue,
 * capability, publication writer or schema migration is loaded here. WAL stays
 * part of the ordinary readonly connection. */
export function inspectGovernanceContinuation(directory: string, root: SourceRef, messageId: string, jobId?: string) {
  const owned = realpathSync(directory)
  if (owned !== realpathSync(app.getPath('userData')) || root.entityType !== 'source') throw new Error('GOVERNANCE_CONTINUATION_WRONG_APP')
  const config = JSON.parse(readFileSync(join(owned, 'jiwei-config.json'), 'utf8')) as {
      dataDir: string
      vaults: { id: string; name: string; path: string }[]
    },
    entries = config.vaults.filter((vault) => vault.id === root.vaultId)
  if (entries.length !== 1) throw new Error('GOVERNANCE_CONTINUATION_WRONG_REGISTRY')
  const sourceData = realpathSync(entries[0].path),
    currentData = realpathSync(config.dataDir)
  if (sourceData !== realpathSync(join(owned, 'data')) || !currentData.startsWith(owned + sep))
    throw new Error('GOVERNANCE_CONTINUATION_UNOWNED_DATABASE')
  const db = new Database(join(sourceData, 'jiwei.db'), { readonly: true, fileMustExist: true })
  try {
    db.pragma('query_only=ON')
    db.pragma('trusted_schema=OFF')
    return db.transaction(() => {
      const changes = () => (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
        changesBefore = changes(),
        rows = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...args) as Row[],
        digest = (sql: string, ...args: unknown[]) => hash(JSON.stringify(rows(sql, ...args))),
        actor = db.prepare("SELECT value FROM meta WHERE key='user_id'").get() as { value: string } | undefined,
        source = db
          .prepare('SELECT s.id,s.asset_id,a.ext FROM sources s JOIN assets a ON a.id=s.asset_id WHERE s.id=? AND s.deleted_at IS NULL')
          .get(root.entityId) as { id: string; asset_id: string; ext: string } | undefined
      if (!actor?.value || !source) throw new Error('GOVERNANCE_CONTINUATION_SOURCE_OWNER_REQUIRED')
      const asset = readFileSync(storedAssetPath(join(sourceData, 'assets'), source.asset_id, source.ext)),
        originalFile = readFileSync(join(owned, 'publication-original.txt')),
        active = db.prepare("SELECT manifest_id,sequence FROM active_index WHERE key='retrieval'").get() as {
          manifest_id: string
          sequence: number
        },
        revisions = db
          .prepare(
            'SELECT id,parent_revision_id,origin,author,original_content_hash,content_hash,availability FROM representation_revisions WHERE root_type=? AND root_id=? ORDER BY created_at,id'
          )
          .all(root.entityType, root.entityId) as {
          id: string
          parent_revision_id: string | null
          origin: string
          author: string
          original_content_hash: string | null
          content_hash: string
          availability: string
        }[],
        manifests = db
          .prepare(
            `SELECT m.id,m.purpose,m.state,m.base_manifest_id,m.member_hash,m.strategy_hash,e.revision_id
             FROM index_manifests m JOIN index_manifest_entries e ON e.manifest_id=m.id
             WHERE e.root_type=? AND e.root_id=? ORDER BY m.created_at,m.id`
          )
          .all(root.entityType, root.entityId) as {
          id: string
          purpose: string
          state: string
          base_manifest_id: string | null
          member_hash: string
          strategy_hash: string
          revision_id: string
        }[],
        publications = db
          .prepare(
            'SELECT id,from_manifest_id,to_manifest_id,gate_run_id,preview_id,actor,reason,rollback_of,created_at,availability,idempotency_key_hash FROM index_publications ORDER BY rowid'
          )
          .all() as {
          id: string
          from_manifest_id: string | null
          to_manifest_id: string
          gate_run_id: string | null
          preview_id: string | null
          actor: string
          reason: string
          rollback_of: string | null
          created_at: number
          availability: string
          idempotency_key_hash: string | null
        }[],
        previews = db
          .prepare(
            "SELECT id,action,base_manifest_id,expires_at,consumed_at,availability FROM change_previews WHERE action='rollback' ORDER BY created_at,id"
          )
          .all() as {
          id: string
          action: string
          base_manifest_id: string | null
          expires_at: number
          consumed_at: number | null
          availability: string
        }[],
        results = db
          .prepare(
            'SELECT id,matrix_cell_id,execution_attempt_id,status,case_verdict,effective_score,result_kind FROM eval_case_results WHERE attribution_of IS NULL ORDER BY completion_sequence'
          )
          .all() as {
          id: string
          matrix_cell_id: string
          execution_attempt_id: string
          status: string
          case_verdict: string
          effective_score: number | null
          result_kind: string | null
        }[],
        message = db.prepare('SELECT id,conversation_id,role,status,content,citations,context FROM messages WHERE id=?').get(messageId) as
          | {
              id: string
              conversation_id: string
              role: string
              status: string
              content: string
              citations: string | null
              context: string | null
            }
          | undefined
      if (!message || message.role !== 'assistant') throw new Error('GOVERNANCE_CONTINUATION_ORIGINAL_MESSAGE_REQUIRED')
      const jobs = db
        .prepare(
          `SELECT j.id,j.kind,j.status,j.attempts,j.run_after,j.payload,p.generation,p.payload_hash,p.proof
           FROM jobs j LEFT JOIN job_input_proofs p ON p.job_id=j.id
           WHERE j.dedupe_key=? ${jobId ? 'OR j.id=?' : ''} ORDER BY j.created_at,j.id`
        )
        .all(...(jobId ? [`segment:${root.entityId}`, jobId] : [`segment:${root.entityId}`])) as {
        id: string
        kind: string
        status: string
        attempts: number
        run_after: number
        payload: string
        generation: string | null
        payload_hash: string | null
        proof: string | null
      }[]
      return {
        readonly: db.readonly,
        changesBefore,
        changesAfter: changes(),
        actorId: actor.value,
        terminal: inspectFinalBuildTerminalRows(rows, root, messageId),
        sourceData,
        sourceIsCurrent: sourceData === currentData,
        root,
        original: {
          hash: hash(originalFile),
          bytes: originalFile.length,
          assetHash: hash(asset),
          assetBytes: asset.length,
          assetId: source.asset_id
        },
        active,
        revisions,
        revisionsHash: digest(
          'SELECT * FROM representation_revisions WHERE root_type=? AND root_id=? ORDER BY id',
          root.entityType,
          root.entityId
        ),
        manifests,
        publications,
        previews,
        results,
        evaluationCounts: {
          executions: (db.prepare('SELECT count(*) n FROM eval_execution_attempts').get() as { n: number }).n,
          scoring: (db.prepare('SELECT count(*) n FROM eval_scoring_attempts').get() as { n: number }).n
        },
        frozen: {
          plans: digest('SELECT * FROM eval_plans ORDER BY id'),
          matrix: digest('SELECT * FROM eval_expected_matrix ORDER BY id'),
          baseResults: digest('SELECT * FROM eval_case_results WHERE attribution_of IS NULL ORDER BY completion_sequence'),
          results: digest('SELECT * FROM eval_case_results ORDER BY completion_sequence'),
          runs: digest('SELECT * FROM eval_runs ORDER BY id'),
          execution: digest('SELECT * FROM eval_execution_attempts ORDER BY id'),
          scoring: digest('SELECT * FROM eval_scoring_attempts ORDER BY id'),
          gates: digest('SELECT * FROM quality_gate_runs ORDER BY id')
        },
        message: { id: message.id, conversationId: message.conversation_id, status: message.status, hash: hash(JSON.stringify(message)) },
        citationsHash: digest("SELECT * FROM citation_entries WHERE scope_type='message' AND scope_id=? ORDER BY id", messageId),
        jobs: jobs.map(({ payload, proof, ...row }) => {
          const captured = proof
            ? (JSON.parse(proof) as {
                version?: unknown
                original?: { root?: unknown; snapshotHash?: unknown; inputHash?: unknown; sourceEpoch?: unknown }
              })
            : null
          return {
            ...row,
            payloadHash: hash(payload),
            payloadHashMatches: row.payload_hash !== null && hash(payload) === row.payload_hash,
            proof: captured
              ? {
                  version: captured.version,
                  root: captured.original?.root,
                  snapshotHash: captured.original?.snapshotHash,
                  inputHash: captured.original?.inputHash,
                  sourceEpoch: captured.original?.sourceEpoch
                }
              : null
          }
        })
      }
    })()
  } finally {
    db.close()
  }
}

/** Publication/physical-row queries stay in this read-only module graph.
 * The wider semantic fixture also exports unrelated live owner helpers. */
export function inspectGovernanceOrdinaryChat(directory: string, root: SourceRef, messageId: string) {
  const owned = realpathSync(directory),
    config = JSON.parse(readFileSync(join(owned, 'jiwei-config.json'), 'utf8')) as {
      dataDir: string
      vaults: { id: string; path: string }[]
    },
    data = realpathSync(join(owned, 'data'))
  if (
    owned !== realpathSync(app.getPath('userData')) ||
    realpathSync(config.dataDir) !== data ||
    !config.vaults.some((vault) => vault.id === root.vaultId && realpathSync(vault.path) === data)
  )
    throw new Error('Q6_ORDINARY_WRONG_CURRENT_OWNER')
  const db = new Database(join(data, 'jiwei.db'), { readonly: true, fileMustExist: true })
  try {
    db.loadExtension(getLoadablePath())
    db.pragma('query_only=ON')
    db.pragma('trusted_schema=OFF')
    return db.transaction(() => {
      const changesBefore = (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
        selected = db
          .prepare(
            `SELECT a.manifest_id,a.sequence,m.lexical_binding,m.vector_binding,m.embedding_profile_id,m.compatibility_epoch,e.revision_id
          FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id JOIN index_manifest_entries e ON e.manifest_id=m.id
          WHERE a.key='retrieval' AND e.root_type=? AND e.root_id=?`
          )
          .get(root.entityType, root.entityId) as
          | {
              manifest_id: string
              sequence: number
              lexical_binding: string
              vector_binding: string
              embedding_profile_id: string
              compatibility_epoch: string
              revision_id: string
            }
          | undefined
      if (!selected) throw new Error('Q6_ORDINARY_ACTIVE_MANIFEST_REQUIRED')
      const active = {
          manifestId: selected.manifest_id,
          revisionId: selected.revision_id,
          sequence: selected.sequence,
          lexicalBinding: JSON.parse(selected.lexical_binding),
          vectorBinding: JSON.parse(selected.vector_binding)
        },
        chunks = (
          db
            .prepare(
              `SELECT c.id,c.revision_id,c.content_hash,p.bytes FROM retrieval_chunk_revisions c
          LEFT JOIN derived_payloads p ON p.id=c.body_payload_id WHERE c.revision_id=? AND c.enabled=1 ORDER BY c.ordinal,c.id`
            )
            .all(active.revisionId) as { id: string; revision_id: string; content_hash: string; bytes: Buffer | null }[]
        ).map(({ bytes, ...row }) => ({ ...row, hashMatches: !!bytes && hash(bytes) === row.content_hash })),
        lexical = db
          .prepare(
            `SELECT e.chunk_revision_id,e.state,f.rowid live_rowid FROM manifest_lexical_members m
          JOIN lexical_index_entries e ON e.id=m.lexical_entry_id JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
          LEFT JOIN rag_lexical_fts f ON f.rowid=e.fts_rowid WHERE m.manifest_id=? AND c.revision_id=? ORDER BY e.id`
          )
          .all(active.manifestId, active.revisionId) as { chunk_revision_id: string; state: string; live_rowid: number | null }[],
        vectors = db
          .prepare(
            `SELECT e.projection_id,e.chunk_revision_id,e.state FROM manifest_projection_members m
          JOIN index_revision_entries e ON e.id=m.index_entry_id JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
          WHERE m.manifest_id=? AND c.revision_id=? ORDER BY e.id`
          )
          .all(active.manifestId, active.revisionId) as { projection_id: string; chunk_revision_id: string; state: string }[],
        physical = (() => {
          const binding = active.vectorBinding
          if (binding.state !== 'available') return null
          const catalog = db.prepare('SELECT * FROM vector_index_catalog WHERE id=?').get(binding.physicalIndexId) as
            { id: string; table_name: string; dimension: number; embedding_profile_id: string; compatibility_epoch: string } | undefined
          if (
            !catalog ||
            catalog.table_name !== `rag_vec_${catalog.id.replaceAll('-', '')}` ||
            !/^rag_vec_[a-f0-9]+$/.test(catalog.table_name)
          )
            throw new Error('Q6_ORDINARY_PHYSICAL_BINDING_INVALID')
          const errors: string[] = [],
            ready: string[] = [],
            entries = db
              .prepare(
                `SELECT e.projection_id,e.vec_rowid,e.state FROM manifest_projection_members m
              JOIN index_revision_entries e ON e.id=m.index_entry_id JOIN retrieval_projections p ON p.id=e.projection_id
              WHERE m.manifest_id=? AND p.revision_id=? AND e.physical_index_id=? ORDER BY e.id`
              )
              .all(active.manifestId, active.revisionId, catalog.id) as { projection_id: string; vec_rowid: number; state: string }[]
          if (
            catalog.embedding_profile_id !== selected.embedding_profile_id ||
            catalog.compatibility_epoch !== selected.compatibility_epoch
          )
            errors.push('VECTOR_SPACE_MISMATCH')
          for (const entry of entries) {
            const vector = db.prepare(`SELECT embedding FROM ${catalog.table_name} WHERE rowid=?`).get(entry.vec_rowid) as
              { embedding: Buffer } | undefined
            if (entry.state !== 'ready' || !vector || vector.embedding.byteLength !== catalog.dimension * 4) {
              errors.push('VECTOR_MISSING_OR_WRONG_DIMENSION')
              continue
            }
            const values = new Float32Array(Uint8Array.from(vector.embedding).buffer)
            if (!values.every(Number.isFinite) || !values.some((value) => value !== 0)) errors.push('VECTOR_NONFINITE_OR_ZERO')
            else ready.push(entry.projection_id)
          }
          return { manifestId: active.manifestId, revisionId: active.revisionId, readyProjectionIds: ready, vectorErrors: errors }
        })(),
        traces = (
          db
            .prepare(`SELECT id,manifest_id,availability,trace_hash,trace_payload_id FROM rag_runs WHERE message_id=? ORDER BY rowid`)
            .all(messageId) as {
            id: string
            manifest_id: string | null
            availability: string
            trace_hash: string | null
            trace_payload_id: string | null
          }[]
        ).map((row) => {
          const stored = row.trace_payload_id
            ? (db.prepare('SELECT bytes FROM derived_payloads WHERE id=?').get(row.trace_payload_id) as { bytes: Buffer } | undefined)
            : undefined
          if (!stored || stored.bytes.length > MAX_TRACE_RUN_BYTES || hash(stored.bytes) !== row.trace_hash)
            throw new Error('Q6_ORDINARY_TRACE_BYTES_REQUIRED')
          return { ...row, payload: parseTracePayload(JSON.parse(stored.bytes.toString())) }
        }),
        artifact = db
          .prepare(
            `SELECT a.source_ir_hash,a.source_ir_serialization_version,p.bytes
          FROM parser_artifacts a JOIN derived_payloads p ON p.id=a.source_ir_payload_id
          WHERE a.revision_id=? AND a.availability='available'`
          )
          .get(active.revisionId) as { source_ir_hash: string; source_ir_serialization_version: string; bytes: Buffer } | undefined
      if (!artifact || artifact.source_ir_serialization_version !== 'source-ir-json-v1' || hash(artifact.bytes) !== artifact.source_ir_hash)
        throw new Error('Q6_ORDINARY_SOURCE_IR_UNAVAILABLE')
      const ir = SourceIRSchema.parse(qualifyIR(JSON.parse(artifact.bytes.toString()) as SourceIR, root.vaultId)),
        edition: OrdinaryEdition = {
          active: { manifestId: active.manifestId, revisionId: active.revisionId, sequence: active.sequence },
          originalHash: ir.snapshotHash,
          nativeRefs: ir.nodes.flatMap((node) => node.nativeRefs),
          chunks: chunks.map((chunk) => ({ id: chunk.id, revisionId: chunk.revision_id, hashMatches: chunk.hashMatches })),
          lexical: lexical.map((entry) => ({
            chunkRevisionId: entry.chunk_revision_id,
            ready: entry.state === 'ready',
            live: entry.live_rowid !== null
          })),
          vectors: vectors.map((entry) => ({
            projectionId: entry.projection_id,
            chunkRevisionId: entry.chunk_revision_id,
            ready: entry.state === 'ready'
          })),
          physical
        }
      return {
        state: {
          active,
          chunks,
          lexical,
          vectors,
          physical,
          traces,
          connectionReadOnly: db.readonly,
          changesBefore,
          changesAfter: (db.prepare('SELECT total_changes() n').get() as { n: number }).n
        },
        edition,
        readonly: db.readonly,
        changesBefore,
        changesAfter: (db.prepare('SELECT total_changes() n').get() as { n: number }).n
      }
    })()
  } finally {
    db.close()
  }
}
