import { z } from 'zod'
import type { PageResult } from '@shared/knowledgeHealth'
import {
  ListStrategiesInputSchema,
  StrategyComparisonInputSchema,
  AuxiliaryMetadataInputSchema,
  type StrategyVersion,
  type StrategyUnit,
  type StrategySide,
  type StrategyComparison,
  type AuxiliaryMetadataView
} from '@shared/knowledgeStrategies'
import type { SourceRef } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { RepresentationRevisions } from '../ai/representationRevisions'
import type { OpenedRepresentationVault, StoredManifest, VaultRef } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { assertRegisteredKnowledgeConnection } from './vault'
import { assertPublicLocalPreviewRoot, authorizePreviewRevision } from './previewPolicy'
import { readStoredRecipe } from './processingRecipe'
import { createKnowledgeAccess } from './access'
import { strategyRevisionVisible, strategySelectionVisible } from './strategyVisibility'

type VersionRow = {
  id: string
  origin: string
  created_at: number
  source_epoch: number
  current_epoch: number
  recipe_id: string
  manifest_id: string | null
  manifest_state: string | null
  active_id: string | null
  source_ir_payload_id: string | null
}
const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  unknown = (reasonCode: string) => ({ state: 'unknown' as const, value: null, reasonCode })
class StrategyRevisions extends RepresentationRevisions {
  getManifest(_ref: VaultRef): StoredManifest {
    throw new Error('READ_SNAPSHOT_REQUIRED')
  }
}
function namespace(opened: OpenedRepresentationVault, ref: SourceRef) {
  if (getSqlite() !== opened.connection || ref.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  assertPublicLocalPreviewRoot(opened.connection, opened.vaultId, ref)
}
function rows(opened: OpenedRepresentationVault, ref: SourceRef): VersionRow[] {
  return opened.connection
    .prepare(
      `SELECT r.id,r.origin,r.created_at,r.source_epoch,r.recipe_id,
    epoch.epoch current_epoch,a.source_ir_payload_id,m.id manifest_id,m.state manifest_state,active.manifest_id active_id
    FROM representation_revisions r LEFT JOIN parser_artifacts a ON a.revision_id=r.id
    LEFT JOIN source_input_epochs epoch ON epoch.root_type=r.root_type AND epoch.root_id=r.root_id
    LEFT JOIN index_manifest_entries entry ON entry.revision_id=r.id AND entry.root_type=r.root_type AND entry.root_id=r.root_id
    LEFT JOIN index_manifests m ON m.id=entry.manifest_id LEFT JOIN active_index active ON active.key='retrieval'
    WHERE r.root_type=? AND r.root_id=? ORDER BY r.created_at DESC,r.id DESC,m.id DESC`
    )
    .all(ref.entityType, ref.entityId) as VersionRow[]
}
function version(opened: OpenedRepresentationVault, row: VersionRow): StrategyVersion {
  let recipe: StrategyVersion['recipe']
  try {
    const stored = readStoredRecipe(opened.connection, row.recipe_id),
      policies = stored.config.prosePolicies ?? (stored.config.prosePolicy ? [stored.config.prosePolicy] : [])
    recipe = {
      state: 'available',
      id: stored.id,
      hash: stored.hash,
      algorithm: stored.config.algorithm,
      version: stored.config.version,
      parserProfileId: stored.config.parserProfileId,
      embeddingProfileId: stored.config.embeddingProfileId,
      semanticSourceFamilies: policies.map((policy) => policy.sourceFamily)
    }
  } catch {
    recipe = { state: 'unavailable', reasonCode: 'RECIPE_METADATA_UNAVAILABLE' }
  }
  const legacy = row.source_ir_payload_id === null,
    role: StrategyVersion['role'] = legacy
      ? 'legacy'
      : row.manifest_id && row.manifest_id === row.active_id
        ? 'active'
        : row.manifest_state &&
            ['candidate_ready', 'evaluating', 'gate_passed', 'gate_blocked', 'unconfigured', 'building'].includes(row.manifest_state)
          ? 'candidate'
          : 'history'
  return {
    ref: { revisionId: row.id, manifestId: row.manifest_id },
    role,
    origin: row.origin,
    createdAt: row.created_at,
    sourceEpoch: row.source_epoch,
    current: row.source_epoch === row.current_epoch,
    manifestState: row.manifest_state,
    recipe,
    activation: legacy ? 'legacy_diagnostic_only' : 'separate_gate_required'
  }
}
function page<T>(items: T[], pageSize: number, cursor: string | undefined, identity: unknown): PageResult<T> {
  let offset = 0
  if (cursor)
    try {
      const value = z
        .strictObject({ identity: z.unknown(), offset: z.number().int().positive().max(items.length) })
        .parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()))
      if (
        JSON.stringify(value.identity) !== JSON.stringify(identity) ||
        Buffer.from(JSON.stringify(value)).toString('base64url') !== cursor
      )
        throw new Error('INVALID_INPUT')
      offset = value.offset
    } catch {
      throw new Error('INVALID_INPUT')
    }
  return {
    items: items.slice(offset, offset + pageSize),
    nextCursor:
      offset + pageSize < items.length ? Buffer.from(JSON.stringify({ identity, offset: offset + pageSize })).toString('base64url') : null,
    total: { state: 'known', value: items.length, unit: 'items' }
  }
}
/** Actual retained versions only. Reading configuration metadata neither
 * selects a producer nor grants candidate activation or model access. */
export async function listStrategyVersions(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown
): Promise<PageResult<StrategyVersion>> {
  const input = ListStrategiesInputSchema.parse(raw)
  namespace(opened, input.ref)
  return opened.connection.transaction(() => {
    namespace(opened, input.ref)
    const all = rows(opened, input.ref),
      current = all.filter((row) =>
        strategySelectionVisible(opened.connection, actor, input.ref, { revisionId: row.id, manifestId: row.manifest_id })
      ),
      items = current.map((row) => version(opened, row)),
      identity = { actor, ref: input.ref, pageSize: input.pageSize, viewHash: hash(current) },
      result = page(items, input.pageSize, input.cursor, identity)
    return freeze({ ...result, total: all.length > current.length ? unknown('RELATED_RECORDS_NOT_DISCLOSED') : result.total })
  })()
}
function side(
  opened: OpenedRepresentationVault,
  actor: string,
  ref: SourceRef,
  selection: { revisionId: string; manifestId: string | null },
  pageSize: number,
  cursor?: string
): StrategySide {
  namespace(opened, ref)
  return opened.connection.transaction(() => {
    if (!strategyRevisionVisible(opened.connection, actor, ref, selection.revisionId)) throw new Error('RESTRICTED')
    const row = rows(opened, ref).find((row) => row.id === selection.revisionId && row.manifest_id === selection.manifestId)
    if (!row) throw new Error('INVALID_INPUT')
    if (!strategySelectionVisible(opened.connection, actor, ref, selection)) throw new Error('RESTRICTED')
    const authority = authorizePreviewRevision(opened.connection, opened.vaultId, ref, selection.revisionId),
      read = new StrategyRevisions(opened.connection, opened.vaultId).readSnapshotRevision(
        { vaultId: opened.vaultId, id: selection.revisionId },
        authority
      ),
      metadata = version(opened, row),
      units: StrategyUnit[] = read.legacy
        ? []
        : read.units.map((item) => {
            const characters = item.text === null ? null : [...item.text],
              context = item.unit.relations.filter((edge) => ['requires_header', 'requires_context'].includes(edge.type)),
              projections = read.projections.filter((projection) => projection.semanticUnitId === item.unit.unitId)
            return {
              unitId: item.unit.unitId,
              kind: item.unit.kind,
              basis: item.unit.basis,
              semanticBoundary: {
                state: item.unit.boundaryEvidence?.semantic.state ?? 'unrecorded',
                reasonCode:
                  item.unit.boundaryEvidence?.semantic.state === 'unavailable' || item.unit.boundaryEvidence?.semantic.state === 'partial'
                    ? item.unit.boundaryEvidence.semantic.reasonCode
                    : null,
                decisionN:
                  item.unit.boundaryEvidence?.semantic.state === 'suggested' || item.unit.boundaryEvidence?.semantic.state === 'partial'
                    ? item.unit.boundaryEvidence.semantic.decisions.length
                    : null
              },
              enabled: item.unit.enabled,
              parentId: item.unit.parent,
              childN: item.unit.children.length,
              contextRelations: context
                .slice(0, 12)
                .map((edge) => ({ type: edge.type, targetUnitId: edge.to.unitId, validationState: edge.validationState })),
              contextRelationN: context.length,
              spans: item.unit.orderedSpans.slice(0, 12),
              spanN: item.unit.orderedSpans.length,
              textPreview: characters ? characters.slice(0, 4000).join('') : null,
              textCharacterN: characters
                ? { state: 'known' as const, value: characters.length, unit: 'codepoints' }
                : unknown('UNIT_BODY_UNAVAILABLE'),
              previewComplete: characters !== null && characters.length <= 4000,
              projectionN: projections.length,
              projectionContextN: projections.reduce((sum, projection) => sum + projection.contextRefs.length, 0)
            }
          }),
      identity = {
        ref,
        selection,
        pageSize,
        viewHash: hash([row, read.sourceIR?.snapshotHash, read.units.map((item) => [item.unit.unitId, item.contentHash])])
      },
      result: StrategySide = {
        version: read.legacy ? { ...metadata, role: 'legacy', activation: 'legacy_diagnostic_only' } : metadata,
        originalHash: read.sourceIR?.snapshotHash ?? null,
        formatFamily: read.sourceIR?.formatFamily ?? null,
        units: read.legacy
          ? { items: [], nextCursor: null, total: unknown('LEGACY_DIAGNOSTIC_ONLY') }
          : page(units, pageSize, cursor, identity),
        projectionN: read.legacy
          ? unknown('LEGACY_DIAGNOSTIC_ONLY')
          : { state: 'known', value: read.projections.length, unit: 'projections' }
      }
    namespace(opened, ref)
    return freeze(result)
  })()
}
/** Preview and diagnostic comparison are separate from publication. The Main
 * owner resolves every recipe, revision and actual manifest membership. */
export async function readStrategyComparison(opened: OpenedRepresentationVault, actor: string, raw: unknown): Promise<StrategyComparison> {
  const input = StrategyComparisonInputSchema.parse(raw)
  namespace(opened, input.ref)
  if (
    input.query &&
    createKnowledgeAccess(opened.connection, opened.vaultId).authorize({
      rootRef: input.ref,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      conversationId: null
    }).decision !== 'allowed'
  )
    throw new Error('RESTRICTED')
  const left = side(opened, actor, input.ref, input.left, input.pageSize, input.leftCursor),
    right = side(opened, actor, input.ref, input.right, input.pageSize, input.rightCursor),
    same = left.originalHash !== null && left.originalHash === right.originalHash
  let query: StrategyComparison['query'] = null
  if (input.query) {
    const reason =
      left.version.activation === 'legacy_diagnostic_only' || right.version.activation === 'legacy_diagnostic_only'
        ? 'LEGACY_DIAGNOSTIC_ONLY'
        : !same
          ? 'ORIGINAL_BINDINGS_DIFFER'
          : null
    if (reason) {
      const blocked = {
        state: 'blocked' as const,
        availability: null,
        method: null,
        reasonCodes: [reason],
        hits: [],
        hitN: unknown(reason),
        queryModelCalls: unknown(reason),
        queryInputTokens: unknown(reason)
      }
      query = { kind: 'local_retrieval_diagnostic', left: blocked, right: blocked, actualModelUsd: unknown(reason) }
    } else {
      const { compareStrategyQueries } = await import('./strategyRead')
      query = await compareStrategyQueries(opened, actor, input.ref, [input.left, input.right], input.query, input.budget!)
    }
  }
  namespace(opened, input.ref)
  return freeze({
    left,
    right,
    comparability: { state: same ? 'same_original' : 'incomparable', reasonCode: same ? null : 'ORIGINAL_BINDINGS_DIFFER' },
    query,
    publication: 'separate_gate_required'
  })
}
/** Reads the actual attributed auxiliary values. Missing timestamps stay
 * unknown; a revision timestamp is never relabeled as an author's edit time. */
export async function readAuxiliaryMetadata(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown
): Promise<AuxiliaryMetadataView> {
  const input = AuxiliaryMetadataInputSchema.parse(raw)
  namespace(opened, input.ref)
  return opened.connection.transaction(() => {
    if (!strategyRevisionVisible(opened.connection, actor, input.ref, input.revisionId)) throw new Error('RESTRICTED')
    const authority = authorizePreviewRevision(opened.connection, opened.vaultId, input.ref, input.revisionId),
      read = new StrategyRevisions(opened.connection, opened.vaultId).readSnapshotRevision(
        { vaultId: opened.vaultId, id: input.revisionId },
        authority
      ),
      units = read.units.filter(
        (item) => item.unit.unitId === input.unitId || item.unit.orderedSpans.some((span) => span.unitId === input.unitId)
      ),
      row = opened.connection.prepare('SELECT created_at FROM representation_revisions WHERE id=?').get(input.revisionId) as {
        created_at: number
      }
    if (!units.length || read.legacy) throw new Error('NOT_FOUND')
    const fields = units.flatMap((unit) =>
      (unit.unit.auxiliary ?? []).map((value) => {
        const constraint =
          value.constraintRef && unit.unit.manualConstraintRefs.includes(value.constraintRef)
            ? (opened.connection
                .prepare(
                  "SELECT created_at,edit_sequence FROM manual_unit_constraints WHERE id=? AND root_type=? AND root_id=? AND availability='available'"
                )
                .get(value.constraintRef, input.ref.entityType, input.ref.entityId) as
                { created_at: number; edit_sequence: number } | undefined)
            : undefined
        return {
          ...value,
          semanticUnitId: unit.unit.unitId,
          constraintRef: value.constraintRef ?? null,
          recordedAt: constraint
            ? { state: 'known' as const, value: constraint.created_at, unit: 'epoch_ms' }
            : unknown('AUXILIARY_TIMESTAMP_UNRECORDED'),
          draftEditSequence: constraint
            ? { state: 'known' as const, value: constraint.edit_sequence, unit: 'edits' }
            : unknown('NO_HUMAN_CONSTRAINT')
        }
      })
    )
    namespace(opened, input.ref)
    return freeze({ revisionId: input.revisionId, unitId: input.unitId, revisionCreatedAt: row.created_at, fields })
  })()
}
