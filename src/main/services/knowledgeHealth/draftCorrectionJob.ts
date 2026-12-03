import { v7 as uuidv7 } from 'uuid'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { createLogicalContentLayout } from '../../lib/logicalContent'
import { registerJobKind, redactedJobFailure } from '../jobs'
import { projectConfirmedCorrectionJob } from '../ai/projectionJob'
import type { RevisionBundle } from '../ai/representationStore'
import type { JobInput } from './jobInput'
import { buildCorrectionCandidate } from './candidate'
import { DraftCorrectionJobSchema, captureConfirmedCorrection, type DraftCorrectionJob } from './draftCorrectionAuthority'
import { readDraftCorrectionRecipe } from './draftChanges'

function rootFor(input: DraftCorrectionJob, requirePayload = true) {
  const db = getSqlite(),
    row = db
      .prepare(
        `SELECT r.root_type,r.root_id,r.recipe_id,r.parser_profile_id,c.candidate_manifest_id FROM draft_change_plans c
    JOIN representation_revisions r ON r.id=c.base_revision_id JOIN change_previews p ON p.id=c.preview_id
    WHERE c.preview_id=? AND c.actor=? AND (?=0 OR (c.availability='available' AND c.plan_payload_id IS NOT NULL))
    AND p.action='draft_change' AND p.consumed_at IS NOT NULL`
      )
      .get(input.previewId, input.actor, Number(requirePayload)) as
      | {
          root_type: 'source' | 'note'
          root_id: string
          recipe_id: string
          parser_profile_id: string | null
          candidate_manifest_id: string
        }
      | undefined
  if (!row) throw new Error('CORRECTION_PLAN_UNAVAILABLE')
  return { row, root: { vaultId: input.vaultId, entityType: row.root_type, entityId: row.root_id } }
}

/** Registered only by the actual application indexer. Job payloads carry IDs;
 * all bodies and constraints are reread from their real immutable owner. */
export function registerDraftCorrectionJob(): void {
  registerJobKind<DraftCorrectionJob>('health.correction', {
    title: () => '构建人工修正候选',
    lane: 'background',
    pausable: true,
    processingOwner: (raw) => {
      const { root } = rootFor(DraftCorrectionJobSchema.parse(raw), false)
      return root.entityType === 'source' ? { entityType: 'source', entityId: root.entityId } : null
    },
    processingRoot: (raw) => rootFor(DraftCorrectionJobSchema.parse(raw), false).root,
    input: (raw, vaultId): JobInput => {
      const input = DraftCorrectionJobSchema.parse(raw)
      if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
      const { row, root } = rootFor(input),
        { selector } = readDraftCorrectionRecipe(getSqlite(), row.recipe_id, row.parser_profile_id)
      return { kind: 'parser', root, recipeSelector: selector }
    },
    onRetry: (input) => {
      const { row } = rootFor(DraftCorrectionJobSchema.parse(input))
      if (getSqlite().prepare('SELECT 1 FROM index_manifests WHERE id=?').get(row.candidate_manifest_id))
        throw new Error('TERMINAL_RETRY_REQUIRED')
    },
    async run(raw, ctx) {
      const input = DraftCorrectionJobSchema.parse(raw),
        opened = { connection: getSqlite(), vaultId: input.vaultId }
      let owner: Awaited<ReturnType<typeof captureConfirmedCorrection>> | undefined
      try {
        owner = await captureConfirmedCorrection(opened, ctx, input)
        const captured = owner
        const encoded = await projectConfirmedCorrectionJob(opened, ctx, owner.lease)
        owner.assertCurrent()
        const { base } = owner,
          frozen = owner.readBuild(),
          plan = frozen.materialization,
          layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId),
          inputs = new Map(frozen.projectionPlan!.inputs.map((item) => [item.projectionId, item.input])),
          nativeMappings = opened.connection
            .prepare(
              `SELECT u.unit_id nodeId,json_extract(m.value,'$.type') type,json_extract(m.value,'$.id') id
            FROM representation_units u JOIN json_each(u.legacy_identity,'$.nativeMappings') m WHERE u.revision_id=? ORDER BY u.ordinal,m.key`
            )
            .all(base.revision.revision.id) as RevisionBundle['nativeMappings'],
          bundle: RevisionBundle = {
            revision: { vaultId: input.vaultId, id: plan.revisionId },
            parentRevision: base.revision.revision,
            sourceIR: plan.sourceIR,
            artifactBytes: base.revision.artifactBytes!,
            scope: base.scope,
            origin: 'human',
            sourceEpoch: frozen.original.sourceEpoch,
            recipeId: frozen.recipe!.id,
            author: input.actor,
            reasonCode: 'HUMAN_CORRECTION',
            units: plan.units.map((unit) => {
              const text = layout.content(layout.bodies.get(unit.unitId)!)
              return {
                unit,
                chunkId: uuidv7(),
                text,
                contentHash: payloadHash(text),
                stableOwner: { type: 'semantic_unit', id: unit.unitId }
              }
            }),
            projections: frozen.projectionPlan!.result.data!.map((projection) => {
              const value = inputs.get(projection.projectionId)!
              return { projection, actualInput: Buffer.from(value.text), representationContextHash: value.representationContextHash }
            }),
            nativeMappings
          }
        owner.assertPersist()
        // Audit measured encode/reuse counts in the same final atomic commit.
        const commit = ctx.commit!
        return await buildCorrectionCandidate(
          opened,
          {
            ...ctx,
            commit: (write) =>
              commit(() => {
                captured.assertPersist()
                const result = write()
                opened.connection
                  .prepare(
                    `INSERT INTO safe_audit_payloads(id,schema_version,action,result,count,safe_ref,created_at) VALUES(?,'1','health_correction_vectors',?,?,?,?)`
                  )
                  .run(
                    uuidv7(),
                    JSON.stringify({ reused: encoded.reused, encoded: encoded.encoded, projections: encoded.vectors.length }),
                    encoded.reused,
                    JSON.stringify({ previewId: input.previewId }),
                    Date.now()
                  )
                return result
              })
          },
          bundle,
          encoded.vectors,
          owner.lease
        )
      } catch (error) {
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'CORRECTION_BUILD_FAILED'
        throw Object.assign(redactedJobFailure(error, code), { permanent: true })
      } finally {
        owner?.dispose()
      }
    }
  })
}
