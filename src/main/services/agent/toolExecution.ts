import type { Tool } from 'ai'

type ExecutionOptions = Parameters<NonNullable<Tool['execute']>>[1]
const deadlineKey = Symbol('tool-execution-deadline')

/** Main-only execution metadata; absent from model inputs and serialization. */
export function toolExecutionDeadline(options: ExecutionOptions): number | undefined {
  return (options as ExecutionOptions & { readonly [deadlineKey]?: number })[deadlineKey]
}

/** The timer starts before the synchronous part of the operation. Cancellation
 * belongs to this call, never to the reader shared by subsequent tool rounds.
 * Synchronous SQLite cannot be interrupted here; the monotonic check rejects
 * late results even if its timer callback has not had an opportunity to run.
 */
export async function executeWithinBudget<T>(
  operation: (options: ExecutionOptions) => Promise<T>,
  options: ExecutionOptions,
  ms: number,
  zh: boolean,
  parents: (AbortSignal | undefined)[]
): Promise<T> {
  const deadline = performance.now() + ms,
    controller = new AbortController(),
    signal = AbortSignal.any([
      controller.signal,
      ...parents.filter((s): s is AbortSignal => !!s),
      ...[options.abortSignal].filter((s): s is AbortSignal => !!s)
    ]),
    timeoutError = () => new Error(zh ? `工具执行超过 ${ms / 1000} 秒，已放弃` : `Tool timed out after ${ms / 1000}s`),
    executionOptions = Object.defineProperty({ ...options, abortSignal: signal }, deadlineKey, { get: () => deadline })
  const check = (): void => {
    if (performance.now() >= deadline && !signal.aborted) controller.abort(timeoutError())
    signal.throwIfAborted()
  }
  let onAbort!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const timer = setTimeout(() => controller.abort(timeoutError()), ms)
  try {
    return await Promise.race([
      Promise.resolve().then(async () => {
        check()
        const result = await operation(executionOptions)
        check()
        return result
      }),
      interrupted
    ])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}
