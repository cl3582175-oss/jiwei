import { z } from 'zod'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { eq } from 'drizzle-orm'
import { derivations, derivationLandings } from '../db/schema'
import { payloadHash } from '../db/derivedPayloads'
import { newId } from '../lib/ids'
import { getSqlite } from '../db'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from './ai/requestReader'
import type { OpenedRepresentationVault } from './ai/representationStore'
import { assertRegisteredKnowledgeConnection } from './knowledgeHealth/vault'
import { deriveEvidenceDependencies, historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from './ai/evidenceDependencies'
import { transcriptRevision } from './recordingContext'

const sha = z.string().regex(/^[a-f0-9]{64}$/),
  hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  StepSchema = z.strictObject({
    id: z.uuidv7(),
    kind: z.enum(['map', 'reduce']),
    parents: z.array(z.uuidv7()),
    systemHash: sha,
    promptHash: sha,
    resultHash: sha
  }),
  ReceiptSchema = z
    .strictObject({
      version: z.literal('lens-evidence-v1'),
      id: z.uuidv7(),
      vaultId: z.string().min(1),
      derivationId: z.string().min(1),
      payloadHash: sha,
      steps: z.array(StepSchema).min(1),
      stepsHash: sha,
      graph: EvidenceDependencyGraphSchema,
      graphHash: sha
    })
    .refine((value) => {
      const seen = new Set<string>()
      for (const step of value.steps) {
        if (
          seen.has(step.id) ||
          step.parents.some((id) => !seen.has(id)) ||
          !value.graph.dependencies.some((dependency) => dependency.parent.type === 'artifact' && dependency.parent.artifactRef === step.id)
        )
          return false
        seen.add(step.id)
      }
      return true
    }, 'Lens step ancestry is unavailable')
export type LensEvidenceStep = z.infer<typeof StepSchema>
const key = (id: string) => 'lens-evidence:' + id,
  latest = (id: string) => 'lens-evidence-latest:' + id,
  artifactFor = (id: string) => (z.uuidv7().safeParse(id).success ? id : newId()),
  row = (opened: OpenedRepresentationVault, id: string) =>
    drizzle(opened.connection).select().from(derivations).where(eq(derivations.id, id)).get()

/** Read-only binding to the real generation row; missing legacy metadata is
 * distinct from an existing receipt that no longer matches its owner/output. */
export function readLensEvidenceReceipt(opened: OpenedRepresentationVault, id: string) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  const pointer = opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(latest(id)) as { value: string } | undefined
  if (!pointer) return null
  const raw = opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(key(pointer.value)) as { value: string } | undefined,
    saved = ReceiptSchema.parse(JSON.parse(raw?.value ?? '{}')),
    current = row(opened, id)
  if (
    !current ||
    current.deletedAt !== null ||
    current.status !== 'ready' ||
    saved.id !== pointer.value ||
    saved.vaultId !== opened.vaultId ||
    saved.derivationId !== id ||
    saved.payloadHash !== hash(current) ||
    saved.stepsHash !== hash(saved.steps) ||
    saved.graph.artifactRef !== saved.id ||
    saved.graphHash !== hash(saved.graph)
  )
    throw new Error('LENS_EVIDENCE_OWNER_CHANGED')
  return saved
}

export function sealLensDerivationEvidence(id: string, input: EvidenceDependencyGraph, steps: LensEvidenceStep[]): void {
  const opened = currentRepresentationVault()
  if (!opened.connection.inTransaction) throw new Error('LENS_EVIDENCE_TRANSACTION_REQUIRED')
  const current = row(opened, id),
    receiptId = newId()
  if (
    !current ||
    current.status !== 'ready' ||
    current.deletedAt !== null ||
    !input.dependencies.some(
      (dependency) =>
        dependency.parent.type === 'root_metadata' &&
        dependency.parent.rootRef.vaultId === opened.vaultId &&
        dependency.parent.rootRef.entityType === 'source' &&
        dependency.parent.rootRef.entityId === current.sourceId
    )
  )
    throw new Error('LENS_EVIDENCE_OUTPUT_UNAVAILABLE')
  const parent = deriveEvidenceDependencies(receiptId, input),
    graph = EvidenceDependencyGraphSchema.parse({
      ...parent,
      dependencies: [
        ...parent.dependencies,
        ...steps.map((step) => ({
          id: newId(),
          artifactRef: receiptId,
          parent: { type: 'artifact' as const, artifactRef: step.id },
          purpose: 'persistence' as const,
          authorizationContext: null,
          policyEpoch: null,
          state: 'valid' as const
        }))
      ]
    }),
    saved = ReceiptSchema.parse({
      version: 'lens-evidence-v1',
      id: receiptId,
      vaultId: opened.vaultId,
      derivationId: id,
      payloadHash: hash(current),
      steps,
      stepsHash: hash(steps),
      graph,
      graphHash: hash(graph)
    })
  opened.connection.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key(receiptId), JSON.stringify(saved))
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(latest(id), receiptId)
}

/** Explicit local landing can preserve a withdrawn result, with its historical
 * graph intact. It never substitutes current source permissions for old inputs. */
export function lensDerivationDependencies(id: string): EvidenceDependencyGraph {
  const saved = readLensEvidenceReceipt(currentRepresentationVault(), id)
  const artifactRef = artifactFor(id)
  return saved ? deriveEvidenceDependencies(artifactRef, saved.graph) : mergeEvidenceDependencies(artifactRef, [null])
}
export function captureLensDerivationEvidence(id: string) {
  try {
    const opened = currentRepresentationVault(),
      saved = readLensEvidenceReceipt(opened, id),
      current = row(opened, id)
    if (
      !saved ||
      !current ||
      current.transcriptRevision !== transcriptRevision(current.sourceId) ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', opened.connection)
    )
      return null
    const snapshotHash = hash([saved.id, saved.payloadHash, saved.graphHash]),
      graph = deriveEvidenceDependencies(artifactFor(id), saved.graph),
      value = { id, sourceId: current.sourceId, summary: current.summary }
    return {
      value,
      graph,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== opened.connection) throw new Error('LENS_EVIDENCE_INPUT_CHANGED')
        const actual = captureLensDerivationEvidence(id)
        if (!actual || actual.snapshotHash !== snapshotHash) throw new Error('LENS_EVIDENCE_INPUT_CHANGED')
      }
    }
  } catch {
    return null
  }
}
export type LensDerivationEvidenceInput = NonNullable<ReturnType<typeof captureLensDerivationEvidence>>

const LandingSchema = z.strictObject({
  version: z.literal('lens-landing-evidence-v1'),
  vaultId: z.string().min(1),
  landingId: z.string().min(1),
  itemsHash: sha,
  derivationHash: sha,
  graph: EvidenceDependencyGraphSchema,
  graphHash: sha
})
const landingKey = (id: string) => 'lens-landing-evidence:' + id,
  landingRow = (opened: OpenedRepresentationVault, id: string) =>
    drizzle(opened.connection).select().from(derivationLandings).where(eq(derivationLandings.id, id)).get(),
  landingInputHash = (value: typeof derivationLandings.$inferSelect) => hash([value.id, value.derivationId, value.items])

/** Freezes the generation associated with the user's reviewed items. Retrying
 * the same derivation ID cannot relabel a pending older confirmation. */
export function sealLensLandingEvidence(id: string, input: EvidenceDependencyGraph): void {
  const opened = currentRepresentationVault(),
    current = landingRow(opened, id)
  if (!opened.connection.inTransaction || !current) throw new Error('LENS_LANDING_TRANSACTION_REQUIRED')
  const owner = row(opened, current.derivationId)
  if (!owner) throw new Error('LENS_LANDING_OWNER_CHANGED')
  const graph = deriveEvidenceDependencies(id, input),
    saved = LandingSchema.parse({
      version: 'lens-landing-evidence-v1',
      vaultId: opened.vaultId,
      landingId: id,
      itemsHash: landingInputHash(current),
      derivationHash: hash(owner),
      graph,
      graphHash: hash(graph)
    })
  opened.connection.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(landingKey(id), JSON.stringify(saved))
}
export function lensLandingDependencies(id: string, requireCurrentGeneration = true): EvidenceDependencyGraph {
  const opened = currentRepresentationVault(),
    current = landingRow(opened, id),
    raw = opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(landingKey(id)) as { value: string } | undefined
  if (!current) throw new Error('LENS_LANDING_OWNER_CHANGED')
  if (!raw) return mergeEvidenceDependencies(newId(), [null])
  const saved = LandingSchema.parse(JSON.parse(raw.value)),
    owner = row(opened, current.derivationId)
  if (
    !owner ||
    saved.vaultId !== opened.vaultId ||
    saved.landingId !== id ||
    saved.itemsHash !== landingInputHash(current) ||
    (requireCurrentGeneration && saved.derivationHash !== hash(owner)) ||
    saved.graph.artifactRef !== id ||
    saved.graphHash !== hash(saved.graph)
  )
    throw new Error('LENS_LANDING_INPUT_CHANGED')
  return saved.graph
}
