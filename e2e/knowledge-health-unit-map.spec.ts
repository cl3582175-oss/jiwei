import { build } from 'esbuild'
import { join } from 'node:path'
import * as Y from 'yjs'
import { jsonToYState } from '../src/main/lib/yjson'
import { DOC_FIELD } from '../src/shared/types'
import { test, expect } from './fixtures/knowledgeHealthApp'

test('real unit-map IPC reads actual immutable source ranges, pages without writes and reauthorizes across source changes and restart', async ({
  health
}) => {
  test.setTimeout(120_000)
  expect(await health.page.evaluate(() => typeof window.jiwei.knowledgeHealth.unitMap)).toBe('function')
  const helper = join(health.directory, 'unit-map-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthDraftEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'Unit map engineering' })),
    state = jsonToYState({
      type: 'doc',
      content: Array.from({ length: 55 }, (_, i) => ({
        type: 'paragraph',
        attrs: { id: 'unit-map-block-' + i },
        content: [{ type: 'text', text: `ORIGINAL_DRAFT_FACT-${i} 原始😀证据` }]
      }))
    })
  await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
    id: note.id,
    bytes: [...state]
  })
  // Engineering setup uses the actual stored note, native parser and immutable
  // store. It does not stand in for ordinary ingest or candidate activation.
  const source = (await health.app.evaluate(
    ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((item: { id: string; path: string }) => item.path === config.dataDir),
        dbPath = path.join(config.dataDir, 'jiwei.db'),
        fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return { ...fixture.prepareDraftEvidence(dbPath, vault.id, input.noteId), dbPath }
    },
    { helper, noteId: note.id }
  )) as ReturnType<(typeof import('./fixtures/knowledgeHealthDraftEvidence'))['prepareDraftEvidence']> & { dbPath: string }
  const query = { ref: source.ref, revisionId: source.revisionId },
    pages = await health.page.evaluate(async (input) => {
      const events: unknown[] = [],
        off = window.jiweiEvents.on('knowledgeHealth:changed', (event) => events.push(event))
      try {
        const first = await window.jiwei.knowledgeHealth.unitMap(input)
        if (!first.ok || !first.data.units.nextCursor) throw new Error('Actual first unit-map page missing')
        const second = await window.jiwei.knowledgeHealth.unitMap({ ...input, cursor: first.data.units.nextCursor })
        if (!second.ok || !second.data.units.nextCursor)
          throw new Error(
            'Actual second unit-map page missing: ' +
              JSON.stringify(
                second.ok
                  ? { count: second.data.units.items.length, total: second.data.units.total, cursor: second.data.units.nextCursor }
                  : second
              )
          )
        const third = await window.jiwei.knowledgeHealth.unitMap({ ...input, cursor: second.data.units.nextCursor })
        if (!third.ok) throw new Error('Actual last unit-map page missing')
        return { first: first.data, second: second.data, third: third.data, notifications: events.length }
      } finally {
        off()
      }
    }, query)
  // Preserve the real note's native structure, including its existing empty
  // template nodes. Compare every captured identity with the actual producer.
  expect(source.unitIds.length).toBeGreaterThan(100)
  expect(pages.first.units.total).toEqual({ state: 'known', value: source.unitIds.length })
  expect(pages.first.units.items).toHaveLength(50)
  expect(pages.second.units.items).toHaveLength(50)
  expect(pages.third.units.items).toHaveLength(source.unitIds.length - 100)
  expect(pages.third.units.nextCursor).toBeNull()
  const ids = [...pages.first.units.items, ...pages.second.units.items, ...pages.third.units.items].map((item) => item.unitId)
  expect(ids).toEqual(source.unitIds)
  expect(new Set(ids).size).toBe(source.unitIds.length)
  expect(pages.notifications).toBe(0)
  expect(pages.first.projections).toEqual([])
  const selected = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
    ...query,
    semanticUnitId: source.anchor.unitId
  })
  expect(selected).toMatchObject({
    ok: true,
    data: { units: { total: { state: 'known', value: 1 }, nextCursor: null }, spans: expect.arrayContaining([source.anchor]) }
  })
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
      ...query,
      pageSize: 100,
      cursor: pages.first.units.nextCursor!
    })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  const inspected = (await health.app.evaluate(
    (_electron, input) =>
      process
        .getBuiltinModule('node:module')
        .createRequire(input.helper)(input.helper)
        .inspectSavedDraftEvidence(input.dbPath, input.noteId),
    { helper, dbPath: source.dbPath, noteId: note.id }
  )) as ReturnType<(typeof import('./fixtures/knowledgeHealthDraftEvidence'))['inspectSavedDraftEvidence']>
  expect(inspected.originals).toEqual(source.baseline)
  expect(inspected.edits).toEqual([])
  expect(inspected.constraints).toEqual([])
  await health.restart()
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), { ...query, cursor: pages.first.units.nextCursor! })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  const restored = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), query)
  if (!restored.ok) throw new Error('Actual immutable mapping not restored')
  expect(restored.data.units.items).toEqual(pages.first.units.items)
  const bytes = await health.page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id),
    doc = new Y.Doc()
  Y.applyUpdate(doc, Uint8Array.from(bytes))
  const vector = Y.encodeStateVector(doc),
    block = doc
      .getXmlFragment(DOC_FIELD)
      .toArray()
      .find((item): item is Y.XmlElement => item instanceof Y.XmlElement && item.getAttribute('id') === 'unit-map-block-0'),
    text = block?.toArray().find((item): item is Y.XmlText => item instanceof Y.XmlText)
  if (!text) throw new Error('Actual original block missing')
  text.insert(0, 'SOURCE_CHANGED ')
  const update = Y.encodeStateAsUpdate(doc, vector)
  doc.destroy()
  await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
    id: note.id,
    bytes: [...update]
  })
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
      ...query,
      cursor: restored.data.units.nextCursor!
    })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  const historical = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), query)
  expect(historical).toMatchObject({ ok: true, data: { units: { items: pages.first.units.items } } })
  await health.page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), note.id)
  // Actual withdrawal purges captured payloads. Local preview authorization
  // does not recreate them or grant persistence access to an excluded source.
  expect(await health.page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), query)).toMatchObject({
    ok: false,
    error: { code: 'NO_PAYLOAD' }
  })
})
