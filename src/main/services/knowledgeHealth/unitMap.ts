import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import type { UnitMap } from '@shared/knowledgeHealth'
import { semanticUnitSourceSpans, type SourceSpanRef, type SemanticUnit } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { createLogicalContentLayout } from '../../lib/logicalContent'
import { RepresentationStore } from '../ai/representationStore'
import { authorizedPayloadScope, createKnowledgeAccess, type KnowledgeAccess } from './access'
import { authorizePreviewRevision } from './previewPolicy'
import { healthPageStart, nextHealthCursor } from './healthPages'

/** Read-only mapping of an actual immutable revision for human comparison.
 * It never runs a parser, grants AI/persistence access, or creates a draft. */
export class RepresentationUnitMaps {
  private readonly access: KnowledgeAccess
  private readonly store: RepresentationStore
  constructor(
    private readonly connection: Database.Database,
    private readonly vaultId: string,
    private readonly actor: string
  ) {
    if (!actor) throw new Error('RESTRICTED')
    this.access = createKnowledgeAccess(connection, vaultId)
    this.store = new RepresentationStore({ connection, vaultId })
  }

  read(raw: HealthInput<'unitMap'>): UnitMap {
    const parsed = healthInputs.unitMap.safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    return this.connection.transaction((): UnitMap => {
      const input = parsed.data
      if (input.ref.vaultId !== this.vaultId) throw new Error('WRONG_VAULT')
      const auth = this.access.authorize({ rootRef: input.ref, purpose: 'local_preview', sink: { type: 'local' }, conversationId: null }),
        scope = authorizedPayloadScope(auth)
      if (!scope || !['knowledge', 'excluded'].includes(auth.sourceClass) || auth.retention.class !== 'source')
        throw new Error('RESTRICTED')
      const row = this.connection
        .prepare('SELECT root_type,root_id,content_hash FROM representation_revisions WHERE id=?')
        .get(input.revisionId) as { root_type: string; root_id: string; content_hash: string } | undefined
      if (!row || row.root_type !== input.ref.entityType || row.root_id !== input.ref.entityId) throw new Error('NOT_FOUND')
      const authority = authorizePreviewRevision(this.connection, this.vaultId, input.ref, input.revisionId, { access: this.access }),
        revision = this.store.readSnapshotRevision({ vaultId: this.vaultId, id: input.revisionId }, authority),
        units = revision.units.map((item) => item.unit),
        capturedUnits = (
          this.connection.prepare('SELECT count(*) n FROM retrieval_chunk_revisions WHERE revision_id=?').get(input.revisionId) as {
            n: number
          }
        ).n,
        capturedProjections = (
          this.connection
            .prepare('SELECT count(*) n FROM retrieval_projections WHERE revision_id=? AND projection_index_id IS NULL')
            .get(input.revisionId) as { n: number }
        ).n
      if (
        !revision.sourceIR ||
        !revision.artifactBytes ||
        revision.legacy ||
        revision.availability !== 'available' ||
        units.length !== capturedUnits ||
        revision.projections.length !== capturedProjections ||
        revision.units.some((item) => item.text === null)
      )
        throw new Error('NO_PAYLOAD')
      const selected = input.semanticUnitId ? units.filter((unit) => unit.unitId === input.semanticUnitId) : units
      if (input.semanticUnitId && !selected.length) throw new Error('NOT_FOUND')
      const epoch = this.connection
        .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
        .get(input.ref.entityType, input.ref.entityId) as { epoch: number } | undefined
      if (!epoch) throw new Error('STALE_INPUT')
      const digest = payloadHash(
          JSON.stringify([
            'unit-map',
            this.vaultId,
            this.actor,
            input.ref,
            input.revisionId,
            row.content_hash,
            this.access.policyStamp().epoch,
            epoch.epoch,
            input.semanticUnitId ?? null,
            input.pageSize
          ])
        ),
        window = healthPageStart(this.connection, digest, input.cursor),
        end = window.offset + input.pageSize,
        items = selected.slice(window.offset, end),
        ids = new Set(items.map((item) => item.unitId)),
        layout = createLogicalContentLayout(revision.sourceIR, units, input.revisionId),
        owners = new Set(items.map((item) => layout.owners.get(item.unitId)!)),
        related = units.filter((unit) => ids.has(unit.unitId) || owners.has(unit.unitId)),
        projections = revision.projections.filter(
          (projection) => ids.has(projection.semanticUnitId) || owners.has(projection.semanticUnitId)
        ),
        relations = new Map<string, SemanticUnit['relations'][number]>(),
        spans = new Map<string, SourceSpanRef>()
      const normalizedSpans = new Map<string, SourceSpanRef>()
      const normalize = (span: SourceSpanRef) => {
        const key = JSON.stringify(span),
          cached = normalizedSpans.get(key)
        if (cached) return cached
        const node = layout.nodes.get(span.unitId)
        if (!node) throw new Error('NO_PAYLOAD')
        const normalized = node.text !== null && node.text !== '' ? layout.textMap.resolve(span).span : span
        if (
          (node.text === null || node.text === '') &&
          (span.textRange || !node.nativeRefs.some((native) => isDeepStrictEqual(native, span)))
        )
          throw new Error('NO_PAYLOAD')
        normalizedSpans.set(key, normalized)
        return normalized
      }
      // Index the selected bodies, not their relationship/context endpoints:
      // an incoming edge must not recursively pull in unrelated graph edges.
      const ranges = new Map<string, { start: number; end: number }[]>(),
        nativeRefs = new Set<string>(),
        nodeKey = (span: SourceSpanRef) => JSON.stringify([span.unitId, span.view])
      for (const unit of related)
        for (const span of [...unit.orderedSpans, ...unit.nativeRefs.filter((span) => !layout.nodes.get(span.unitId)?.text)]) {
          const normalized = normalize(span)
          if (normalized.textRange) {
            const key = nodeKey(normalized),
              values = ranges.get(key) ?? []
            values.push(normalized.textRange)
            ranges.set(key, values)
          } else nativeRefs.add(JSON.stringify(normalized))
        }
      for (const [key, values] of ranges) {
        const merged: typeof values = []
        for (const range of values.sort((a, b) => a.start - b.start || a.end - b.end)) {
          const last = merged.at(-1)
          if (last && range.start <= last.end) last.end = Math.max(last.end, range.end)
          else merged.push({ start: range.start, end: range.end })
        }
        ranges.set(key, merged)
      }
      const touches = (span: SourceSpanRef) => {
        const normalized = normalize(span),
          range = normalized.textRange
        if (!range) return nativeRefs.has(JSON.stringify(normalized))
        const values = ranges.get(nodeKey(normalized)) ?? []
        let low = 0,
          high = values.length
        while (low < high) {
          const middle = (low + high) >>> 1
          if (values[middle].end <= range.start) low = middle + 1
          else high = middle
        }
        return low < values.length && values[low].start < range.end
      }
      const capturedRelations = new Map<string, SemanticUnit['relations'][number]>(),
        attached = new Set(related.flatMap((unit) => unit.relations.map((relation) => relation.id)))
      for (const unit of units)
        for (const relation of unit.relations) {
          const prior = capturedRelations.get(relation.id)
          if (prior && !isDeepStrictEqual(prior, relation)) throw new Error('NO_PAYLOAD')
          capturedRelations.set(relation.id, relation)
        }
      for (const relation of capturedRelations.values())
        if (attached.has(relation.id) || touches(relation.from) || touches(relation.to)) relations.set(relation.id, relation)
      const add = (span: SourceSpanRef) => {
        const normalized = normalize(span)
        spans.set(JSON.stringify(normalized), normalized)
      }
      related.forEach((unit) => semanticUnitSourceSpans(unit).forEach(add))
      projections.forEach((projection) => [...projection.orderedSourceSpans, ...projection.contextRefs].forEach(add))
      relations.forEach((relation) => [relation.from, relation.to].forEach(add))
      return {
        ref: input.ref,
        revisionId: input.revisionId,
        units: {
          items,
          total: { state: 'known', value: selected.length },
          nextCursor: end < selected.length ? nextHealthCursor(this.connection, digest, { offset: end, expiresAt: window.expiresAt }) : null
        },
        projections,
        spans: [...spans.values()],
        texts: [...spans.values()].flatMap((span) => (span.textRange ? [{ span, text: layout.textMap.resolve(span).text }] : [])),
        relations: [...relations.values()]
      }
    })()
  }
}
