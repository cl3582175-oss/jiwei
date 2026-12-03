export const CHAT_MEMORY_ONLY_RETENTION = 'memory-only-v1'
export const parseChatObject = (raw: string | null): Record<string, unknown> => {
  const value: unknown = raw ? JSON.parse(raw) : {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CONVERSATION_METADATA_INVALID')
  return value as Record<string, unknown>
}

export function contextFieldIds(
  contexts: (string | null)[],
  field: 'attachmentSourceIds' | 'projectPrivateSourceIds' | 'attachmentNotes'
): string[] {
  return [
    ...new Set(
      contexts.flatMap((context) => {
        try {
          const value = parseChatObject(context)[field]
          return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
        } catch {
          return []
        }
      })
    )
  ]
}
