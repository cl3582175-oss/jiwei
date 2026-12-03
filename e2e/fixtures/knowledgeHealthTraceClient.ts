import type { ElectronApplication, Page } from '@playwright/test'
import type { inspectChatTrace } from './knowledgeHealthTraceEvidence'
import type { ReexecutionContext } from '../../src/shared/knowledgeHealth'

/** The answer action is current configuration metadata, not retained evidence. */
export function immutableChatTraceObservation<T extends { publicView: { state?: string; reexecutionContext?: ReexecutionContext } | null }>(
  input: T
) {
  const context = input.publicView?.reexecutionContext
  if (!input.publicView || !context) return input
  const { answer: _liveAnswerAction, ...retainedContext } = context
  return { ...input, publicView: { ...input.publicView, reexecutionContext: retainedContext } }
}

/** Keep the independent SQL/ledger audit read-only. Public views must pass
 * through the running application's real preload/RPC and Main actor owner. */
export async function inspectChatTraceInPage(input: {
  app: ElectronApplication
  page: Page
  helper: string
  directory: string
  messageId: string
}) {
  const { app, page, helper, directory, messageId } = input,
    stored = (await app.evaluate(
      (_electron, args) => {
        const probe = process.getBuiltinModule('module').createRequire(args.helper)(args.helper)
        return probe.inspectChatTrace(args.directory, args.messageId)
      },
      { helper, directory, messageId }
    )) as ReturnType<typeof inspectChatTrace>,
    actual = await page.evaluate(
      async ({ vaultId, runId, messageId }) => {
        const [detail, list] = await Promise.all([
          runId ? window.jiwei.knowledgeHealth.runDetail({ vaultId, runId }) : null,
          window.jiwei.knowledgeHealth.listRuns({ scope: { type: 'current' }, filters: {}, messageId, pageSize: 50 })
        ])
        if (detail && !detail.ok) throw new Error('TRACE_PUBLIC_DETAIL_FAILED:' + detail.error.code)
        if (!list.ok) throw new Error('TRACE_PUBLIC_LIST_FAILED:' + list.error.code)
        return { publicView: detail?.data ?? null, publicList: list.data }
      },
      { vaultId: stored.vaultId, runId: stored.runId, messageId }
    )
  return { ...stored, ...actual }
}
