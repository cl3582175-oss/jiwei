import { writeFile, readFile, lstat, mkdir, readdir } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { openDatabase, closeDatabase, getSqlite } from '../../src/main/db'
import { currentRepresentationVault } from '../../src/main/services/ai/requestReader'
import { configureInstalledDocumentParser, documentComponent } from '../../src/main/services/parsers/documentJobs'
import { parseDocumentJob } from '../../src/main/services/parsers/doclingWorker'
import { enqueue, registerJobKind, startJobs, stopJobsAndWait, redactedJobFailure } from '../../src/main/services/jobs'
import { installDocumentEvidenceComponents } from './knowledgeHealthDocumentEvidence'

/** Retains this frozen original's byte-identical compressed upstream for local
 * reproduction and safe metadata; no provider or engineering data is used. */
export async function measureFrozenPdf(sourceId: string, expectedSourceHash: string, componentSource: string, output: string) {
  await installDocumentEvidenceComponents(componentSource)
  await openDatabase()
  try {
    const opened = currentRepresentationVault()
    await configureInstalledDocumentParser(opened)
    let receipt: Record<string, unknown> | undefined
    registerJobKind('q0.pdf-diagnostic', {
      lane: 'background',
      title: () => 'Q0 frozen PDF diagnostic',
      input: (_, vaultId) => ({
        kind: 'parser',
        root: { vaultId, entityType: 'source', entityId: sourceId },
        recipeSelector: 'document-v1'
      }),
      async run(_, ctx) {
        if (ctx.inputGuard?.proof.original.snapshotHash !== expectedSourceHash) throw new Error('Q0_PDF_SOURCE_MISMATCH')
        const jobs = resolve(documentComponent().store.root, 'jobs')
        await mkdir(jobs, { recursive: true })
        let capture: Promise<void> | undefined, captured: Record<string, unknown> | undefined
        let scanning = false
        const observer = setInterval(() => {
          void (async () => {
            if (capture || scanning) return
            scanning = true
            try {
              for (const entry of await readdir(jobs, { withFileTypes: true })) {
                if (!entry.isDirectory()) continue
                const input = join(jobs, entry.name, 'input'),
                  path = join(input, 'upstream.json')
                try {
                  const before = await lstat(path)
                  if (!before.isFile() || before.size > 40 * 1024 * 1024) continue
                  const stagedSource = await readFile(join(input, 'source'))
                  if (createHash('sha256').update(stagedSource).digest('hex') !== expectedSourceHash) continue
                  capture = (async () => {
                    for (let i = 0; i < 100; i++) {
                      try {
                        const first = await lstat(path),
                          bytes = await readFile(path),
                          decoded = gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 }),
                          last = await lstat(path)
                        if (first.size !== last.size || first.mtimeMs !== last.mtimeMs || first.ino !== last.ino)
                          throw new Error('Q0_PDF_CAPTURE_PENDING')
                        const target = output.slice(0, -5) + '.upstream.gz'
                        await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
                        captured = {
                          path: target,
                          sourceHash: expectedSourceHash,
                          bytes: bytes.length,
                          sha256: createHash('sha256').update(bytes).digest('hex'),
                          expandedBytes: decoded.length,
                          expandedSha256: createHash('sha256').update(decoded).digest('hex')
                        }
                        return
                      } catch {
                        await new Promise((resolve) => setTimeout(resolve, 50))
                      }
                    }
                  })()
                  return
                } catch {
                  /* The next bounded observation may see the completed staged input. */
                }
              }
            } finally {
              scanning = false
            }
          })().catch(() => {})
        }, 200)

        try {
          const parsed = await parseDocumentJob(opened, ctx, documentComponent())
          receipt = {
            status: 'success',
            sourceHash: parsed.sourceIR.snapshotHash,
            artifactHash: parsed.artifact.hash,
            artifactBytes: parsed.artifact.bytes.length,
            nodes: parsed.sourceIR.data?.nodes.length,
            units: parsed.semanticUnits.data?.length,
            diagnostics: parsed.diagnostics
          }
        } catch (error) {
          const e = error as { message?: string; documentDiagnostics?: Record<string, unknown> }
          receipt = {
            status: 'failed',
            code: /^[A-Z0-9_]+$/.test(e.message ?? '') ? e.message : 'DOCUMENT_PARSE_FAILED',
            diagnostics: e.documentDiagnostics ?? null
          }
          throw redactedJobFailure(error, String(receipt.code))
        } finally {
          clearInterval(observer)
          await capture
          if (receipt && captured) receipt.upstream = captured
          await writeFile(output, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 })
        }
        return { measured: true }
      }
    })
    const id = enqueue('q0.pdf-diagnostic', {}, { dedupeKey: 'q0.pdf-diagnostic:' + sourceId })
    startJobs()
    const started = Date.now()
    while (Date.now() - started < 1_200_000) {
      const row = getSqlite().prepare('SELECT status FROM jobs WHERE id=?').get(id) as { status: string }
      if (!['queued', 'running'].includes(row.status)) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    if (!receipt) throw new Error('Q0_PDF_DIAGNOSTIC_NO_TERMINAL')
    return receipt
  } finally {
    await stopJobsAndWait()
    closeDatabase()
  }
}
