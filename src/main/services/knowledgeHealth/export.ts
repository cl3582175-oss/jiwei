import { app, dialog } from 'electron'
import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { openSync, writeFileSync, fsyncSync, closeSync, renameSync, rmSync, realpathSync, existsSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, extname } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import type { ExportResult, HealthResult, PreviewBinding } from '@shared/knowledgeHealth'
import { getSqlite } from '../../db'
import { readBootConfig } from '../../lib/config'
import { protectedBackupDestinations } from '../fullBackup'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash } from '../../db/derivedPayloads'
import { createKnowledgeAccess, confirmNativeExport } from './access'
import { captureOriginal } from './sourceInput'
import { assertTraceExportable, openEvidenceLifetime, readEvaluationLifetime, observeKnowledgeLifetime } from './lifecycle'
import { logHealthFailure } from './diagnosticLog'

type Input = ReturnType<typeof healthInputs.export.parse>
type Evidence = {
  id: string
  revision_id: string | null
  native_binding?: string | null
  content_hash: string
  spans: string
  availability: string
  body_payload_id: string | null
  vault_id: string
}
type Ticket = {
  connection: Database.Database
  input: Input
  binding: PreviewBinding
  fingerprint: string
  assertOriginal: () => void
  used: boolean
}
const tickets = new Map<string, Ticket>()
const attempts = new Map<string, { request: string; promise: Promise<ExportResult>; expiresAt: number }>()
const hash = (value: unknown): string => payloadHash(JSON.stringify(value))
const bindingKey = (input: Input): string => JSON.stringify([input.vaultId, input.targetRef, input.mode])

function inspect(connection: Database.Database, input: Input) {
  const access = createKnowledgeAccess(connection, input.vaultId)
  const stamp = access.policyStamp()
  const configurationHash = hash(connection.prepare("SELECT key,value FROM settings WHERE key IN ('ai','retrieval') ORDER BY key").all())
  const active = connection.prepare('SELECT manifest_id FROM active_index ORDER BY rowid LIMIT 1').get() as
    { manifest_id: string } | undefined
  let evidence: Evidence[] = []
  let summary: object
  let evidenceStamp: Evidence[] = []
  if (input.targetRef.type === 'source') {
    const root = input.targetRef.ref
    if (root.vaultId !== input.vaultId) throw new Error('WRONG_VAULT')
    const visible = access.visibleMetadata(root)
    if (!visible || visible.private) throw new Error('RESTRICTED')
    evidence = connection
      .prepare(
        'SELECT id,revision_id,native_binding,content_hash,spans,availability,body_payload_id,vault_id FROM evidence_snapshots WHERE root_type=? AND root_id=? ORDER BY id'
      )
      .all(root.entityType, root.entityId) as Evidence[]
    evidenceStamp = evidence
    evidence = visible.aiExcluded
      ? []
      : evidence.filter((row) => {
          if (row.vault_id !== input.vaultId || row.availability !== 'available' || !row.body_payload_id) return false
          try {
            const spans: unknown = JSON.parse(row.spans)
            return (
              Array.isArray(spans) &&
              spans.every(
                (span) =>
                  span?.rootRef?.vaultId === input.vaultId &&
                  span.rootRef.entityType === root.entityType &&
                  span.rootRef.entityId === root.entityId &&
                  span.revisionId === row.revision_id
              )
            )
          } catch {
            return false
          }
        })
    summary = {
      target: 'source',
      status: visible.aiExcluded ? 'restricted' : 'available',
      evidence: 'omitted',
      dependencies: 'source_scoped_only'
    }
  } else if (input.targetRef.type === 'run') {
    let reason = 'TRACE_UNAVAILABLE'
    let available = false
    try {
      assertTraceExportable(connection, input.vaultId, input.targetRef.runId)
      available = true
    } catch (error) {
      reason = (error as Error).message
    }
    summary = { target: 'run', status: available ? 'available' : 'unavailable', ...(available ? {} : { reason }), evidence: 'omitted' }
    if (input.mode !== 'safe_summary') throw new Error('NO_PAYLOAD')
  } else {
    const lifetime = readEvaluationLifetime(connection, input.vaultId, input.targetRef.evalRunId)
    // Frozen N and run identifiers are not public diagnostic counts.
    summary = { target: 'evaluation', status: 'unavailable', reason: lifetime?.reason ?? 'EVALUATION_UNAVAILABLE', evidence: 'omitted' }
    if (input.mode !== 'safe_summary') throw new Error('NO_PAYLOAD')
  }
  return {
    evidence,
    summary,
    configurationHash,
    permissionHash: hash(stamp.epoch),
    baseManifestId: active?.manifest_id ?? '',
    fingerprint: hash([stamp.epoch, configurationHash, active ?? null, evidenceStamp, summary])
  }
}
function assertCurrent(ticket: Ticket): ReturnType<typeof inspect> {
  if (getSqlite() !== ticket.connection || ticket.binding.expiresAt <= Date.now()) throw new Error('STALE_PREVIEW')
  ticket.assertOriginal()
  const current = inspect(ticket.connection, ticket.input)
  if (current.fingerprint !== ticket.fingerprint) throw new Error('STALE_PREVIEW')
  return current
}
/** Resolve both directory aliases and existing-file aliases at each publication check. */
function assertDestination(connection: Database.Database, path: string): void {
  const canonical = (value: string): string => (existsSync(value) ? realpathSync(value) : resolve(value))
  const candidate = join(realpathSync(dirname(path)), basename(path))
  const targets = [...new Set([candidate, canonical(candidate)])]
  const userData = realpathSync(app.getPath('userData'))
  const backups = protectedBackupDestinations(connection)
  const roots = [
    dirname(assertKnowledgeConnection(connection)),
    join(userData, 'profile'),
    ...(readBootConfig().vaults ?? []).map((vault) => vault.path),
    ...backups.directories
  ]
  for (const root of roots) {
    for (const target of targets) {
      const child = relative(canonical(root), target)
      if (!child || (!child.startsWith('..') && !child.startsWith('/'))) throw new Error('RESTRICTED')
    }
  }
  if (targets.some((target) => extname(target).toLowerCase() === '.jiwei')) throw new Error('RESTRICTED')
  const files = [join(userData, 'jiwei-config.json'), ...backups.files]
  const candidateStat = existsSync(candidate) ? statSync(candidate) : null
  // Never replace multiply-linked aliases of application/backup data. Ordinary
  // diagnostic files (one link) remain intentionally overwritable.
  if (candidateStat?.isFile() && candidateStat.nlink > 1) throw new Error('RESTRICTED')
  for (const file of files) {
    if (targets.includes(canonical(file))) throw new Error('RESTRICTED')
    const original = existsSync(file) ? statSync(file) : null
    if (original && candidateStat && original.dev === candidateStat.dev && original.ino === candidateStat.ino) throw new Error('RESTRICTED')
  }
}

async function confirm(ticket: Ticket): Promise<ExportResult> {
  const { input, connection } = ticket
  const current = assertCurrent(ticket)
  const leases: ReturnType<typeof openEvidenceLifetime>[] = []
  let temporary: string | null = null
  let bytes: Buffer | null = null
  let stop = () => {}
  try {
    let evidence: { id: string; contentHash: string; encoding: 'base64'; bodyBase64: string }[] | undefined
    if (input.mode === 'full_authorized_evidence') {
      if (input.targetRef.type !== 'source' || !current.evidence.length) throw new Error('NO_PAYLOAD')
      const root = input.targetRef.ref
      const grant = await confirmNativeExport(connection, input.vaultId, root, current.evidence.length)
      if (!grant) return { state: 'canceled' }
      assertCurrent(ticket)
      evidence = current.evidence.map((row) => {
        // No producer-defined cross-source dependency/retention contract yet. A
        // compound snapshot must not borrow this source's native export consent.
        const spans = JSON.parse(row.spans) as {
          rootRef?: { vaultId?: string; entityType: string; entityId: string }
          revisionId?: string
        }[]
        if (
          row.vault_id !== input.vaultId ||
          spans.some(
            (span) =>
              !span.rootRef ||
              span.rootRef.vaultId !== input.vaultId ||
              span.rootRef.entityType !== root.entityType ||
              span.rootRef.entityId !== root.entityId ||
              span.revisionId !== row.revision_id
          )
        )
          throw new Error('RESTRICTED')
        const lease = openEvidenceLifetime(
          connection,
          input.vaultId,
          row.id,
          { purpose: 'export', sink: { type: 'export', target: 'local_file' } },
          grant
        )
        leases.push(lease)
        return { id: row.id, contentHash: row.content_hash, encoding: 'base64' as const, bodyBase64: lease.read().toString('base64') }
      })
    }
    bytes = Buffer.from(
      JSON.stringify({ format: 1, mode: input.mode, summary: current.summary, ...(evidence ? { evidence } : {}) }, null, 2)
    )
    evidence = undefined
    stop = observeKnowledgeLifetime(
      connection,
      () => {
        assertCurrent(ticket)
        leases.forEach((lease) => lease.assertCurrent())
      },
      () => {
        bytes?.fill(0)
      }
    )
    const selected = await dialog.showSaveDialog({
      title: '导出知识诊断 / Export knowledge diagnostics',
      defaultPath: 'jiwei-health.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (selected.canceled || !selected.filePath) return { state: 'canceled' }
    assertCurrent(ticket)
    leases.forEach((lease) => lease.assertCurrent())
    assertDestination(connection, selected.filePath)
    temporary = join(dirname(selected.filePath), `.jiwei-health-${randomUUID()}.tmp`)
    const fd = openSync(temporary, 'wx', 0o600)
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    // No event-loop gap between the final live check and atomic publication.
    assertCurrent(ticket)
    leases.forEach((lease) => lease.assertCurrent())
    const auditId = uuidv7()
    connection.transaction(() => {
      connection
        .prepare(
          'INSERT INTO safe_audit_payloads(id,schema_version,action,result,count,duration_ms,safe_ref,created_at) VALUES(?,?,?,?,?,?,?,?)'
        )
        .run(auditId, '1', 'health.export.confirmed', 'complete', 0, 0, '[]', Date.now())
    })()
    // Audit records native confirmation, not a transactional promise about a file.
    // Commit SQLite before rename so a commit failure cannot publish a file.
    assertCurrent(ticket)
    leases.forEach((lease) => lease.assertCurrent())
    assertDestination(connection, selected.filePath)
    renameSync(temporary!, selected.filePath!)
    temporary = null
    return { state: 'exported', mode: input.mode, fileName: basename(selected.filePath), auditId }
  } finally {
    stop()
    bytes?.fill(0)
    leases.forEach((lease) => lease.release())
    if (temporary) rmSync(temporary, { force: true })
  }
}

/** Actual typed IPC owner; native dialogs are the only path/consent authority. */
export async function exportHealth(raw: HealthInput<'export'>): Promise<HealthResult<ExportResult>> {
  try {
    const input = healthInputs.export.parse(raw)
    const now = Date.now()
    for (const [key, value] of tickets) if (value.binding.expiresAt <= now) tickets.delete(key)
    for (const [key, value] of attempts) if (value.expiresAt <= now) attempts.delete(key)
    if (input.phase.type === 'preview') {
      const connection = getSqlite()
      const current = inspect(connection, input)
      const original =
        input.targetRef.type === 'source' ? await captureOriginal({ connection, vaultId: input.vaultId }, input.targetRef.ref) : null
      if (connection !== getSqlite() || inspect(connection, input).fingerprint !== current.fingerprint) throw new Error('STALE_PREVIEW')
      const binding: PreviewBinding = {
        previewToken: randomUUID(),
        vaultId: input.vaultId,
        expiresAt: now + 5 * 60_000,
        scopeHash: hash([input.targetRef, input.mode, original?.proof ?? null]),
        baseManifestId: current.baseManifestId,
        permissionHash: current.permissionHash,
        configurationHash: current.configurationHash
      }
      if (tickets.size >= 100) throw new Error('RESTRICTED')
      tickets.set(binding.previewToken, {
        connection,
        input,
        binding,
        fingerprint: current.fingerprint,
        assertOriginal: original?.assertCurrent ?? (() => {}),
        used: false
      })
      return {
        ok: true,
        data: {
          state: 'preview',
          preview: binding,
          mode: input.mode,
          evidenceCount: input.mode === 'safe_summary' ? 0 : current.evidence.length,
          excludedCount: { state: 'restricted', value: null, reasonCode: 'RESTRICTED_NOT_COUNTED' }
        }
      }
    }
    const ticket = tickets.get(input.phase.previewToken)
    if (!ticket || bindingKey(ticket.input) !== bindingKey(input)) throw new Error('STALE_PREVIEW')
    assertCurrent(ticket)
    const request = JSON.stringify([bindingKey(input), input.phase.previewToken])
    const previous = attempts.get(input.phase.idempotencyKey)
    if (previous) {
      if (previous.request !== request) throw new Error('STALE_PREVIEW')
      return { ok: true, data: await previous.promise }
    }
    if (ticket.used) throw new Error('STALE_PREVIEW')
    ticket.used = true
    const promise = confirm(ticket)
    attempts.set(input.phase.idempotencyKey, { request, promise, expiresAt: ticket.binding.expiresAt })
    return { ok: true, data: await promise }
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    const code =
      message === 'WRONG_VAULT'
        ? 'WRONG_VAULT'
        : message === 'NO_PAYLOAD'
          ? 'NO_PAYLOAD'
          : message === 'STALE_PREVIEW' || message === 'STALE_INPUT'
            ? 'STALE_PREVIEW'
            : 'RESTRICTED'
    logHealthFailure('export', code, error)
    return { ok: false, error: { code, message: code, retryable: code === 'STALE_PREVIEW' } }
  }
}
