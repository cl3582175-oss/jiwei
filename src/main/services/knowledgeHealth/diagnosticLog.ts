import log from 'electron-log/main'
import type { HealthErrorCode } from '@shared/knowledgeHealth'

const systemFailureCodes = new Set([
  'EACCES',
  'EBUSY',
  'EEXIST',
  'EIO',
  'ENOENT',
  'ENOSPC',
  'EPERM',
  'EROFS',
  'ETIMEDOUT',
  'SQLITE_BUSY',
  'SQLITE_BUSY_SNAPSHOT',
  'SQLITE_CONSTRAINT_CHECK',
  'SQLITE_CONSTRAINT_FOREIGNKEY',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CORRUPT',
  'SQLITE_ERROR',
  'SQLITE_FULL',
  'SQLITE_IOERR',
  'SQLITE_LOCKED',
  'SQLITE_READONLY'
])

function runtimeFailureReason(error: unknown): string | null {
  if (!(error instanceof Error)) return null
  if ('code' in error && typeof error.code === 'string' && systemFailureCodes.has(error.code)) return error.code
  if (error instanceof TypeError) return 'TYPE_ERROR'
  if (error instanceof RangeError) return 'RANGE_ERROR'
  if (error instanceof SyntaxError) return 'SYNTAX_ERROR'
  if (error instanceof ReferenceError) return 'REFERENCE_ERROR'
  return null
}

/** Retain fixed diagnostic categories for unexpected failures. Requests, raw
 * error messages, cause objects and stack traces may carry source text or paths. */
export function logHealthFailure(operation: string, code: HealthErrorCode, error: unknown): void {
  const original = error instanceof Error ? error.cause : null,
    reason = runtimeFailureReason(original) ?? runtimeFailureReason(error)
  if (code !== 'INTERNAL' && !reason) return
  log.warn('[knowledgeHealth] operation failed', { operation, code, reason: reason ?? 'UNCLASSIFIED_FAILURE' })
}
