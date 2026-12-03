import { test as base, type ElectronApplication, type Page } from '@playwright/test'
import { createHealthWorkspace, healthEnvironment } from './knowledgeHealthAssets'
import { isolatedElectron } from './isolateElectron'
import { launchRagApp } from './ragApp'

export type KnowledgeHealthApp = Omit<Awaited<ReturnType<typeof createHealthWorkspace>>, 'cleanup'> & {
  app: ElectronApplication
  page: Page
  restart: () => Promise<void>
}

/** An explicit app.quit() scenario may already have exited through the real
 * renderer receipt. Never close that dead channel twice or clean a live vault. */
export async function closeHealthApplication(application: ElectronApplication, discardFailedSyntheticDraft = false): Promise<void> {
  const child = application.process()
  if (child.exitCode !== null || child.signalCode !== null) return
  const failures: unknown[] = []
  let exit!: () => void, error!: (cause: Error) => void
  const ended = new Promise<true>((resolve) => {
    exit = () => resolve(true)
    // A child error is not an exit receipt. Keep it without abandoning the
    // independently observed terminal event or reporting the close as passed.
    error = (cause) => failures.push(cause)
    child.once('exit', exit)
    child.on('error', error)
  })
  let timer!: ReturnType<typeof setTimeout>
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), 30_000)
  })
  try {
    const closing = Promise.resolve().then(() => application.close()),
      settledClosing = closing.catch((cause) => {
        failures.push(cause)
      }),
      recoverDraft = async () => {
        const page = discardFailedSyntheticDraft ? application.windows().find((window) => !window.isClosed()) : undefined
        if (!page) return
        // Only a failed test's owned synthetic workspace uses this recovery.
        // Passed tests and normal restart still require their own deliberate
        // decision and real Main exit without intervention.
        const decision = page.getByTestId('health-leave-decision'),
          shown = await Promise.race([
            settledClosing.then(() => false),
            decision.waitFor({ state: 'visible', timeout: 15_000 }).then(
              () => true,
              () => false
            )
          ])
        if (shown) await decision.getByRole('button', { name: '放弃草稿并离开', exact: true }).click()
      },
      recovery = recoverDraft().catch((cause) => {
        failures.push(cause)
      })
    if (!(await Promise.race([Promise.all([settledClosing, recovery]).then(() => true), deadline])))
      failures.push(new Error('HEALTH_APP_CLOSE_TIMEOUT'))
    if (child.exitCode === null && child.signalCode === null && !(await Promise.race([ended, deadline])))
      failures.push(new Error('HEALTH_APP_TERMINAL_TIMEOUT'))
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'HEALTH_APP_CLOSE_FAILED')
  } finally {
    clearTimeout(timer)
    child.off('exit', exit)
    child.off('error', error)
  }
}

export const test = base.extend<{ health: KnowledgeHealthApp; healthNativeProviderKeychain: boolean }>({
  healthNativeProviderKeychain: [false, { option: true }],
  health: async ({ healthNativeProviderKeychain }, runTest, info) => {
    const workspace = await createHealthWorkspace(process.env.JIWEI_HEALTH_FFMPEG)
    const launch = () => {
      const environment = healthEnvironment(workspace.directory)
      return healthNativeProviderKeychain
        ? launchRagApp(workspace.directory, '', {
            savedProviderKeychain: true,
            denyExternalNetworkUntilRouted: true,
            reuseRetainedModelCache: true,
            environment
          })
        : isolatedElectron.launch({ args: ['.', `--user-data-dir=${workspace.directory}`], env: environment })
    }
    let app: ElectronApplication | undefined
    try {
      app = await launch()
      const page = await app.firstWindow()
      await page.waitForSelector('nav')
      const health: KnowledgeHealthApp = {
        directory: workspace.directory,
        files: workspace.files,
        formats: workspace.formats,
        app,
        page,
        restart: async () => {
          await closeHealthApplication(app!)
          app = undefined
          app = await launch()
          health.app = app
          health.page = await app.firstWindow()
          await health.page.waitForSelector('nav')
        }
      }
      await runTest(health)
    } finally {
      // Never remove a database while its Electron process may still be using it.
      if (app) await closeHealthApplication(app, info.status !== info.expectedStatus)
      await workspace.cleanup()
    }
  }
})
export { expect } from '@playwright/test'
