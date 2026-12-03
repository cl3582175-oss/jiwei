import { app } from 'electron'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { closeDatabase, getSqlite, openDatabase } from '../../src/main/db'
import { describeDigest, estimateDigest, registerDigestJob, startDigest, type DigestInput } from '../../src/main/services/digest'
import { digestView, openDigestReader } from '../../src/main/services/digestRead'
import { cancelJob, startJobs, stopJobsAndWait } from '../../src/main/services/jobs'
import { noteEvidenceDependencyGraphs } from '../../src/main/services/ai/evidenceDependencies'
import type { ContextPlanRecord } from '../../src/main/services/ai/contextPlan'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '../../src/shared/ragCore'

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
function isolated(directory: string): void {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('DIGEST_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('DIGEST_ISOLATED_DATABASE_REQUIRED')
}
type Owner = {
  input: DigestInput
  noteId: string
  readerPinsBefore: number
  selectedTextHashes: string[]
  manifestId: string | null
  actualBindings: ReturnType<typeof openDigestReader>['bindings']
}
const owners = new Map<string, Owner>()
let schedulerStarted = false
const readerPins = () => (getSqlite().prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get() as { n: number }).n
export type NativeDigestReport = {
  kind: 'controlled-native-digest-engineering'
  jobId: string
  noteId: string
  status: string
  error: string | null
  task: DigestInput['task']
  selectedTextHashes: string[]
  manifestId: string | null
  actualBindings: ReturnType<typeof openDigestReader>['bindings']
  records: { kind: 'map' | 'reduce'; valueHash: string; dependencies: EvidenceDependencyGraph; plans: ContextPlanRecord[] }[]
  deliveredGraphs: EvidenceDependencyGraph[]
  proposalCount: number
  readerPinsBefore: number
  readerPinsAfter: number
  unavailableCaches: number
  qualityEvaluation: false
  humanAcceptance: false
}

/** Uses the real imported source, owned reader and scheduler. No grants, source
 * revisions, model implementations or budget receipts are fabricated here. */
export async function nativeDigestPreview(directory: string, input: DigestInput) {
  isolated(directory)
  await openDatabase()
  isolated(directory)
  const reader = openDigestReader(input)
  try {
    const view = digestView(input, reader)
    const estimate = estimateDigest(input, reader),
      description = describeDigest(input, true, reader)
    return {
      estimate,
      description,
      actualBindings: reader.bindings,
      sourceTitle: view.title,
      selectedUnitIds: view.units.filter((unit) => unit.text?.trim()).map((unit) => unit.identity.id)
    }
  } finally {
    reader.release()
  }
}
export async function startNativeDigestEvidence(directory: string, input: DigestInput): Promise<string> {
  isolated(directory)
  await openDatabase()
  isolated(directory)
  const before = readerPins(),
    reader = openDigestReader(input)
  try {
    const view = digestView(input, reader)
    const selectedTextHashes = view.units.filter((unit) => unit.text?.trim()).map((unit) => sha(unit.text!))
    if (!selectedTextHashes.length) throw new Error('DIGEST_ACTUAL_SOURCE_TEXT_REQUIRED')
    registerDigestJob()
    const result = startDigest(input, reader)
    owners.set(result.jobId, {
      input,
      noteId: result.noteId,
      readerPinsBefore: before,
      selectedTextHashes,
      manifestId: view.binding.kind === 'durable_manifest' ? view.binding.manifestId : null,
      actualBindings: reader.bindings
    })
    if (!schedulerStarted) {
      startJobs()
      schedulerStarted = true
    }
    return result.jobId
  } finally {
    reader.release()
  }
}
export function nativeDigestStatus(directory: string, jobId: string): { status: string; error: string | null } {
  isolated(directory)
  if (!owners.has(jobId)) throw new Error('DIGEST_EVIDENCE_JOB_OWNER_REQUIRED')
  const row = getSqlite().prepare("SELECT status,error FROM jobs WHERE id=? AND kind='source.digest'").get(jobId) as
    { status: string; error: string | null } | undefined
  if (!row) throw new Error('DIGEST_EVIDENCE_JOB_MISSING')
  return row
}
export function cancelNativeDigestEvidence(directory: string, jobId: string): void {
  isolated(directory)
  if (!owners.has(jobId)) throw new Error('DIGEST_EVIDENCE_JOB_OWNER_REQUIRED')
  cancelJob(jobId)
}
export async function finishNativeDigestEvidence(directory: string, jobId: string): Promise<NativeDigestReport> {
  isolated(directory)
  const owner = owners.get(jobId)
  if (!owner) throw new Error('DIGEST_EVIDENCE_JOB_OWNER_REQUIRED')
  const state = nativeDigestStatus(directory, jobId)
  if (!['done', 'failed', 'canceled'].includes(state.status)) throw new Error('DIGEST_EVIDENCE_JOB_NOT_TERMINAL')
  if (state.status !== 'done') {
    await stopJobsAndWait(['source.digest'])
    schedulerStarted = false
    isolated(directory)
  }
  const steps = getSqlite().prepare('SELECT output FROM job_steps WHERE job_id=?').all(jobId) as { output: string }[]
  const records = new Map<string, NativeDigestReport['records'][number]>()
  const deliveredGraphs = noteEvidenceDependencyGraphs(getSqlite(), owner.noteId)
  let unavailableCaches = 0
  type CacheRow = { bytes: Buffer; scope_key: string; content_hash: string }
  const recordCache = (row: CacheRow, expectedHash?: string) => {
    const scope = JSON.parse(row.scope_key)
    const valueHash = sha(row.bytes)
    if (
      scope[0] !== 'source' ||
      scope[1] !== owner.input.sourceId ||
      valueHash !== row.content_hash ||
      (expectedHash !== undefined && valueHash !== expectedHash)
    )
      throw new Error('DIGEST_EVIDENCE_CACHE_OWNER_OR_HASH_MISMATCH')
    const value = JSON.parse(row.bytes.toString()) as {
      points?: unknown
      ops?: unknown
      evidenceDependencies: unknown
      plans: ContextPlanRecord[]
    }
    if ((!value.points && !value.ops) || !Array.isArray(value.plans)) throw new Error('DIGEST_EVIDENCE_CACHE_SHAPE_INVALID')
    const dependencies = EvidenceDependencyGraphSchema.parse(value.evidenceDependencies)
    if (dependencies.completeness !== 'complete') throw new Error('DIGEST_EVIDENCE_CACHE_DEPENDENCIES_INCOMPLETE')
    const record = { kind: value.points ? ('map' as const) : ('reduce' as const), valueHash, dependencies, plans: value.plans }
    const previous = records.get(dependencies.artifactRef)
    if (previous && previous.valueHash !== valueHash) throw new Error('DIGEST_EVIDENCE_ARTIFACT_CACHE_AMBIGUOUS')
    records.set(dependencies.artifactRef, record)
    return record
  }
  for (const step of steps) {
    const reference = JSON.parse(step.output) as { payloadId?: string; hash?: string }
    if (!reference.payloadId) continue
    const row = getSqlite().prepare('SELECT bytes,scope_key,content_hash FROM derived_payloads WHERE id=?').get(reference.payloadId) as
      CacheRow | undefined
    if (!row) {
      unavailableCaches++
      continue
    }
    recordCache(row, reference.hash)
  }
  if (state.status === 'done') {
    // Successful jobs intentionally discard resume step refs. Follow only this
    // job's actual delivered artifact closure, never a latest source/kind cache.
    const result = getSqlite().prepare("SELECT result FROM jobs WHERE id=? AND kind='source.digest' AND status='done'").get(jobId) as
      { result: string } | undefined
    if (!result || JSON.parse(result.result).noteId !== owner.noteId) throw new Error('DIGEST_EVIDENCE_DELIVERY_OWNER_MISMATCH')
    const visiting = new Set<string>(),
      visited = new Set<string>()
    const visit = (artifactRef: string) => {
      if (visiting.has(artifactRef)) throw new Error('DIGEST_EVIDENCE_ARTIFACT_CYCLE')
      if (visited.has(artifactRef)) return
      visiting.add(artifactRef)
      const rows = getSqlite()
        .prepare(
          `SELECT bytes,scope_key,content_hash FROM derived_payloads
        WHERE json_extract(scope_key,'$[0]')='source' AND json_extract(scope_key,'$[1]')=?
        AND (CASE WHEN json_valid(CAST(bytes AS TEXT))
          THEN json_extract(CAST(bytes AS TEXT),'$.evidenceDependencies.artifactRef') END)=?`
        )
        .all(owner.input.sourceId, artifactRef) as CacheRow[]
      if (rows.length > 1) throw new Error('DIGEST_EVIDENCE_ARTIFACT_CACHE_AMBIGUOUS')
      if (!rows.length) unavailableCaches++
      else {
        const record = recordCache(rows[0])
        if (record.dependencies.artifactRef !== artifactRef) throw new Error('DIGEST_EVIDENCE_ARTIFACT_OWNER_MISMATCH')
        for (const dependency of record.dependencies.dependencies)
          if (dependency.parent.type === 'artifact') visit(dependency.parent.artifactRef)
      }
      visiting.delete(artifactRef)
      visited.add(artifactRef)
    }
    for (const graph of deliveredGraphs)
      for (const dependency of graph.dependencies) if (dependency.parent.type === 'artifact') visit(dependency.parent.artifactRef)
  }
  return {
    kind: 'controlled-native-digest-engineering',
    jobId,
    noteId: owner.noteId,
    status: state.status,
    error: state.error,
    task: owner.input.task,
    selectedTextHashes: owner.selectedTextHashes,
    manifestId: owner.manifestId,
    actualBindings: owner.actualBindings,
    records: [...records.values()],
    deliveredGraphs,
    proposalCount: (getSqlite().prepare('SELECT count(*) n FROM proposals WHERE note_id=?').get(owner.noteId) as { n: number }).n,
    readerPinsBefore: owner.readerPinsBefore,
    readerPinsAfter: readerPins(),
    unavailableCaches,
    qualityEvaluation: false,
    humanAcceptance: false
  }
}
export async function closeNativeDigestEvidence(directory: string): Promise<void> {
  isolated(directory)
  for (const jobId of owners.keys()) cancelJob(jobId)
  await stopJobsAndWait()
  schedulerStarted = false
  owners.clear()
  closeDatabase()
}
