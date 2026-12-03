-- Generated rag_runs DDL is rebuilt inside the existing Drizzle migration transaction.
-- Preserve every old byte/reference; native readers use NULL rather than a fabricated manifest.
-- Unknown objects or delete actions fail closed before any table is replaced.
CREATE TEMP TABLE native_trace_migration_valid(ok INTEGER CONSTRAINT NATIVE_TRACE_MIGRATION_INVALID CHECK(ok=1));
--> statement-breakpoint
CREATE TEMP TABLE native_trace_migration_objects(type TEXT NOT NULL,name TEXT PRIMARY KEY NOT NULL,tbl_name TEXT NOT NULL,sql TEXT);
--> statement-breakpoint
INSERT INTO native_trace_migration_objects(type,name,tbl_name,sql) VALUES
('index','sqlite_autoindex_rag_runs_1','rag_runs',NULL),
('trigger','rag_runs_immutable','rag_runs','CREATE TRIGGER rag_runs_immutable BEFORE UPDATE ON rag_runs WHEN NEW.id IS NOT OLD.id OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.message_id IS NOT OLD.message_id OR NEW.original_query_hash IS NOT OLD.original_query_hash OR NEW.scope_hash IS NOT OLD.scope_hash OR NEW.manifest_id IS NOT OLD.manifest_id OR NEW.config_hash IS NOT OLD.config_hash OR NEW.parent_run_id IS NOT OLD.parent_run_id OR NEW.intent IS NOT OLD.intent OR NEW.retention IS NOT OLD.retention OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, ''RAG_STORAGE_INVARIANT''); END'),
('trigger','rag_runs_retain_identity','rag_runs','CREATE TRIGGER rag_runs_retain_identity BEFORE DELETE ON rag_runs BEGIN SELECT RAISE(ABORT, ''RAG_STORAGE_INVARIANT''); END'),
('trigger','rag_runs_query_payload_id_detach','rag_runs','CREATE TRIGGER rag_runs_query_payload_id_detach BEFORE UPDATE ON rag_runs WHEN NEW.query_payload_id IS NOT NULL AND NEW.query_payload_id IS NOT OLD.query_payload_id BEGIN SELECT RAISE(ABORT, ''RAG_STORAGE_INVARIANT''); END'),
('trigger','rag_runs_query_payload_id_unavailable','rag_runs','CREATE TRIGGER rag_runs_query_payload_id_unavailable AFTER UPDATE ON rag_runs WHEN OLD.query_payload_id IS NOT NULL AND NEW.query_payload_id IS NULL BEGIN UPDATE rag_runs SET availability=''unavailable'' WHERE id=NEW.id; END'),
('trigger','rag_runs_values_insert','rag_runs','CREATE TRIGGER rag_runs_values_insert BEFORE INSERT ON rag_runs WHEN (NEW.retention IS NOT NULL AND NOT json_valid(NEW.retention)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != ''integer'' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != ''integer'' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, ''RAG_STORAGE_INVARIANT''); END'),
('trigger','rag_runs_values_update','rag_runs','CREATE TRIGGER rag_runs_values_update BEFORE UPDATE ON rag_runs WHEN (NEW.retention IS NOT NULL AND NOT json_valid(NEW.retention)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != ''integer'' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != ''integer'' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, ''RAG_STORAGE_INVARIANT''); END'),
('index','rag_runs_query_payload_id_fk','rag_runs','CREATE INDEX rag_runs_query_payload_id_fk ON rag_runs(query_payload_id)'),
('index','rag_runs_manifest_id_fk','rag_runs','CREATE INDEX rag_runs_manifest_id_fk ON rag_runs(manifest_id)'),
('trigger','rag_runs_stable_id','rag_runs','CREATE TRIGGER rag_runs_stable_id BEFORE UPDATE ON rag_runs WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,''RAG_ID_IMMUTABLE''); END'),
('trigger','rag_runs_payload_scope_immutable','rag_runs','CREATE TRIGGER rag_runs_payload_scope_immutable BEFORE UPDATE ON rag_runs WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key BEGIN SELECT RAISE(ABORT,''PAYLOAD_LIFECYCLE_IMMUTABLE''); END'),
('trigger','rag_runs_payload_owner_insert','rag_runs','CREATE TRIGGER rag_runs_payload_owner_insert BEFORE INSERT ON rag_runs WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,''$[0]''),json_extract(NEW.payload_scope_key,''$[1]'')) IS NOT json_array(''run'',NEW.id) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,''$[2]'')!=''text'' OR length(json_extract(NEW.payload_scope_key,''$[2]''))=0 ELSE 1 END)) OR (NEW.query_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.query_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.original_query_hash AND rag_sha256(p.bytes)=NEW.original_query_hash)) BEGIN SELECT RAISE(ABORT,''PAYLOAD_OWNER_OR_HASH_MISMATCH''); END'),
('trigger','rag_runs_payload_owner_update','rag_runs','CREATE TRIGGER rag_runs_payload_owner_update BEFORE UPDATE ON rag_runs WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,''$[0]''),json_extract(NEW.payload_scope_key,''$[1]'')) IS NOT json_array(''run'',NEW.id) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,''$[2]'')!=''text'' OR length(json_extract(NEW.payload_scope_key,''$[2]''))=0 ELSE 1 END)) OR (NEW.query_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.query_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.original_query_hash AND rag_sha256(p.bytes)=NEW.original_query_hash)) BEGIN SELECT RAISE(ABORT,''PAYLOAD_OWNER_OR_HASH_MISMATCH''); END'),
('trigger','rag_query_plans_payload_owner_insert','rag_query_plans','CREATE TRIGGER rag_query_plans_payload_owner_insert BEFORE INSERT ON rag_query_plans WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,''$[0]''),json_extract(NEW.payload_scope_key,''$[1]'')) IS NOT (SELECT json_array(''run'',v.id) FROM rag_runs v WHERE v.id=NEW.run_id) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,''$[2]'')!=''text'' OR length(json_extract(NEW.payload_scope_key,''$[2]''))=0 ELSE 1 END)) OR (NEW.plan_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.plan_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,''PAYLOAD_OWNER_OR_HASH_MISMATCH''); END'),
('trigger','rag_query_plans_payload_owner_update','rag_query_plans','CREATE TRIGGER rag_query_plans_payload_owner_update BEFORE UPDATE ON rag_query_plans WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,''$[0]''),json_extract(NEW.payload_scope_key,''$[1]'')) IS NOT (SELECT json_array(''run'',v.id) FROM rag_runs v WHERE v.id=NEW.run_id) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,''$[2]'')!=''text'' OR length(json_extract(NEW.payload_scope_key,''$[2]''))=0 ELSE 1 END)) OR (NEW.plan_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.plan_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,''PAYLOAD_OWNER_OR_HASH_MISMATCH''); END'),
('index','rag_runs_payload_scope_key_idx','rag_runs','CREATE INDEX rag_runs_payload_scope_key_idx ON rag_runs(payload_scope_key)'),
('index','rag_runs_trace_payload_id_fk','rag_runs','CREATE INDEX rag_runs_trace_payload_id_fk ON rag_runs(trace_payload_id)'),
('trigger','rag_runs_trace_owner_insert','rag_runs','CREATE TRIGGER rag_runs_trace_owner_insert BEFORE INSERT ON rag_runs
WHEN (NEW.trace_hash IS NOT NULL AND (length(NEW.trace_hash)!=64 OR NEW.trace_hash GLOB ''*[^0-9a-f]*''))
OR (NEW.trace_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
WHERE p.id=NEW.trace_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.trace_hash AND rag_sha256(p.bytes)=NEW.trace_hash))
BEGIN SELECT RAISE(ABORT,''TRACE_PAYLOAD_OWNER_OR_HASH_MISMATCH''); END'),
('trigger','rag_runs_trace_owner_update','rag_runs','CREATE TRIGGER rag_runs_trace_owner_update BEFORE UPDATE ON rag_runs
WHEN NEW.trace_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
WHERE p.id=NEW.trace_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.trace_hash AND rag_sha256(p.bytes)=NEW.trace_hash)
BEGIN SELECT RAISE(ABORT,''TRACE_PAYLOAD_OWNER_OR_HASH_MISMATCH''); END'),
('trigger','rag_runs_trace_immutable','rag_runs','CREATE TRIGGER rag_runs_trace_immutable BEFORE UPDATE ON rag_runs
WHEN NEW.trace_hash IS NOT OLD.trace_hash OR (NEW.trace_payload_id IS NOT NULL AND NEW.trace_payload_id IS NOT OLD.trace_payload_id)
BEGIN SELECT RAISE(ABORT,''TRACE_IDENTITY_IMMUTABLE''); END'),
('trigger','rag_runs_trace_detached','rag_runs','CREATE TRIGGER rag_runs_trace_detached AFTER UPDATE ON rag_runs
WHEN OLD.trace_payload_id IS NOT NULL AND NEW.trace_payload_id IS NULL
BEGIN UPDATE rag_runs SET availability=''unavailable'' WHERE id=NEW.id; END'),
('trigger','answer_feedback_payload_owner_insert','answer_feedback','CREATE TRIGGER answer_feedback_payload_owner_insert BEFORE INSERT ON answer_feedback WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,''$[0]''),json_extract(NEW.payload_scope_key,''$[1]'')) IS NOT (CASE WHEN NEW.request_hash IS NOT NULL THEN json_array(''artifact'',''answer_feedback:''||NEW.id) ELSE (SELECT json_array(''run'',v.id) FROM rag_runs v WHERE v.id=NEW.run_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,''$[2]'')!=''text'' OR length(json_extract(NEW.payload_scope_key,''$[2]''))=0 ELSE 1 END)) OR (NEW.note_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.note_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,''PAYLOAD_OWNER_OR_HASH_MISMATCH''); END'),
('trigger','answer_feedback_payload_owner_update','answer_feedback','CREATE TRIGGER answer_feedback_payload_owner_update BEFORE UPDATE ON answer_feedback WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,''$[0]''),json_extract(NEW.payload_scope_key,''$[1]'')) IS NOT (CASE WHEN NEW.request_hash IS NOT NULL THEN json_array(''artifact'',''answer_feedback:''||NEW.id) ELSE (SELECT json_array(''run'',v.id) FROM rag_runs v WHERE v.id=NEW.run_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,''$[2]'')!=''text'' OR length(json_extract(NEW.payload_scope_key,''$[2]''))=0 ELSE 1 END)) OR (NEW.note_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.note_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,''PAYLOAD_OWNER_OR_HASH_MISMATCH''); END'),
('trigger','answer_feedback_submission_insert','answer_feedback','CREATE TRIGGER answer_feedback_submission_insert BEFORE INSERT ON answer_feedback
WHEN NEW.request_hash IS NOT NULL AND (
  typeof(NEW.request_hash)!=''text'' OR length(NEW.request_hash)!=64 OR NEW.request_hash GLOB ''*[^0-9a-f]*''
  OR NEW.type NOT IN (''citation_error'',''retrieval_omission'',''incomplete_answer'',''outdated'',''source_not_allowed'',''other'')
  OR NEW.availability!=''available'' OR NEW.payload_scope_key IS NULL
  OR NOT EXISTS (SELECT 1 FROM messages m JOIN conversations c ON c.id=m.conversation_id
    WHERE m.id=NEW.message_id AND m.role=''assistant'' AND m.status!=''streaming'' AND c.deleted_at IS NULL AND c.incognito=0)
  OR (NEW.run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM rag_runs r JOIN messages m ON m.id=NEW.message_id
    WHERE r.id=NEW.run_id AND r.message_id=m.id AND r.conversation_id=m.conversation_id))
  OR (NEW.issue_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM health_issues i
    WHERE i.id=NEW.issue_id AND i.root_type=''message'' AND i.root_id=NEW.message_id AND i.detector_origin=''human''))
  OR (CASE WHEN json_valid(NEW.evidence_refs) THEN json_type(NEW.evidence_refs)!=''array''
    OR json_array_length(NEW.evidence_refs)>50 OR EXISTS (SELECT 1 FROM json_each(NEW.evidence_refs) WHERE type!=''text'') ELSE 1 END)
  OR (NEW.note_payload_id IS NOT NULL AND EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.note_payload_id AND length(p.bytes)>48002))
) BEGIN SELECT RAISE(ABORT,''FEEDBACK_OWNER_OR_INPUT_INVALID''); END');
--> statement-breakpoint
INSERT INTO native_trace_migration_valid SELECT 0 WHERE EXISTS(
  SELECT type,name,tbl_name,sql FROM sqlite_master WHERE (tbl_name='rag_runs' AND type IN ('index','trigger')) OR (type IN ('trigger','view') AND lower(sql) LIKE '%rag_runs%')
  EXCEPT SELECT type,name,tbl_name,sql FROM native_trace_migration_objects
) OR EXISTS(
  SELECT type,name,tbl_name,sql FROM native_trace_migration_objects
  EXCEPT SELECT type,name,tbl_name,sql FROM sqlite_master WHERE (tbl_name='rag_runs' AND type IN ('index','trigger')) OR (type IN ('trigger','view') AND lower(sql) LIKE '%rag_runs%')
);
--> statement-breakpoint
INSERT INTO native_trace_migration_valid SELECT 0 FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
WHERE m.type='table' AND f."table"='rag_runs'
AND (f.on_delete!='NO ACTION' OR f.on_update!='NO ACTION' OR f."to"!='id');
--> statement-breakpoint
DROP TABLE native_trace_migration_objects;
--> statement-breakpoint
-- Keep foreign_keys enabled; all inbound references are NO ACTION. Never cascade through a table rebuild.
PRAGMA defer_foreign_keys=ON;
--> statement-breakpoint
DROP TRIGGER rag_query_plans_payload_owner_insert;
--> statement-breakpoint
DROP TRIGGER rag_query_plans_payload_owner_update;
--> statement-breakpoint
DROP TRIGGER answer_feedback_payload_owner_insert;
--> statement-breakpoint
DROP TRIGGER answer_feedback_payload_owner_update;
--> statement-breakpoint
DROP TRIGGER answer_feedback_submission_insert;
--> statement-breakpoint
CREATE TABLE `__new_rag_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`payload_scope_key` text,
	`conversation_id` text,
	`message_id` text,
	`query_payload_id` text,
	`trace_payload_id` text,
	`trace_hash` text,
	`original_query_hash` text NOT NULL,
	`scope_hash` text NOT NULL,
	`manifest_id` text,
	`pinned` integer DEFAULT 0 NOT NULL,
	`config_hash` text NOT NULL,
	`parent_run_id` text,
	`intent` text NOT NULL,
	`status` text NOT NULL,
	`retention` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`query_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`trace_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "rag_runs_pinned_valid" CHECK(typeof("__new_rag_runs"."pinned") = 'integer' AND "__new_rag_runs"."pinned" IN (0, 1))
);
--> statement-breakpoint
INSERT INTO `__new_rag_runs`("id", "payload_scope_key", "conversation_id", "message_id", "query_payload_id", "trace_payload_id", "trace_hash", "original_query_hash", "scope_hash", "manifest_id", "pinned", "config_hash", "parent_run_id", "intent", "status", "retention", "availability", "created_at", "updated_at") SELECT "id", "payload_scope_key", "conversation_id", "message_id", "query_payload_id", "trace_payload_id", "trace_hash", "original_query_hash", "scope_hash", "manifest_id", 0, "config_hash", "parent_run_id", "intent", "status", "retention", "availability", "created_at", "updated_at" FROM `rag_runs`;
--> statement-breakpoint
DROP TABLE `rag_runs`;
--> statement-breakpoint
ALTER TABLE `__new_rag_runs` RENAME TO `rag_runs`;
--> statement-breakpoint
CREATE TRIGGER rag_runs_immutable BEFORE UPDATE ON rag_runs WHEN NEW.id IS NOT OLD.id OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.message_id IS NOT OLD.message_id OR NEW.original_query_hash IS NOT OLD.original_query_hash OR NEW.scope_hash IS NOT OLD.scope_hash OR NEW.manifest_id IS NOT OLD.manifest_id OR NEW.config_hash IS NOT OLD.config_hash OR NEW.parent_run_id IS NOT OLD.parent_run_id OR NEW.intent IS NOT OLD.intent OR NEW.retention IS NOT OLD.retention OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_retain_identity BEFORE DELETE ON rag_runs BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_query_payload_id_detach BEFORE UPDATE ON rag_runs WHEN NEW.query_payload_id IS NOT NULL AND NEW.query_payload_id IS NOT OLD.query_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_query_payload_id_unavailable AFTER UPDATE ON rag_runs WHEN OLD.query_payload_id IS NOT NULL AND NEW.query_payload_id IS NULL BEGIN UPDATE rag_runs SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_values_insert BEFORE INSERT ON rag_runs WHEN (NEW.retention IS NOT NULL AND NOT json_valid(NEW.retention)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_values_update BEFORE UPDATE ON rag_runs WHEN (NEW.retention IS NOT NULL AND NOT json_valid(NEW.retention)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) OR (NEW.updated_at IS NOT NULL AND (typeof(NEW.updated_at) != 'integer' OR NEW.updated_at < 0 OR NEW.updated_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX rag_runs_query_payload_id_fk ON rag_runs(query_payload_id);
--> statement-breakpoint
CREATE INDEX rag_runs_manifest_id_fk ON rag_runs(manifest_id);
--> statement-breakpoint
CREATE TRIGGER rag_runs_stable_id BEFORE UPDATE ON rag_runs WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_payload_scope_immutable BEFORE UPDATE ON rag_runs WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_payload_owner_insert BEFORE INSERT ON rag_runs WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT json_array('run',NEW.id) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.query_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.query_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.original_query_hash AND rag_sha256(p.bytes)=NEW.original_query_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_payload_owner_update BEFORE UPDATE ON rag_runs WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT json_array('run',NEW.id) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.query_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.query_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.original_query_hash AND rag_sha256(p.bytes)=NEW.original_query_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER rag_query_plans_payload_owner_insert BEFORE INSERT ON rag_query_plans WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (SELECT json_array('run',v.id) FROM rag_runs v WHERE v.id=NEW.run_id) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.plan_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.plan_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER rag_query_plans_payload_owner_update BEFORE UPDATE ON rag_query_plans WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (SELECT json_array('run',v.id) FROM rag_runs v WHERE v.id=NEW.run_id) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.plan_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.plan_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE INDEX rag_runs_payload_scope_key_idx ON rag_runs(payload_scope_key);
--> statement-breakpoint
CREATE INDEX rag_runs_trace_payload_id_fk ON rag_runs(trace_payload_id);
--> statement-breakpoint
CREATE TRIGGER rag_runs_trace_owner_insert BEFORE INSERT ON rag_runs
WHEN (NEW.trace_hash IS NOT NULL AND (length(NEW.trace_hash)!=64 OR NEW.trace_hash GLOB '*[^0-9a-f]*'))
OR (NEW.trace_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
WHERE p.id=NEW.trace_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.trace_hash AND rag_sha256(p.bytes)=NEW.trace_hash))
BEGIN SELECT RAISE(ABORT,'TRACE_PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_trace_owner_update BEFORE UPDATE ON rag_runs
WHEN NEW.trace_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
WHERE p.id=NEW.trace_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.trace_hash AND rag_sha256(p.bytes)=NEW.trace_hash)
BEGIN SELECT RAISE(ABORT,'TRACE_PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_trace_immutable BEFORE UPDATE ON rag_runs
WHEN NEW.trace_hash IS NOT OLD.trace_hash OR (NEW.trace_payload_id IS NOT NULL AND NEW.trace_payload_id IS NOT OLD.trace_payload_id)
BEGIN SELECT RAISE(ABORT,'TRACE_IDENTITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER rag_runs_trace_detached AFTER UPDATE ON rag_runs
WHEN OLD.trace_payload_id IS NOT NULL AND NEW.trace_payload_id IS NULL
BEGIN UPDATE rag_runs SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_payload_owner_insert BEFORE INSERT ON answer_feedback WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.request_hash IS NOT NULL THEN json_array('artifact','answer_feedback:'||NEW.id) ELSE (SELECT json_array('run',v.id) FROM rag_runs v WHERE v.id=NEW.run_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.note_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.note_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_payload_owner_update BEFORE UPDATE ON answer_feedback WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.request_hash IS NOT NULL THEN json_array('artifact','answer_feedback:'||NEW.id) ELSE (SELECT json_array('run',v.id) FROM rag_runs v WHERE v.id=NEW.run_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.note_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.note_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_submission_insert BEFORE INSERT ON answer_feedback
WHEN NEW.request_hash IS NOT NULL AND (
  typeof(NEW.request_hash)!='text' OR length(NEW.request_hash)!=64 OR NEW.request_hash GLOB '*[^0-9a-f]*'
  OR NEW.type NOT IN ('citation_error','retrieval_omission','incomplete_answer','outdated','source_not_allowed','other')
  OR NEW.availability!='available' OR NEW.payload_scope_key IS NULL
  OR NOT EXISTS (SELECT 1 FROM messages m JOIN conversations c ON c.id=m.conversation_id
    WHERE m.id=NEW.message_id AND m.role='assistant' AND m.status!='streaming' AND c.deleted_at IS NULL AND c.incognito=0)
  OR (NEW.run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM rag_runs r JOIN messages m ON m.id=NEW.message_id
    WHERE r.id=NEW.run_id AND r.message_id=m.id AND r.conversation_id=m.conversation_id))
  OR (NEW.issue_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM health_issues i
    WHERE i.id=NEW.issue_id AND i.root_type='message' AND i.root_id=NEW.message_id AND i.detector_origin='human'))
  OR (CASE WHEN json_valid(NEW.evidence_refs) THEN json_type(NEW.evidence_refs)!='array'
    OR json_array_length(NEW.evidence_refs)>50 OR EXISTS (SELECT 1 FROM json_each(NEW.evidence_refs) WHERE type!='text') ELSE 1 END)
  OR (NEW.note_payload_id IS NOT NULL AND EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.note_payload_id AND length(p.bytes)>48002))
) BEGIN SELECT RAISE(ABORT,'FEEDBACK_OWNER_OR_INPUT_INVALID'); END;
--> statement-breakpoint
-- DROP/recreate may retain an old table-object deferred counter. Only reset it after
-- checking the entire final FK graph; any violation aborts and rolls back DDL, bytes and journal.
INSERT INTO native_trace_migration_valid SELECT 0 FROM pragma_foreign_key_check;
--> statement-breakpoint
DROP TABLE native_trace_migration_valid;
--> statement-breakpoint
PRAGMA defer_foreign_keys=OFF;
