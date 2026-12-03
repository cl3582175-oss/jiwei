import { getSqlite } from '../../db'
import { newId } from '../../lib/ids'
import type { EvidenceDependencyGraph } from '@shared/ragCore'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { currentRepresentationVault } from '../ai/requestReader'
import { assertRegisteredKnowledgeConnection } from '../knowledgeHealth/vault'
import { canReadSource } from '../attachmentsAccess'
import {
  captureRootMetadataDependencies,
  captureWebMetadataDependencies,
  historyEvidenceDependenciesReadable,
  mergeEvidenceDependencies
} from '../ai/evidenceDependencies'

interface PageOwner {
  tabId: string
  scope: string
  url: string
}
const outputs = new Map<string, PageOwner & { opened: OpenedRepresentationVault; graph: EvidenceDependencyGraph }>()
/** Vault closure does not destroy pixels in an existing browser document. */
export function forgetPageReadingOutputs(tabId: string): void {
  outputs.delete(tabId)
}

export function assertPageEvidenceOwner(owner: PageOwner, opened: OpenedRepresentationVault): void {
  const prior = outputs.get(owner.tabId)
  if (prior?.scope === owner.scope && prior.opened.connection !== opened.connection) throw new Error('BROWSER_PAGE_OWNER_CHANGED')
}

/** Main records before returning an actual reading result to the isolated
 * preload. A page can retain/move old closed-shadow hosts, so a screenshot
 * conservatively inherits every delivered output in this document lifetime. */
export function recordPageReadingOutput(owner: PageOwner, opened: OpenedRepresentationVault, graph: EvidenceDependencyGraph): void {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (getSqlite() !== opened.connection) throw new Error('BROWSER_PAGE_OWNER_CHANGED')
  assertPageEvidenceOwner(owner, opened)
  const prior = outputs.get(owner.tabId),
    same = prior?.scope === owner.scope
  outputs.set(owner.tabId, { ...owner, opened, graph: mergeEvidenceDependencies(newId(), [...(same ? [prior.graph] : []), graph]) })
}

export interface PageEvidenceInput {
  opened: OpenedRepresentationVault
  graph: EvidenceDependencyGraph
  assertCurrent(): void
}

/** A frozen frame is a main-owned raster, not a new webpage original or a
 * citation. Sampling after capturePage includes every output that could have
 * reached its pixels; navigation is checked separately by the capture owner. */
export function capturePageEvidence(owner: PageOwner, sourceId: string | null, metadata: unknown): PageEvidenceInput {
  const opened = currentRepresentationVault(),
    prior = outputs.get(owner.tabId)
  assertPageEvidenceOwner(owner, opened)
  const inherited = prior?.scope === owner.scope ? [prior.graph] : [],
    graph = mergeEvidenceDependencies(newId(), [
      captureWebMetadataDependencies(opened, newId(), owner.url, metadata),
      ...inherited,
      ...(sourceId
        ? [
            captureRootMetadataDependencies(
              opened,
              newId(),
              { vaultId: opened.vaultId, entityType: 'source', entityId: sourceId },
              metadata
            )
          ]
        : [])
    ])
  return bindPageEvidence(opened, graph)
}

export function bindPageEvidence(opened: OpenedRepresentationVault, graph: EvidenceDependencyGraph): PageEvidenceInput {
  const context = JSON.stringify({ evidenceDependencies: graph }),
    input = {
      opened,
      graph,
      assertCurrent(): void {
        if (
          getSqlite() !== opened.connection ||
          !opened.connection.open ||
          !historyEvidenceDependenciesReadable(context, '', opened.connection)
        )
          throw new Error('BROWSER_CAPTURE_INPUT_UNAVAILABLE')
      }
    }
  input.assertCurrent()
  return input
}

export function addPageEvidenceSource(input: PageEvidenceInput, sourceId: string, metadata: unknown): PageEvidenceInput {
  input.assertCurrent()
  if (!canReadSource(sourceId, null, input.opened.connection)) throw new Error('BROWSER_CAPTURE_INPUT_UNAVAILABLE')
  return bindPageEvidence(
    input.opened,
    mergeEvidenceDependencies(newId(), [
      input.graph,
      captureRootMetadataDependencies(
        input.opened,
        newId(),
        { vaultId: input.opened.vaultId, entityType: 'source', entityId: sourceId },
        metadata
      )
    ])
  )
}
