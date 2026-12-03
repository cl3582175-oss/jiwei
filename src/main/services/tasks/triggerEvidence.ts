import { z } from 'zod'
import { eq, sql } from 'drizzle-orm'
import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { getDb, getSqlite } from '../../db'
import { aiTasks, jobs } from '../../db/schema'
import { payloadHash } from '../../db/derivedPayloads'
import { newId } from '../../lib/ids'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from '../ai/requestReader'
import {
  captureWebMetadataDependencies,
  deriveEvidenceDependencies,
  historyEvidenceDependenciesReadable,
  mergeEvidenceDependencies
} from '../ai/evidenceDependencies'
import { assertRegisteredKnowledgeConnection } from '../knowledgeHealth/vault'
import { createPlanInputScope } from '../plan/inputs'
import { eventForMetadata } from '../plan/calendar'
import { captureMistakeEvidence } from '../mistakesPrivacy'
import { captureMailAccountOwner } from '../mail/accounts'
import { getSettings } from '../settings'
import { taskConfigurationHash } from './evidence'

const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  id = z.string().min(1).max(1024),
  ids = z.array(id).max(10000),
  plain = z.union([
    z.strictObject({ type: z.literal('manual') }),
    z.strictObject({ type: z.enum(['schedule', 'interval']), dueAt: z.number().finite() })
  ]),
  ProofSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('plain'), value: plain }),
    z.strictObject({ type: z.enum(['calendar', 'deadline', 'mistakes']), ids }),
    z.strictObject({ type: z.literal('web'), urls: z.array(z.url().max(4096)).min(1).max(16) }),
    z.strictObject({ type: z.literal('folder'), directoryHash: sha, files: z.array(z.string().min(1).max(1024)).max(10000) }),
    z.strictObject({ type: z.literal('mail'), accountId: id, accountHash: sha }),
    z.strictObject({ type: z.literal('omitted') })
  ]),
  RecordSchema = z.strictObject({
    version: z.literal('task-trigger-evidence-v1'),
    vaultId: id,
    jobId: id,
    taskId: id,
    configurationHash: sha,
    jobPayloadHash: sha,
    value: z.record(z.string(), z.unknown()),
    valueHash: sha,
    proof: ProofSchema,
    snapshotHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha,
    claimedRunId: id.nullable()
  }),
  key = (jobId: string) => 'task-trigger-evidence:' + jobId
type Proof = z.infer<typeof ProofSchema>
type Input = { value: Record<string, unknown>; graph: EvidenceDependencyGraph; proof: Proof; snapshotHash: string; assertCurrent(): void }

/** Actual connection and full request configuration, independent of mutable
 * scheduling/cost timestamps. This is a main-only producer/consumer boundary. */
function owner(taskId: string) {
  const opened = currentRepresentationVault(),
    db = getDb(),
    configurationHash = taskConfigurationHash(taskId)
  return {
    opened,
    db,
    configurationHash,
    assertCurrent(): void {
      if (getDb() !== db || getSqlite() !== opened.connection || !opened.connection.open) throw new Error('TASK_TRIGGER_INPUT_CHANGED')
      assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
      const current = db.select().from(aiTasks).where(eq(aiTasks.id, taskId)).get()
      if (
        !current?.enabled ||
        current.deletedAt !== null ||
        getSettings().tasks.paused ||
        taskConfigurationHash(taskId) !== configurationHash
      )
        throw new Error('TASK_TRIGGER_INPUT_CHANGED')
    }
  }
}

/** New direct observations have an explicit main-owned producer. Merely putting
 * a URL/path/account id next to arbitrary old bytes cannot grant this receipt. */
export function beginTaskTriggerObservation(taskId: string) {
  const captured = owner(taskId)
  captured.assertCurrent()
  return {
    assertCurrent: captured.assertCurrent,
    finish(info: Record<string, unknown>): TaskTriggerObservation {
      captured.assertCurrent()
      const row = captured.db.select().from(aiTasks).where(eq(aiTasks.id, taskId)).get()!,
        trigger = JSON.parse(row.trigger),
        value = structuredClone(info)
      if (value.type !== trigger.type) throw new Error('TASK_TRIGGER_OBSERVATION_MISMATCH')
      let proof: Proof, graph: EvidenceDependencyGraph
      if (value.type === 'web') {
        if (value.url !== trigger.url || typeof value.title !== 'string' || typeof value.text !== 'string')
          throw new Error('TASK_TRIGGER_OBSERVATION_MISMATCH')
        const urls = [...new Set([trigger.url, ...(Array.isArray(value.sourceUrls) ? value.sourceUrls : [])])]
        proof = ProofSchema.parse({ type: 'web', urls })
        graph = mergeEvidenceDependencies(
          newId(),
          urls.map((url) => captureWebMetadataDependencies(captured.opened, newId(), url, { view: 'task_web_observation', value }))
        )
      } else if (value.type === 'folder') {
        if (value.path !== trigger.path || !Array.isArray(value.files)) throw new Error('TASK_TRIGGER_OBSERVATION_MISMATCH')
        proof = ProofSchema.parse({ type: 'folder', directoryHash: hash(realpathSync(trigger.path)), files: value.files })
        // A selected folder's names are a new local observation, not an app
        // original whose transitive authorship can be certified from a path.
        graph = mergeEvidenceDependencies(newId(), [null])
      } else if (value.type === 'mail') {
        if (value.accountId !== trigger.accountId || !Array.isArray(value.mailIds)) throw new Error('TASK_TRIGGER_OBSERVATION_MISMATCH')
        ids.parse(value.mailIds)
        const account = captureMailAccountOwner(trigger.accountId)
        proof = { type: 'mail', accountId: trigger.accountId, accountHash: account.snapshotHash }
        graph = mergeEvidenceDependencies(newId(), [null])
      } else throw new Error('TASK_TRIGGER_OBSERVATION_MISMATCH')
      const fingerprint = hash([proof, value]),
        input = observedInput(taskId, value, proof, graph, fingerprint)
      input.assertCurrent()
      return {
        taskId,
        configurationHash: captured.configurationHash,
        infoHash: hash(info),
        input,
        assertCurrent() {
          captured.assertCurrent()
          input.assertCurrent()
        }
      }
    }
  }
}
export interface TaskTriggerObservation {
  taskId: string
  configurationHash: string
  infoHash: string
  input: Input
  assertCurrent(): void
}

function observedInput(
  taskId: string,
  value: Record<string, unknown>,
  proof: Proof,
  graph: EvidenceDependencyGraph,
  snapshotHash: string
): Input {
  const captured = owner(taskId)
  return {
    value,
    proof,
    graph,
    snapshotHash,
    assertCurrent() {
      captured.assertCurrent()
      if (hash([proof, value]) !== snapshotHash) throw new Error('TASK_TRIGGER_INPUT_CHANGED')
      if (proof.type === 'web') {
        if (!historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', captured.opened.connection))
          throw new Error('TASK_TRIGGER_INPUT_CHANGED')
      } else if (proof.type === 'folder') {
        if (
          typeof value.path !== 'string' ||
          !isAbsolute(value.path) ||
          hash(realpathSync(value.path)) !== proof.directoryHash ||
          !statSync(value.path).isDirectory()
        )
          throw new Error('TASK_TRIGGER_INPUT_CHANGED')
        for (const name of proof.files)
          if (basename(name) !== name || !statSync(join(value.path, name)).isFile()) throw new Error('TASK_TRIGGER_INPUT_CHANGED')
      } else if (proof.type === 'mail') {
        if (captureMailAccountOwner(proof.accountId).snapshotHash !== proof.accountHash) throw new Error('TASK_TRIGGER_INPUT_CHANGED')
      }
    }
  }
}

function nativeInput(proof: Extract<Proof, { type: 'calendar' | 'deadline' | 'mistakes' }>): Input {
  const core = createPlanInputScope(),
    selected: string[] = [],
    selectedEvents: { title: string; startAt: number; kind: string }[] = []
  for (const id of proof.ids) {
    if (proof.type === 'calendar') {
      const event = eventForMetadata(id),
        admitted = event && core.event(event)
      if (!admitted) {
        core.omit()
        continue
      }
      core.watch('trigger-event:' + id, () => eventForMetadata(id))
      selected.push(id)
      selectedEvents.push({ title: admitted.title, startAt: admitted.startAt, kind: admitted.kind })
    } else if (proof.type === 'deadline') {
      if (core.goal(id)) selected.push(id)
    } else if (core.include('trigger-mistake:' + id, captureMistakeEvidence(id))) selected.push(id)
  }
  const value = {
      type: proof.type,
      ...(proof.type === 'calendar'
        ? { eventIds: selected, events: selectedEvents }
        : proof.type === 'deadline'
          ? { goalIds: selected }
          : { mistakeIds: selected }),
      ...(core.omittedInputs ? { omittedInputs: true } : {})
    },
    captured = core.finish(value)
  return { ...captured, value, proof }
}

/** Main reconstructs native metadata from ids. Only an actual network/filesystem
 * producer may authenticate new external observations; legacy opaque text is
 * omitted while preserving local history and the selected output workflow. */
export function captureTaskTriggerInput(taskId: string, info: Record<string, unknown>, observation?: TaskTriggerObservation): Input {
  const captured = owner(taskId),
    plainResult = plain.safeParse(info),
    row = captured.db.select().from(aiTasks).where(eq(aiTasks.id, taskId)).get()!,
    trigger = JSON.parse(row.trigger)
  captured.assertCurrent()
  if (observation) {
    observation.assertCurrent()
    if (
      observation.taskId !== taskId ||
      observation.configurationHash !== captured.configurationHash ||
      observation.infoHash !== hash(info)
    )
      throw new Error('TASK_TRIGGER_OBSERVATION_MISMATCH')
    return observation.input
  }
  if (plainResult.success && (plainResult.data.type === 'manual' || plainResult.data.type === trigger.type)) {
    const value = plainResult.data,
      proof: Proof = { type: 'plain', value }
    return { value, proof, graph: mergeEvidenceDependencies(newId(), []), snapshotHash: hash(value), assertCurrent: captured.assertCurrent }
  }
  if (info.type === trigger.type && ['calendar', 'deadline', 'mistakes'].includes(trigger.type)) {
    const values = ids.parse(info.type === 'calendar' ? info.eventIds : info.type === 'deadline' ? info.goalIds : info.mistakeIds)
    if (new Set(values).size !== values.length) throw new Error('TASK_TRIGGER_OBSERVATION_MISMATCH')
    const input = nativeInput({ type: trigger.type, ids: values })
    return {
      ...input,
      assertCurrent() {
        captured.assertCurrent()
        input.assertCurrent()
      }
    }
  }
  const value = { type: trigger.type, omittedInputs: true },
    proof: Proof = { type: 'omitted' }
  return {
    value,
    proof,
    graph: mergeEvidenceDependencies(newId(), [null]),
    snapshotHash: hash(value),
    assertCurrent: captured.assertCurrent
  }
}

export function sealTaskTriggerEvidence(jobId: string, taskId: string, input: Input): void {
  const captured = owner(taskId),
    job = captured.db.select().from(jobs).where(eq(jobs.id, jobId)).get()
  if (!captured.opened.connection.inTransaction || !job || job.kind !== 'ai.task') throw new Error('TASK_TRIGGER_TRANSACTION_REQUIRED')
  input.assertCurrent()
  const graph = deriveEvidenceDependencies(jobId, input.graph),
    record = RecordSchema.parse({
      version: 'task-trigger-evidence-v1',
      vaultId: captured.opened.vaultId,
      jobId,
      taskId,
      configurationHash: captured.configurationHash,
      jobPayloadHash: payloadHash(job.payload),
      value: input.value,
      valueHash: hash(input.value),
      proof: input.proof,
      snapshotHash: input.snapshotHash,
      graph,
      graphHash: hash(graph),
      claimedRunId: null
    })
  captured.opened.connection.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key(jobId), JSON.stringify(record))
}

/** One queued producer owner may be claimed by one actual task run. A missing
 * receipt never re-certifies old bytes from a currently allowed matching id. */
export function openTaskTriggerInput(taskId: string, info: Record<string, unknown>, runId: string, jobId?: string): Input {
  if (!jobId) {
    // Direct main callers can still run a plain manual request. Other old raw
    // fields have no producer receipt and must not reach the first SDK call.
    if (plain.safeParse(info).success) return captureTaskTriggerInput(taskId, info)
    return captureTaskTriggerInput(taskId, { type: 'unbound' })
  }
  const captured = owner(taskId),
    connection = captured.opened.connection
  const record = connection.transaction(() => {
      captured.assertCurrent()
      const raw = connection.prepare('SELECT value FROM meta WHERE key=?').get(key(jobId)) as { value: string } | undefined,
        saved = RecordSchema.parse(JSON.parse(raw?.value ?? '{}')),
        job = captured.db.select().from(jobs).where(eq(jobs.id, jobId)).get()
      if (
        !job ||
        job.kind !== 'ai.task' ||
        !['queued', 'running'].includes(job.status) ||
        saved.jobId !== jobId ||
        saved.taskId !== taskId ||
        saved.vaultId !== captured.opened.vaultId ||
        saved.configurationHash !== captured.configurationHash ||
        saved.jobPayloadHash !== payloadHash(job.payload) ||
        saved.valueHash !== hash(saved.value) ||
        saved.graphHash !== hash(saved.graph) ||
        saved.claimedRunId !== null
      )
        throw new Error('TASK_TRIGGER_INPUT_UNAVAILABLE')
      const payload = JSON.parse(job.payload)
      if (payload.taskId !== taskId || hash(payload.triggerInfo) !== hash(info)) throw new Error('TASK_TRIGGER_INPUT_UNAVAILABLE')
      saved.claimedRunId = runId
      connection.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(saved), key(jobId))
      return saved
    })(),
    recordHash = hash(record)
  let current: Input
  if (record.proof.type === 'calendar' || record.proof.type === 'deadline' || record.proof.type === 'mistakes')
    current = nativeInput(record.proof)
  else if (record.proof.type === 'plain' || record.proof.type === 'omitted')
    current = {
      value: record.value,
      proof: record.proof,
      graph: record.graph,
      snapshotHash: record.snapshotHash,
      assertCurrent: captured.assertCurrent
    }
  else current = observedInput(taskId, record.value, record.proof, record.graph, record.snapshotHash)
  if (hash(current.value) !== record.valueHash || current.snapshotHash !== record.snapshotHash)
    throw new Error('TASK_TRIGGER_INPUT_CHANGED')
  return {
    ...current,
    graph: record.graph,
    assertCurrent() {
      captured.assertCurrent()
      current.assertCurrent()
      const raw = connection.prepare('SELECT value FROM meta WHERE key=?').get(key(jobId)) as { value: string } | undefined,
        job = captured.db.select().from(jobs).where(eq(jobs.id, jobId)).get()
      if (
        !raw ||
        hash(JSON.parse(raw.value)) !== recordHash ||
        !job ||
        !['queued', 'running'].includes(job.status) ||
        payloadHash(job.payload) !== record.jobPayloadHash
      )
        throw new Error('TASK_TRIGGER_INPUT_CHANGED')
    }
  }
}

/** Keep queued/running inputs and retained run lineage. Cancellation/retention
 * can discard reconstructible unused observations without growing meta forever. */
export function pruneTaskTriggerEvidence(taskId: string): void {
  getDb().run(sql`DELETE FROM meta WHERE key LIKE 'task-trigger-evidence:%'
    AND json_extract(value,'$.taskId')=${taskId}
    AND json_extract(value,'$.jobId') NOT IN (SELECT id FROM jobs WHERE kind='ai.task' AND status IN ('queued','running'))
    AND coalesce(json_extract(value,'$.claimedRunId'),'') NOT IN (SELECT id FROM ai_task_runs WHERE task_id=${taskId})`)
}
