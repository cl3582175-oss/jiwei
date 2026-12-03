CREATE TABLE `lexical_search_fields` (
	`lexical_entry_id` text PRIMARY KEY NOT NULL,
	`actual_input_hash` text NOT NULL,
	`search_text` text,
	`exact_fields` text,
	`headings` text,
	`reason_code` text,
	FOREIGN KEY (`lexical_entry_id`) REFERENCES `lexical_index_entries`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "lexical_search_fields_state" CHECK(("lexical_search_fields"."reason_code" IS NULL AND "lexical_search_fields"."search_text" IS NOT NULL AND "lexical_search_fields"."exact_fields" IS NOT NULL
        AND json_type("lexical_search_fields"."exact_fields")='array' AND "lexical_search_fields"."headings" IS NOT NULL)
      OR ("lexical_search_fields"."reason_code" IS NOT NULL AND "lexical_search_fields"."search_text" IS NULL AND "lexical_search_fields"."exact_fields" IS NULL AND "lexical_search_fields"."headings" IS NULL))
);
--> statement-breakpoint
-- Publication and the resumable upgrade use the same versioned serializer.
-- CROSS JOIN evaluates one result per selected entry before its fields are extracted.
CREATE VIEW lexical_search_field_inputs AS
SELECT e.rowid entry_rowid,e.id lexical_entry_id,e.actual_input_hash,
  json_extract(checked.value,'$.searchText') search_text,
  json_extract(checked.value,'$.exactFields') exact_fields,
  json_extract(checked.value,'$.headings') headings,
  json_extract(checked.value,'$.reasonCode') reason_code
FROM lexical_index_entries e
JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
LEFT JOIN derived_payloads p ON p.id=c.body_payload_id AND p.scope_key=c.payload_scope_key AND p.content_hash=c.content_hash
LEFT JOIN derived_payloads a ON a.id=c.aux_payload_id AND a.scope_key=c.payload_scope_key
CROSS JOIN json_each(json_array(
  CASE WHEN a.id IS NULL THEN json_object('reasonCode','LEXICAL_FIELDS_UNAVAILABLE')
  ELSE rag_lexical_input(e.serialization_version,p.bytes,c.content_hash,a.bytes,a.content_hash,
    e.actual_input_hash,c.logical_unit_id,c.revision_id) END
)) checked
WHERE e.state='ready' AND c.enabled=1 AND c.availability='available';
--> statement-breakpoint
CREATE TRIGGER lexical_search_fields_insert AFTER INSERT ON lexical_index_entries WHEN NEW.state='ready'
BEGIN
  INSERT INTO lexical_search_fields(lexical_entry_id,actual_input_hash,search_text,exact_fields,headings,reason_code)
  SELECT lexical_entry_id,actual_input_hash,search_text,exact_fields,headings,reason_code
  FROM lexical_search_field_inputs WHERE lexical_entry_id=NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER lexical_search_fields_binding BEFORE INSERT ON lexical_search_fields
WHEN EXISTS (SELECT 1 FROM lexical_search_fields s WHERE s.lexical_entry_id=NEW.lexical_entry_id)
OR NOT EXISTS (
  SELECT 1 FROM lexical_index_entries e JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
  WHERE e.id=NEW.lexical_entry_id AND e.actual_input_hash=NEW.actual_input_hash
    AND e.state='ready' AND c.enabled=1 AND c.availability='available'
) BEGIN SELECT RAISE(ABORT,'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER lexical_search_fields_immutable BEFORE UPDATE ON lexical_search_fields
BEGIN SELECT RAISE(ABORT,'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
DROP TRIGGER purge_chunk_terms;
--> statement-breakpoint
CREATE TRIGGER purge_chunk_terms AFTER UPDATE OF body_payload_id,aux_payload_id ON retrieval_chunk_revisions
WHEN (OLD.body_payload_id IS NOT NULL AND NEW.body_payload_id IS NULL)
  OR (OLD.aux_payload_id IS NOT NULL AND NEW.aux_payload_id IS NULL)
BEGIN
  DELETE FROM lexical_search_fields WHERE lexical_entry_id IN (SELECT id FROM lexical_index_entries WHERE chunk_revision_id=NEW.id);
  DELETE FROM rag_lexical_fts WHERE rowid IN (SELECT fts_rowid FROM lexical_index_entries WHERE chunk_revision_id=NEW.id);
  UPDATE lexical_index_entries SET state='unavailable',reason_code='PAYLOAD_PURGED' WHERE chunk_revision_id=NEW.id;
END;
