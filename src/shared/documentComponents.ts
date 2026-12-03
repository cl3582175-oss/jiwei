import { z } from 'zod'

export const DocumentComponentEngineSchema = z.enum(['docling', 'native'])
export type DocumentComponentEngine = z.infer<typeof DocumentComponentEngineSchema>
export const DocumentComponentJobIdSchema = z.uuid()

export const DOCUMENT_COMPONENT_ERROR_CODES = [
  'COMPONENT_INVALID_INPUT',
  'COMPONENT_INSTALL_FAILED',
  'COMPONENT_SELECTION_EXPIRED',
  'COMPONENT_OWNER_CHANGED',
  'COMPONENT_LOCAL_REVIEW_REQUIRED',
  'COMPONENT_DISTRIBUTION_UNQUALIFIED',
  'COMPONENT_SAME_VOLUME_REQUIRED',
  'COMPONENT_CANCELED',
  'DOCUMENT_HOST_UNAVAILABLE',
  'RESOURCE_BUSY',
  'RESOURCE_MISSING',
  'RESOURCE_ALREADY_INSTALLED',
  'RESOURCE_INVENTORY_MISMATCH',
  'RESOURCE_HASH_MISMATCH',
  'RESOURCE_PATH_INVALID',
  'RESOURCE_CHANGED',
  'RESOURCE_UNAVAILABLE'
] as const
export type DocumentComponentErrorCode = (typeof DOCUMENT_COMPONENT_ERROR_CODES)[number]
export type DocumentComponentResult<T> = { ok: true; data: T } | { ok: false; reasonCode: DocumentComponentErrorCode }
export type DocumentComponentJobStatus = 'queued' | 'running' | 'done' | 'failed' | 'canceled'
export interface DocumentComponentStatus {
  components: {
    engine: DocumentComponentEngine
    profileId: string
    bytes: number
    state: 'available' | 'missing' | 'stale' | 'unknown'
    reasonCode: DocumentComponentErrorCode | null
    installAllowed: boolean
    installBlockedReason: DocumentComponentErrorCode | null
    job: { id: string; status: DocumentComponentJobStatus; reasonCode: DocumentComponentErrorCode | null } | null
  }[]
  admissionScope: 'reviewed-local-host-component-only'
  distribution: 'not-signed-or-platform-qualified'
}
