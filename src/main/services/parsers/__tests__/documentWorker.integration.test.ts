import { beforeAll, afterAll, expect, it, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import type Database from 'better-sqlite3'
import { getLoadablePath } from 'sqlite-vec'
import {
  statSync,
  readdirSync,
  chmodSync,
  constants,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  renameSync,
  symlinkSync
} from 'node:fs'
import { cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { execFileSync, spawn } from 'node:child_process'
import JSZip from 'jszip'
import { v7 as uuidv7 } from 'uuid'
const fixture = vi.hoisted(() => ({
  fault: 'none',
  childPid: 0,
  captureGenerated: true,
  capturePrefix: process.env.JIWEI_DOCUMENT_EVIDENCE_PREFIX ?? 'task-27',
  codeBinding: null as unknown,
  root: '',
  evidenceDir: '',
  db: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null
}))
function evidencePath(...names: string[]): string {
  return join(fixture.evidenceDir, ...names)
}
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const result = await actual.readFile(...args)
      if (fixture.captureGenerated && String(args[0]).endsWith('/scratch/artifact.json'))
        writeFileSync(evidencePath(fixture.capturePrefix + '-generated-upstream.json'), result)
      return result
    }
  }
})
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args)
      if (JSON.stringify(args).includes('sandbox-exec')) {
        fixture.childPid = child.pid ?? 0
        if (fixture.fault === 'hold') child.stdin!.end = (() => child.stdin!) as NonNullable<typeof child.stdin>['end']
        if (['source-hash', 'protocol', 'scratch-limit', 'cpu-limit'].includes(fixture.fault)) {
          const end = child.stdin!.end.bind(child.stdin)
          child.stdin!.end = ((data: unknown) => {
            const request = JSON.parse(String(data))
            if (fixture.fault === 'source-hash') request.sourceHash = 'f'.repeat(64)
            else if (fixture.fault === 'protocol') request.untrustedOption = true
            else if (fixture.fault === 'scratch-limit') request.budget.scratchBytes = 1
            else request.budget.cpuSeconds = 0.000001
            return end(JSON.stringify(request) + '\n')
          }) as NonNullable<typeof child.stdin>['end']
        }
        if (fixture.fault === 'duplicate') {
          let emitted = false
          child.stdout?.on('data', (data) => {
            if (!emitted) {
              emitted = true
              child.stdout!.emit('data', data)
            }
          })
        }
        if (fixture.fault === 'crash')
          setImmediate(() => {
            if (child.pid) process.kill(-child.pid, 'SIGKILL')
          })
      }
      if (fixture.captureGenerated && JSON.stringify(args).includes('documentNative.js')) {
        let stderr = ''
        child.stderr?.on('data', (data) => {
          stderr += String(data)
        })
        child.on('close', (code, signal) =>
          writeFileSync(
            evidencePath(fixture.capturePrefix + '-generated-native-exit-' + Date.now() + '.json'),
            JSON.stringify({ code, signal, stderr })
          )
        )
      }
      return child
    }
  }
})
vi.mock('../../../db', () => ({
  onDatabaseClosing: () => () => {},
  getDb: () => fixture.orm,
  getSqlite: () => fixture.db
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.root,
    getAppPath: () => process.cwd(),
    isPackaged: false
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  utilityProcess: {
    fork() {
      throw new Error('Unexpected legacy utility worker')
    }
  }
}))
vi.mock('electron-log/main', () => ({
  default: { info() {}, warn() {}, error() {} }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { enqueue, registerJobKind, startJobs, stopJobsAndWait, cancelJob, type JobContext } from '../../jobs'
import { registerDocumentParseJob, configureInstalledDocumentParser, documentComponent } from '../documentJobs'
import { DOCUMENT_PROFILE, NATIVE_DOCUMENT_PROFILE, DocumentRuntimeStore } from '../documentRuntime'
import { parseDocumentJob } from '../doclingWorker'
import { readRecipeSelection, registerRecipe, selectRecipe } from '../../knowledgeHealth/processingRecipe'
let db: Database.Database
// The fixture directory supplies the frozen structured.pdf and reference.json.
const fixtureDir = process.env.JIWEI_DOCUMENT_FIXTURES_DIR,
  structuredPdf = fixtureDir ? join(fixtureDir, 'structured.pdf') : '',
  structuredReference = fixtureDir ? join(fixtureDir, 'reference.json') : '',
  doclingStaging = process.env.JIWEI_DOCUMENT_DOCLING_STAGING ?? '',
  nativeStaging = process.env.JIWEI_DOCUMENT_NATIVE_STAGING ?? '',
  evidenceDir = process.env.JIWEI_DOCUMENT_EVIDENCE_DIR
const enabled =
  process.env.JIWEI_DOCUMENT_INTEGRATION === '1' && [structuredPdf, structuredReference, doclingStaging, nativeStaging].every(existsSync)
let sourceHash: string
async function ownedStaging(source: string, name: string): Promise<string> {
  const path = join(fixture.root, name)
  // Installation consumes the staged directory. Keep the supplied bundle read-only.
  if (process.platform === 'darwin') execFileSync('/bin/cp', ['-cR', resolve(source), path])
  else await cp(resolve(source), path, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
  return path
}

beforeAll(async () => {
  if (!enabled) return
  fixture.root = mkdtempSync(join(tmpdir(), 'jiwei-document-integration-'))
  fixture.evidenceDir = evidenceDir ? resolve(evidenceDir) : join(fixture.root, 'evidence')
  mkdirSync(fixture.evidenceDir, { recursive: true, mode: 0o700 })
  mkdirSync(join(fixture.root, 'vault'), { recursive: true })
  const path = join(fixture.root, 'vault', 'jiwei.db')
  db = openKnowledgeConnection(path)
  fixture.db = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.root, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.root, 'vault'),
      vaults: [{ id: 'vault', name: 'Fixture', path: join(fixture.root, 'vault') }]
    })
  )
  const component = documentComponent()
  await component.store.installPrepared(await ownedStaging(doclingStaging, 'prepared-docling'))
  await component.nativeStore.installPrepared(await ownedStaging(nativeStaging, 'prepared-native'))
  await configureInstalledDocumentParser({ connection: db, vaultId: 'vault' })
  const changed = [
    ...new Set(execFileSync('git', ['ls-files', '-m', '-o', '--exclude-standard', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean))
  ].sort()
  fixture.codeBinding = {
    base: execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8'
    }).trim(),
    files: changed.map((path) => {
      if (!existsSync(path)) return { path, deleted: true }
      const bytes = readFileSync(path)
      return {
        path,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex')
      }
    })
  }
  writeFileSync(evidencePath('task-27-attempt-source-' + Date.now() + '.json'), JSON.stringify(fixture.codeBinding, null, 2) + '\n')
  const bytes = readFileSync(structuredPdf)
  sourceHash = createHash('sha256').update(bytes).digest('hex')
  const folder = join(fixture.root, 'vault', 'assets', sourceHash.slice(0, 2), sourceHash.slice(2, 4))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, sourceHash + '.pdf'), bytes)
  db.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES(?,'pdf',?,1)").run(sourceHash, bytes.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES('document','Engineering fixture','file',?,1,1,1)"
  ).run(sourceHash)
  const nativeBytes = Buffer.from(
    '# Safety policy\n\n- Lock the power supply.\n- Check residual voltage.\n\n## Restart\n\nProceed only after supervisor approval.\n\n' +
      '<table><tr><th colspan="2">Limits</th></tr><tr><td>Safe</td><td>12</td></tr></table>\n'
  )
  const nativeHash = createHash('sha256').update(nativeBytes).digest('hex')
  const nativeFolder = join(fixture.root, 'vault', 'assets', nativeHash.slice(0, 2), nativeHash.slice(2, 4))
  mkdirSync(nativeFolder, { recursive: true })
  writeFileSync(join(nativeFolder, nativeHash + '.md'), nativeBytes)
  db.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES(?,'md',?,1)").run(nativeHash, nativeBytes.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES('native-document','Native fixture','file',?,1,1,1)"
  ).run(nativeHash)
  registerDocumentParseJob()
}, 120000)
afterAll(async () => {
  if (!fixture.root) return
  await stopJobsAndWait()
  db?.close()
  rmSync(fixture.root, { recursive: true, force: true })
})
async function waitDone(id: string) {
  await vi.waitFor(
    () => {
      const state = db.prepare('SELECT status,error,result FROM jobs WHERE id=?').get(id) as {
        status: string
        error: string
        result: string
      }
      expect(['done', 'failed']).toContain(state.status)
    },
    { timeout: 650000, interval: 500 }
  )
  const state = db.prepare('SELECT status,error,result FROM jobs WHERE id=?').get(id) as { status: string; error: string; result: string }
  if (state.status !== 'done') throw new Error(state.error)
  return state
}
it.runIf(enabled)(
  'runs the real registered queue to the sandboxed relocated runtime and keeps job results metadata only',
  async () => {
    const id = enqueue('document-parse', { sourceId: 'document' })
    startJobs()
    const row = await waitDone(id),
      metadata = JSON.parse(row.result)
    expect(metadata).toMatchObject({
      status: 'partial',
      sourceHash,
      reasonCode: 'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED'
    })
    expect(metadata.nodes).toBeGreaterThan(20)
    expect(metadata.units).toBeGreaterThan(10)
    expect(row.result).not.toMatch(/SAFETY|Torque|orderedSpans|artifactBytes/)
    writeFileSync(evidencePath('task-27-registered-job.json'), JSON.stringify(metadata, null, 2) + '\n')
  },
  700000
)
it.runIf(enabled)(
  'verifies generated source facts through the real queue-owned typed producer',
  async () => {
    let output: Awaited<ReturnType<typeof parseDocumentJob>> | undefined, seen: JobContext | undefined
    registerJobKind('document-fixture-producer', {
      title: () => '',
      input: () => ({
        kind: 'parser',
        root: { vaultId: 'vault', entityType: 'source', entityId: 'document' },
        recipeSelector: 'document-v1'
      }),
      async run(_p, ctx) {
        seen = ctx
        output = await parseDocumentJob({ connection: db, vaultId: 'vault' }, ctx, documentComponent())
        return { count: output.sourceIR.data?.nodes.length }
      }
    })
    const id = enqueue('document-fixture-producer', {})
    startJobs()
    await waitDone(id)
    expect(seen?.executionLease).toBeDefined()
    expect(output?.sourceIR.data).toBeTruthy()
    writeFileSync(
      evidencePath('task-27-generated-structure.json'),
      JSON.stringify({ sourceIR: output!.sourceIR, semanticUnits: output!.semanticUnits }, null, 2)
    )
    const text = output!.sourceIR
      .data!.nodes.map((n) => n.text ?? '')
      .join('\n')
      .replace(/\s+/g, '')
    const reference = JSON.parse(readFileSync(structuredReference, 'utf8')) as {
      lines: { text: string }[]
    }
    const missing = reference.lines.filter((line) => !text.includes(line.text.replace(/\s+/g, '')))
    const nodes = output!.sourceIR.data!.nodes.filter((node) => node.document?.role !== 'native_text_evidence'),
      byText = (text: string) => nodes.find((node) => node.text === text)!,
      listItems = ['1. Inspect the emergency stop.', '2. Verify the safety interlock.', '3. Record the final torque value.'].map(byText),
      table = nodes.find((node) => node.kind === 'table')!,
      cells = nodes.filter((node) => node.document?.role === 'table_cell'),
      headers = cells.flatMap((node) => node.document!.links).filter((link) => link.type === 'requires_header'),
      caption = byText('Table 1. Approved torque limits'),
      footnote = byText('[1] Supervisor approval must be recorded before service starts.'),
      firstClause = byText('The machine shall remain isolated until every guard is inspected and'),
      nextClause = byText('the interlock is restored; only then may the operator restart the machine.')
    expect(new Set(listItems.map((node) => node.parentId)).size).toBe(1)
    expect(listItems.every((node) => node.document?.role === 'list_item')).toBe(true)
    expect(cells).toHaveLength(9)
    expect(headers).toHaveLength(6)
    expect(headers.every((link) => link.basis === 'model' && link.validationState === 'suggested')).toBe(true)
    expect(caption.document!.links.some((link) => link.targetId === table.id && link.type === 'annotates')).toBe(true)
    expect(footnote.document?.role).toBe('footnote')
    expect(nodes.indexOf(byText('A3. Lock the access gate.'))).toBeLessThan(nodes.indexOf(byText('B1. Inspect the guard.')))
    // These source-grounded relationships are absent upstream. Keep the gap
    // visible; do not invent a verified join merely to satisfy the fixture.
    const structureEvidence = {
      list: { items: 3, sameParent: true },
      columns: { aBeforeB: true, fullReadingOrder: 'unverified' },
      table: {
        cells: cells.length,
        headerLinks: headers.length,
        basis: 'model/suggested'
      },
      tableCaption: { linked: true, basis: 'model/suggested' },
      figureCaption: {
        linked: byText('Figure 1. Guard must remain closed during operation.').document!.links.some((link) => link.type === 'annotates')
      },
      footnote: {
        textRetained: true,
        referenceLinked: nodes.some((node) => node.document?.links.some((link) => link.targetId === footnote.id)),
        quality: 'unresolved'
      },
      crossPage: {
        bothPartsRetained: Boolean(firstClause && nextClause),
        linked: firstClause.document!.links.some((link) => link.targetId === nextClause.id),
        quality: 'unresolved'
      },
      finalHeading: {
        observedRole: byText('3. FINAL ACCEPTANCE').document?.role,
        expectedRole: 'section_header',
        quality: 'unresolved'
      },
      humanGold: false
    }
    writeFileSync(evidencePath('task-27-generated-structure-evidence.json'), JSON.stringify(structureEvidence, null, 2))
    writeFileSync(
      evidencePath('task-27-generated-result.json'),
      JSON.stringify(
        {
          diagnostics: output!.diagnostics,
          sourceHash,
          nodes: output!.sourceIR.data!.nodes.length,
          units: output!.semanticUnits.data!.length,
          expectedLines: reference.lines.length,
          missingLines: missing.map((l) => createHash('sha256').update(l.text).digest('hex')),
          roles: [...new Set(output!.sourceIR.data!.nodes.map((n) => n.document?.role))]
        },
        null,
        2
      ) + '\n'
    )
    expect(missing).toEqual([])
  },
  700000
)

it.runIf(enabled)(
  'runs native Markdown through the real registered queue and separately confined Electron runtime',
  async () => {
    const id = enqueue('document-parse', { sourceId: 'native-document' })
    startJobs()
    const row = await waitDone(id),
      metadata = JSON.parse(row.result)
    expect(metadata.status).toBe('partial')
    expect(metadata.nodes).toBeGreaterThan(4)
    expect(row.result).not.toMatch(/Lock the power|supervisor/)
    expect(
      db
        .prepare(
          "SELECT status,ended_at,count,reason_code FROM processing_stage_events WHERE job_id=? AND stage='parse' ORDER BY rowid DESC LIMIT 1"
        )
        .get(id)
    ).toEqual({
      status: 'partial',
      ended_at: expect.any(Number),
      count: null,
      reason_code: 'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED'
    })
    expect(readdirSync(documentComponent().store.root).filter((name) => name.startsWith('lease-'))).toEqual([])
    writeFileSync(evidencePath('task-27-native-registered-job.json'), JSON.stringify(metadata, null, 2) + '\n')
  },
  700000
)

it.runIf(enabled).each(['html', 'epub'] as const)(
  'retains generated %s structure through the actual confined queue producer',
  async (format) => {
    const html =
      '<h1 id="heading">Safety</h1><ul><li>Outer<ul><li>Inner</li></ul></li></ul><table><caption>Limits</caption><tr><th id="head">Mode</th></tr><tr><td headers="head">Safe</td></tr></table><p><a href="#heading">Review heading</a></p>' +
      '<aside><h2>Nested heading</h2><p>Before <img src="missing.png"> after.</p></aside><blockquote><table><tr><td>Nested cell</td></tr></table></blockquote>'
    let bytes: Buffer
    if (format === 'epub') {
      const zip = new JSZip()
      zip.file('mimetype', 'application/epub+zip')
      zip.file(
        'META-INF/container.xml',
        '<container><rootfiles><rootfile full-path="book/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
      )
      zip.file(
        'book/package.opf',
        '<package><manifest><item id="second" href="second.xhtml"/><item id="first" href="first.xhtml"/></manifest><spine><itemref idref="first"/><itemref idref="second"/></spine></package>'
      )
      zip.file('book/first.xhtml', html)
      zip.file('book/second.xhtml', '<p>Final spine paragraph.</p>')
      bytes = await zip.generateAsync({ type: 'nodebuffer' })
    } else bytes = Buffer.from(html)
    const hash = createHash('sha256').update(bytes).digest('hex'),
      sourceId = 'generated-' + format,
      folder = join(fixture.root, 'vault', 'assets', hash.slice(0, 2), hash.slice(2, 4))
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, hash + '.' + format), bytes)
    db.prepare('INSERT INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(hash, format, bytes.length)
    db.prepare(
      "INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES(?,'Generated document','file',?,1,1,1)"
    ).run(sourceId, hash)
    let output: Awaited<ReturnType<typeof parseDocumentJob>> | undefined
    registerJobKind(sourceId, {
      title: () => '',
      input: () => ({
        kind: 'parser',
        root: { vaultId: 'vault', entityType: 'source', entityId: sourceId },
        recipeSelector: 'document-v1'
      }),
      async run(_p, ctx) {
        output = await parseDocumentJob({ connection: db, vaultId: 'vault' }, ctx, documentComponent())
        return { artifactHash: output.artifact.hash }
      }
    })
    const jobId = enqueue(sourceId, {})
    startJobs()
    await waitDone(jobId)
    const source = output!.sourceIR.data!,
      units = output!.semanticUnits.data!,
      byText = (text: string) => source.nodes.find((node) => node.text === text)!
    const inner = byText('Inner'),
      list = source.nodes.find((node) => node.id === inner.parentId)!,
      table = source.nodes.find((node) => node.kind === 'table')!
    expect(source.nodes.find((node) => node.id === list.parentId)?.document?.role).toBe('list_item')
    expect(byText('Limits').document!.links).toContainEqual({
      targetId: table.id,
      type: 'annotates',
      validationState: 'verified'
    })
    expect(byText('Safe').document!.links.some((link) => link.type === 'requires_header' && link.targetId === byText('Mode').id)).toBe(true)
    expect(
      byText('Review heading').document!.links.some((link) => link.type === 'refers_to' && link.targetId === byText('Safety').id)
    ).toBe(true)
    expect(units.some((unit) => unit.relations.some((link) => link.type === 'requires_header'))).toBe(true)
    expect(byText('Nested heading').document).toMatchObject({
      role: 'section_header',
      level: 2
    })
    expect(source.nodes.filter((node) => node.kind === 'table')).toHaveLength(2)
    expect(source.contentInventory.unavailable.spans).toHaveLength(1)
    expect(source.nodes.filter((node) => node.text === 'Before ')).toHaveLength(1)
    if (format === 'epub') {
      expect(source.nodes.filter((node) => node.text).at(-1)?.text).toBe('Final spine paragraph.')
      expect(source.contentInventory.expected.state).toBe('unknown')
    }
    writeFileSync(
      evidencePath('task-27-generated-' + format + '-queue.json'),
      JSON.stringify(
        {
          sourceHash: hash,
          sourceIR: output!.sourceIR,
          semanticUnits: output!.semanticUnits,
          diagnostics: output!.diagnostics
        },
        null,
        2
      )
    )
  },
  700000
)
const realManifestPath = process.env.JIWEI_DOCUMENT_REAL_MANIFEST ?? '',
  realReferencesPath = process.env.JIWEI_DOCUMENT_REAL_REFERENCES ?? ''
const realEnabled = enabled && process.env.JIWEI_DOCUMENT_REAL === '1' && [realManifestPath, realReferencesPath].every(existsSync)
const realManifest = realEnabled
  ? (JSON.parse(readFileSync(realManifestPath, 'utf8')).files as {
      relativePath: string
      fixturePath: string
      originalPath: string
      bytes: number
      extension: string
      sha256: string
      originalModifiedNs: string
    }[])
  : []
const realDocuments = realManifest.filter((row) => /\.(pdf|docx|pptx|doc|jpg)$/i.test(row.relativePath))
it.runIf(realEnabled).each(realDocuments.map((row, index) => [index + 1, row] as const))(
  'records full frozen document category %i through the queue-owned producer',
  async (_index, row) => {
    fixture.captureGenerated = false
    const bytes = readFileSync(row.fixturePath),
      before = statSync(row.fixturePath, { bigint: true })
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(row.sha256)
    const ext = row.extension.replace(/^\./, '').toLowerCase(),
      sourceId = 'real-' + _index
    const folder = join(fixture.root, 'vault', 'assets', row.sha256.slice(0, 2), row.sha256.slice(2, 4))
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, row.sha256 + '.' + ext), bytes)
    db.prepare('INSERT OR IGNORE INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(row.sha256, ext, bytes.length)
    db.prepare(
      "INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES(?,'Frozen document category','file',?,1,1,1)"
    ).run(sourceId, row.sha256)
    let output: Awaited<ReturnType<typeof parseDocumentJob>> | undefined
    let failureDiagnostics: unknown = null,
      parentPerformance: unknown = null
    const kind = 'real-document-' + _index
    registerJobKind(kind, {
      title: () => '',
      input: () => ({
        kind: 'parser',
        root: { vaultId: 'vault', entityType: 'source', entityId: sourceId },
        recipeSelector: 'document-v1'
      }),
      async run(_p, ctx) {
        const lag = monitorEventLoopDelay({ resolution: 10 }),
          start = performance.now()
        lag.enable()
        try {
          output = await parseDocumentJob({ connection: db, vaultId: 'vault' }, ctx, documentComponent())
        } catch (error) {
          failureDiagnostics = (error as { documentDiagnostics?: unknown }).documentDiagnostics ?? null
          throw error
        } finally {
          await new Promise((resolve) => setTimeout(resolve, 20))
          lag.disable()
          parentPerformance = {
            durationMs: performance.now() - start,
            eventLoopMaxMs: lag.max / 1e6,
            eventLoopP95Ms: lag.percentile(95) / 1e6
          }
        }
        return {
          status: output.sourceIR.status,
          count: output.sourceIR.data?.nodes.length
        }
      }
    })
    const id = enqueue(kind, {})
    startJobs()
    let failure: string | null = null
    try {
      await waitDone(id)
    } catch (error) {
      failure = error instanceof Error ? error.message : 'UNKNOWN'
    }
    const references = JSON.parse(readFileSync(realReferencesPath, 'utf8')).references.filter(
      (ref: { sourceHash: string }) => ref.sourceHash === row.sha256
    ) as { text: string; textHash: string }[]
    const text =
      output?.sourceIR.data?.nodes
        .map((node) => node.text ?? '')
        .join('')
        .replace(/\s+/g, '') ?? ''
    const missing = references.filter((ref) => !text.includes(ref.text.replace(/\s+/g, ''))).map((ref) => ref.textHash)
    let artifactEvidence: unknown = null
    if (output) {
      const files = [
        ['artifact.bin', Buffer.from(output.artifact.bytes)],
        ['source-ir.json', Buffer.from(JSON.stringify(output.sourceIR))],
        ['semantic-units.json', Buffer.from(JSON.stringify(output.semanticUnits))]
      ] as const
      const manifest = {
          schema: 'document-result-v1',
          profileHash: output.diagnostics.profileHash,
          files: files.map(([name, data]) => ({
            name,
            bytes: data.length,
            sha256: createHash('sha256').update(data).digest('hex')
          }))
        },
        manifestBytes = Buffer.from(JSON.stringify(manifest)),
        bundleHash = createHash('sha256').update(manifestBytes).digest('hex'),
        evidenceDir = evidencePath('task-27-private-artifacts', bundleHash)
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
      for (const [name, data] of [...files, ['manifest.json', manifestBytes] as const]) {
        const path = join(evidenceDir, name)
        if (existsSync(path)) expect(readFileSync(path).equals(data)).toBe(true)
        else writeFileSync(path, data, { mode: 0o600, flag: 'wx' })
      }
      artifactEvidence = {
        directory: evidenceDir,
        bundleHash,
        ...manifest
      }
    }
    const after = statSync(row.fixturePath, { bigint: true })
    const frozenUnchanged =
      createHash('sha256').update(readFileSync(row.fixturePath)).digest('hex') === row.sha256 &&
      createHash('sha256')
        .update(readFileSync(join(folder, row.sha256 + '.' + ext)))
        .digest('hex') === row.sha256 &&
      before.mtimeNs === after.mtimeNs &&
      before.ctimeNs === after.ctimeNs &&
      before.ino === after.ino &&
      before.size === after.size
    const evidence = {
      sourceHash: row.sha256,
      format: ext,
      sourceBytes: bytes.length,
      status: output?.sourceIR.status ?? 'failed',
      failure,
      failureDiagnostics,
      parentPerformance,
      codeBinding: fixture.codeBinding,
      frozenUnchanged,
      originalVerification:
        'not_run; external original content open blocked in prior attempt; no original write path; frozen copy and processing asset SHA/stat verified',
      artifactEvidence,
      qualityReferenceState: references.length ? 'independent-engineering-reference-not-human-gold' : 'unknown-no-source-reference',
      knownSourceFacts: references.length,
      missingFactHashes: missing,
      nodes: output?.sourceIR.data?.nodes.length,
      units: output?.semanticUnits.data?.length,
      issues: [...new Set(output?.sourceIR.data?.issues.map((issue) => issue.code) ?? [])],
      diagnostics: output?.diagnostics
    }
    writeFileSync(evidencePath('task-27-real-' + _index + '-' + Date.now() + '.json'), JSON.stringify(evidence, null, 2) + '\n')
    expect(frozenUnchanged).toBe(true)
    expect(failure).toBeNull()
    expect(missing).toEqual([])
  },
  700000
)

const negativeEnabled = enabled && process.env.JIWEI_DOCUMENT_NEGATIVE === '1'
it.runIf(negativeEnabled)(
  'shares one component reservation through canonical filesystem aliases',
  async () => {
    const { nativeStore } = documentComponent()
    const alias = join(fixture.root, 'component-alias')
    symlinkSync(nativeStore.root, alias)
    try {
      const throughAlias = new DocumentRuntimeStore(alias, 'native')
      const lease = await throughAlias.acquire()
      try {
        await expect(nativeStore.acquire()).rejects.toThrow('DOCUMENT_WORKER_BUSY')
        await expect(nativeStore.remove()).rejects.toThrow('RESOURCE_BUSY')
        await lease.assertCurrent()
      } finally {
        await lease.release()
      }
    } finally {
      rmSync(alias)
    }
  },
  120000
)
it.runIf(negativeEnabled)(
  'rejects missing resources and unrecognized recipe or profile before any child spawn',
  async () => {
    await stopJobsAndWait()
    const original = readRecipeSelection(db, 'document-v1'),
      component = documentComponent(),
      path = join(component.nativeStore.root, NATIVE_DOCUMENT_PROFILE.inventoryHash, 'package.json'),
      backup = path + '.test-preserved'
    fixture.childPid = 0
    renameSync(path, backup)
    try {
      const id = enqueue('document-parse', { sourceId: 'native-document' })
      startJobs()
      await expect(waitDone(id)).rejects.toThrow('RESOURCE_')
      expect(fixture.childPid).toBe(0)
    } finally {
      await stopJobsAndWait()
      renameSync(backup, path)
    }
    const wrong = registerRecipe(db, {
      ...original.config,
      algorithm: 'unrecognized-document'
    })
    selectRecipe(db, 'document-v1', wrong.id)
    try {
      const id = enqueue('document-parse', { sourceId: 'native-document' })
      startJobs()
      await expect(waitDone(id)).rejects.toThrow('RECIPE_UNAVAILABLE')
      expect(fixture.childPid).toBe(0)
    } finally {
      await stopJobsAndWait()
      selectRecipe(db, 'document-v1', original.id)
    }
    const wrongProfileId = uuidv7()
    db.prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,model_hash,grammar_hash,runtime_capabilities,profile_hash,created_at) SELECT ?,engine,package_version,model_hash,grammar_hash,'{}',?,created_at FROM parser_profiles WHERE id=?"
    ).run(wrongProfileId, 'f'.repeat(64), original.config.parserProfileId)
    const wrongProfileRecipe = registerRecipe(db, {
      ...original.config,
      parserProfileId: wrongProfileId
    })
    selectRecipe(db, 'document-v1', wrongProfileRecipe.id)
    try {
      const id = enqueue('document-parse', { sourceId: 'native-document' })
      startJobs()
      await expect(waitDone(id)).rejects.toThrow('PARSER_PROFILE_UNAVAILABLE')
      expect(fixture.childPid).toBe(0)
    } finally {
      await stopJobsAndWait()
      selectRecipe(db, 'document-v1', original.id)
    }
  },
  700000
)
it.runIf(negativeEnabled).each(['source-hash', 'protocol', 'duplicate', 'crash', 'scratch-limit', 'cpu-limit'])(
  'rejects actual native child failure %s without a late success or live resource lease',
  async (fault) => {
    fixture.captureGenerated = true
    fixture.fault = fault
    fixture.childPid = 0
    try {
      const id = enqueue('document-parse', { sourceId: 'native-document' })
      startJobs()
      await expect(waitDone(id)).rejects.toThrow(/^DOCUMENT_/)
      const row = db.prepare('SELECT result FROM jobs WHERE id=?').get(id) as {
        result: string | null
      }
      expect(row.result).toBeNull()
      expect(fixture.childPid).toBeGreaterThan(0)
      expect(() => process.kill(fixture.childPid, 0)).toThrow()
      expect(readdirSync(documentComponent().store.root).filter((name) => name.startsWith('lease-'))).toEqual([])
    } finally {
      fixture.fault = 'none'
    }
  },
  700000
)
it.runIf(negativeEnabled)(
  'cancels a live protocol-waiting child through actual queue lease and reaps before releasing resources',
  async () => {
    fixture.captureGenerated = true
    fixture.fault = 'hold'
    fixture.childPid = 0
    try {
      const id = enqueue('document-parse', { sourceId: 'native-document' })
      startJobs()
      await vi.waitFor(() => expect(fixture.childPid).toBeGreaterThan(0), {
        timeout: 30000,
        interval: 20
      })
      cancelJob(id)
      await stopJobsAndWait()
      const row = db.prepare('SELECT status,result FROM jobs WHERE id=?').get(id) as { status: string; result: string | null }
      expect(row.status).toBe('canceled')
      expect(row.result).toBeNull()
      expect(() => process.kill(fixture.childPid, 0)).toThrow()
      expect(readdirSync(documentComponent().store.root).filter((name) => name.startsWith('lease-'))).toEqual([])
    } finally {
      fixture.fault = 'none'
    }
  },
  700000
)
it.runIf(negativeEnabled)(
  'holds one pipeline reservation across live child handoff and both component stores',
  async () => {
    const { nativeStore, store } = documentComponent(),
      lease = await nativeStore.acquire()
    const child = spawn('/bin/sleep', ['30'])
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    try {
      expect(child.pid).toBeGreaterThan(0)
      lease.bindChild(child.pid!)
      await expect(lease.release()).rejects.toThrow('RESOURCE_WORKER_LIVE')
      await expect(lease.selectEngine('docling')).rejects.toThrow('RESOURCE_WORKER_LIVE')
      for (const owner of [nativeStore, store]) {
        await expect(owner.acquire()).rejects.toThrow('DOCUMENT_WORKER_BUSY')
        await expect(owner.remove()).rejects.toThrow('RESOURCE_BUSY')
        await expect(owner.installPrepared('/not-an-input')).rejects.toThrow('RESOURCE_BUSY')
      }
      child.kill('SIGKILL')
      await closed
      await lease.selectEngine('docling')
      expect(lease.inventoryHash).toBe(DOCUMENT_PROFILE.inventoryHash)
      const markers = readdirSync(store.root).filter((name) => name.startsWith('lease-'))
      expect(markers).toHaveLength(1)
      expect(JSON.parse(readFileSync(join(store.root, markers[0]), 'utf8'))).toEqual({ ownerPid: process.pid, workerPid: null })
      await expect(nativeStore.acquire()).rejects.toThrow('DOCUMENT_WORKER_BUSY')
      await expect(nativeStore.remove()).rejects.toThrow('RESOURCE_BUSY')
      await lease.selectEngine('native')
      expect(lease.inventoryHash).toBe(NATIVE_DOCUMENT_PROFILE.inventoryHash)
      await lease.assertCurrent()
    } finally {
      child.kill('SIGKILL')
      await closed
      await lease.release()
    }
    // A real exited PID with no bound successor cannot prove that a spawn did
    // not happen before the owner died. Recovery remains explicitly fail closed.
    const marker = join(store.root, 'lease-generated-recovery-probe')
    writeFileSync(marker, JSON.stringify({ ownerPid: child.pid, workerPid: null }), { flag: 'wx' })
    try {
      await expect(store.acquire()).rejects.toThrow('RESOURCE_LEASE_RECOVERY_REQUIRED')
      await expect(nativeStore.remove()).rejects.toThrow('RESOURCE_BUSY')
      expect(existsSync(marker)).toBe(true)
    } finally {
      rmSync(marker)
    }
  },
  700000
)
it.runIf(negativeEnabled)(
  'keeps the same resource owner exclusive and rejects changed or missing component bytes',
  async () => {
    const { nativeStore: store } = documentComponent(),
      lease = await store.acquire()
    try {
      await expect(store.acquire()).rejects.toThrow('DOCUMENT_WORKER_BUSY')
      await expect(store.remove()).rejects.toThrow('RESOURCE_BUSY')
      await expect(store.installPrepared('/not-an-input')).rejects.toThrow('RESOURCE_BUSY')
    } finally {
      await lease.release()
    }
    const path = join(store.root, NATIVE_DOCUMENT_PROFILE.inventoryHash, 'package.json'),
      original = readFileSync(path)
    try {
      chmodSync(path, 0o600)
      writeFileSync(path, Buffer.from('tampered'))
      await expect(store.acquire()).rejects.toThrow('RESOURCE_HASH_MISMATCH')
    } finally {
      writeFileSync(path, original)
      chmodSync(path, 0o444)
    }
    const recovered = await store.acquire()
    await recovered.release()
    expect(readdirSync(store.root).filter((name) => name.startsWith('lease-'))).toEqual([])
  },
  700000
)
it.runIf(negativeEnabled)(
  'denies private and AI-excluded sources before capture and refuses the legacy preview authority',
  async () => {
    fixture.childPid = 0
    db.prepare("UPDATE sources SET space='attachment' WHERE id='native-document'").run()
    try {
      expect(() => enqueue('document-parse', { sourceId: 'native-document' })).toThrow('SOURCE_UNAUTHORIZED')
    } finally {
      db.prepare("UPDATE sources SET space='library' WHERE id='native-document'").run()
    }
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='native-document'").run()
    try {
      expect(() => enqueue('document-parse', { sourceId: 'native-document' })).toThrow('SOURCE_UNAUTHORIZED')
    } finally {
      db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='native-document'").run()
    }
    registerJobKind('document-wrong-preview-authority', {
      title: () => '',
      maxAttempts: 1,
      input: () => ({
        kind: 'local-preview',
        root: {
          vaultId: 'vault',
          entityType: 'source',
          entityId: 'native-document'
        },
        recipe: { parseVersion: 1, worker: 'legacy' }
      }),
      async run(_p, ctx) {
        return await parseDocumentJob({ connection: db, vaultId: 'vault' }, ctx, documentComponent())
      }
    })
    const id = enqueue('document-wrong-preview-authority', {})
    startJobs()
    await expect(waitDone(id)).rejects.toThrow('DOCUMENT_JOB_AUTHORITY_REQUIRED')
    expect(fixture.childPid).toBe(0)
  },
  700000
)
it.runIf(negativeEnabled)(
  'revokes a live source grant and kills the waiting child before it can publish',
  async () => {
    fixture.fault = 'hold'
    fixture.childPid = 0
    try {
      const id = enqueue('document-parse', { sourceId: 'native-document' })
      startJobs()
      await vi.waitFor(() => expect(fixture.childPid).toBeGreaterThan(0), {
        timeout: 30000,
        interval: 20
      })
      db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='native-document'").run()
      await expect(waitDone(id)).rejects.toThrow()
      expect(() => process.kill(fixture.childPid, 0)).toThrow()
      expect(
        (
          db.prepare('SELECT result FROM jobs WHERE id=?').get(id) as {
            result: string | null
          }
        ).result
      ).toBeNull()
    } finally {
      fixture.fault = 'none'
      db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='native-document'").run()
    }
  },
  700000
)

it.runIf(enabled && process.env.JIWEI_CODE_INTEGRATION === '1')(
  'runs the real registered code producer and its typed queue path with original CST facts and metadata-only results',
  async () => {
    type CodeApi = {
      registerCodeParseJob(): void
      configureInstalledCodeParser(opened: { connection: Database.Database; vaultId: string }): Promise<string>
      parseCodeJob(
        opened: { connection: Database.Database; vaultId: string },
        ctx: JobContext,
        component: ReturnType<typeof documentComponent>
      ): Promise<{
        artifact: import('../nativeDocument').NativeDocumentArtifact
        sourceIR: import('../../../../shared/ragCore').SourceIRResult
        semanticUnits: import('../../../../shared/ragCore').SemanticUnitResult
        diagnostics: { profileHash: string }
      }>
    }
    const loading = vi.importActual<CodeApi>('../codeJobs')
    await expect(loading).resolves.toMatchObject({
      registerCodeParseJob: expect.any(Function),
      configureInstalledCodeParser: expect.any(Function),
      parseCodeJob: expect.any(Function)
    })
    const api = await loading,
      opened = { connection: db, vaultId: 'vault' }
    await api.configureInstalledCodeParser(opened)
    api.registerCodeParseJob()
    const bytes = Buffer.from(
      '\ufeff# GENERATED_CODE_SENTINEL 😀\r\n# measured function\r\ndef 长函数(value):\r\n' +
        Array.from({ length: 360 }, (_, index) => `    value += ${index}`).join('\r\n') +
        '\r\n    return value\r\n'
    )
    const hash = createHash('sha256').update(bytes).digest('hex'),
      folder = join(fixture.root, 'vault', 'assets', hash.slice(0, 2), hash.slice(2, 4))
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, hash + '.py'), bytes)
    db.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES(?,'py',?,1)").run(hash, bytes.length)
    db.prepare(
      "INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES('code-fixture','Syntax fixture','file',?,1,1,1)"
    ).run(hash)
    const id = enqueue('code-parse', { sourceId: 'code-fixture' })
    startJobs()
    const job = await waitDone(id),
      metadata = JSON.parse(job.result)
    expect(metadata).toMatchObject({
      status: 'partial',
      sourceHash: hash,
      reasonCode: 'CODE_SOURCE_COVERAGE_UNVERIFIED'
    })
    expect(job.result).not.toMatch(/GENERATED_CODE_SENTINEL|orderedSpans|code_symbol/)
    let output: Awaited<ReturnType<CodeApi['parseCodeJob']>> | undefined
    registerJobKind('code-fixture-producer', {
      title: () => '',
      input: () => ({
        kind: 'parser',
        root: {
          vaultId: 'vault',
          entityType: 'source',
          entityId: 'code-fixture'
        },
        recipeSelector: 'code-v1'
      }),
      async run(_payload, ctx) {
        expect(ctx.inputGuard).toBeDefined()
        expect(ctx.executionLease).toBeDefined()
        output = await api.parseCodeJob(opened, ctx, documentComponent())
        return { count: output.sourceIR.data?.nodes.length }
      }
    })
    const typedId = enqueue('code-fixture-producer', {})
    await waitDone(typedId)
    expect(output?.artifact.version).toBe('native-input-v2')
    expect(output?.sourceIR.data?.formatFamily).toBe('code')
    const ir = output!.sourceIR.data!,
      units = output!.semanticUnits.data!
    const symbol = units.find(
      (unit) =>
        unit.kind === 'code_symbol' && unit.nativeRefs.some((span) => span.location.kind === 'code' && span.location.symbol === '长函数')
    )!
    expect(symbol).toBeDefined()
    expect(ir.nodes.find((node) => node.id === symbol.orderedSpans[0].unitId)!.text).toContain('value += 359')
    expect(ir.issues.some((issue) => issue.code === 'SYNTAX_UNAVAILABLE')).toBe(false)
    expect(
      createHash('sha256')
        .update(readFileSync(join(folder, hash + '.py')))
        .digest('hex')
    ).toBe(hash)
    expect(readdirSync(documentComponent().store.root).filter((name) => name.startsWith('lease-'))).toEqual([])
    expect(readdirSync(join(documentComponent().store.root, 'jobs'))).toEqual([])
    writeFileSync(
      evidencePath('task-29-actual-code-producer.json'),
      JSON.stringify(
        {
          metadata,
          typed: { nodes: ir.nodes.length, units: units.length },
          sourceHash: hash,
          profileHash: output!.diagnostics.profileHash,
          diagnostics: output!.diagnostics
        },
        null,
        2
      ) + '\n'
    )
  },
  240000
)

function codeSource(extension: string, bytes: Buffer) {
  const hash = createHash('sha256').update(bytes).digest('hex'),
    folder = join(fixture.root, 'vault', 'assets', hash.slice(0, 2), hash.slice(2, 4)),
    sourceId = uuidv7(),
    path = join(folder, hash + '.' + extension)
  mkdirSync(folder, { recursive: true })
  writeFileSync(path, bytes)
  db.prepare('INSERT OR IGNORE INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(hash, extension, bytes.length)
  db.prepare("INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES(?,'Code evidence','file',?,1,1,1)").run(
    sourceId,
    hash
  )
  return { sourceId, hash, path }
}
function noCodeRemainder() {
  expect(readdirSync(documentComponent().store.root).filter((name) => name.startsWith('lease-'))).toEqual([])
  expect(readdirSync(join(documentComponent().store.root, 'jobs'))).toEqual([])
}
const codeEnabled = enabled && process.env.JIWEI_CODE_INTEGRATION === '1'
it.runIf(codeEnabled)(
  'uses actual code producers for admitted grammars, structured records, whole log events and truthful unsupported encoding or syntax',
  async () => {
    const api = await vi.importActual<typeof import('../codeJobs')>('../codeJobs'),
      opened = { connection: db, vaultId: 'vault' }
    await api.configureInstalledCodeParser(opened)
    let output: Awaited<ReturnType<typeof api.parseCodeJob>> | undefined
    registerJobKind<{ sourceId: string }>('code-matrix-producer', {
      title: () => '',
      maxAttempts: 1,
      input: ({ sourceId }) => ({
        kind: 'parser',
        root: { vaultId: 'vault', entityType: 'source', entityId: sourceId },
        recipeSelector: 'code-v1'
      }),
      async run(_payload, ctx) {
        output = await api.parseCodeJob(opened, ctx, documentComponent())
        return { nodes: output.sourceIR.data?.nodes.length }
      }
    })
    const cases = [
      {
        ext: 'js',
        text: '// observed comment\nfunction longJs(value) {\n' + '  value += 1;\n'.repeat(240) + '  return value;\n}',
        symbol: 'longJs'
      },
      {
        ext: 'ts',
        text: 'export function typed(value: number): number {\n' + '  value += 1;\n'.repeat(240) + '  return value;\n}',
        symbol: 'typed'
      },
      {
        ext: 'tsx',
        text: 'export const View = (props: {value: string}) => <div>{props.value}</div>;',
        symbol: 'View'
      },
      {
        ext: 'py',
        text: 'def broken(:\n  return (\n',
        issue: 'CST_SYNTAX_ERRORS_PRESENT'
      },
      {
        ext: 'json',
        text: '{"rows":[{"id":"first","v":0},{"id":"last","v":false}],"dup":1,"dup":2}',
        issue: 'DUPLICATE_FIELD_KEY',
        records: 2
      },
      {
        ext: 'yaml',
        text: 'rows:\n  - id: first\n    v: 0\n  - id: last\n    v: false\ntagged: !private literal\n',
        issue: 'CUSTOM_TAG_NOT_EXECUTED',
        records: 2
      },
      {
        ext: 'xml',
        text: '<rows><row id="first"><v>0</v></row><row id="last"><v>1</v></row></rows>',
        issue: 'XML_SOURCE_OFFSETS_UNAVAILABLE',
        records: 3
      },
      {
        ext: 'log',
        text: '2026-10-28T00:00:00Z ERROR begin\n' + '  at generatedFrame\n'.repeat(240) + 'TAIL_STACK\n2026-10-28T00:00:01Z INFO next\n',
        records: 2
      },
      {
        ext: 'c',
        text: 'int unknown_grammar() { return 0; }',
        issue: 'SYNTAX_UNAVAILABLE'
      },
      {
        ext: 'py',
        bytes: Buffer.from([0x23, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0a]),
        issue: 'SYNTAX_UNAVAILABLE'
      },
      { ext: 'py', text: '', issue: 'SYNTAX_UNAVAILABLE' }
    ]
    const evidence = []
    for (const sample of cases) {
      output = undefined
      const bytes = sample.bytes ?? Buffer.from(sample.text!),
        source = codeSource(sample.ext, bytes)
      startJobs()
      await waitDone(enqueue('code-matrix-producer', { sourceId: source.sourceId }))
      expect(output, sample.ext).toBeDefined()
      const ir = output!.sourceIR.data!,
        units = output!.semanticUnits.data!
      expect(output!.sourceIR.status).toBe('partial')
      expect(ir.snapshotHash).toBe(source.hash)
      if (sample.symbol) {
        const unit = units.find(
          (unit) =>
            unit.kind === 'code_symbol' &&
            unit.nativeRefs.some((ref) => ref.location.kind === 'code' && ref.location.symbol === sample.symbol)
        )!
        expect(unit, sample.symbol).toBeDefined()
        const text = ir.nodes.find((node) => node.id === unit.orderedSpans[0].unitId)!.text!
        expect(text).toContain(sample.ext === 'tsx' ? '<div>{props.value}</div>' : 'return value;')
        expect(text.length).toBeGreaterThan(sample.ext === 'tsx' ? 30 : 3000)
      }
      if (sample.issue)
        expect(
          ir.issues.map((issue) => issue.code),
          sample.ext
        ).toContain(sample.issue)
      if (sample.records)
        expect(
          units.filter((unit) => unit.kind === 'record'),
          sample.ext
        ).toHaveLength(sample.records)
      if (sample.ext === 'log') {
        const event = units.find((unit) => unit.kind === 'record')!
        expect(ir.nodes.find((node) => node.id === event.orderedSpans[0].unitId)!.text).toContain('TAIL_STACK')
      }
      expect(createHash('sha256').update(readFileSync(source.path)).digest('hex')).toBe(source.hash)
      noCodeRemainder()
      evidence.push({
        extension: sample.ext,
        sourceHash: source.hash,
        nodes: ir.nodes.length,
        units: units.length,
        issues: ir.issues.map((issue) => issue.code),
        diagnostics: output!.diagnostics
      })
      writeFileSync(evidencePath('task-29-actual-code-matrix.json'), JSON.stringify(evidence, null, 2) + '\n')
    }
  },
  600000
)

it.runIf(codeEnabled)(
  'preserves the actual code CST node bound failure without turning a safe parser limit into a protocol failure',
  async () => {
    const api = await vi.importActual<typeof import('../codeJobs')>('../codeJobs')
    await api.configureInstalledCodeParser({
      connection: db,
      vaultId: 'vault'
    })
    api.registerCodeParseJob()
    const source = codeSource('py', Buffer.from('value = 1\n'.repeat(24000))),
      id = enqueue('code-parse', { sourceId: source.sourceId })
    startJobs()
    await expect(waitDone(id)).rejects.toThrow('DOCUMENT_DOCUMENT_CST_NODE_LIMIT_CONVERT_VALUEERROR')
    expect(
      (
        db.prepare('SELECT result FROM jobs WHERE id=?').get(id) as {
          result: string | null
        }
      ).result
    ).toBeNull()
    expect(createHash('sha256').update(readFileSync(source.path)).digest('hex')).toBe(source.hash)
    noCodeRemainder()
  },
  180000
)

it.runIf(codeEnabled)(
  'rejects actual code recipe, profile and resource failures before spawn and live stale, revoked or canceled attempts before publication',
  async () => {
    const api = await vi.importActual<typeof import('../codeJobs')>('../codeJobs'),
      opened = { connection: db, vaultId: 'vault' }
    await stopJobsAndWait()
    await api.configureInstalledCodeParser(opened)
    api.registerCodeParseJob()
    const source = codeSource('py', Buffer.from('def guarded():\n    return 1\n')),
      recipe = readRecipeSelection(db, 'code-v1'),
      wrong = registerRecipe(db, {
        ...recipe.config,
        algorithm: 'unknown-code'
      })
    selectRecipe(db, 'code-v1', wrong.id)
    fixture.childPid = 0
    try {
      startJobs()
      await expect(waitDone(enqueue('code-parse', { sourceId: source.sourceId }))).rejects.toThrow('RECIPE_UNAVAILABLE')
      expect(fixture.childPid).toBe(0)
    } finally {
      await stopJobsAndWait()
      selectRecipe(db, 'code-v1', recipe.id)
    }
    const wrongProfileId = uuidv7()
    db.prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,model_hash,grammar_hash,runtime_capabilities,profile_hash,created_at) SELECT ?,engine,package_version,model_hash,grammar_hash,'{}',?,created_at FROM parser_profiles WHERE id=?"
    ).run(wrongProfileId, 'f'.repeat(64), recipe.config.parserProfileId)
    const wrongProfileRecipe = registerRecipe(db, {
      ...recipe.config,
      parserProfileId: wrongProfileId
    })
    selectRecipe(db, 'code-v1', wrongProfileRecipe.id)
    try {
      startJobs()
      await expect(waitDone(enqueue('code-parse', { sourceId: source.sourceId }))).rejects.toThrow('PARSER_PROFILE_UNAVAILABLE')
      expect(fixture.childPid).toBe(0)
    } finally {
      await stopJobsAndWait()
      selectRecipe(db, 'code-v1', recipe.id)
    }
    const path = join(
        documentComponent().store.root,
        DOCUMENT_PROFILE.inventoryHash,
        'runtime/lib/python3.12/site-packages/tree_sitter_python/__init__.py'
      ),
      backup = join(fixture.root, 'code-grammar-preserved'),
      original = readFileSync(path)
    for (const fault of ['missing', 'tampered']) {
      fixture.childPid = 0
      if (fault === 'missing') renameSync(path, backup)
      else {
        chmodSync(path, 0o600)
        writeFileSync(path, 'tampered')
      }
      try {
        startJobs()
        await expect(waitDone(enqueue('code-parse', { sourceId: source.sourceId }))).rejects.toThrow(
          fault === 'missing' ? 'RESOURCE_MISSING' : 'RESOURCE_HASH_MISMATCH'
        )
        expect(fixture.childPid).toBe(0)
      } finally {
        await stopJobsAndWait()
        if (fault === 'missing') renameSync(backup, path)
        else {
          writeFileSync(path, original)
          chmodSync(path, 0o444)
        }
      }
    }
    for (const fault of ['stale', 'revoked', 'canceled']) {
      fixture.fault = 'hold'
      fixture.childPid = 0
      try {
        const id = enqueue('code-parse', { sourceId: source.sourceId })
        startJobs()
        await vi.waitFor(() => expect(fixture.childPid).toBeGreaterThan(0), {
          timeout: 30000,
          interval: 20
        })
        if (fault === 'stale') db.prepare('UPDATE sources SET title=? WHERE id=?').run('Changed after spawn', source.sourceId)
        else if (fault === 'revoked') db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(source.sourceId)
        else cancelJob(id)
        if (fault === 'canceled') await stopJobsAndWait()
        else await expect(waitDone(id)).rejects.toThrow()
        await stopJobsAndWait()
        expect(() => process.kill(fixture.childPid, 0)).toThrow()
        const job = db.prepare('SELECT status,result FROM jobs WHERE id=?').get(id) as { status: string; result: string | null }
        expect(job).toEqual({
          status: fault === 'canceled' ? 'canceled' : 'failed',
          result: null
        })
        noCodeRemainder()
      } finally {
        fixture.fault = 'none'
        db.prepare('UPDATE sources SET ai_excluded=0 WHERE id=?').run(source.sourceId)
      }
    }
    expect(createHash('sha256').update(readFileSync(source.path)).digest('hex')).toBe(source.hash)
    noCodeRemainder()
  },
  600000
)
