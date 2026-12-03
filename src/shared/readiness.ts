import { z } from 'zod'
export interface SourceIndexStatus {
  /** Readable source segments for direct viewing. */
  segments: number
  /** In-scope chunks with lexical and vector entries in the active manifest. */
  indexable: number
  embedded: number
  semantic: boolean
  /** Only the currently selected, authorized active index may report ready. */
  serving: 'ready' | 'building' | 'unavailable'
  nativeFieldEncoding?: { state: 'complete' | 'partial' | 'unknown'; uncovered: number | null; reasonCodes: string[] }
}
export type Readiness =
  | { state: 'ready' }
  | { state: 'preparing'; reason: 'parsing' | 'indexing'; progress?: number }
  | { state: 'partial'; reason: 'native-fields-uncovered'; uncovered: number; action: null }
  | {
      state: 'partial'
      reason: 'scan-pending'
      pending: number
      total: number
      action: 'recognize' | 'install-recognizer' | null
      /** 识别任务正在排队或进行：不再提供“开始识别” */
      recognizing?: boolean
      blockedBy?: 'off' | 'no-vision-model' | 'excluded'
    }
  | {
      state: 'unreadable'
      reason: 'scan-pending' | 'unsupported' | 'needs-transcript' | 'empty' | 'failed'
      pending?: number
      total?: number
      action: 'recognize' | 'install-recognizer' | 'transcribe' | null
      note?: string
      recognizing?: boolean
      blockedBy?: 'off' | 'no-vision-model' | 'excluded'
    }
export interface ReadinessItem {
  sourceId: string
  title: string
  readiness: Readiness
}
export function readinessMessage(r: Readiness): { key: string; values?: Record<string, string | number> } | null {
  if (r.state === 'ready') return null
  if (r.state === 'preparing')
    return r.reason === 'parsing' ? { key: 'readyParsing' } : { key: 'readyIndexing', values: { p: Math.floor((r.progress ?? 0) * 100) } }
  if (r.state === 'partial' && r.reason === 'native-fields-uncovered')
    return { key: 'readyNativeFieldsPartial', values: { n: r.uncovered } }
  if (r.blockedBy)
    return {
      key: { off: 'readyScanOff', 'no-vision-model': 'readyScanNoVision', excluded: 'readyScanExcluded' }[r.blockedBy],
      values: { n: r.pending ?? 0 }
    }
  if (r.state === 'partial')
    return r.recognizing
      ? { key: 'readyScanPartialRunning', values: { n: r.pending } }
      : { key: 'readyScanPartial', values: { n: r.pending, total: r.total } }
  if (r.reason === 'scan-pending' && r.recognizing) return { key: 'readyScanAllRunning' }
  return {
    key: {
      'scan-pending': 'readyScanAll',
      unsupported: 'readyUnsupported',
      'needs-transcript': 'readyNeedsTranscript',
      empty: 'readyEmpty',
      failed: 'readyFailed'
    }[r.reason]
  }
}

export const ReadinessItemSchema = z.object({
  sourceId: z.string().min(1).max(64),
  title: z.string().max(500),
  readiness: z
    .discriminatedUnion('state', [
      z.object({ state: z.literal('ready') }),
      z.object({ state: z.literal('preparing'), reason: z.enum(['parsing', 'indexing']), progress: z.number().min(0).max(1).optional() }),
      z.object({
        state: z.literal('partial'),
        reason: z.literal('scan-pending'),
        pending: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
        action: z.enum(['recognize', 'install-recognizer']).nullable(),
        recognizing: z.boolean().optional(),
        blockedBy: z.enum(['off', 'no-vision-model', 'excluded']).optional()
      }),
      z.object({
        state: z.literal('unreadable'),
        reason: z.enum(['scan-pending', 'unsupported', 'needs-transcript', 'empty', 'failed']),
        pending: z.number().int().nonnegative().optional(),
        total: z.number().int().nonnegative().optional(),
        action: z.enum(['recognize', 'install-recognizer', 'transcribe']).nullable(),
        note: z.string().optional(),
        recognizing: z.boolean().optional(),
        blockedBy: z.enum(['off', 'no-vision-model', 'excluded']).optional()
      })
    ])
    .or(
      z.object({
        state: z.literal('partial'),
        reason: z.literal('native-fields-uncovered'),
        uncovered: z.number().int().positive(),
        action: z.null()
      })
    )
})
