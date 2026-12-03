import type { CoverageInventory, SourceRef } from '@shared/ragCore'
import { createDurableRequestReader, type DurableRequestReader } from '../ai/requestReader'
import type { RevisionRead } from '../ai/representationStore'
import { captureOriginal } from './sourceInput'
import type { HealthCoverageMeasurement } from '@shared/knowledgeHealth'
import { coverageMeasurement } from './coverage'
import { visibleRoot, healthContext } from './healthContext'

export function unknownInventory(reasonCode: string): CoverageInventory {
  return {
    unit: 'unit',
    basis: reasonCode,
    expected: { state: 'unknown', value: null, reasonCode },
    represented: { spans: [] },
    lexicalIndexed: { spans: [], reasonCode },
    vectorIndexed: { spans: [], reasonCode },
    explicitlyExcluded: { spans: [] },
    unavailable: { spans: [], reasonCode },
    unknown: { spans: [], reasonCode }
  }
}
/** One authorized durable read, never a cast of the safe storage metadata. */
export async function readHealthEvidence(ref: SourceRef, conversationId?: string, signal?: AbortSignal) {
  const opened = visibleRoot(ref, conversationId)
  const policy = opened.access.policyStamp().epoch
  const authorization = opened.access.authorize({
    rootRef: ref,
    purpose: 'metadata',
    sink: { type: 'local' },
    conversationId: conversationId ?? null
  })
  let reader: DurableRequestReader | undefined
  let revision: RevisionRead | null = null
  let reasonCode: string
  let original: Awaited<ReturnType<typeof captureOriginal>> | undefined
  if (authorization.decision === 'allowed' && authorization.sourceClass !== 'ephemeral') {
    try {
      original = await captureOriginal(opened, ref, signal)
      signal?.throwIfAborted()
      reader = createDurableRequestReader(opened, {
        requestedHardScope: [ref],
        conversationId: conversationId ?? null,
        purpose: 'metadata',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      })
      revision = reader.readRoot(ref).revision
      reasonCode = original.proof.snapshotHash === revision.sourceIR?.snapshotHash ? 'CURRENT_SOURCE' : 'INDEX_STALE'
    } catch {
      reasonCode = original ? 'REPRESENTATION_UNAVAILABLE' : 'ORIGINAL_UNAVAILABLE'
    }
  } else reasonCode = authorization.decision === 'denied' ? 'RESTRICTED' : 'TRANSIENT_REPRESENTATION_UNAVAILABLE'
  function assertCurrent() {
    signal?.throwIfAborted()
    const current = healthContext()
    if (current.connection !== opened.connection || current.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
    if (current.access.policyStamp().epoch !== policy) throw new Error('PERMISSION_CHANGED')
    visibleRoot(ref, conversationId)
    original?.assertCurrent()
    reader?.assertCurrent()
  }
  try {
    assertCurrent()
  } catch (error) {
    reader?.release()
    throw error
  }
  const inventory = revision?.sourceIR ? structuredClone(revision.sourceIR.contentInventory) : unknownInventory(reasonCode)
  // Durable inventory is producer history, not an attestation of physical index contents now.
  inventory.lexicalIndexed = { spans: [], reasonCode: 'CURRENT_INDEX_NOT_ATTESTED' }
  inventory.vectorIndexed = { spans: [], reasonCode: 'CURRENT_INDEX_NOT_ATTESTED' }
  if (reasonCode === 'INDEX_STALE') inventory.expected = { state: 'unknown', value: null, reasonCode }
  const provenance: HealthCoverageMeasurement['provenance'] = {
    revisionId: revision?.revision.id ?? null,
    manifestId: reader?.context.manifestId ?? null,
    sourceSnapshotHash: original?.proof.snapshotHash ?? null,
    currentSource: reasonCode === 'CURRENT_SOURCE' ? 'verified' : reasonCode === 'INDEX_STALE' ? 'stale' : 'unknown',
    basis: inventory.basis
  }
  const metrics = [
    ['original', inventory.expected.state === 'known' ? inventory.expected.value : []],
    ['parsed', inventory.represented.spans],
    ['chunk', revision?.units.filter((u) => u.unit.enabled).flatMap((u) => u.unit.orderedSpans) ?? []]
  ] as const
  const coverageMeasurements: HealthCoverageMeasurement[] = metrics.map(([metric, spans]) => ({
    metric,
    unit: inventory.unit,
    ...coverageMeasurement(inventory, [...spans]),
    provenance
  }))
  for (const metric of ['lexical_index', 'vector_index'] as const)
    coverageMeasurements.push({
      metric,
      unit: inventory.unit,
      value: { state: 'unknown', value: null, reasonCode: 'CURRENT_INDEX_NOT_ATTESTED' },
      denominator: coverageMeasurement(inventory, []).denominator,
      provenance
    })
  return {
    coverageMeasurements,
    projectionTokenMeasurements:
      revision?.projections.map((p) => ({
        projectionId: p.projectionId,
        profileId: p.profileId,
        actualInputHash: p.actualInputHash,
        serializationVersion: p.serializationVersion,
        measurement: p.tokenMeasurement
      })) ?? [],
    revision,
    inventory,
    reasonCode,
    proof: original?.proof,
    manifestId: reader?.context.manifestId ?? null,
    assertCurrent,
    release: () => reader?.release()
  }
}
