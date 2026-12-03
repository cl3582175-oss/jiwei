import { z } from 'zod'
import { SourceRefSchema } from '@shared/ragCore'

/** Metadata-only dependency union. A collection-wide human basis can mention
 * every reviewed case scope, including sources without a gold atom. */
export function datasetDependencyRoots(
  vaultId: string,
  cases: readonly { scope: string }[],
  atoms: readonly { root_type: unknown; root_id: unknown }[]
) {
  const roots = cases
    .flatMap((row) => z.array(SourceRefSchema).max(200).nullable().parse(JSON.parse(row.scope)) ?? [])
    .concat(atoms.map((atom) => SourceRefSchema.parse({ vaultId, entityType: atom.root_type, entityId: atom.root_id })))
  if (roots.some((root) => root.vaultId !== vaultId)) throw new Error('WRONG_VAULT')
  return [...new Map(roots.map((root) => [JSON.stringify(root), root])).values()]
}
