import type Database from 'better-sqlite3'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { isSensitiveUrl } from '../../lib/browserPolicy'

export function webInputAllowedIn(url: string, blockedSites: () => string[]): boolean {
  try {
    const parsed = new URL(url)
    return /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password && !isSensitiveUrl(url, blockedSites())
  } catch {
    return false
  }
}

/** Namespace and fresh URL policy come from the real opened read owner. */
export function assertDependencyWebInputsIn(
  _connection: Database.Database,
  graph: EvidenceDependencyGraph,
  policy: { assertNamespace(vaultId: string): void; assertReadableUrl(value: string): void; blockedSites(): string[] }
): void {
  for (const dependency of EvidenceDependencyGraphSchema.parse(graph).dependencies) {
    const parent = dependency.parent
    if (parent.type === 'web_input') {
      policy.assertNamespace(parent.vaultId)
      if (dependency.state !== 'valid') throw new Error('EVIDENCE_DEPENDENCY_RESTRICTED')
      for (const url of parent.urls) policy.assertReadableUrl(url)
      continue
    }
    if (parent.type !== 'web_metadata') continue
    policy.assertNamespace(parent.vaultId)
    if (dependency.state !== 'valid' || !webInputAllowedIn(parent.url, policy.blockedSites))
      throw new Error('EVIDENCE_DEPENDENCY_RESTRICTED')
  }
}
