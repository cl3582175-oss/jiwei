import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, expect } from './fixtures/knowledgeHealthApp'
import { makePdf } from './fixtures/makePdf'
import { navTo } from './fixtures/nav'

test('legacy source targets retain page and range quote navigation through real note links', async ({ health }) => {
  const { page } = health
  const pdf = join(health.directory, 'inputs', 'source-target.pdf')
  const quote = 'Third page source target evidence.'
  await writeFile(pdf, makePdf([['First page.'], ['Second page.'], [quote]]))
  const sourceId = await page.evaluate(async (path) => (await window.jiwei.sources.importPaths([path])).imported[0].id, pdf)
  await expect.poll(() => page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), sourceId)).toBeGreaterThan(0)
  const title = 'Source target compatibility'
  await page.evaluate(
    async ({ sourceId, title, quote }) => {
      const note = await window.jiwei.notes.create({ title })
      const targets = [
        { label: 'Legacy page quote', query: `page=3&quote=${encodeURIComponent(quote)}` },
        { label: 'Legacy target JSON', query: `target=${encodeURIComponent(JSON.stringify({ page: 1, pageEnd: 2 }))}` }
      ]
      await window.jiwei.proposals.create({
        noteId: note.id,
        title,
        auto: true,
        ops: [
          {
            op: 'insert_row',
            afterRowId: null,
            cue: [],
            body: [
              {
                type: 'paragraph',
                content: targets.flatMap(({ label, query }) => [
                  { type: 'text', text: label, marks: [{ type: 'link', attrs: { href: `jiwei://source/${sourceId}?${query}` } }] },
                  { type: 'text', text: ' / ' }
                ])
              }
            ]
          }
        ]
      })
    },
    { sourceId, title, quote }
  )
  await navTo(page, /笔记/)
  await page
    .getByRole('button', { name: new RegExp(`^${title}`) })
    .first()
    .click()
  await page.locator('.cornell-body a', { hasText: 'Legacy page quote' }).click()
  await expect(page.locator('.pdfViewer .page[data-page-number="3"]')).toBeInViewport()
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...CSS.highlights.values()]
          .flatMap((highlight) => [...highlight].filter((range) => range.startContainer.isConnected).map((range) => range.toString()))
          .join('\n')
      )
    )
    .toContain(quote)
  await page.locator('.cornell-body a', { hasText: 'Legacy target JSON' }).click()
  await expect(page.locator('.pdfViewer .page[data-page-number="1"]')).toBeInViewport()
  await page.getByRole('button', { name: '关闭资料', exact: true }).click()
  await expect(page.getByPlaceholder('笔记标题')).toHaveValue(title)
})

test('legacy media targets seek in seconds and preserve zero on the actual player', async ({ health }) => {
  const { page } = health
  const sourceId = await page.evaluate(
    async (path) => (await window.jiwei.sources.importPaths([path])).imported[0].id,
    health.formats.files['tone.wav']
  )
  const title = 'Media target compatibility'
  await page.evaluate(
    async ({ sourceId, title }) => {
      const note = await window.jiwei.notes.create({ title })
      const targets = [
        { label: 'Fractional seek', query: 't=0.5,0.75' },
        { label: 'Zero seek', query: `target=${encodeURIComponent(JSON.stringify({ t: [0, 0.25] }))}` }
      ]
      await window.jiwei.proposals.create({
        noteId: note.id,
        title,
        auto: true,
        ops: [
          {
            op: 'insert_row',
            afterRowId: null,
            cue: [],
            body: [
              {
                type: 'paragraph',
                content: targets.flatMap(({ label, query }) => [
                  { type: 'text', text: label, marks: [{ type: 'link', attrs: { href: `jiwei://source/${sourceId}?${query}` } }] },
                  { type: 'text', text: ' / ' }
                ])
              }
            ]
          }
        ]
      })
    },
    { sourceId, title }
  )
  await navTo(page, /笔记/)
  await page
    .getByRole('button', { name: new RegExp(`^${title}`) })
    .first()
    .click()
  await page.locator('.cornell-body a', { hasText: 'Zero seek' }).click()
  const player = page.locator('audio').first()
  await expect(player).toBeAttached()
  await player.evaluate((node: HTMLAudioElement) => {
    node.pause()
    node.addEventListener('seeking', () => {
      node.dataset.lastSeek = String(node.currentTime)
      node.pause()
    })
  })
  await page.locator('.cornell-body a', { hasText: 'Fractional seek' }).click()
  await expect(player).toHaveAttribute('data-last-seek', '0.5')
  await page.locator('.cornell-body a', { hasText: 'Zero seek' }).click()
  await expect(player).toHaveAttribute('data-last-seek', '0')
  await page.getByRole('button', { name: '关闭资料', exact: true }).click()
  await expect(page.getByPlaceholder('笔记标题')).toHaveValue(title)
})

test('legacy workbook locator retains its quote and segment through a persisted note target', async ({ health }) => {
  const { page } = health
  const sourceId = await page.evaluate(
    async (path) => (await window.jiwei.sources.importPaths([path])).imported[0].id,
    health.formats.files['boundary.xlsx']
  )
  const quote = 'XJ-001'
  await expect
    .poll(() =>
      page.evaluate(
        async ({ sourceId, quote }) => (await window.jiwei.segments.list(sourceId)).some((segment) => segment.text.includes(quote)),
        { sourceId, quote }
      )
    )
    .toBe(true)
  const segment = await page.evaluate(
    async ({ sourceId, quote }) => (await window.jiwei.segments.list(sourceId)).find((segment) => segment.text.includes(quote))!,
    { sourceId, quote }
  )
  expect(segment.locator.value).toMatch(/^sheet=.+,rows=\d+-\d+$/)
  const title = 'Workbook target compatibility'
  await page.evaluate(
    async ({ sourceId, segment, title, quote }) => {
      const note = await window.jiwei.notes.create({ title })
      const target = { value: segment.locator.value, ownerId: segment.id, exact: quote }
      await window.jiwei.proposals.create({
        noteId: note.id,
        title,
        auto: true,
        ops: [
          {
            op: 'insert_row',
            afterRowId: null,
            cue: [],
            body: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'text',
                    text: 'Workbook cell quote',
                    marks: [
                      {
                        type: 'link',
                        attrs: { href: `jiwei://source/${sourceId}?target=${encodeURIComponent(JSON.stringify(target))}&page=99` }
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      })
    },
    { sourceId, segment, title, quote }
  )
  await navTo(page, /笔记/)
  await page
    .getByRole('button', { name: new RegExp(`^${title}`) })
    .first()
    .click()
  await page.locator('.cornell-body a', { hasText: 'Workbook cell quote' }).click()
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...CSS.highlights.values()]
          .flatMap((highlight) =>
            [...highlight]
              .filter((range) => range instanceof Range && range.startContainer.isConnected && range.getClientRects().length > 0)
              .map((range) => range.toString())
          )
          .join('\n')
      )
    )
    .toContain(quote)
  await page.getByRole('button', { name: '关闭资料', exact: true }).click()
  await expect(page.getByPlaceholder('笔记标题')).toHaveValue(title)
})
