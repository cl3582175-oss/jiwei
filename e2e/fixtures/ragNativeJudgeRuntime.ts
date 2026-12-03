import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { DomainIdSchema, Sha256Schema, SourceRefSchema, sameSource } from '../../src/shared/ragCore'
import { createKnowledgeAccess } from '../../src/main/services/knowledgeHealth/access'
import { readOpenedNoteState } from '../../src/main/services/noteStoredState'

const hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex'),
  rootSchema = SourceRefSchema.refine((root) => root.entityType === 'note'),
  dependencySchema = z.strictObject({
    key: z.string().min(1).max(200),
    kind: z.literal('annotations'),
    originalHash: Sha256Schema,
    rootRef: rootSchema,
    annotationIds: z.array(z.string().min(1).max(2000)).max(100_000)
  }),
  bindingSchema = z.strictObject({
    rootRef: rootSchema,
    revisionId: DomainIdSchema,
    sourceSnapshotHash: Sha256Schema,
    dependencies: z.array(dependencySchema).max(1)
  }),
  packageSchema = z.object({
    protocol: z.literal('q3-independent-native-judge-v4'),
    runtimeBinding: bindingSchema,
    original: z.object({
      sha256: Sha256Schema,
      dependencies: z
        .array(
          z.object({
            key: z.string(),
            kind: z.literal('annotations'),
            originalHash: Sha256Schema,
            records: z.array(z.object({ id: z.string(), targetType: z.literal('note'), targetId: z.string() }).passthrough()).max(100_000)
          })
        )
        .max(1)
    })
  })

/** E2E judge preflight, not a new product grant. Frozen fixture privacy alone
 * never permits a provider request. In the current policy evaluation_judge is
 * local-only, so a V4 cloud request is denied before reading any original body.
 * If that policy later gains an explicit grant, current owner hashes, revision
 * and complete annotation dependencies must still match on every actual send. */
export function assertSemanticNativeJudgeRuntime(
  connection: Database.Database,
  providerId: string,
  endpointIdentity: string,
  input: unknown
): void {
  const parsed = packageSchema.safeParse(input)
  if (!parsed.success) throw new Error('SEMANTIC_JUDGE_NATIVE_BINDING_UNVERIFIED')
  const { runtimeBinding: binding, original } = parsed.data
  if (
    binding.sourceSnapshotHash !== original.sha256 ||
    binding.dependencies.length !== original.dependencies.length ||
    new Set(binding.dependencies.map((dependency) => dependency.key)).size !== binding.dependencies.length ||
    binding.dependencies.some((dependency) => {
      const originals = original.dependencies.filter((item) => item.key === dependency.key)
      return (
        !sameSource(dependency.rootRef, binding.rootRef) ||
        originals.length !== 1 ||
        originals[0].originalHash !== dependency.originalHash ||
        hash(JSON.stringify(originals[0].records)) !== dependency.originalHash ||
        JSON.stringify(originals[0].records.map((record) => record.id)) !== JSON.stringify(dependency.annotationIds) ||
        new Set(dependency.annotationIds).size !== dependency.annotationIds.length ||
        originals[0].records.some((record) => record.targetId !== binding.rootRef.entityId)
      )
    })
  )
    throw new Error('SEMANTIC_JUDGE_NATIVE_BINDING_UNVERIFIED')
  const access = createKnowledgeAccess(connection, binding.rootRef.vaultId),
    sink = { type: 'cloud' as const, providerId, endpointIdentity }
  for (const rootRef of [binding.rootRef, ...binding.dependencies.map((dependency) => dependency.rootRef)]) {
    const grant = access.authorize({ rootRef, purpose: 'evaluation_judge', sink })
    if (grant.decision !== 'allowed') throw new Error('SEMANTIC_JUDGE_RUNTIME_NOT_AUTHORIZED')
  }
  connection.transaction(() => {
    const root = binding.rootRef,
      revision = connection
        .prepare('SELECT root_type,root_id,original_content_hash,deleted_at FROM representation_revisions WHERE id=?')
        .get(binding.revisionId) as
        { root_type: string; root_id: string; original_content_hash: string | null; deleted_at: number | null } | undefined
    if (
      !revision ||
      revision.deleted_at !== null ||
      revision.root_type !== 'note' ||
      revision.root_id !== root.entityId ||
      revision.original_content_hash !== binding.sourceSnapshotHash ||
      !connection.prepare('SELECT 1 FROM notes WHERE id=? AND deleted_at IS NULL').get(root.entityId)
    )
      throw new Error('SEMANTIC_JUDGE_NATIVE_BINDING_UNVERIFIED')
    const size = connection
      .prepare(
        'SELECT COALESCE((SELECT length(state) FROM note_docs WHERE note_id=?),0)+COALESCE((SELECT sum(length("update")) FROM note_updates WHERE note_id=?),0) bytes'
      )
      .get(root.entityId, root.entityId) as { bytes: number }
    if (size.bytes > 8 * 1024 * 1024 || hash(readOpenedNoteState(connection, root.entityId)) !== binding.sourceSnapshotHash)
      throw new Error('SEMANTIC_JUDGE_NATIVE_BINDING_UNVERIFIED')
    const annotations = connection
      .prepare(
        'SELECT id,target_type targetType,target_id targetId,selector,motivation,body,color,created_at createdAt,updated_at updatedAt FROM annotations WHERE target_type=? AND target_id=? AND deleted_at IS NULL ORDER BY created_at'
      )
      .all('note', root.entityId) as { selector: string }[]
    if (annotations.length > 100_000 || (!binding.dependencies.length && annotations.length))
      throw new Error('SEMANTIC_JUDGE_NATIVE_BINDING_UNVERIFIED')
    const rows = annotations.map((row) => ({ ...row, selector: JSON.parse(row.selector) })),
      encoded = JSON.stringify(rows)
    if (
      Buffer.byteLength(encoded) > 8 * 1024 * 1024 ||
      binding.dependencies.some((dependency) => hash(encoded) !== dependency.originalHash)
    )
      throw new Error('SEMANTIC_JUDGE_NATIVE_BINDING_UNVERIFIED')
    access.policyStamp()
  })()
}
