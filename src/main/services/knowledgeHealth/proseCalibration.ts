import { z } from 'zod'
import {
  DomainIdSchema,
  EmbeddingProfileSchema,
  GoldAtomSchema,
  OriginalAnchorSchema,
  ProseBoundaryPolicySchema,
  ProseSourceFamilySchema,
  Sha256Schema,
  sameSource,
  type EmbeddingProfile,
  type ProseBoundaryPolicy,
  type ProseSourceFamily
} from '../../../shared/ragCore'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { parsePayloadScopeKey, payloadHash, readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import { createKnowledgeAccess } from './access'
import { compareProseSentenceGroups, proseRuntime, segmentProseSentences, type ProseModelSession } from '../parsers/prose'
import { serializeEmbeddingInput } from '../ai/tokenizer'
import { freeze } from '../ai/representationEncoding'

const originMetadata = GoldAtomSchema.shape.humanOrigin.omit({ basis: true })
const quote = z.strictObject({
  text: z
    .string()
    .min(1)
    .max(1024 * 1024),
  spans: z.array(OriginalAnchorSchema).min(1).max(200)
})
const labelSchema = z.strictObject({
  version: z.literal('prose-boundary-label-v1'),
  origin: z.literal('independent_original_annotation'),
  sourceFamily: ProseSourceFamilySchema,
  expected: z.enum(['split', 'continue']),
  left: quote,
  right: quote,
  humanOrigin: GoldAtomSchema.shape.humanOrigin
})
type Label = z.infer<typeof labelSchema>
type CaseRow = {
  id: string
  version_id: string
  payload_scope_key: string
  scenario: string
  format: string
  expected_atom_refs: string
  expected_answer_payload_id: string | null
  author: string
  status: string
  availability: string
}
type AtomRow = {
  id: string
  dataset_version_id: string
  payload_scope_key: string
  root_type: 'note' | 'source'
  root_id: string
  original_hash: string
  native_spans: string
  human_origin: string
  assertion_payload_id: string | null
  human_basis_payload_id: string | null
  availability: string
}
type PayloadMetadata = { id: string; scope_key: string; content_hash: string; bytes: number }
type Unavailable = { state: 'unavailable'; reasonCode: string }
const caseColumns = [
  'id',
  'version_id',
  'payload_scope_key',
  'scenario',
  'format',
  'expected_atom_refs',
  'expected_answer_payload_id',
  'author',
  'status',
  'availability'
]
const atomColumns = [
  'id',
  'dataset_version_id',
  'payload_scope_key',
  'root_type',
  'root_id',
  'original_hash',
  'native_spans',
  'human_origin',
  'assertion_payload_id',
  'human_basis_payload_id',
  'availability'
]
const versionColumns = ['id', 'collection_hash', 'state', 'frozen_at', 'annotation_provenance']
// Fixed internal column names only. Count bytes in SQLite before materializing
// any selected metadata; irrelevant bodies/configuration are never selected.
const metadataSize = (columns: string[]) => '512+' + columns.map((column) => `coalesce(length(CAST(${column} AS BLOB)),0)`).join('+')
export type ProsePolicyLease = { state: 'ready'; policy: ProseBoundaryPolicy; assertCurrent(): void }
function fail(code: string): never {
  throw new Error(code)
}
function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return fail('PROSE_CALIBRATION_DATA_INVALID')
  }
}
function scope(key: string, versionId: string): PayloadScope {
  const [kind, id, lifecycle] = parsePayloadScopeKey(key)
  if (kind !== 'dataset_version' || id !== versionId) fail('PROSE_CALIBRATION_SCOPE_MISMATCH')
  return { ownerType: 'dataset_version', ownerId: id, lifecycle }
}
function profileFromOwner(opened: OpenedRepresentationVault, id: string, hash: string): EmbeddingProfile {
  assertKnowledgeConnection(opened.connection)
  const row = opened.connection.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(id) as
    { profile: string; profile_hash: string } | undefined
  if (!row || row.profile_hash !== hash || payloadHash(row.profile) !== hash) fail('PROSE_PROFILE_MISMATCH')
  const profile = EmbeddingProfileSchema.parse(json(row.profile))
  if (profile.id !== id || profile.model.mode !== 'local') fail('PROSE_LOCAL_PROFILE_REQUIRED')
  return profile
}

/** Read the existing frozen dataset and its scoped original-label payloads.
 * No second label store, renderer provenance flag, candidate chunk gold, or
 * source-time calibration is created. Owner permission/currentness stays live. */
function captureLabels(opened: OpenedRepresentationVault, versionId: string, family: ProseSourceFamily, owner: { assertCurrent(): void }) {
  DomainIdSchema.parse(versionId)
  owner.assertCurrent()
  const db = opened.connection,
    access = createKnowledgeAccess(db, opened.vaultId)
  const permissionEpoch = access.policyStamp().epoch,
    generation = () =>
      JSON.stringify({ changes: db.prepare('SELECT total_changes() AS n').get(), version: db.pragma('data_version', { simple: true }) })
  const readMetadata = () =>
    db.transaction(() => {
      owner.assertCurrent()
      assertKnowledgeConnection(db)
      let metadataBytes = 0
      const budget = (bytes: number) => {
        metadataBytes += bytes
        if (!Number.isSafeInteger(bytes) || bytes < 0 || metadataBytes > 8 * 1024 * 1024) fail('PROSE_CALIBRATION_RESOURCE_LIMIT')
      }
      const versionSize = db
        .prepare(
          `SELECT ${metadataSize(versionColumns.map((column) => 'v.' + column))} AS bytes
      FROM eval_dataset_versions v JOIN eval_datasets d ON d.id=v.dataset_id WHERE v.id=? AND d.deleted_at IS NULL`
        )
        .get(versionId) as { bytes: number } | undefined
      if (!versionSize) fail('PROSE_CALIBRATION_NOT_INDEPENDENT_FROZEN')
      budget(versionSize.bytes)
      const version = db
        .prepare(
          `SELECT ${versionColumns.map((column) => 'v.' + column).join(',')} FROM eval_dataset_versions v JOIN eval_datasets d ON d.id=v.dataset_id
      WHERE v.id=? AND d.deleted_at IS NULL`
        )
        .get(versionId) as
        { id: string; collection_hash: string; state: string; frozen_at: number | null; annotation_provenance: string } | undefined
      if (!version || version.state !== 'frozen' || version.frozen_at === null || json(version.annotation_provenance) !== 'human_confirmed')
        fail('PROSE_CALIBRATION_NOT_INDEPENDENT_FROZEN')
      Sha256Schema.parse(version.collection_hash)
      const caseSize = db
        .prepare(
          `SELECT count(*) AS n,coalesce(sum(bytes),0) AS bytes FROM (
      SELECT ${metadataSize(caseColumns)} AS bytes FROM eval_cases WHERE version_id=? ORDER BY id LIMIT 10001
    )`
        )
        .get(versionId) as { n: number; bytes: number }
      if (caseSize.n > 10000) fail('PROSE_CALIBRATION_RESOURCE_LIMIT')
      budget(caseSize.bytes)
      const cases = db
        .prepare(
          `SELECT ${caseColumns.join(',')}
      FROM eval_cases WHERE version_id=? ORDER BY id LIMIT 10001`
        )
        .all(versionId) as CaseRow[]
      if (cases.length < 2) fail('PROSE_CALIBRATION_INCOMPLETE')
      if (cases.length > 10000) fail('PROSE_CALIBRATION_RESOURCE_LIMIT')
      const atoms = new Map<string, AtomRow>(),
        payloads = new Map<string, PayloadMetadata>(),
        stamp = access.policyStamp(),
        roots = new Set<string>()
      const payload = (id: string | null, key: string) => {
        if (!id) fail('PROSE_CALIBRATION_PAYLOAD_UNAVAILABLE')
        scope(key, versionId)
        const prior = payloads.get(id)
        if (prior) {
          if (prior.scope_key !== key) fail('PROSE_CALIBRATION_PAYLOAD_UNAVAILABLE')
          return
        }
        const row = db.prepare('SELECT id,scope_key,content_hash,length(bytes) AS bytes FROM derived_payloads WHERE id=?').get(id) as
          PayloadMetadata | undefined
        if (!row || row.scope_key !== key) fail('PROSE_CALIBRATION_PAYLOAD_UNAVAILABLE')
        if (row.bytes < 1) fail('PROSE_CALIBRATION_PAYLOAD_UNAVAILABLE')
        if (row.bytes > 1024 * 1024) fail('PROSE_CALIBRATION_RESOURCE_LIMIT')
        budget(256 + Buffer.byteLength(row.scope_key))
        payloads.set(id, row)
      }
      for (const row of cases) {
        if (row.status !== 'confirmed' || row.availability !== 'available' || row.scenario !== 'prose_boundary' || row.format !== family)
          fail('PROSE_CALIBRATION_CASE_UNAVAILABLE')
        const refs = z.array(DomainIdSchema).min(2).max(200).parse(json(row.expected_atom_refs))
        if (new Set(refs).size !== refs.length) fail('PROSE_CALIBRATION_DUPLICATE_ATOM')
        payload(row.expected_answer_payload_id, row.payload_scope_key)
        for (const id of refs) {
          if (atoms.has(id)) continue
          if (atoms.size >= 20000) fail('PROSE_CALIBRATION_RESOURCE_LIMIT')
          const size = db
            .prepare(`SELECT ${metadataSize(atomColumns)} AS bytes FROM eval_evidence_atoms WHERE id=? AND dataset_version_id=?`)
            .get(id, versionId) as { bytes: number } | undefined
          if (!size) fail('PROSE_CALIBRATION_ATOM_UNAVAILABLE')
          budget(size.bytes)
          const atom = db
            .prepare(`SELECT ${atomColumns.join(',')} FROM eval_evidence_atoms WHERE id=? AND dataset_version_id=?`)
            .get(id, versionId) as AtomRow | undefined
          if (!atom || atom.availability !== 'available' || !['note', 'source'].includes(atom.root_type))
            fail('PROSE_CALIBRATION_ATOM_UNAVAILABLE')
          const human = originMetadata.parse(json(atom.human_origin))
          if (human.confirmedAt > version.frozen_at) fail('PROSE_CALIBRATION_HUMAN_ORIGIN_INVALID')
          const spans = z.array(OriginalAnchorSchema).min(1).max(200).parse(json(atom.native_spans)),
            root = { vaultId: opened.vaultId, entityType: atom.root_type, entityId: atom.root_id }
          if (
            spans.some(
              (span) => !sameSource(span.rootRef, root) || span.originalHash !== atom.original_hash || span.location.precision === 'unknown'
            )
          )
            fail('PROSE_CALIBRATION_ORIGINAL_MISMATCH')
          const rootKey = JSON.stringify(root)
          if (!roots.has(rootKey)) {
            for (const purpose of ['semantic_judgment', 'local_embedding', 'persistence'] as const)
              if (access.authorize({ rootRef: root, purpose, sink: { type: 'local' }, conversationId: null }, stamp).decision !== 'allowed')
                fail('PROSE_CALIBRATION_SOURCE_UNAUTHORIZED')
            roots.add(rootKey)
          }
          payload(atom.assertion_payload_id, atom.payload_scope_key)
          payload(atom.human_basis_payload_id, atom.payload_scope_key)
          atoms.set(id, atom)
        }
      }
      owner.assertCurrent()
      return {
        version,
        cases,
        atoms: [...atoms.values()].sort((a, b) => a.id.localeCompare(b.id)),
        payloads: [...payloads.values()].sort((a, b) => a.id.localeCompare(b.id))
      }
    })()
  let seenGeneration = generation()
  const metadata = readMetadata(),
    labelManifestHash = payloadHash(JSON.stringify(metadata)),
    atomMap = new Map(metadata.atoms.map((atom) => [atom.id, atom])),
    examples: { caseId: string; label: Label }[] = []
  if (generation() !== seenGeneration) fail('PROSE_CALIBRATION_CHANGED')
  let totalBytes = 0
  for (const row of metadata.cases) {
    const bytes = readDerivedPayload(db, row.expected_answer_payload_id!, scope(row.payload_scope_key, versionId))
    if (!bytes) fail('PROSE_CALIBRATION_PAYLOAD_UNAVAILABLE')
    totalBytes += bytes.length
    if (totalBytes > 16 * 1024 * 1024) fail('PROSE_CALIBRATION_RESOURCE_LIMIT')
    const label = labelSchema.parse(json(bytes.toString()))
    if (
      label.sourceFamily !== family ||
      label.humanOrigin.authorRef !== row.author ||
      label.humanOrigin.confirmedAt > metadata.version.frozen_at!
    )
      fail('PROSE_CALIBRATION_HUMAN_ORIGIN_INVALID')
    const refs = z.array(DomainIdSchema).parse(json(row.expected_atom_refs)),
      known = new Set(
        refs.flatMap((id) => z.array(OriginalAnchorSchema).parse(json(atomMap.get(id)!.native_spans))).map((span) => JSON.stringify(span))
      ),
      spans = [...label.left.spans, ...label.right.spans],
      first = spans[0]
    if (
      spans.some(
        (span) => !known.has(JSON.stringify(span)) || !sameSource(span.rootRef, first.rootRef) || span.originalHash !== first.originalHash
      )
    )
      fail('PROSE_CALIBRATION_ORIGINAL_MISMATCH')
    examples.push({ caseId: row.id, label })
  }
  const assertCurrent = () => {
    owner.assertCurrent()
    try {
      if (access.policyStamp().epoch !== permissionEpoch) fail('PROSE_CALIBRATION_CHANGED')
      const current = generation()
      if (current !== seenGeneration) {
        if (payloadHash(JSON.stringify(readMetadata())) !== labelManifestHash || generation() !== current) fail('PROSE_CALIBRATION_CHANGED')
        seenGeneration = current
      }
    } catch {
      fail('PROSE_CALIBRATION_CHANGED')
    }
    owner.assertCurrent()
  }
  assertCurrent()
  return { examples, labelManifestHash, collectionHash: metadata.version.collection_hash, assertCurrent }
}
function unavailable(error: unknown): Unavailable {
  const code = error instanceof Error ? error.message : ''
  return { state: 'unavailable', reasonCode: /^PROSE_[A-Z_]+$/.test(code) ? code : 'PROSE_CALIBRATION_DATA_INVALID' }
}
function regions(observations: ProseBoundaryPolicy['calibration']['observations'], examples: { caseId: string; label: Label }[]) {
  const byId = new Map(observations.map((row) => [row.caseId, row]))
  if (byId.size !== examples.length || observations.length !== examples.length) fail('PROSE_CALIBRATION_INCOMPLETE')
  const split: number[] = [],
    continuation: number[] = []
  for (const example of examples) {
    const observation = byId.get(example.caseId)
    if (!observation) fail('PROSE_CALIBRATION_INCOMPLETE')
    ;(example.label.expected === 'split' ? split : continuation).push(observation.similarity)
  }
  if (!split.length || !continuation.length) fail('PROSE_CALIBRATION_INCOMPLETE')
  const splitAtMost = Math.max(...split),
    continueAtLeast = Math.min(...continuation)
  if (splitAtMost >= continueAtLeast) fail('PROSE_CALIBRATION_OVERLAPPING_LABELS')
  return { splitAtMost, continueAtLeast }
}

/** Explicit configuration computes the report with the same leased model.
 * This fits suggested boundaries; independent held-out quality remains T039,
 * not an invented prerequisite gate or a correctness percentage. */
export async function calibrateProsePolicy(
  opened: OpenedRepresentationVault,
  input: {
    datasetVersionId: string
    sourceFamily: ProseSourceFamily
    locale: string
    abbreviations: string[]
    groupSentences: number
    merge: ProseBoundaryPolicy['criterion']['merge']
    profile: EmbeddingProfile
    profileHash: string
  },
  session: ProseModelSession
): Promise<ProsePolicyLease | Unavailable> {
  session.assertCurrent()
  let labels: ReturnType<typeof captureLabels>, profile: EmbeddingProfile, request: typeof input
  try {
    request = structuredClone(input)
    profile = profileFromOwner(opened, request.profile.id, request.profileHash)
    if (payloadHash(JSON.stringify(request.profile)) !== request.profileHash) fail('PROSE_PROFILE_MISMATCH')
    labels = captureLabels(opened, request.datasetVersionId, request.sourceFamily, session)
  } catch (error) {
    session.assertCurrent()
    return unavailable(error)
  }
  const segmentation = {
      algorithm: 'intl-sentence-v1' as const,
      locale: request.locale,
      abbreviations: request.abbreviations,
      runtime: proseRuntime()
    },
    observations: ProseBoundaryPolicy['calibration']['observations'] = [],
    check = () => {
      session.assertCurrent()
      labels.assertCurrent()
    }
  for (const example of labels.examples) {
    check()
    const result = await compareProseSentenceGroups(
      {
        left: example.label.left.text,
        right: example.label.right.text,
        segmentation,
        groupSentences: request.groupSentences,
        profile,
        profileHash: request.profileHash
      },
      { ...session, assertCurrent: check }
    )
    check()
    if (result.state !== 'compared') return result
    observations.push({ caseId: example.caseId, left: result.left, right: result.right, similarity: result.similarity })
  }
  try {
    const criterion = regions(observations, labels.examples),
      policy = ProseBoundaryPolicySchema.parse({
        version: 'sentence-group-v1',
        sourceFamily: request.sourceFamily,
        profileId: profile.id,
        profileHash: request.profileHash,
        segmentation,
        groupSentences: request.groupSentences,
        criterion: { version: 'cosine-hysteresis-v1', ...criterion, merge: request.merge },
        calibration: {
          datasetVersionId: request.datasetVersionId,
          collectionHash: labels.collectionHash,
          labelManifestHash: labels.labelManifestHash,
          observations
        }
      })
    check()
    return { state: 'ready', policy: freeze(policy), assertCurrent: check }
  } catch (error) {
    check()
    return unavailable(error)
  }
}

/** Source processing only verifies a previously frozen report. It never reads
 * arbitrary calibration paths, downloads resources or recalibrates on a source. */
export function validateProsePolicy(
  opened: OpenedRepresentationVault,
  input: ProseBoundaryPolicy,
  owner: { assertCurrent(): void }
): ProsePolicyLease | Unavailable {
  owner.assertCurrent()
  try {
    const policy = ProseBoundaryPolicySchema.parse(input),
      profile = profileFromOwner(opened, policy.profileId, policy.profileHash),
      labels = captureLabels(opened, policy.calibration.datasetVersionId, policy.sourceFamily, owner)
    if (labels.collectionHash !== policy.calibration.collectionHash || labels.labelManifestHash !== policy.calibration.labelManifestHash)
      fail('PROSE_CALIBRATION_CHANGED')
    const expected = regions(policy.calibration.observations, labels.examples),
      observations = new Map(policy.calibration.observations.map((row) => [row.caseId, row]))
    if (expected.splitAtMost !== policy.criterion.splitAtMost || expected.continueAtLeast !== policy.criterion.continueAtLeast)
      fail('PROSE_CALIBRATION_PARAMETERS_CHANGED')
    for (const example of labels.examples) {
      const observed = observations.get(example.caseId)!
      for (const side of ['left', 'right'] as const) {
        const text = example.label[side].text,
          segmented = segmentProseSentences(text, policy.segmentation)
        if (segmented.state !== 'ready') fail(segmented.reasonCode)
        if (!segmented.ranges.length) fail('PROSE_EMPTY_GROUP')
        const start = side === 'left' ? segmented.ranges[Math.max(0, segmented.ranges.length - policy.groupSentences)].start : 0,
          end =
            side === 'left'
              ? segmented.ranges.at(-1)!.end
              : segmented.ranges[Math.min(policy.groupSentences, segmented.ranges.length) - 1].end,
          serialized = serializeEmbeddingInput(profile, 'doc', [...text].slice(start, end).join(''))
        if (
          observed[side].start !== start ||
          observed[side].end !== end ||
          observed[side].actualInputHash !== serialized.actualInputHash ||
          profile.maxInputTokens.state !== 'known' ||
          observed[side].tokens > profile.maxInputTokens.value ||
          serialized.text.length > 32768
        )
          fail('PROSE_CALIBRATION_INPUT_MISMATCH')
      }
    }
    labels.assertCurrent()
    return { state: 'ready', policy: freeze(policy), assertCurrent: labels.assertCurrent }
  } catch (error) {
    owner.assertCurrent()
    return unavailable(error)
  }
}
