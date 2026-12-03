import { emit } from '../../events'
import type { HealthChanged } from '@shared/knowledgeHealth'
let sequence = 0
/** Process-local invalidation sequence; never a content version or authority receipt. */
export function notifyHealthCommit(kind: HealthChanged['kind'], vaultId: string, ids: string[] = []): void {
  const event: HealthChanged = { kind, vaultId, ids, sequence: ++sequence }
  emit('knowledgeHealth:changed', event)
}
