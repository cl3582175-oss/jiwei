-- Generated table change; retain every legacy row and reinstall its immutable/payload guards.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_answer_feedback` (
	`id` text PRIMARY KEY NOT NULL,
	`payload_scope_key` text,
	`message_id` text NOT NULL,
	`run_id` text,
	`type` text NOT NULL,
	`note_payload_id` text,
	`evidence_refs` text NOT NULL,
	`request_hash` text,
	`issue_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `rag_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`note_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`issue_id`) REFERENCES `health_issues`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_answer_feedback`("id", "payload_scope_key", "message_id", "run_id", "type", "note_payload_id", "evidence_refs", "request_hash", "issue_id", "availability", "created_at") SELECT "id", "payload_scope_key", "message_id", "run_id", "type", "note_payload_id", "evidence_refs", NULL, "issue_id", "availability", "created_at" FROM `answer_feedback`;--> statement-breakpoint
DROP TABLE `answer_feedback`;--> statement-breakpoint
ALTER TABLE `__new_answer_feedback` RENAME TO `answer_feedback`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `answer_feedback_request` ON `answer_feedback` (`message_id`,`request_hash`);
--> statement-breakpoint
CREATE TRIGGER answer_feedback_immutable BEFORE UPDATE ON answer_feedback WHEN NEW.request_hash IS NOT OLD.request_hash OR NEW.id IS NOT OLD.id OR NEW.message_id IS NOT OLD.message_id OR NEW.run_id IS NOT OLD.run_id OR NEW.type IS NOT OLD.type OR NEW.evidence_refs IS NOT OLD.evidence_refs OR NEW.issue_id IS NOT OLD.issue_id OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_retain_identity BEFORE DELETE ON answer_feedback BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_note_payload_id_detach BEFORE UPDATE ON answer_feedback WHEN NEW.note_payload_id IS NOT NULL AND NEW.note_payload_id IS NOT OLD.note_payload_id BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_note_payload_id_unavailable AFTER UPDATE ON answer_feedback WHEN OLD.note_payload_id IS NOT NULL AND NEW.note_payload_id IS NULL BEGIN UPDATE answer_feedback SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_values_insert BEFORE INSERT ON answer_feedback WHEN (NEW.evidence_refs IS NOT NULL AND NOT json_valid(NEW.evidence_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_values_update BEFORE UPDATE ON answer_feedback WHEN (NEW.evidence_refs IS NOT NULL AND NOT json_valid(NEW.evidence_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX answer_feedback_run_id_fk ON answer_feedback(run_id);
--> statement-breakpoint
CREATE INDEX answer_feedback_note_payload_id_fk ON answer_feedback(note_payload_id);
--> statement-breakpoint
CREATE INDEX answer_feedback_issue_id_fk ON answer_feedback(issue_id);
--> statement-breakpoint
CREATE TRIGGER answer_feedback_stable_id BEFORE UPDATE ON answer_feedback WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_payload_scope_immutable BEFORE UPDATE ON answer_feedback WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_payload_owner_insert BEFORE INSERT ON answer_feedback WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.request_hash IS NOT NULL THEN json_array('artifact','answer_feedback:'||NEW.id) ELSE (SELECT json_array('run',v.id) FROM rag_runs v WHERE v.id=NEW.run_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.note_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.note_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER answer_feedback_payload_owner_update BEFORE UPDATE ON answer_feedback WHEN (NEW.payload_scope_key IS NOT NULL AND (CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array(json_extract(NEW.payload_scope_key,'$[0]'),json_extract(NEW.payload_scope_key,'$[1]')) IS NOT (CASE WHEN NEW.request_hash IS NOT NULL THEN json_array('artifact','answer_feedback:'||NEW.id) ELSE (SELECT json_array('run',v.id) FROM rag_runs v WHERE v.id=NEW.run_id) END) OR json_array_length(NEW.payload_scope_key)!=3 OR json_type(NEW.payload_scope_key,'$[2]')!='text' OR length(json_extract(NEW.payload_scope_key,'$[2]'))=0 ELSE 1 END)) OR (NEW.note_payload_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM derived_payloads p WHERE p.id=NEW.note_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash)) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE INDEX answer_feedback_payload_scope_key_idx ON answer_feedback(payload_scope_key);
--> statement-breakpoint
-- Legacy records keep their original representation. The new service must bind
-- a real persistent assistant message; an optional run must belong to that owner.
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
CREATE TRIGGER answer_feedback_no_revive BEFORE UPDATE ON answer_feedback
WHEN OLD.availability IN ('unavailable','restricted','expired') AND NEW.availability='available'
BEGIN SELECT RAISE(ABORT,'PAYLOAD_HISTORY_UNAVAILABLE'); END;
--> statement-breakpoint
DROP TRIGGER payload_scope_shape;
--> statement-breakpoint
CREATE TRIGGER payload_scope_shape BEFORE INSERT ON derived_payloads WHEN typeof(NEW.bytes)!='blob' OR CASE WHEN json_valid(NEW.scope_key) THEN
 json_type(NEW.scope_key)!='array' OR json_array_length(NEW.scope_key)!=3
 OR json_type(NEW.scope_key,'$[0]')!='text' OR json_type(NEW.scope_key,'$[1]')!='text' OR json_type(NEW.scope_key,'$[2]')!='text'
 OR json_extract(NEW.scope_key,'$[0]') NOT IN ('note','source','run','dataset_version','artifact')
 OR length(json_extract(NEW.scope_key,'$[1]'))=0 OR length(json_extract(NEW.scope_key,'$[2]'))=0
 OR (json_extract(NEW.scope_key,'$[0]')='artifact' AND NOT (json_extract(NEW.scope_key,'$[1]') GLOB 'answer_feedback:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'change_preview:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'index_publication:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'index_candidate_decision:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'claim_review:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'conflict_group:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'knowledge_gap_candidate:?*')) ELSE 1 END BEGIN SELECT RAISE(ABORT,'PAYLOAD_SCOPE_INVALID'); END;
