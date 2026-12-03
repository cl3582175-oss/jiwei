ALTER TABLE parser_artifacts ADD source_ir_payload_id text REFERENCES derived_payloads(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE parser_artifacts ADD source_ir_hash text;
--> statement-breakpoint
ALTER TABLE parser_artifacts ADD source_ir_serialization_version text;
--> statement-breakpoint
CREATE INDEX parser_artifacts_source_ir_payload_id_fk ON parser_artifacts(source_ir_payload_id);
--> statement-breakpoint
DROP TRIGGER manifest_binding;
--> statement-breakpoint
CREATE TRIGGER manifest_binding BEFORE INSERT ON index_manifests WHEN (NEW.compatibility_epoch IS NOT NULL AND NEW.embedding_profile_id IS NULL) OR (NEW.embedding_profile_id IS NOT NULL AND (NEW.compatibility_epoch IS NOT NULL OR json_extract(NEW.vector_binding,'$.state') IS NOT 'vector_unavailable') AND NOT EXISTS (SELECT 1 FROM embedding_compatibility_epochs e WHERE e.id=NEW.compatibility_epoch AND e.profile_id=NEW.embedding_profile_id)) OR (json_extract(NEW.vector_binding,'$.state') IS NOT 'vector_unavailable' AND NOT EXISTS (SELECT 1 FROM vector_index_catalog v WHERE v.id=json_extract(NEW.vector_binding,'$.physicalIndexId') AND v.embedding_profile_id=NEW.embedding_profile_id AND v.compatibility_epoch=NEW.compatibility_epoch AND v.generation=json_extract(NEW.vector_binding,'$.generation') AND v.schema_hash=json_extract(NEW.vector_binding,'$.schemaHash') AND v.embedding_profile_id=json_extract(NEW.vector_binding,'$.profileId') AND v.compatibility_epoch=json_extract(NEW.vector_binding,'$.compatibilityEpoch'))) OR (NEW.lexical_index_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM lexical_index_catalog l WHERE l.id=NEW.lexical_index_id AND l.id=json_extract(NEW.lexical_binding,'$.lexicalIndexId') AND l.generation=json_extract(NEW.lexical_binding,'$.generation') AND l.schema_hash=json_extract(NEW.lexical_binding,'$.schemaHash') AND l.serialization_version=json_extract(NEW.lexical_binding,'$.serializationVersion'))) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_source_ir_immutable BEFORE UPDATE ON parser_artifacts WHEN NEW.source_ir_hash IS NOT OLD.source_ir_hash OR NEW.source_ir_serialization_version IS NOT OLD.source_ir_serialization_version OR (NEW.source_ir_payload_id IS NOT NULL AND NEW.source_ir_payload_id IS NOT OLD.source_ir_payload_id) BEGIN SELECT RAISE(ABORT,'SOURCE_IR_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_source_ir_unavailable AFTER UPDATE ON parser_artifacts WHEN OLD.source_ir_payload_id IS NOT NULL AND NEW.source_ir_payload_id IS NULL BEGIN UPDATE parser_artifacts SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_source_ir_owner_insert BEFORE INSERT ON parser_artifacts WHEN NEW.source_ir_payload_id IS NOT NULL AND (NEW.source_ir_serialization_version IS NOT 'source-ir-json-v1' OR NOT EXISTS (SELECT 1 FROM derived_payloads p JOIN representation_revisions r ON r.id=NEW.revision_id WHERE p.id=NEW.source_ir_payload_id AND p.scope_key=NEW.payload_scope_key AND json_array(json_extract(p.scope_key,'$[0]'),json_extract(p.scope_key,'$[1]'))=json_array(r.root_type,r.root_id) AND p.content_hash=NEW.source_ir_hash AND rag_sha256(p.bytes)=NEW.source_ir_hash)) BEGIN SELECT RAISE(ABORT,'SOURCE_IR_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER parser_artifacts_source_ir_owner_update BEFORE UPDATE ON parser_artifacts WHEN NEW.source_ir_payload_id IS NOT NULL AND (NEW.source_ir_serialization_version IS NOT 'source-ir-json-v1' OR NOT EXISTS (SELECT 1 FROM derived_payloads p JOIN representation_revisions r ON r.id=NEW.revision_id WHERE p.id=NEW.source_ir_payload_id AND p.scope_key=NEW.payload_scope_key AND json_array(json_extract(p.scope_key,'$[0]'),json_extract(p.scope_key,'$[1]'))=json_array(r.root_type,r.root_id) AND p.content_hash=NEW.source_ir_hash AND rag_sha256(p.bytes)=NEW.source_ir_hash)) BEGIN SELECT RAISE(ABORT,'SOURCE_IR_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
ALTER TABLE retrieval_projections ADD payload_scope_key text;
--> statement-breakpoint
ALTER TABLE retrieval_projections ADD metadata_payload_id text REFERENCES derived_payloads(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE retrieval_projections ADD metadata_hash text;
--> statement-breakpoint
ALTER TABLE retrieval_projections ADD availability text NOT NULL DEFAULT 'unavailable';
--> statement-breakpoint
CREATE INDEX retrieval_projections_metadata_payload_id_fk ON retrieval_projections(metadata_payload_id);
--> statement-breakpoint
CREATE INDEX retrieval_projections_payload_scope_key_idx ON retrieval_projections(payload_scope_key);
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_payload_scope_immutable BEFORE UPDATE ON retrieval_projections WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_metadata_immutable BEFORE UPDATE ON retrieval_projections WHEN NEW.metadata_hash IS NOT OLD.metadata_hash OR (NEW.metadata_payload_id IS NOT NULL AND NEW.metadata_payload_id IS NOT OLD.metadata_payload_id) BEGIN SELECT RAISE(ABORT,'PROJECTION_METADATA_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_metadata_unavailable AFTER UPDATE ON retrieval_projections WHEN OLD.metadata_payload_id IS NOT NULL AND NEW.metadata_payload_id IS NULL BEGIN UPDATE retrieval_projections SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_payload_owner_insert BEFORE INSERT ON retrieval_projections WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 OR NOT EXISTS(SELECT 1 FROM representation_revisions r WHERE r.id=NEW.revision_id AND json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]'))=json_array(r.root_type,r.root_id)) ELSE 1 END)) OR (NEW.metadata_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.metadata_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.metadata_hash AND rag_sha256(p.bytes)=NEW.metadata_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER retrieval_projections_payload_owner_update BEFORE UPDATE ON retrieval_projections WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 OR NOT EXISTS(SELECT 1 FROM representation_revisions r WHERE r.id=NEW.revision_id AND json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]'))=json_array(r.root_type,r.root_id)) ELSE 1 END)) OR (NEW.metadata_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.metadata_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.metadata_hash AND rag_sha256(p.bytes)=NEW.metadata_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
