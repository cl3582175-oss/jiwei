-- Retained roots can share lexical entries between compatible catalogs.
-- Membership still requires a selected revision and the manifest's format.
DROP TRIGGER IF EXISTS manifest_lexical_members_binding;
--> statement-breakpoint
CREATE TRIGGER manifest_lexical_members_binding BEFORE INSERT ON manifest_lexical_members
WHEN NOT EXISTS (
  SELECT 1 FROM lexical_index_entries e
  JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
  JOIN index_manifest_entries roots ON roots.revision_id=c.revision_id
  JOIN index_manifests m ON m.id=roots.manifest_id
  JOIN lexical_index_catalog entry_catalog ON entry_catalog.id=e.lexical_index_id
  JOIN lexical_index_catalog manifest_catalog ON manifest_catalog.id=m.lexical_index_id
  WHERE e.id=NEW.lexical_entry_id AND m.id=NEW.manifest_id AND e.state='ready'
    AND e.serialization_version=manifest_catalog.serialization_version AND entry_catalog.schema_hash=manifest_catalog.schema_hash
)
BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
