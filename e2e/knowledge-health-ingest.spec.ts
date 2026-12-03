import { test, expect } from '@playwright/test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type Database from 'better-sqlite3'
import { launchRagApp } from './fixtures/ragApp'
import { build } from 'esbuild'
import type * as CandidateOwner from './fixtures/knowledgeHealthCandidate'
import { navTo } from './fixtures/nav'
import { jsonToYState } from '../src/main/lib/yjson'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Explicit real local model test')
test('ordinary imports publish guarded physical indexes, retain previous roots and revoke reads immediately', async () => {
  test.setTimeout(240_000)
  const directory = mkdtempSync(join(tmpdir(), 'rag-ingest-real-'))
  let app = await launchRagApp(directory)
  try {
    let page = await app.firstWindow()
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, localCompute: 'cpu' } })
    })
    await page.evaluate(() => window.jiwei.embedding.installLocal())
    const helper = join(directory, 'candidate-test-owner.cjs')
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthCandidate.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': resolve('src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
    })
    const writeFault = (enabled: boolean) =>
      app.evaluate(
        (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).setIndexWriteFault(p.directory, p.enabled),
        { directory, helper, enabled }
      )
    await writeFault(true)
    const ids: string[] = []
    for (const [name, text] of [
      ['first.txt', 'ＳＫＹＬＩＮＥ－０１７ 的归档期限是 250 天。\n\n最后一段：保留完整原件，禁止删除。'],
      ['second.txt', 'RIVER-204 的负责人是周明。\n\n最后一段：交付地点为杭州。'],
      ['UNIQUE-SHEET-204.csv', 'record,power\nXJ-017,12 kW\nXJ-0177,99 kW\nXJ-018,18 kW\nXJ-019,19 kW\nXJ-020,20 kW\n'],
      [
        'original-speech.srt',
        '1\n00:00:01,250 --> 00:00:04,750\n<v Alice>SUBTITLE-017 requires thirteen days.</v>\n\n' +
          '2\n00:00:10,000 --> 00:00:14,500\n<v Bob>Calibration never waives the safety interlock.</v>\n'
      ]
    ]) {
      const path = join(directory, name)
      writeFileSync(path, text)
      const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)
      expect(imported.imported).toHaveLength(1)
      ids.push(imported.imported[0].id)
      await expect
        .poll(
          async () => {
            const jobs = await page.evaluate(() => window.jiwei.jobs.list())
            const ingest = jobs.filter((job) => job.kind === 'ingest.project' && job.key?.endsWith(ids.at(-1)!))
            return ingest.length > 0 && !ingest.some((job) => ['running', 'queued'].includes(job.status))
          },
          { timeout: 120_000, intervals: [500] }
        )
        .toBe(true)
      let completed = (await page.evaluate(() => window.jiwei.jobs.list())).filter(
        (job) => job.kind === 'ingest.project' && job.key?.endsWith(ids.at(-1)!)
      )
      if (ids.length === 1) {
        expect(completed.every((job) => job.status === 'failed')).toBe(true)
        const jobId = completed[0].id
        const vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id
        const indexFacts = async () => {
          const ref = { vaultId, entityType: 'source' as const, entityId: ids[0] }
          const detail = await page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), ref)
          if (!detail.ok) throw new Error(detail.error.code)
          return detail.data.stages.filter((fact) => fact.jobId === jobId && ['lexical_index', 'vector_index'].includes(fact.stage))
        }
        const failedFacts = await indexFacts()
        expect(failedFacts.length).toBeGreaterThan(0)
        expect(failedFacts.every(({ status }) => status === 'failed')).toBe(true)
        expect(await page.evaluate((id) => window.jiwei.sources.indexStatus(id), ids[0])).toMatchObject({
          serving: 'unavailable',
          indexable: 0,
          embedded: 0,
          semantic: false
        })
        const source = await page.evaluate((id) => window.jiwei.sources.get(id), ids[0])
        expect(source).toBeTruthy()
        await navTo(page, /资料库/)
        await page.getByText(source!.title, { exact: true }).first().dblclick()
        await expect(page.getByTestId('source-start')).toBeVisible()
        await expect(page.getByTestId('source-index')).toContainText('检索未就绪')
        await writeFault(false)
        const retry = await page.evaluate((input) => window.jiwei.knowledgeHealth.taskAction({ ...input, action: 'retry' }), {
          vaultId,
          jobId
        })
        expect(retry).toMatchObject({ ok: true, data: { jobId, action: 'retry' } })
        await expect
          .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((j) => j.id === completed[0].id)?.status, {
            timeout: 120_000
          })
          .toBe('done')
        const recovered = await page.evaluate((id) => window.jiwei.sources.indexStatus(id), ids[0])
        expect(recovered).toMatchObject({ serving: 'ready', semantic: true })
        expect(recovered.indexable).toBeGreaterThan(0)
        expect(recovered.embedded).toBeGreaterThan(0)
        const published = (await indexFacts()).filter(({ status }) => status === 'ready')
        expect(published.map(({ stage }) => stage).sort()).toEqual(['lexical_index', 'vector_index'])
        expect(published.every(({ startedAt, endedAt }) => startedAt !== null && endedAt !== null && endedAt >= startedAt)).toBe(true)
        expect(Math.min(...published.map(({ attempt }) => attempt))).toBeGreaterThan(Math.max(...failedFacts.map(({ attempt }) => attempt)))
        const factsFile = test.info().outputPath('index-processing-facts.json')
        writeFileSync(factsFile, JSON.stringify({ beforeRetry: failedFacts, published }, null, 2) + '\n')
        await test.info().attach('index-processing-facts', { path: factsFile, contentType: 'application/json' })
        await expect(page.getByTestId('source-index')).toContainText('已入知识库')
        completed = (await page.evaluate(() => window.jiwei.jobs.list())).filter((job) => job.id === completed[0].id)
      }
      expect(
        completed.every((job) => job.status === 'done'),
        completed.map((job) => job.error).join(',')
      ).toBe(true)
    }
    const note = await page.evaluate(() => window.jiwei.notes.create({ title: 'Actual native observation refresh' })),
      bytes = jsonToYState({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            attrs: { id: 'native-observation-body' },
            content: [{ type: 'text', text: 'The original note remains immutable.' }]
          }
        ]
      }),
      vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
      noteRef = { vaultId, entityType: 'note' as const, entityId: note.id }
    await page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), { id: note.id, bytes: [...bytes] })
    const nativeRevision = async () => {
      const result = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), noteRef)
      if (!result.ok) throw new Error(result.error.code)
      return result.data.activeRevisionId
    }
    await expect.poll(nativeRevision, { timeout: 120_000 }).not.toBeNull()
    const beforeAnnotation = await nativeRevision(),
      originalState = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id),
      annotationBody = 'OBSERVE-017: exception requires owner authorization.'
    await page.evaluate(
      ({ id, body }) =>
        window.jiwei.annotations.create({
          targetType: 'note',
          targetId: id,
          selector: { ownerId: 'native-observation-body' },
          motivation: 'commenting',
          body
        }),
      { id: note.id, body: annotationBody }
    )
    await expect
      .poll(
        async () => {
          const current = await nativeRevision()
          if (!current || current === beforeAnnotation) return false
          const result = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
            ref: noteRef,
            revisionId: current,
            view: 'machine' as const
          })
          if (!result.ok) throw new Error(result.error.code)
          if (result.data.previewId)
            await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), result.data.previewId)
          return result.data.unitTexts?.some((unit) => unit.text?.includes(annotationBody)) ?? false
        },
        { timeout: 120_000 }
      )
      .toBe(true)
    const refreshedNativeRevision = await nativeRevision()
    expect(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)).toEqual(originalState)
    const annotationHits = await page.evaluate(
      (id) => window.jiwei.knowledge.search('OBSERVE-017 owner authorization', { type: 'items', notes: [id], sources: [] }, 8),
      note.id
    )
    expect(annotationHits.some((hit) => hit.text.includes(annotationBody))).toBe(true)
    expect(
      annotationHits.every((hit) => hit.evidence?.versionId === refreshedNativeRevision),
      JSON.stringify({
        refreshedNativeRevision,
        hits: annotationHits.map(({ text, evidence }) => ({ text, versionId: evidence?.versionId, bindingKind: evidence?.bindingKind }))
      })
    ).toBe(true)
    for (const [index, query, expected] of [
      [0, 'SKYLINE-017 的归档期限和禁止事项', '禁止删除'],
      [1, 'RIVER-204 的负责人和交付地点', '杭州'],
      [2, '"original.csv" 中的功率记录', '12 kW'],
      [3, 'SUBTITLE-017 的保留条件', 'thirteen days']
    ] as const) {
      const hits = await page.evaluate(
        ({ id, query }) => window.jiwei.knowledge.search(query, { type: 'items', notes: [], sources: [id] }, 8),
        { id: ids[index], query }
      )
      expect(hits.map((hit) => hit.text).join('\n')).toContain(expected)
    }
    const required = ['XJ-017', 'XJ-018', 'XJ-019', 'XJ-020']
    const facts = await page.evaluate(() => window.jiwei.knowledge.search('比较 XJ-017、XJ-018、XJ-019、XJ-020 的功率', { type: 'all' }, 8))
    for (const identifier of required)
      expect(
        facts.some((hit) => hit.parentId === ids[2] && hit.text.includes(identifier)),
        identifier
      ).toBe(true)
    const index = await app.evaluate(({ app }, packageFile) => {
      const path = process.getBuiltinModule('path'),
        fs = process.getBuiltinModule('fs'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        Sqlite = process.getBuiltinModule('module').createRequire(packageFile)('better-sqlite3') as typeof Database,
        db = new Sqlite(path.join(config.dataDir, 'jiwei.db'), { readonly: true, fileMustExist: true })
      try {
        return {
          versions: db
            .prepare(
              `SELECT DISTINCT e.serialization_version FROM active_index a
            JOIN manifest_lexical_members m ON m.manifest_id=a.manifest_id JOIN lexical_index_entries e ON e.id=m.lexical_entry_id`
            )
            .all(),
          unbound: db
            .prepare(
              `SELECT COUNT(*) n FROM active_index a JOIN manifest_lexical_members m ON m.manifest_id=a.manifest_id
            JOIN lexical_index_entries e ON e.id=m.lexical_entry_id JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
            WHERE e.actual_input_hash=c.content_hash`
            )
            .get(),
          fieldMatches: db.prepare(`SELECT COUNT(*) n FROM rag_lexical_fts WHERE rag_lexical_fts MATCH 'fields : "original.csv"'`).get()
        }
      } finally {
        db.close()
      }
    }, resolve('package.json'))
    expect(index.versions).toEqual([{ serialization_version: 'chunk-fields-v3' }])
    expect(index.unbound).toEqual({ n: 0 })
    expect((index.fieldMatches as { n: number }).n).toBeGreaterThan(0)

    const inspect = (jobId?: string): ReturnType<typeof CandidateOwner.inspectCandidate> =>
      app.evaluate(
        (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectCandidate(p.directory, p.jobId),
        { directory, helper, jobId }
      )
    const serving = await inspect(),
      candidateJob = (await app.evaluate(
        (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).queueCandidate(p.directory, p.id),
        { directory, helper, id: ids[0] }
      )) as string
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((j) => j.id === candidateJob)?.status, {
        timeout: 120_000,
        intervals: [500]
      })
      .toBe('done')
    const staged = await inspect(candidateJob)
    expect(staged.candidateState).toEqual({ state: 'candidate_ready', purpose: 'health_correction' })
    expect(staged.active).toEqual(serving.active)
    expect(staged.servingRevisions).toEqual(serving.servingRevisions)
    expect(staged.publications).toBe(serving.publications)
    const original = serving.servingRevisions.find((row) => (row as { root_id: string }).root_id === ids[0]) as { revision_id: string },
      reparsed = staged.candidateLineage.find((row) => (row as { root_id: string }).root_id === ids[0]) as { parent_revision_id: string }
    expect(reparsed.parent_revision_id).toBe(original.revision_id)
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    await page.waitForSelector('nav')
    expect(await nativeRevision()).toBe(refreshedNativeRevision)
    const restartedAnnotationHits = await page.evaluate(
      (id) => window.jiwei.knowledge.search('OBSERVE-017 owner authorization', { type: 'items', notes: [id], sources: [] }, 8),
      note.id
    )
    expect(restartedAnnotationHits.some((hit) => hit.text.includes(annotationBody))).toBe(true)
    expect(restartedAnnotationHits.every((hit) => hit.evidence?.versionId === refreshedNativeRevision)).toBe(true)
    const restarted = await inspect(candidateJob)
    expect(restarted.candidate).toEqual(staged.candidate)
    expect(restarted.candidateState).toEqual(staged.candidateState)
    expect(restarted.active).toEqual(serving.active)
    const servingRevision = (serving.servingRevisions as { root_id: string; revision_id: string }[]).find(
        (r) => r.root_id === ids[0]
      )!.revision_id,
      hits = await page.evaluate(
        (id) => window.jiwei.knowledge.search('SKYLINE-017 的归档期限', { type: 'items', notes: [], sources: [id] }, 8),
        ids[0]
      )
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every((hit) => hit.evidence?.versionId === servingRevision)).toBe(true)
    const publicationJob = (await app.evaluate(
      (_electron, p) =>
        process.getBuiltinModule('module').createRequire(p.helper)(p.helper).queueUnapprovedPublication(p.directory, p.candidate),
      { directory, helper, candidate: staged.candidate }
    )) as string
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((j) => j.id === publicationJob)?.status, {
        timeout: 30_000,
        intervals: [500]
      })
      .toBe('failed')
    const blocked = await inspect(publicationJob)
    expect(blocked.job?.error).toContain('HEALTH_GATE_REQUIRED')
    expect(blocked.active).toEqual(serving.active)
    expect(blocked.publications).toBe(serving.publications)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), ids[0])
    const revoked = await page.evaluate(async (id) => {
      try {
        return await window.jiwei.knowledge.search('SKYLINE-017', { type: 'items', notes: [], sources: [id] }, 8)
      } catch {
        return []
      }
    }, ids[0])
    expect(revoked).toEqual([])
  } finally {
    await app.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
