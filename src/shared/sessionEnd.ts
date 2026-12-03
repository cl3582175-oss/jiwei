import { z } from 'zod'

export const SessionEndReasonSchema = z.enum(['vault_switch', 'quit', 'restart', 'window_close'])
export const SessionEndRequestSchema = z.strictObject({ requestId: z.uuid(), reason: SessionEndReasonSchema })
export const SessionEndReceiptSchema = z.strictObject({ requestId: z.uuid(), decision: z.enum(['pending', 'review', 'allow', 'deny']) })
export type SessionEndRequest = z.infer<typeof SessionEndRequestSchema>
export type SessionEndReceipt = z.infer<typeof SessionEndReceiptSchema>
