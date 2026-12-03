import type { SourceRef } from '@shared/ragCore'
import type { GraphNode } from '@shared/types'
import { GraphQualityViewSchema, ReadGraphQualityInputSchema, type GraphQualityView } from '@shared/knowledgeGraphQuality'
import { asRelation } from '@shared/graphRelations'
import { getSqlite } from '../../db'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { createKnowledgeAccess } from './access'
import { assertRegisteredKnowledgeConnection, withRegisteredKnowledgeRead } from './vault'
import { userId } from '../device'
import { GovernanceReader } from './governance'
import { ClaimReviewService } from './claims'
import { strategyCandidateOwned, strategyRevisionVisible } from './strategyVisibility'
import { masteryMap } from '../progress'
import { captureMistakeEvidence } from '../mistakesPrivacy'
import { healthContext } from './healthContext'
import type { HealthErrorCode, HealthResult } from '@shared/knowledgeHealth'

const rootKey = (ref: SourceRef) => `${ref.entityType}:${ref.entityId}`
type Link = {
  id: string
  from_type: 'note' | 'source'
  from_id: string
  to_type: 'note' | 'source'
  to_id: string
  origin: string
  relation: string
  status: 'confirmed' | 'suggested'
}
function current(opened: OpenedRepresentationVault, actor: string) {
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (userId() !== actor) throw new Error('RESTRICTED')
}

/** Actual local metadata only. This deliberately does not call knowledgeGraph:
 * that UI projection contains excerpts and free-form relation reasons. */
export async function readGraphQualityIn(opened: OpenedRepresentationVault, actor: string, raw: unknown): Promise<GraphQualityView> {
  const input = ReadGraphQualityInputSchema.parse(raw),
    db = opened.connection
  current(opened, actor)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  return withRegisteredKnowledgeRead(db, opened.vaultId, () => {
    const access = createKnowledgeAccess(db, opened.vaultId),
      policy = access.policyStamp(),
      layers = new Set(input.layers),
      reasons = new Set<string>(['LOCAL_GRAPH_PROJECTION']),
      admitted = new Map<string, SourceRef>(),
      metadata = new Map<string, NonNullable<ReturnType<typeof access.visibleMetadata>>>(),
      denied = new Set<string>()
    const admit = (ref: SourceRef): boolean => {
      const key = rootKey(ref)
      if (admitted.has(key)) return true
      if (denied.has(key) || ref.vaultId !== opened.vaultId || !['note', 'source'].includes(ref.entityType)) return false
      const visible = access.visibleMetadata(ref)
      if (
        !visible ||
        visible.private ||
        access.authorize({ rootRef: ref, purpose: 'semantic_judgment', sink: { type: 'local' } }, policy).decision !== 'allowed'
      ) {
        denied.add(key)
        return false
      }
      if (admitted.size >= input.nodeLimit) {
        reasons.add('GRAPH_NODE_LIMIT')
        return false
      }
      admitted.set(key, ref)
      metadata.set(key, visible)
      return true
    }
    let focus = input.focus ?? null
    if (focus && !admit(focus)) throw new Error('RESTRICTED')
    if (!focus) {
      const seeds = db
        .prepare(
          `SELECT type,id FROM (
        SELECT 'note' type,id,updated_at FROM notes WHERE deleted_at IS NULL
        UNION ALL SELECT 'source' type,id,updated_at FROM sources WHERE deleted_at IS NULL AND space='library'
      ) ORDER BY updated_at DESC,type,id LIMIT 201`
        )
        .all() as { type: 'note' | 'source'; id: string }[]
      if (seeds.length > 200) reasons.add('GRAPH_FOCUS_SCAN_LIMIT')
      for (const seed of seeds.slice(0, 200)) {
        const ref = { vaultId: opened.vaultId, entityType: seed.type, entityId: seed.id }
        if (admit(ref)) {
          focus = ref
          break
        }
      }
    }
    const links = new Map<string, Link>(),
      visited = new Set<string>()
    let frontier = focus ? [focus] : [],
      scanned = 0
    for (let depth = 0; frontier.length && depth <= input.depth; depth++) {
      const next: SourceRef[] = []
      for (const root of frontier) {
        if (visited.has(rootKey(root))) continue
        visited.add(rootKey(root))
        const rows = db
          .prepare(
            `SELECT id,from_type,from_id,to_type,to_id,origin,relation,status FROM links
          WHERE deleted_at IS NULL AND status IN ('confirmed','suggested')
          AND from_type IN ('note','source') AND to_type IN ('note','source')
          AND ((from_type=? AND from_id=?) OR (to_type=? AND to_id=?)) ORDER BY id LIMIT 2401`
          )
          .all(root.entityType, root.entityId, root.entityType, root.entityId) as Link[]
        if (rows.length > 2400) reasons.add('GRAPH_EDGE_LIMIT')
        for (const link of rows.slice(0, 2400)) {
          if (++scanned > 12000) {
            reasons.add('GRAPH_EDGE_SCAN_LIMIT')
            break
          }
          const from = { vaultId: opened.vaultId, entityType: link.from_type, entityId: link.from_id },
            to = { vaultId: opened.vaultId, entityType: link.to_type, entityId: link.to_id },
            other = rootKey(from) === rootKey(root) ? to : from
          if (depth === input.depth && !admitted.has(rootKey(other))) continue
          const known = admitted.has(rootKey(other))
          if (!admit(other)) continue
          if (links.size >= 2400) {
            reasons.add('GRAPH_EDGE_LIMIT')
            continue
          }
          links.set(link.id, link)
          if (!known) next.push(other)
        }
        if (scanned > 12000) break
      }
      if (scanned > 12000) break
      frontier = next
    }
    const graph: GraphQualityView['graph'] = { nodes: [], edges: [], categories: [] },
      quality: GraphQualityView['nodes'] = [],
      noteIds: string[] = []
    for (const [key, ref] of admitted) {
      const visible = metadata.get(key)!,
        row = db
          .prepare(
            ref.entityType === 'note'
              ? 'SELECT word_count,created_at,status FROM notes WHERE id=? AND deleted_at IS NULL'
              : 'SELECT (SELECT count(*) FROM source_segments s WHERE s.source_id=sources.id) word_count,created_at,NULL status FROM sources WHERE id=? AND deleted_at IS NULL'
          )
          .get(ref.entityId) as { word_count: number; created_at: number; status: GraphNode['status'] } | undefined
      if (!row) throw new Error('STALE_INPUT')
      const epoch = db
          .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
          .get(ref.entityType, ref.entityId) as { epoch: number } | undefined,
        active = layers.has('version')
          ? (db
              .prepare(
                `SELECT r.id,r.source_epoch,r.availability FROM active_index a
          JOIN index_manifest_entries e ON e.manifest_id=a.manifest_id JOIN representation_revisions r ON r.id=e.revision_id
          WHERE e.root_type=? AND e.root_id=?`
              )
              .get(ref.entityType, ref.entityId) as { id: string; source_epoch: number; availability: string } | undefined)
          : undefined,
        candidates: string[] = [],
        activeReadable =
          active &&
          active.availability === 'available' &&
          strategyRevisionVisible(db, actor, ref, active.id) &&
          access.storedReadScope({ rootRef: ref, purpose: 'semantic_judgment', sink: { type: 'local' } }, active.id) !== null
      if (layers.has('pending') || layers.has('version')) {
        const rows = db
          .prepare(
            `SELECT m.id FROM index_manifest_entries e JOIN index_manifests m ON m.id=e.manifest_id
          WHERE e.root_type=? AND e.root_id=? AND m.purpose='health_correction'
          AND m.state IN ('candidate_ready','evaluating','gate_passed','gate_blocked','unconfigured') ORDER BY m.created_at DESC,m.id LIMIT 11`
          )
          .all(ref.entityType, ref.entityId) as { id: string }[]
        for (const candidate of rows) {
          if (!strategyCandidateOwned(db, actor, candidate.id)) continue
          const members = db
            .prepare(
              'SELECT root_type,root_id,revision_id FROM index_manifest_entries WHERE manifest_id=? ORDER BY root_type,root_id LIMIT 2001'
            )
            .all(candidate.id) as { root_type: 'note' | 'source'; root_id: string; revision_id: string }[]
          if (members.length > 2000) {
            reasons.add('GRAPH_CANDIDATE_SCOPE_LIMIT')
            continue
          }
          if (
            members.some(
              (member) =>
                access.authorize(
                  {
                    rootRef: { vaultId: opened.vaultId, entityType: member.root_type, entityId: member.root_id },
                    purpose: 'semantic_judgment',
                    sink: { type: 'local' }
                  },
                  policy
                ).decision !== 'allowed' ||
                !access.storedReadScope(
                  {
                    rootRef: { vaultId: opened.vaultId, entityType: member.root_type, entityId: member.root_id },
                    purpose: 'semantic_judgment',
                    sink: { type: 'local' }
                  },
                  member.revision_id
                )
            )
          )
            continue
          if (candidates.length < 10) candidates.push(candidate.id)
        }
      }
      graph.nodes.push({
        key,
        type: ref.entityType as 'note' | 'source',
        id: ref.entityId,
        title: visible.title.slice(0, 2048),
        categoryId: null,
        weight: Math.max(0, row.word_count),
        mastery: null,
        excerpt: '',
        status: row.status,
        createdAt: row.created_at
      })
      quality.push({
        key,
        ref,
        titleTruncated: visible.title.length > 2048,
        sourceEpoch: epoch?.epoch ?? null,
        activeRevisionId: activeReadable ? active!.id : null,
        versionState: !layers.has('version')
          ? 'not_requested'
          : !active
            ? 'not_collected'
            : !activeReadable
              ? 'unavailable'
              : active.source_epoch === epoch?.epoch
                ? 'epoch_current'
                : 'outdated',
        ownedCandidates: candidates,
        candidateState: layers.has('pending') || layers.has('version') ? 'partial' : 'not_requested',
        pendingRelation: false,
        conflictRelation: false,
        learning: {
          state: !layers.has('learning') ? 'not_requested' : ref.entityType === 'source' ? 'not_applicable' : 'unknown',
          value: null
        }
      })
      if (ref.entityType === 'note') noteIds.push(ref.entityId)
    }
    for (const link of links.values()) {
      const from = `${link.from_type}:${link.from_id}`,
        to = `${link.to_type}:${link.to_id}`
      if (!admitted.has(from) || !admitted.has(to)) continue
      graph.edges.push({
        from,
        to,
        kind: link.to_type === 'source' ? 'source' : link.origin === 'doc' ? 'reference' : 'related',
        relation: asRelation(link.relation),
        status: link.status,
        linkId: link.id,
        reason: null
      })
      for (const node of quality.filter((n) => n.key === from || n.key === to)) {
        if (layers.has('pending') && link.status === 'suggested') node.pendingRelation = true
        if (layers.has('conflict') && link.relation === 'contradicts') node.conflictRelation = true
      }
    }
    if (layers.has('learning') && noteIds.length) {
      const cards = db
          .prepare(
            'SELECT id,note_id,kind,mistake_id FROM cards WHERE deleted_at IS NULL AND suspended=0 AND note_id IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 10001'
          )
          .all(JSON.stringify(noteIds)) as { id: string; note_id: string; kind: string; mistake_id: string | null }[],
        safe = new Set<string>(),
        unknown = new Set<string>()
      if (cards.length > 10000) {
        noteIds.forEach((id) => unknown.add(id))
        reasons.add('GRAPH_LEARNING_LIMIT')
      }
      for (const card of cards.slice(0, 10000)) {
        if (card.kind === 'mistake') {
          const input = card.mistake_id && captureMistakeEvidence(card.mistake_id)
          try {
            if (!input) throw new Error('RESTRICTED')
            input.assertCurrent()
          } catch {
            unknown.add(card.note_id)
            continue
          }
        }
        safe.add(card.id)
      }
      const observed = masteryMap(null, { noteIds: new Set(noteIds), cardIds: safe, actionIds: new Set(), now: Date.now() })
      for (const item of quality.filter((n) => n.ref.entityType === 'note')) {
        if (unknown.has(item.ref.entityId)) continue
        const status = observed.notes.find((n) => n.id === item.ref.entityId)?.status
        // Excluded/non-Cornell/empty notes were not measured. An absent row
        // cannot certify the same blank state as an eligible note with no cards.
        if (status === undefined) continue
        item.learning = { state: 'known', value: status }
        graph.nodes.find((n) => n.key === item.key)!.mastery = status
      }
    }
    let detail: GraphQualityView['detail'] = null
    if (focus) {
      detail = {
        ref: focus,
        lineage:
          layers.has('citation') || layers.has('version') ? new GovernanceReader(db, opened.vaultId, actor).lineage({ ref: focus }) : null,
        conflicts: [],
        conflictState: layers.has('conflict') ? 'not_collected' : 'not_requested'
      }
      if (layers.has('conflict')) {
        // Existing accepted evidence discovers possible answer owners. The
        // claim reader independently validates every answer, range and grant.
        const messages = db
          .prepare(
            `SELECT DISTINCT b.message_id FROM semantic_review_bindings b
          JOIN citation_entries c ON c.scope_type='message' AND c.scope_id=b.message_id AND c.retired=0
          LEFT JOIN evidence_snapshots e ON e.id=c.evidence_id LEFT JOIN evidence_bundles u ON u.id=c.bundle_id
          LEFT JOIN representation_revisions r ON r.id=u.revision_id
          WHERE b.actor=? AND b.claim_id IS NOT NULL AND b.availability='available'
          AND coalesce(e.root_type,r.root_type)=? AND coalesce(e.root_id,r.root_id)=? ORDER BY b.message_id LIMIT 6`
          )
          .all(actor, focus.entityType, focus.entityId) as { message_id: string }[]
        for (const message of messages.slice(0, 5)) {
          try {
            const view = new ClaimReviewService(opened, actor).read({ messageId: message.message_id, pageSize: 50 }),
              claimIds = new Set(
                view.claims
                  .filter(
                    (item) => item.state === 'available' && item.content?.evidence.some((e) => rootKey(e.rootRef) === rootKey(focus!))
                  )
                  .map((item) => item.id)
              ),
              owner = db
                .prepare("SELECT conversation_id FROM messages WHERE id=? AND role='assistant' AND status='done'")
                .get(message.message_id) as { conversation_id: string } | undefined
            if (!owner) continue
            for (const conflict of view.conflicts)
              if (conflict.state === 'available' && conflict.claimIds.some((id) => claimIds.has(id)) && detail.conflicts.length < 50)
                detail.conflicts.push({
                  id: conflict.id,
                  messageId: message.message_id,
                  conversationId: owner.conversation_id,
                  version: conflict.version,
                  humanVerdict: conflict.humanConclusions[0]?.verdict ?? null,
                  semanticSupport: 'unverified'
                })
          } catch {
            reasons.add('GRAPH_CLAIM_SCOPE_UNAVAILABLE')
          }
        }
        if (messages.length) detail.conflictState = 'partial'
      }
    }
    current(opened, actor)
    if (access.policyStamp().epoch !== policy.epoch) throw new Error('PERMISSION_CHANGED')
    // A denied root's identity, title, body, free-form edge reason or quote is
    // never included. The projection is always local/partial, never a full map.
    const result = GraphQualityViewSchema.parse({
      vaultId: opened.vaultId,
      focus,
      snapshotAt: Date.now(),
      policyEpoch: policy.epoch,
      state: focus ? 'partial' : 'not_collected',
      reasonCodes: [...reasons],
      nodeLimit: input.nodeLimit,
      graph,
      nodes: quality,
      detail
    })
    if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024) throw new Error('RESOURCE_LIMIT')
    return result
  })
}

export async function readGraphQuality(raw: unknown): Promise<HealthResult<GraphQualityView>> {
  const parsed = ReadGraphQualityInputSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: { code: 'INVALID_INPUT', message: 'INVALID_INPUT', retryable: false } }
  try {
    const opened = healthContext(),
      actor = userId(),
      data = await readGraphQualityIn(opened, actor, parsed.data)
    current(opened, actor)
    if (opened.access.policyStamp().epoch !== data.policyEpoch) throw new Error('PERMISSION_CHANGED')
    return { ok: true, data }
  } catch (error) {
    const safe = new Set(['WRONG_VAULT', 'RESTRICTED', 'STALE_INPUT', 'PERMISSION_CHANGED', 'RESOURCE_LIMIT', 'VAULT_UNAVAILABLE']),
      code: HealthErrorCode = error instanceof Error && safe.has(error.message) ? (error.message as HealthErrorCode) : 'INTERNAL'
    return { ok: false, error: { code, message: code, retryable: false } }
  }
}
