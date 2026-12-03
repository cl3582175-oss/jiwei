import type { ElectronApplication, Page } from '@playwright/test'
import { jsonToYState } from '../../src/main/lib/yjson'

export type NetworkFence = { outboundDenied: number; loopbackRequests: number }
/** Installed only in a disposable engineering Electron process. This test
 * never copies a provider config or grants a remote fallback. */
export async function installZeroProviderFence(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ session, net }) => {
    const state = { outboundDenied: 0, loopbackRequests: 0 }
    ;(globalThis as unknown as { __healthZeroProviderFence: typeof state }).__healthZeroProviderFence = state
    for (const scheme of ['http', 'https'])
      session.defaultSession.protocol.handle(scheme, async (request) => {
        const url = new URL(request.url)
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
          state.outboundDenied++
          return new Response('ENGINEERING_EXTERNAL_NETWORK_DENIED', { status: 403 })
        }
        state.loopbackRequests++
        return net.fetch(request.url, {
          method: request.method,
          headers: request.headers,
          ...(request.method === 'POST' ? { body: await request.arrayBuffer() } : {}),
          bypassCustomProtocolHandlers: true
        })
      })
  })
}
export async function readZeroProviderFence(app: ElectronApplication): Promise<NetworkFence> {
  return app.evaluate(() => {
    const state = (globalThis as unknown as { __healthZeroProviderFence?: NetworkFence }).__healthZeroProviderFence
    if (!state) throw new Error('ENGINEERING_NETWORK_FENCE_MISSING')
    return { ...state }
  })
}
/** The real note materializer accepts Cornell rows and summaries. A top-level
 * paragraph is not an ordinary note body, even if native IR can display it. */
export function healthCornellState(blockId: string, text: string): Uint8Array {
  return jsonToYState({
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        attrs: { id: `${blockId}-row` },
        content: [
          { type: 'cornellCue', content: [{ type: 'paragraph', attrs: { id: `${blockId}-cue` }, content: [] }] },
          { type: 'cornellBody', content: [{ type: 'paragraph', attrs: { id: blockId }, content: [{ type: 'text', text }] }] }
        ]
      },
      { type: 'cornellSummary', attrs: { id: `${blockId}-summary` }, content: [{ type: 'paragraph', content: [] }] }
    ]
  })
}
/** pushUpdate acknowledges the durable Yjs append before its real debounced
 * derive. Wait for that producer's own note event, then require the exact
 * materialized block before writing an engineering immutable representation. */
export async function pushStableHealthNote(
  page: Page,
  id: string,
  state: Uint8Array,
  expected: { blockId: string; text: string }
): Promise<void> {
  await page.evaluate(
    async ({ id, bytes, expected }) => {
      await new Promise<void>((resolve, reject) => {
        let stop = () => {},
          settled = false
        const failed = (error: unknown) => {
            if (settled) return
            settled = true
            clearTimeout(deadline)
            stop()
            reject(error)
          },
          deadline = setTimeout(() => failed(new Error('ACTUAL_NOTE_DERIVATION_NOT_OBSERVED')), 15_000)
        // The caller already awaited notes.create. Subscribe only now, before
        // this update, and accept only this note's subsequent producer event.
        stop = window.jiweiEvents.on('notes:changed', ({ ids }) => {
          if (settled || !ids.includes(id)) return
          // An event is a notification, never proof. A delayed creation or
          // unrelated update for this ID cannot satisfy the producer barrier.
          void window.jiwei.notes
            .blocks(id)
            .then((blocks) => {
              if (settled || blocks.find((block) => block.id === expected.blockId)?.text !== expected.text) return
              settled = true
              clearTimeout(deadline)
              stop()
              resolve()
            })
            .catch(failed)
        })
        void window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)).catch(failed)
      })
      const blocks = await window.jiwei.notes.blocks(id),
        actual = blocks.find((block) => block.id === expected.blockId)
      if (actual?.text !== expected.text) throw new Error('ACTUAL_MATERIALIZED_NOTE_BLOCK_MISMATCH')
    },
    { id, bytes: [...state], expected }
  )
}
export async function openHealthTab(page: Page, tab: '健康概览' | '解析与切片' | '知识治理' | '检索调试' | '答案证据' | '质量评测') {
  if (!(await page.getByTestId('settings-dialog').isVisible()))
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  const dialog = page.getByTestId('settings-dialog')
  await dialog.locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const center = page.getByTestId('knowledge-health-center')
  await center.getByRole('tab', { name: tab, exact: true }).click()
  return center
}
