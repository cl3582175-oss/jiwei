import type Database from 'better-sqlite3'
import { SourceRefSchema, type SourceRef } from '@shared/ragCore'
import { readQuery } from '../../db/readQuery'
import type { VisibleRootMetadata } from './access'
import { privateAttachmentsOf } from '../notePrivacyRead'
import type { SourceEvidenceNamespaceCheck } from '../sourceEvidenceRead'

type MetadataRow = { title: string; ai_excluded: number; deleted_at: number | null; space?: string }
const privateMetadataRoot = (row: MetadataRow, privateNote: boolean) => row.space === 'attachment' || privateNote
function projectVisibleMetadata(
  root: SourceRef,
  row: MetadataRow | undefined,
  privateNote: boolean,
  privateOwner?: (privateNote: boolean) => boolean
): VisibleRootMetadata | null {
  if (!row || row.deleted_at !== null) return null
  const privateRoot = privateMetadataRoot(row, privateNote)
  if (privateRoot && !privateOwner?.(privateNote)) return null
  return { rootRef: { ...root }, title: row.title, aiExcluded: !!row.ai_excluded, private: privateRoot }
}

/** The shared visibility rule. Live private-context ownership is supplied only by
 * the existing main policy; registered read-only readers never supply it. */
export function readVisibleMetadata(
  connection: Database.Database,
  vaultId: string,
  root: SourceRef,
  privateOwner?: (privateNote: boolean) => boolean,
  assertNamespace?: SourceEvidenceNamespaceCheck
): VisibleRootMetadata | null {
  SourceRefSchema.parse(root)
  if (root.vaultId !== vaultId || !['note', 'source'].includes(root.entityType)) return null
  const row = readQuery(
    connection,
    root.entityType === 'note'
      ? 'SELECT title,ai_excluded,deleted_at FROM notes WHERE id=?'
      : 'SELECT title,ai_excluded,deleted_at,space FROM sources WHERE id=?'
  ).get(root.entityId) as MetadataRow | undefined
  if (!row || row.deleted_at !== null) return null
  const privateNote = root.entityType === 'note' && privateAttachmentsOf(root.entityId, connection, assertNamespace).length > 0
  return projectVisibleMetadata(root, row, privateNote, privateOwner)
}
export function readMetadataList(
  connection: Database.Database,
  vaultId: string,
  visible: (ref: SourceRef) => VisibleRootMetadata | null,
  verifyNamespace?: () => void
): { items: VisibleRootMetadata[]; count: number } {
  verifyNamespace?.()
  const rows = connection
    .prepare(
      "SELECT 'note' AS entityType,id AS entityId,title,ai_excluded,deleted_at,NULL AS space FROM notes WHERE deleted_at IS NULL UNION ALL SELECT 'source',id,title,ai_excluded,deleted_at,space FROM sources WHERE deleted_at IS NULL"
    )
    .all() as (Pick<SourceRef, 'entityType' | 'entityId'> & MetadataRow)[]
  const items = rows.flatMap((row) => {
    const root = { vaultId, entityType: row.entityType, entityId: row.entityId }
    // Public source metadata has exactly the shared row rule above. Notes still
    // traverse current proposal/origin dependencies; private sources retain the
    // caller's actual private-context authority. No result survives this call.
    const item =
      row.entityType === 'source' && !privateMetadataRoot(row, false)
        ? projectVisibleMetadata(SourceRefSchema.parse(root), row, false)
        : visible(root)
    return item ? [item] : []
  })
  verifyNamespace?.()
  return { items, count: items.length }
}
