import { app, utilityProcess, type UtilityProcess } from 'electron'
import { writeFileSync, readFileSync, realpathSync } from 'node:fs'
import { cp, copyFile, mkdir, chmod } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { dirname, isAbsolute, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { configureInstalledNativeParser, type NativeParseFamily } from '../../src/main/services/parsers/nativeJobs'
import { stopJobsAndWait, captureJobWorkerBuild, runInWorker } from '../../src/main/services/jobs'
import type { NativeParseResult } from '../../src/main/services/parsers/nativeDocument'
import { ASR_MODELS, ASR_RUNTIME_VERSION } from '../../src/main/lib/asrArtifacts'
import { asrPaths } from '../../src/main/services/asr'

export type NativeEvidenceFault = 'annotation' | 'image' | 'revoke' | 'cache' | 'resource' | 'transcript' | null
let restoreWitness: (() => void) | undefined
let target: { rootId: string; imageId: string | null; fault: NativeEvidenceFault } | null = null
const witness = { results: 0, applied: false, error: null as string | null, bodyPaths: [] as string[], mediaTerminals: 0 }
let mediaChild: { pid: number; file: string; ffmpeg: string } | null = null

/** Test-only observation of real IPC results. Positive results are never replaced;
 * faults modify only this fixture's actual SQLite input before the main listener. */
export function observeNativeEvidence(
  directory: string,
  dbPath: string,
  rootId: string,
  imageId: string | null,
  fault: NativeEvidenceFault,
  formats: readonly NativeParseResult['nativeArtifact']['format'][] = ['native', 'media']
) {
  restoreWitness?.()
  Object.assign(witness, { results: 0, applied: false, error: null, bodyPaths: [], mediaTerminals: 0 })
  mediaChild = null
  target = { rootId, imageId, fault }
  const actual = utilityProcess.fork
  utilityProcess.fork = (...args: Parameters<typeof actual>): UtilityProcess => {
    const child = actual(...args)
    const tasks = new Set<string>(),
      post = child.postMessage.bind(child)
    child.postMessage = (...arguments_: Parameters<UtilityProcess['postMessage']>) => {
      const message = arguments_[0] as { id?: string; task?: string; payload?: { nativeArtifact?: boolean; file: string; ffmpeg: string } }
      if (message.id && message.task === 'transcribe' && message.payload?.nativeArtifact) {
        tasks.add(message.id)
        const captured = { pid: child.pid ?? 0, file: message.payload.file, ffmpeg: realpathSync(message.payload.ffmpeg) }
        mediaChild = captured
        child.once('spawn', () => {
          captured.pid = child.pid ?? 0
        })
      }
      post(...arguments_)
    }
    child.on('message', (message: { id?: string; progress?: number; ok?: boolean; result?: NativeParseResult }) => {
      if (message.id && tasks.has(message.id) && message.progress === undefined) {
        tasks.delete(message.id)
        witness.mediaTerminals++
      }
      const result = message.result
      if (!result?.nativeArtifact || !formats.includes(result.nativeArtifact.format)) return
      try {
        const path = join(directory, `native-body-${witness.results++}.json`)
        writeFileSync(
          path,
          JSON.stringify({
            ...result,
            nativeArtifact: {
              ...result.nativeArtifact,
              bytes: undefined,
              base64: Buffer.from(result.nativeArtifact.bytes).toString('base64')
            }
          }),
          { mode: 0o600 }
        )
        witness.bodyPaths.push(path)
        const { rootId, imageId, fault } = target!
        if (!fault || witness.applied) return
        const db = openKnowledgeConnection(dbPath)
        try {
          db.transaction(() => {
            if (fault === 'annotation') {
              const rows = db.prepare('SELECT id,body FROM annotations WHERE target_id=? AND deleted_at IS NULL').all(rootId) as {
                id: string
                body: string | null
              }[]
              if (!rows.length) throw new Error('NO_ACTUAL_ANNOTATION')
              for (const row of rows) {
                db.prepare("UPDATE annotations SET body='Changed observation' WHERE id=?").run(row.id)
                db.prepare('UPDATE annotations SET body=? WHERE id=?').run(row.body, row.id)
              }
            } else if (fault === 'image') {
              const row = db.prepare('SELECT text FROM asset_texts WHERE asset_id=?').get(imageId) as { text: string } | undefined
              if (!row) throw new Error('NO_ACTUAL_IMAGE_CACHE')
              db.prepare("UPDATE asset_texts SET text='Changed observation' WHERE asset_id=?").run(imageId)
              db.prepare('UPDATE asset_texts SET text=? WHERE asset_id=?').run(row.text, imageId)
            } else if (fault === 'cache') {
              const rows = db.prepare('SELECT page,need,status FROM source_pages WHERE source_id=?').all(rootId) as {
                page: number
                need: string
                status: string
              }[]
              if (!rows.length) throw new Error('NO_ACTUAL_PAGE_CACHE')
              for (const row of rows) {
                db.prepare("UPDATE source_pages SET status='pending' WHERE source_id=? AND page=? AND need=?").run(
                  rootId,
                  row.page,
                  row.need
                )
                db.prepare('UPDATE source_pages SET status=? WHERE source_id=? AND page=? AND need=?').run(
                  row.status,
                  rootId,
                  row.page,
                  row.need
                )
              }
            } else if (fault === 'resource') {
              const path = asrPaths().tokens
              if (!realpathSync(path).startsWith(realpathSync(directory) + '/')) throw new Error('RESOURCE_COPY_OUTSIDE_FIXTURE')
              const bytes = readFileSync(path)
              writeFileSync(path, Buffer.concat([bytes, Buffer.from('\n')]))
              writeFileSync(path, bytes)
            } else if (fault === 'transcript') {
              const row = db.prepare("SELECT id,text FROM source_segments WHERE source_id=? AND kind='transcript' LIMIT 1").get(rootId) as
                { id: string; text: string } | undefined
              if (!row) throw new Error('NO_ACTUAL_TRANSCRIPT_CACHE')
              db.prepare("UPDATE source_segments SET text='Changed observation' WHERE id=?").run(row.id)
              db.prepare('UPDATE source_segments SET text=? WHERE id=?').run(row.text, row.id)
            } else {
              const table = result.sourceIR?.rootRef.entityType === 'source' ? 'sources' : 'notes'
              if (db.prepare(`UPDATE ${table} SET ai_excluded=1 WHERE id=?`).run(rootId).changes !== 1) throw new Error('NO_ACTUAL_ROOT')
            }
          })()
          witness.applied = true
        } finally {
          db.close()
        }
      } catch (error) {
        witness.error = error instanceof Error ? error.message : String(error)
      }
    })
    return child
  }
  restoreWitness = () => {
    utilityProcess.fork = actual
    restoreWitness = undefined
  }
}

/** Copy only the explicitly selected already-frozen resources into this E2E's
 * isolated appData. No shared originals, installer or download are touched. */
export async function prepareInstalledSpeechEvidence(component: string, directory: string) {
  const appData = realpathSync(app.getPath('appData'))
  if (!appData.startsWith(realpathSync(directory) + '/')) throw new Error('MODEL_CACHE_NOT_ISOLATED')
  if (!isAbsolute(component)) throw new Error('SPEECH_COMPONENT_NOT_EXPLICIT')
  const source = realpathSync(component)
  const base = join(appData, 'jiwei-models')
  await mkdir(base, { recursive: true })
  await cp(join(source, 'runtime'), join(base, `sherpa-onnx-${ASR_RUNTIME_VERSION}`), { recursive: true })
  for (const [name, descriptor] of Object.entries(ASR_MODELS)) {
    const target = join(base, 'asr', descriptor.file)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(join(source, name === 'tokens' ? 'tokens.txt' : name + '.onnx'), target)
    await chmod(target, 0o600)
  }
  const ffmpeg = join(base, 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  await mkdir(dirname(ffmpeg), { recursive: true })
  await copyFile(join(source, 'ffmpeg'), ffmpeg)
  await chmod(ffmpeg, 0o700)
}

export function nativeMediaProcesses() {
  if (!mediaChild?.pid) return { captured: false, ffmpeg: 0 }
  const output = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
  const matches = output.split('\n').filter((line) => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return fields && Number(fields[2]) === mediaChild!.pid && fields[3].includes(mediaChild!.ffmpeg) && fields[3].includes(mediaChild!.file)
  })
  return { captured: true, ffmpeg: matches.length }
}

export function targetNativeEvidence(rootId: string, imageId: string | null, fault: NativeEvidenceFault) {
  if (!restoreWitness) throw new Error('NATIVE_WITNESS_MISSING')
  target = { rootId, imageId, fault }
}

export async function prepareNativeEvidence(
  dbPath: string,
  vaultId: string,
  family: NativeParseFamily,
  id: string,
  imageId: string | null
) {
  const db = openKnowledgeConnection(dbPath)
  try {
    if (imageId)
      db.prepare(
        "INSERT INTO asset_texts(asset_id,text,engine,updated_at) VALUES(?,'Engineering linked OCR','local:engineering-observed',1) ON CONFLICT(asset_id) DO UPDATE SET text=excluded.text,engine=excluded.engine,updated_at=excluded.updated_at"
      ).run(imageId)
    if (family === 'recognition')
      db.prepare(
        'INSERT INTO source_pages(source_id,page,need,status,engine,text,blocks,error,updated_at) VALUES(?,1,\'scan\',\'done\',\'local:engineering-observed\',\'Engineering full OCR\',\'[{"label":"paragraph","text":"Engineering grounded OCR","box":[10,20,900,950]}]\',NULL,1) ON CONFLICT(source_id,page,need) DO UPDATE SET status=excluded.status,engine=excluded.engine,text=excluded.text,blocks=excluded.blocks,error=excluded.error,updated_at=excluded.updated_at'
      ).run(id)
    if (family === 'media')
      db.prepare(
        "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES(?,?,0,'transcript','{}','Engineering cached transcript','engineering',1,1)"
      ).run(uuidv7(), id)
    const profileId = await configureInstalledNativeParser({ connection: db, vaultId }, family)
    const jobId = uuidv7(),
      now = Date.now()
    db.prepare("INSERT INTO jobs(id,kind,payload,status,run_after,created_at,updated_at) VALUES(?,?,?,'failed',?,?,?)").run(
      jobId,
      family === 'note'
        ? 'native-note-parse'
        : family === 'media'
          ? 'media-units'
          : family === 'subtitles'
            ? 'subtitle-units'
            : 'recognition-units',
      JSON.stringify({ id }),
      now,
      now,
      now
    )
    return { jobId, profileId, revisions: (db.prepare('SELECT count(*) AS n FROM representation_revisions').get() as { n: number }).n }
  } finally {
    await stopJobsAndWait()
    db.close()
  }
}

export function inspectNativeEvidence(dbPath: string, jobId: string) {
  const db = openKnowledgeConnection(dbPath)
  try {
    return {
      job: db.prepare('SELECT status,result,error FROM jobs WHERE id=?').get(jobId),
      proof: db.prepare('SELECT proof FROM job_input_proofs WHERE job_id=?').get(jobId),
      revisions: (db.prepare('SELECT count(*) AS n FROM representation_revisions').get() as { n: number }).n,
      stage: db
        .prepare('SELECT status,count,reason_code FROM processing_stage_events WHERE job_id=? ORDER BY rowid DESC LIMIT 1')
        .get(jobId),
      witness: { ...witness }
    }
  } finally {
    db.close()
  }
}

export function stopNativeEvidence() {
  restoreWitness?.()
}

/** Real asynchronous load boundary: the parent seals A; the actual child loads B;
 * only its startup marker restores A before the real capability reply. */
export async function probeWorkerBuildABA() {
  const path = join(app.getAppPath(), 'out/main/worker.js'),
    original = readFileSync(path),
    build = captureJobWorkerBuild(),
    fork = utilityProcess.fork
  let loadedB = false,
    restored = false
  utilityProcess.fork = (...args: Parameters<typeof fork>) => {
    if (args[0] !== path) throw new Error('UNEXPECTED_ABA_WORKER')
    writeFileSync(path, Buffer.concat([original, Buffer.from('\nprocess.parentPort.postMessage({id:"task30-loaded-b",loadedB:true});\n')]))
    const child = fork(...args)
    child.on('message', (message: { id?: string; loadedB?: boolean }) => {
      if (message.id === 'task30-loaded-b' && message.loadedB) {
        loadedB = true
        writeFileSync(path, original)
        restored = true
      }
    })
    return child
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const outcome = await Promise.race([
      runInWorker('nativeUnitCapabilities', {}, undefined, undefined, build.hash).then(
        () => 'ACCEPTED_RESTORED_BUILD',
        (error) => error.message
      ),
      new Promise<string>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('ABA_LOAD_TIMEOUT')), 5000)
      })
    ])
    return { loadedB, restored, outcome }
  } finally {
    clearTimeout(timer)
    writeFileSync(path, original)
    utilityProcess.fork = fork
    await stopJobsAndWait()
  }
}
