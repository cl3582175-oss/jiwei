import { app, nativeImage } from 'electron'
import { constants, createReadStream, readFileSync } from 'node:fs'
import { cp, copyFile, mkdir, chmod } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, join, resolve } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { openDatabase, closeDatabase } from '../../src/main/db'
import { configureInstalledNativeProjection, type NativeParseFamily } from '../../src/main/services/parsers/nativeJobs'
import { stopAndWait } from '../../src/main/services/ai/localEmbedding'
import { stopJobsAndWait } from '../../src/main/services/jobs'
import { putDerivedPayload, payloadHash, registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { jsonToYState } from '../../src/main/lib/yjson'
import type Database from 'better-sqlite3'
import { captureOriginal, captureOriginalAssetBytes } from '../../src/main/services/knowledgeHealth/sourceInput'
import * as documentJobs from '../../src/main/services/parsers/documentJobs'
import * as codeJobs from '../../src/main/services/parsers/codeJobs'
import * as tableJobs from '../../src/main/services/parsers/tableJobs'
import { installDocumentEvidenceComponents } from './knowledgeHealthDocumentEvidence'

export {
  observeNativeEvidence,
  stopNativeEvidence,
  inspectNativeEvidence,
  prepareInstalledSpeechEvidence
} from './knowledgeHealthNativeEvidence'

type ProjectionFamily = NativeParseFamily | 'document' | 'code' | 'table'
const projectionKinds = {
  table: 'table-project',
  document: 'document-project',
  code: 'code-project',
  note: 'native-note-project',
  recognition: 'recognition-project',
  media: 'media-project',
  subtitles: 'subtitles-project'
} as const
const projectionSelectors = {
  table: 'table-projection-v1',
  document: 'document-projection-v1',
  code: 'code-projection-v1',
  note: 'native-projection-v1',
  recognition: 'recognition-projection-v1',
  media: 'media-projection-v1',
  subtitles: 'subtitles-projection-v1'
} as const

const modelName = 'embeddinggemma-2-Q8_0.gguf'
const modelHash = '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135'
const runtimeHash = '1bf5602a2be50097c44282a6ecc63234d94ee8f96d39fd45fed6eff4e74b6b41'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
async function fileHash(path: string) {
  const digest = createHash('sha256')
  for await (const bytes of createReadStream(path)) digest.update(bytes)
  return digest.digest('hex')
}
export function projectionLocation() {
  const config = JSON.parse(readFileSync(join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
    vault = config.vaults.find((entry: { path: string }) => entry.path === config.dataDir)
  return { dbPath: join(config.dataDir, 'jiwei.db'), vaultId: vault.id as string }
}
export function suppressIncidentalIndexing(dbPath: string) {
  const db = openKnowledgeConnection(dbPath)
  try {
    db.prepare("INSERT INTO settings(key,value) VALUES('ai',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
      JSON.stringify({ localCompute: 'cpu', embedding: { mode: 'cloud', providerId: null, model: null } })
    )
  } finally {
    db.close()
  }
}
export function projectionDerivationReady(dbPath: string, noteId: string, blockId = 'projection-row', probe = 'LAST_ORIGINAL_FACT') {
  const db = openKnowledgeConnection(dbPath)
  try {
    return !!db
      .prepare('SELECT 1 FROM blocks WHERE note_id=? AND id=? AND instr(text,?)>0 AND deleted_at IS NULL')
      .get(noteId, blockId, probe)
  } finally {
    db.close()
  }
}

/** Only the named already available public GGUF and pinned M0 runtime are read.
 * Copies go to this generated E2E's appData; shared models/PIDs are untouched. */
export async function prepareProjectionEvidence(
  directory: string,
  dbPath: string,
  vaultId: string,
  noteId: string,
  engineeringCalibration = false,
  family: ProjectionFamily = 'note',
  componentSource?: string,
  documentCalibrationSourceId?: string
) {
  if (engineeringCalibration && family !== 'note') throw new Error('ENGINEERING_CALIBRATION_NOTE_ONLY')
  if (documentCalibrationSourceId && family !== 'document') throw new Error('ENGINEERING_CALIBRATION_DOCUMENT_ONLY')
  const appData = resolve(app.getPath('appData'))
  if (!appData.startsWith(resolve(directory) + '/')) throw new Error('MODEL_CACHE_NOT_ISOLATED')
  const sourceRuntime = process.env.JIWEI_TEST_PROJECTION_RUNTIME,
    sourceModel = process.env.JIWEI_TEST_PROJECTION_MODEL,
    dest = join(appData, 'jiwei-models')
  if (!sourceRuntime || !sourceModel) throw new Error('EXPLICIT_PROJECTION_RESOURCES_REQUIRED')
  if ((await fileHash(join(sourceRuntime, 'llama-server'))) !== runtimeHash || (await fileHash(sourceModel)) !== modelHash)
    throw new Error('NAMED_MODEL_RESOURCE_HASH_MISMATCH')
  await mkdir(dest, { recursive: true })
  await cp(sourceRuntime, join(dest, 'llama-b11491'), {
    recursive: true,
    dereference: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (file) => !/^\.lease-|\.pid$/.test(basename(file))
  })
  await copyFile(sourceModel, join(dest, modelName), constants.COPYFILE_FICLONE)
  await chmod(join(dest, modelName), 0o600)
  if ((await fileHash(join(dest, modelName))) !== modelHash || (await fileHash(join(dest, 'llama-b11491/llama-server'))) !== runtimeHash)
    throw new Error('OWNED_MODEL_RESOURCE_HASH_MISMATCH')
  const db = openKnowledgeConnection(dbPath)
  try {
    db.prepare("UPDATE settings SET value=? WHERE key='ai'").run(
      JSON.stringify({ localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } })
    )
    // This separately bundled test helper has its own module instance. Open
    // the same actual isolated vault so the existing model/settings owner can
    // read its real configuration; do not replace getSettings with a stub.
    await openDatabase()
    if (family === 'document' || family === 'code') {
      if (!componentSource) throw new Error('DOCUMENT_COMPONENT_SOURCE_REQUIRED')
      await installDocumentEvidenceComponents(componentSource)
    }
    const calibration = documentCalibrationSourceId
        ? await seedEngineeringDocumentCalibration(db, vaultId, documentCalibrationSourceId)
        : engineeringCalibration
          ? seedEngineeringProseCalibration(db, vaultId)
          : null,
      configured =
        family === 'document'
          ? await documentJobs.configureInstalledDocumentProjection(
              { connection: db, vaultId },
              documentCalibrationSourceId && calibration
                ? [
                    {
                      sourceFamily: 'markdown',
                      datasetVersionId: calibration.versionId,
                      locale: 'en',
                      abbreviations: [],
                      groupSentences: 1,
                      merge: 'keep_structure'
                    }
                  ]
                : undefined
            )
          : family === 'code'
            ? await codeJobs.configureInstalledCodeProjection({ connection: db, vaultId })
            : family === 'table'
              ? await tableJobs.configureInstalledTableProjection({ connection: db, vaultId })
              : await configureInstalledNativeProjection(
                  { connection: db, vaultId },
                  family,
                  calibration
                    ? {
                        datasetVersionId: calibration.versionId,
                        locale: 'en',
                        abbreviations: [],
                        groupSentences: 1,
                        merge: 'keep_structure'
                      }
                    : undefined
                ),
      jobId = uuidv7(),
      now = Date.now()
    db.prepare("INSERT INTO jobs(id,kind,payload,status,run_after,created_at,updated_at) VALUES(?,?,?,'failed',?,?,?)").run(
      jobId,
      projectionKinds[family],
      JSON.stringify(family === 'document' || family === 'code' || family === 'table' ? { sourceId: noteId } : { id: noteId }),
      now,
      now,
      now
    )
    return {
      ...configured,
      calibration,
      recipe: JSON.parse(
        (db.prepare('SELECT config FROM processing_recipes WHERE id=?').get(configured.recipeId) as { config: string }).config
      ),
      modelHash,
      runtimeHash,
      profile: JSON.parse(
        (db.prepare('SELECT profile FROM embedding_profiles WHERE id=?').get(configured.profileId) as { profile: string }).profile
      ),
      jobId,
      original: db.prepare('SELECT length(state) AS bytes FROM note_docs WHERE note_id=?').get(noteId)
    }
  } finally {
    await stopAndWait()
    await stopJobsAndWait()
    closeDatabase()
    db.close()
  }
}

/** Original Markdown ranges are verified against the actual imported generated
 * asset. Annotation rows are still explicit engineering contracts, not gold. */
async function seedEngineeringDocumentCalibration(db: Database.Database, vaultId: string, rootId: string) {
  registerPayloadFunctions(db)
  const text = [
      'Plants absorb sunlight. ',
      'Orbital mechanics describes planetary motion. ',
      'Plants absorb sunlight. ',
      'Plants absorb sunlight. '
    ],
    opened = { connection: db, vaultId },
    original = await captureOriginal(opened, { vaultId, entityType: 'source', entityId: rootId }),
    captured = await captureOriginalAssetBytes(opened, original.proof, undefined, 16384)
  if (captured.ext !== 'md' || new TextDecoder('utf-8', { fatal: true }).decode(captured.bytes) !== text.join(''))
    throw new Error('GENERATED_ORIGINAL_MARKDOWN_MISMATCH')
  original.assertCurrent()
  const datasetId = uuidv7(),
    versionId = uuidv7(),
    scope = { ownerType: 'dataset_version' as const, ownerId: versionId, lifecycle: 'engineering-document-prose-contract' },
    scopeKey = JSON.stringify(['dataset_version', versionId, scope.lifecycle]),
    humanOrigin = {
      authorRef: 'generated-document-contract-not-human-review',
      confirmedAt: 2,
      basis: 'Generated Markdown annotation contract, not independent human calibration or held-out quality.'
    }
  db.prepare('INSERT INTO eval_datasets(id,name,created_at,updated_at) VALUES(?,?,1,1)').run(
    datasetId,
    'Generated document engineering label contract'
  )
  db.prepare(
    "INSERT INTO eval_dataset_versions(id,dataset_id,version,collection_hash,state,annotation_provenance,created_at) VALUES(?,?,1,?,'draft',?,1)"
  ).run(versionId, datasetId, payloadHash(JSON.stringify(text)), JSON.stringify('human_confirmed'))
  for (const [index, expected] of ['split', 'continue'].entries()) {
    const atoms: string[] = [],
      quotes = [index * 2, index * 2 + 1].map((position) => {
        const id = uuidv7(),
          start = [...text.slice(0, position).join('')].length,
          span = {
            rootRef: { vaultId, entityType: 'source', entityId: rootId },
            originalHash: original.proof.snapshotHash,
            location: { kind: 'text', start, end: start + [...text[position]].length, precision: 'exact' }
          }
        db.prepare(
          `INSERT INTO eval_evidence_atoms(id,payload_scope_key,dataset_version_id,source_key,root_type,root_id,original_hash,native_spans,assertion_payload_id,units,equivalence_policy,human_origin,human_basis_payload_id,availability,created_at)
        VALUES(?,?,?,?,'source',?,?,?,?,?,?,?,?, 'available',1)`
        ).run(
          id,
          scopeKey,
          versionId,
          'generated-markdown-original',
          rootId,
          original.proof.snapshotHash,
          JSON.stringify([span]),
          putDerivedPayload(db, scope, Buffer.from(text[position])),
          '[]',
          '{"version":"1","acceptedExpressions":[]}',
          JSON.stringify({ authorRef: humanOrigin.authorRef, confirmedAt: 2 }),
          putDerivedPayload(db, scope, Buffer.from(humanOrigin.basis))
        )
        atoms.push(id)
        return { text: text[position], spans: [span] }
      }),
      label = {
        version: 'prose-boundary-label-v1',
        origin: 'independent_original_annotation',
        sourceFamily: 'markdown',
        expected,
        left: quotes[0],
        right: quotes[1],
        humanOrigin
      }
    db.prepare(
      `INSERT INTO eval_cases(id,payload_scope_key,version_id,scenario,format,scope,expected_atom_refs,expected_answer_payload_id,must_pass,author,status,availability,created_at)
      VALUES(?,?,?,'prose_boundary','markdown','{}',?,?,1,?,'confirmed','available',1)`
    ).run(
      uuidv7(),
      scopeKey,
      versionId,
      JSON.stringify(atoms),
      putDerivedPayload(db, scope, Buffer.from(JSON.stringify(label))),
      humanOrigin.authorRef
    )
  }
  db.prepare("UPDATE eval_dataset_versions SET state='frozen',frozen_at=3 WHERE id=?").run(versionId)
  return { rootId, versionId, sourceFamily: 'markdown' as const }
}

export function revokeEngineeringDocumentCalibration(dbPath: string, rootId: string) {
  const db = openKnowledgeConnection(dbPath)
  try {
    db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(rootId)
  } finally {
    db.close()
  }
}

export function pendingSourceProjectionJobs(dbPath: string, id: string) {
  const db = openKnowledgeConnection(dbPath)
  try {
    return db
      .prepare(
        `SELECT id,kind,status FROM jobs WHERE status IN ('queued','running') AND
      (json_extract(payload,'$.id')=? OR json_extract(payload,'$.sourceId')=?) ORDER BY id`
      )
      .all(id, id)
  } finally {
    db.close()
  }
}

/** A generated cache-owner contract, never evidence of OCR extraction quality. */
export function seedProjectionRecognition(dbPath: string, sourceId: string, text: string, regionText: string) {
  const db = openKnowledgeConnection(dbPath)
  try {
    db.prepare(
      `INSERT INTO source_pages(source_id,page,need,status,engine,text,blocks,error,updated_at)
      VALUES(?,1,'scan','done','local:generated-projection-contract',?,?,NULL,1)
      ON CONFLICT(source_id,page,need) DO UPDATE SET status=excluded.status,engine=excluded.engine,text=excluded.text,blocks=excluded.blocks,error=NULL,updated_at=1`
    ).run(sourceId, text, JSON.stringify([{ label: 'paragraph', text: regionText, box: [10, 20, 900, 950] }]))
  } finally {
    db.close()
  }
}

export function seedProjectionMediaCache(dbPath: string, sourceId: string) {
  const db = openKnowledgeConnection(dbPath),
    text = 'ENGINEERING_CACHED_TRANSCRIPT_NOT_ASR_EVIDENCE'
  try {
    db.prepare(
      `INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at)
      VALUES(?,?,0,'transcript','{}',?,?,1,1)`
    ).run(uuidv7(), sourceId, text, payloadHash(text))
  } finally {
    db.close()
  }
}

export async function sourceProjectionOriginalHash(dbPath: string, vaultId: string, id: string) {
  const db = openKnowledgeConnection(dbPath)
  try {
    return (await captureOriginal({ connection: db, vaultId }, { vaultId, entityType: 'source', entityId: id })).proof.snapshotHash
  } finally {
    db.close()
  }
}

/** Generated annotation-contract rows exercise production calibration ownership.
 * They are neither actual human annotations nor semantic-quality gold. */
function seedEngineeringProseCalibration(db: Database.Database, vaultId: string) {
  registerPayloadFunctions(db)
  const rootId = uuidv7(),
    datasetId = uuidv7(),
    versionId = uuidv7(),
    scope = { ownerType: 'dataset_version' as const, ownerId: versionId, lifecycle: 'engineering-prose-contract' },
    scopeKey = JSON.stringify(['dataset_version', versionId, scope.lifecycle]),
    text = [
      'Plants absorb sunlight. ',
      'Orbital mechanics describes planetary motion. ',
      'Plants absorb sunlight. ',
      'Plants absorb sunlight. '
    ],
    bytes = jsonToYState({
      type: 'doc',
      content: text.map((value, index) => ({
        type: 'paragraph',
        attrs: { id: `annotation-${index}` },
        content: [{ type: 'text', text: value }]
      }))
    }),
    originalHash = payloadHash(bytes),
    humanOrigin = {
      authorRef: 'generated-engineering-contract-not-human-review',
      confirmedAt: 2,
      basis: 'Generated test annotation contract only; not actual independent human calibration or quality evidence.'
    }
  db.prepare('INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,?,1,1,1,1)').run(
    rootId,
    'Generated calibration contract'
  )
  db.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(rootId, Buffer.from(bytes))
  db.prepare('INSERT INTO eval_datasets(id,name,created_at,updated_at) VALUES(?,?,1,1)').run(
    datasetId,
    'Generated engineering label contract'
  )
  db.prepare(
    "INSERT INTO eval_dataset_versions(id,dataset_id,version,collection_hash,state,annotation_provenance,created_at) VALUES(?,?,1,?,'draft',?,1)"
  ).run(versionId, datasetId, payloadHash(JSON.stringify(text)), JSON.stringify('human_confirmed'))
  for (const [index, expected] of ['split', 'continue'].entries()) {
    const atoms: string[] = [],
      quotes = [index * 2, index * 2 + 1].map((position) => {
        const id = uuidv7(),
          span = {
            rootRef: { vaultId, entityType: 'note', entityId: rootId },
            originalHash,
            location: { kind: 'native', recordId: rootId, blockId: `annotation-${position}`, precision: 'unit' }
          }
        db.prepare(
          `INSERT INTO eval_evidence_atoms(id,payload_scope_key,dataset_version_id,source_key,root_type,root_id,original_hash,native_spans,assertion_payload_id,units,equivalence_policy,human_origin,human_basis_payload_id,availability,created_at)
        VALUES(?,?,?,?,'note',?,?,?,?,?,?,?,?, 'available',1)`
        ).run(
          id,
          scopeKey,
          versionId,
          'generated-contract-original',
          rootId,
          originalHash,
          JSON.stringify([span]),
          putDerivedPayload(db, scope, Buffer.from(text[position])),
          '[]',
          '{"version":"1","acceptedExpressions":[]}',
          JSON.stringify({ authorRef: humanOrigin.authorRef, confirmedAt: humanOrigin.confirmedAt }),
          putDerivedPayload(db, scope, Buffer.from(humanOrigin.basis))
        )
        atoms.push(id)
        return { text: text[position], spans: [span] }
      }),
      label = {
        version: 'prose-boundary-label-v1',
        origin: 'independent_original_annotation',
        sourceFamily: 'native_note',
        expected,
        left: quotes[0],
        right: quotes[1],
        humanOrigin
      }
    db.prepare(
      `INSERT INTO eval_cases(id,payload_scope_key,version_id,scenario,format,scope,expected_atom_refs,expected_answer_payload_id,must_pass,author,status,availability,created_at)
      VALUES(?,?,?,'prose_boundary','native_note','{}',?,?,1,?,'confirmed','available',1)`
    ).run(
      uuidv7(),
      scopeKey,
      versionId,
      JSON.stringify(atoms),
      putDerivedPayload(db, scope, Buffer.from(JSON.stringify(label))),
      humanOrigin.authorRef
    )
  }
  db.prepare("UPDATE eval_dataset_versions SET state='frozen',frozen_at=3 WHERE id=?").run(versionId)
  return { rootId, versionId }
}

export function revokeEngineeringProseCalibration(dbPath: string, rootId: string) {
  const db = openKnowledgeConnection(dbPath)
  try {
    db.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(rootId)
  } finally {
    db.close()
  }
}

export type ProjectionFault = 'revoke' | 'recipe' | 'cancel' | 'calibration_revoke' | 'observation' | 'transcript' | null
const newWireWindow = (id: number, openedAt: number | null) => ({
  window: {
    id,
    scope: 'global_fetch_observation_window' as const,
    sourceOwnerVerified: false as const,
    coverage:
      'Requests entering this installed global fetch wrapper only; neither complete source coverage nor dispatch source ownership is established.',
    openedAt,
    stoppedAt: null as number | null,
    inFlight: 0,
    closedWhilePending: false
  },
  dispatches: [] as { sequence: number; path: string; hashes: string[] }[],
  faultAfterSequence: null as number | null,
  tokens: [] as { hash: string; count: number }[],
  embeddings: [] as { hash: string; text: string; tokens: number; dimensions: number[]; status: number }[],
  recognitionInputs: [] as { hash: string; width: number; height: number; status: number; sequence: number }[],
  fetchFailures: [] as { path: string; name: string; causeCode?: string; causeName?: string; healthStatus: number | null }[],
  remote: 0,
  faultApplied: false,
  paused: false
})
let windowSequence = 0,
  latestWire = newWireWindow(0, null)
const wireWindows = new Map([[0, latestWire]]),
  snapshotWireWindow = (wire: ReturnType<typeof newWireWindow>) =>
    structuredClone({
      ...wire,
      window: { ...wire.window, snapshotAt: Date.now(), pendingAtSnapshot: wire.window.inFlight > 0 }
    })
let restore: (() => void) | undefined, release: (() => void) | undefined
export function observeProjectionWire(
  dbPath: string,
  noteId: string,
  fault: ProjectionFault,
  calibrationRootId?: string,
  family: ProjectionFamily = 'note',
  calibrationRootType: 'note' | 'source' = 'note'
) {
  if (fault === 'calibration_revoke' && !calibrationRootId) throw new Error('CALIBRATION_FAULT_ROOT_REQUIRED')
  restore?.()
  const wire = newWireWindow(++windowSequence, Date.now())
  latestWire = wire
  wireWindows.set(wire.window.id, wire)
  let releaseWindow: (() => void) | undefined
  const releaseThisWindow = () => {
    releaseWindow?.()
    releaseWindow = undefined
  }
  release = releaseThisWindow
  const actual = globalThis.fetch
  const observedFetch = async (...args: Parameters<typeof fetch>) => {
    const url = new URL(typeof args[0] === 'string' ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url)
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
      wire.remote++
      throw new Error('UNEXPECTED_REMOTE_MODEL_SEND')
    }
    const body = typeof args[1]?.body === 'string' ? JSON.parse(args[1].body) : null
    const sequence = wire.dispatches.length
    wire.dispatches.push({
      sequence,
      path: url.pathname,
      hashes: typeof body?.content === 'string' ? [hash(body.content)] : Array.isArray(body?.input) ? body.input.map(hash) : []
    })
    let result: Response
    try {
      result = await actual(...args)
    } catch (error) {
      const e = error as Error & { cause?: { name?: string; code?: string } }
      const healthStatus = await actual(new URL('/health', url.origin)).then(
        (r) => r.status,
        () => null
      )
      wire.fetchFailures.push({ path: url.pathname, name: e.name, causeName: e.cause?.name, causeCode: e.cause?.code, healthStatus })
      throw error
    }
    if (url.pathname === '/v1/chat/completions' && Array.isArray(body?.messages)) {
      for (const message of body.messages)
        for (const part of Array.isArray(message.content) ? message.content : []) {
          const data =
            typeof part?.image_url?.url === 'string' ? /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(part.image_url.url) : null
          if (!data) continue
          const bytes = Buffer.from(data[1], 'base64'),
            size = nativeImage.createFromBuffer(bytes).getSize()
          wire.recognitionInputs.push({
            hash: createHash('sha256').update(bytes).digest('hex'),
            width: size.width,
            height: size.height,
            status: result.status,
            sequence
          })
        }
    } else if (url.pathname === '/tokenize' && typeof body?.content === 'string') {
      const counted = (await result.clone().json()) as { tokens?: number[] }
      wire.tokens.push({ hash: hash(body.content), count: counted.tokens?.length ?? -1 })
      if (fault && !wire.faultApplied && wire.window.stoppedAt === null) {
        wire.faultApplied = true
        wire.faultAfterSequence = sequence
        if (fault === 'cancel') {
          wire.paused = true
          await new Promise<void>((resolve) => {
            releaseWindow = resolve
          })
          wire.paused = false
        } else {
          const db = openKnowledgeConnection(dbPath)
          try {
            if (fault === 'calibration_revoke')
              db.prepare(`UPDATE ${calibrationRootType === 'note' ? 'notes' : 'sources'} SET ai_excluded=1 WHERE id=?`).run(
                calibrationRootId
              )
            else if (fault === 'revoke')
              db.prepare(`UPDATE ${family === 'note' ? 'notes' : 'sources'} SET ai_excluded=1 WHERE id=?`).run(noteId)
            else if (fault === 'observation') {
              if (family !== 'recognition') throw new Error('ENGINEERING_OBSERVATION_FAMILY_REQUIRED')
              db.transaction(() => {
                const rows = db.prepare('SELECT page,need,status FROM source_pages WHERE source_id=?').all(noteId) as {
                  page: number
                  need: string
                  status: string
                }[]
                if (!rows.length) throw new Error('NO_ACTUAL_PAGE_CACHE')
                for (const row of rows) {
                  db.prepare("UPDATE source_pages SET status='pending' WHERE source_id=? AND page=? AND need=?").run(
                    noteId,
                    row.page,
                    row.need
                  )
                  db.prepare('UPDATE source_pages SET status=? WHERE source_id=? AND page=? AND need=?').run(
                    row.status,
                    noteId,
                    row.page,
                    row.need
                  )
                }
              })()
            } else if (fault === 'transcript') {
              if (family !== 'media') throw new Error('ENGINEERING_TRANSCRIPT_FAMILY_REQUIRED')
              db.transaction(() => {
                const rows = db.prepare("SELECT id,text FROM source_segments WHERE source_id=? AND kind='transcript'").all(noteId) as {
                  id: string
                  text: string
                }[]
                if (!rows.length) throw new Error('NO_ACTUAL_TRANSCRIPT_CACHE')
                for (const row of rows) {
                  db.prepare("UPDATE source_segments SET text='changed observation' WHERE id=?").run(row.id)
                  db.prepare('UPDATE source_segments SET text=? WHERE id=?').run(row.text, row.id)
                }
              })()
            } else
              db.prepare('UPDATE processing_recipe_selection SET revision=revision+1 WHERE selector=?').run(projectionSelectors[family])
          } finally {
            db.close()
          }
        }
      }
    } else if (url.pathname === '/v1/embeddings' && Array.isArray(body?.input)) {
      const response = (await result.clone().json()) as { usage?: { prompt_tokens?: number }; data?: { embedding?: number[] }[] }
      for (const text of body.input as string[])
        wire.embeddings.push({
          text,
          hash: hash(text),
          tokens: response.usage?.prompt_tokens ?? -1,
          dimensions: response.data?.map((item) => item.embedding?.length ?? -1) ?? [],
          status: result.status
        })
    }
    return result
  }
  globalThis.fetch = (...args: Parameters<typeof fetch>) => {
    wire.window.inFlight++
    return observedFetch(...args).finally(() => {
      wire.window.inFlight--
    })
  }
  restore = () => {
    wire.window.stoppedAt ??= Date.now()
    wire.window.closedWhilePending ||= wire.window.inFlight > 0
    releaseThisWindow()
    if (release === releaseThisWindow) release = undefined
    globalThis.fetch = actual
    restore = undefined
  }
  return wire.window.id
}
export function releaseProjectionWire() {
  release?.()
  release = undefined
}
export function stopProjectionWire(windowIds?: readonly number[]) {
  restore?.()
  return snapshotProjectionWireWindows(windowIds)
}
/** Snapshot only: leave the installed remote-deny boundary unchanged. */
export function snapshotProjectionWireWindows(windowIds?: readonly number[]) {
  return (windowIds ?? [latestWire.window.id]).map((id) => {
    const window = wireWindows.get(id)
    if (!window) throw new Error('PROJECTION_WIRE_WINDOW_UNAVAILABLE')
    return snapshotWireWindow(window)
  })
}
/** One synchronous Main operation: replace the previous observer with a no-fault
 * idle observer before returning any snapshots across an awaited boundary. */
export function sealProjectionWireWindows(windowIds: readonly number[] = []) {
  const previousIds = [...new Set([...windowIds, latestWire.window.id])],
    idleWindowId = observeProjectionWire('', '', null)
  return { windows: snapshotProjectionWireWindows(previousIds), idleWindowId }
}
export function inspectProjectionEvidence(dbPath: string, jobId: string) {
  const db = openKnowledgeConnection(dbPath)
  try {
    return {
      job: db.prepare('SELECT status,result,error FROM jobs WHERE id=?').get(jobId) as {
        status: string
        result: string | null
        error: string | null
      },
      proof: db.prepare('SELECT proof FROM job_input_proofs WHERE job_id=?').get(jobId) as { proof: string } | undefined,
      writes: {
        projections: (db.prepare('SELECT count(*) AS n FROM retrieval_projections').get() as { n: number }).n,
        cache: (db.prepare('SELECT count(*) AS n FROM embedding_cache_entries').get() as { n: number }).n,
        revisions: (db.prepare('SELECT count(*) AS n FROM representation_revisions').get() as { n: number }).n,
        active: (db.prepare('SELECT count(*) AS n FROM active_index').get() as { n: number }).n
      },
      wire: snapshotWireWindow(latestWire)
    }
  } finally {
    db.close()
  }
}
