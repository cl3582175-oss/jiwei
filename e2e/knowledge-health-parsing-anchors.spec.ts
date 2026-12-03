import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test, expect, type KnowledgeHealthApp } from './fixtures/knowledgeHealthApp'
import type { preparePlainTextEvidence } from './fixtures/knowledgeHealthPlainTextEvidence'
import { launchRagApp } from './fixtures/ragApp'

test('long original text follows three-way native anchors in its own coordinate space', async ({ health }) => {
  test.setTimeout(120_000)
  await checkOriginalTextAnchors(health, 'txt')
})

// eslint-disable-next-line no-empty-pattern
test('long original Markdown follows three-way native anchors in its own coordinate space', async ({}, testInfo) => {
  test.setTimeout(120_000)
  const directory = testInfo.outputPath('app'),
    app = await launchRagApp(directory, '', { reuseRetainedModelCache: true })
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: {
          ...settings.ai,
          embedding: { mode: 'cloud', providerId: null, model: null },
          recognition: { ...settings.ai.recognition, mode: 'off', auto: false, figures: false, providerId: null, model: null }
        },
        retrieval: { autoUpgrade: false }
      })
    })
    await checkOriginalTextAnchors({ directory, page, app }, 'md')
  } finally {
    await app.close()
  }
})

async function checkOriginalTextAnchors(health: Pick<KnowledgeHealthApp, 'directory' | 'page' | 'app'>, format: 'txt' | 'md') {
  const { page, app } = health,
    path = join(health.directory, 'long-original.' + format),
    paragraphs = Array.from(
      { length: 72 },
      (_, index) =>
        `ANCHOR-${String(index).padStart(3, '0')} 😀原件事实 ${index}。` +
        (index === 45 ? '\r' : '\r\n') +
        `这一行保留原始换行 ${index}，核对位置不得采用拼接正文的偏移。`
    ).join('\r\n\r\n'),
    original =
      format === 'md'
        ? '# Markdown 原件😀\r\n\r\n## 有标记的原件与解析位置\r\n\r\n' +
          paragraphs +
          '\r\n\r\n```ts\r\nconst originalEmoji = "😀"\r\n```\r\n'
        : paragraphs,
    bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(original)]),
    hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex'),
    helper = join(health.directory, 'plain-text-evidence.cjs'),
    observations: unknown[] = []
  await writeFile(path, bytes, { flag: 'wx' })
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthPlainTextEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  await app.evaluate((_electron, helper) => {
    process.getBuiltinModule('module').createRequire(helper)(helper).observePlainTextModelWire()
  }, helper)
  const source = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)).imported[0]
  await expect
    .poll(
      () =>
        page.evaluate(async (id) => {
          const status = await window.jiwei.sources.indexStatus(id),
            jobs = await window.jiwei.jobs.list()
          return {
            serving: status.serving,
            preparing: jobs.some((job) => job.kind === 'ingest.project' && ['queued', 'running'].includes(job.status))
          }
        }, source.id),
      { timeout: 30_000 }
    )
    .toEqual({ serving: 'ready', preparing: false })
  const fixture = (await app.evaluate(
    ({ app }, input) => {
      const fs = process.getBuiltinModule('fs'),
        path = process.getBuiltinModule('path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((vault: { path: string }) => vault.path === config.dataDir)
      return process
        .getBuiltinModule('module')
        .createRequire(input.helper)(input.helper)
        .preparePlainTextEvidence(path.join(config.dataDir, 'jiwei.db'), vault.id, input.sourceId, input.format)
    },
    { helper, sourceId: source.id, format }
  )) as ReturnType<typeof preparePlainTextEvidence>
  expect(fixture.nodes).toHaveLength(72)
  expect(fixture.sourceHash).toBe(hash(bytes))
  expect(fixture.format).toBe(format)
  expect(fixture.assetId).toBe(fixture.sourceHash)
  try {
    const preview = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
      ref: fixture.ref,
      revisionId: fixture.revisionId,
      view: 'original' as const
    })
    if (!preview.ok || !preview.data.previewId) throw new Error('ORIGINAL_PREVIEW_REQUIRED')
    const proof = await page.evaluate((input) => window.jiwei.knowledgeHealth.resolveLocation(input), {
      ref: fixture.ref,
      revisionId: fixture.revisionId,
      previewId: preview.data.previewId,
      location: fixture.nodes[63].location
    })
    expect(proof, proof.ok ? undefined : JSON.stringify(proof.error)).toMatchObject({
      ok: true,
      data: { status: 'historical', actualPrecision: 'exact', target: { location: fixture.nodes[63].location } }
    })
    const unknown = await page.evaluate((input) => window.jiwei.knowledgeHealth.resolveLocation(input), {
      ref: fixture.ref,
      revisionId: fixture.revisionId,
      previewId: preview.data.previewId,
      location: { ...fixture.nodes[63].location, precision: 'unknown' as const, validationStatus: 'unverified' as const }
    })
    expect(unknown).toMatchObject({ ok: true, data: { status: 'invalid', target: null, reasonCode: 'LOCATION_NOT_VERIFIED' } })
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), preview.data.previewId)
    observations.push({ verifiedOriginalTarget: proof, unverifiedTarget: unknown })
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([fixture.ref.vaultId, 'source', source.id]))
    await page.locator('#health-revision').selectOption(fixture.revisionId)
    const editor = page.getByTestId('health-parsing-editor'),
      reader = editor.getByTestId('controlled-original-text'),
      corrected = editor.getByTestId('health-corrected-text'),
      chunk = editor.getByTestId('health-selected-chunk'),
      rawVisible = (marker: string) =>
        reader.evaluate((element, marker) => {
          const text = element.textContent ?? '',
            start = text.indexOf(marker)
          if (start < 0) return false
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT),
            range = document.createRange()
          let node: Node | null,
            position = 0,
            begin = false
          while ((node = walker.nextNode())) {
            const end = position + (node.textContent?.length ?? 0)
            if (!begin && start < end) {
              range.setStart(node, start - position)
              begin = true
            }
            if (begin && start + marker.length <= end) {
              range.setEnd(node, start + marker.length - position)
              break
            }
            position = end
          }
          const box = range.getBoundingClientRect(),
            clip = element.getBoundingClientRect()
          let top = Math.max(0, clip.top),
            bottom = Math.min(window.innerHeight, clip.bottom),
            left = Math.max(0, clip.left),
            right = Math.min(window.innerWidth, clip.right)
          for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent),
              bounds = parent.getBoundingClientRect()
            if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
              top = Math.max(top, bounds.top)
              bottom = Math.min(bottom, bounds.bottom)
            }
            if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
              left = Math.max(left, bounds.left)
              right = Math.min(right, bounds.right)
            }
          }
          return box.width > 0 && box.top >= top - 1 && box.bottom <= bottom + 1 && box.left >= left - 1 && box.right <= right + 1
        }, marker),
      check = async (index: number, direction: string) => {
        const node = fixture.nodes[index],
          marker = `ANCHOR-${String(index).padStart(3, '0')}`
        await expect(corrected).toHaveValue(node.text)
        await expect(chunk).toContainText(marker)
        await expect
          .poll(() => rawVisible(marker), { timeout: 4_000, message: direction + ': actual target original text enters its own viewport' })
          .toBe(true)
        if (node.location.kind !== 'text') throw new Error('ACTUAL_ORIGINAL_TEXT_RANGE_REQUIRED')
        const originalBody = reader.locator('[data-original-target="true"]')
        await expect(originalBody).toHaveText([...original].slice(node.location.start, node.location.end).join(''))
        expect(await originalBody.textContent()).toBe([...original].slice(node.location.start, node.location.end).join(''))
        observations.push({
          stage: 'before-viewport-assertions',
          direction,
          index,
          geometry: await editor.evaluate((element) =>
            Object.fromEntries(
              [
                'health-pane-source',
                'health-pane-structure',
                'health-pane-chunks',
                'health-structure-scroll',
                'health-chunks-scroll',
                'health-corrected-text',
                'health-selected-chunk'
              ].map((id) => {
                const node = element.querySelector<HTMLElement>(`[data-testid="${id}"]`)!,
                  box = node.getBoundingClientRect(),
                  ancestors: unknown[] = []
                for (let parent = node.parentElement; parent; parent = parent.parentElement) {
                  const style = getComputedStyle(parent),
                    bounds = parent.getBoundingClientRect()
                  if (/auto|scroll|hidden|clip/.test(style.overflowY + ' ' + style.overflowX))
                    ancestors.push({
                      tag: parent.tagName,
                      role: parent.getAttribute('role'),
                      healthPanel: parent.getAttribute('data-health-panel'),
                      overflowX: style.overflowX,
                      overflowY: style.overflowY,
                      top: bounds.top,
                      bottom: bounds.bottom,
                      left: bounds.left,
                      right: bounds.right,
                      scrollTop: parent.scrollTop,
                      clientHeight: parent.clientHeight
                    })
                }
                return [
                  id,
                  {
                    top: box.top,
                    bottom: box.bottom,
                    height: box.height,
                    left: box.left,
                    right: box.right,
                    scrollTop: node.scrollTop,
                    clientHeight: node.clientHeight,
                    scrollHeight: node.scrollHeight,
                    ancestors,
                    viewport: { width: innerWidth, height: innerHeight }
                  }
                ]
              })
            )
          )
        })
        await expect(originalBody).toBeInViewport({ ratio: 0.5 })
        await expect(corrected).toBeInViewport({ ratio: 0.5 })
        await expect(chunk).toBeInViewport({ ratio: 0.5 })
        observations.push({
          direction,
          index,
          location: node.location,
          scrollTop: await reader.evaluate((element) => element.scrollTop),
          selectedBodies: await Promise.all([originalBody, corrected, chunk].map((body) => body.boundingBox())),
          paneBounds: await Promise.all(
            ['source', 'structure', 'chunks'].map((id) => editor.getByTestId('health-pane-' + id).boundingBox())
          )
        })
      }
    await expect(reader).toHaveText(original)
    expect(await reader.textContent()).toBe(original)
    await expect.poll(() => rawVisible('ANCHOR-063')).toBe(false)
    for (const width of [1120, 560]) {
      await page.setViewportSize({ width, height: 1000 })
      await reader.evaluate((element) => {
        element.scrollTop = 0
      })
      await editor.locator('#health-outline-search').fill('ANCHOR-063')
      await editor.locator(`[data-native-unit="${fixture.nodes[63].id}"]`).click()
      await check(63, 'structure-' + width)
      await reader.evaluate((element) => {
        element.scrollTop = 0
      })
      await editor.locator('#health-chunk-search').fill('ANCHOR-045')
      await editor.locator(`[data-semantic-unit="${fixture.nodes[45].id}"]`).click()
      await check(45, 'chunks-' + width)
      const anchors = editor.getByTestId('health-pane-source').locator('summary').filter({ hasText: '原件位置' })
      if (!(await editor.locator('#health-source-position-search').count())) await anchors.click()
      await editor.locator('#health-source-position-search').fill('ANCHOR-056')
      await editor.locator(`[data-original-unit="${fixture.nodes[56].id}"]`).click()
      await check(56, 'original-' + width)
    }
    await editor.locator('#health-source-position-search').fill('ANCHOR-000')
    await editor.locator(`[data-original-unit="${fixture.nodes[0].id}"]`).click()
    await check(0, 'original-start-560')
    expect(hash(await readFile(path))).toBe(hash(bytes))
  } finally {
    await page.screenshot({
      path: test.info().outputPath(format === 'md' ? 'generated-markdown-layout.png' : 'generated-plain-text-layout.png')
    })
    const runtime = await app.evaluate(
      ({ app }, input) => {
        const fs = process.getBuiltinModule('fs'),
          path = process.getBuiltinModule('path'),
          config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
          evidence = process.getBuiltinModule('module').createRequire(input.helper)(input.helper),
          modelWire = evidence.plainTextModelWire()
        evidence.stopPlainTextModelWire()
        return { ...evidence.inspectPlainTextRuntime(path.join(config.dataDir, 'jiwei.db'), input.sourceId, input.format), modelWire }
      },
      { helper, sourceId: source.id, format }
    )
    await writeFile(
      test.info().outputPath(format === 'md' ? 'markdown-anchors.json' : 'plain-text-anchors.json'),
      JSON.stringify(
        {
          sourceHash: fixture.sourceHash,
          format: fixture.format,
          artifactHash: fixture.artifactHash,
          assetId: fixture.assetId,
          sourceBytes: bytes.length,
          generatedEngineeringInput: true,
          ordinaryIngestActivation: false,
          modelUsed: false,
          humanAcceptance: false,
          runtime,
          observations
        },
        null,
        2
      ) + '\n'
    )
    expect(runtime).toMatchObject({ providers: 0, messages: 0, storedOriginalHash: fixture.sourceHash, modelWire: [] })
  }
}
