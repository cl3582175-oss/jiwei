import { tablePreview } from '../../lib/attachmentText'
import type { EvidenceTextView } from './evidenceReader'
import type { RequestReadSession } from './requestReadSession'
import { selectedContextHit } from './selectedContext'

/** Initial native table previews keep the existing 200-row policy. Citation text
 * is an exact selected prefix; generated preview notices are kept outside it. */
export function attachmentPreview(reader: RequestReadSession, view: EvidenceTextView) {
  const read = reader.readRoot(view.rootRef)
  const tables = new Set(
    read.kind === 'durable_manifest'
      ? read.revision.units.filter((item) => item.unit.kind === 'table_region').map((item) => item.unit.unitId)
      : []
  )
  const preview =
    read.kind === 'transient_snapshot' && read.snapshot.kind === 'source'
      ? new Map(tablePreview([...read.snapshot.segments]).map((segment) => [segment.id, segment.text]))
      : read.kind === 'durable_manifest'
        ? new Map(
            tablePreview(
              view.units.map((unit) => ({
                id: unit.identity.id,
                sourceId: view.rootRef.entityId,
                text: unit.text ?? '',
                kind:
                  tables.has(unit.identity.id) || unit.nativeRefs.some((span) => span.location.kind === 'sheet') ? 'table' : 'paragraph',
                // The selected semantic span does not establish the original table's row
                // offset. Preserve the existing header-only unknown-position preview.
                locator: { ...unit.locator, sheet: true }
              }))
            ).map((unit) => [unit.id, unit.text])
          )
        : null
  const notices = new Set<string>()
  const hits = view.units.flatMap((unit) => {
    if (unit.projectionRole === 'navigation' || unit.text === null || (!unit.text.trim() && !unit.nativeCellFields?.length)) return []
    if (!preview) return [selectedContextHit(reader, view, unit)]
    const rendered = preview.get(read.kind === 'durable_manifest' ? unit.identity.id : (unit.nativeId ?? ''))
    if (rendered === undefined) return []
    if (rendered === unit.text) return [selectedContextHit(reader, view, unit)]
    const notice = rendered.match(/\n（共 [^\n]+）$/)?.[0]
    if (notice) notices.add(notice.trim())
    let prefix = notice ? rendered.slice(0, -notice.length) : rendered
    if (!unit.text.startsWith(prefix) && prefix.endsWith('</table>')) prefix = prefix.slice(0, -8).trimEnd()
    // A transformed preview has no exact range in this selected text. It is not
    // silently promoted to evidence; full source_read remains available.
    if (!prefix || !unit.text.startsWith(prefix)) {
      notices.add('Table preview unavailable; use source_read for selected text.')
      return []
    }
    return [selectedContextHit(reader, view, unit, prefix.length)]
  })
  return { hits, notice: [...notices].join('\n') }
}
