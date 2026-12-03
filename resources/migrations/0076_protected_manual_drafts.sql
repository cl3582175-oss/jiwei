CREATE TABLE `manual_form_draft_parents` (
	`draft_id` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`parent_payload_id` text NOT NULL,
	PRIMARY KEY(`draft_id`, `parent_payload_id`),
	FOREIGN KEY (`draft_id`) REFERENCES `manual_form_drafts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parent_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `manual_form_draft_parents_parent` ON `manual_form_draft_parents` (`parent_payload_id`);--> statement-breakpoint
CREATE TABLE `manual_form_drafts` (
	`id` text PRIMARY KEY NOT NULL,
	`actor` text NOT NULL,
	`kind` text NOT NULL,
	`draft_key` text NOT NULL,
	`selector_json` text NOT NULL,
	`binding_hash` text NOT NULL,
	`content_hash` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`payload_id` text,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `manual_form_drafts_actor_key` ON `manual_form_drafts` (`actor`,`draft_key`);
--> statement-breakpoint
CREATE TRIGGER manual_form_drafts_payload_scope_immutable BEFORE UPDATE ON manual_form_drafts WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER manual_form_drafts_payload_owner_insert BEFORE INSERT ON manual_form_drafts
WHEN NEW.payload_scope_key IS NOT json_array('artifact','manual_form_draft:'||NEW.id,'manual-form-v1')
 OR (NEW.payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.payload_id
 AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.content_hash AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER manual_form_drafts_payload_owner_update BEFORE UPDATE ON manual_form_drafts
WHEN NEW.payload_scope_key IS NOT json_array('artifact','manual_form_draft:'||NEW.id,'manual-form-v1')
 OR (NEW.payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.payload_id
 AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.content_hash AND rag_sha256(p.bytes)=p.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER manual_form_drafts_values BEFORE INSERT ON manual_form_drafts
WHEN NEW.kind NOT IN ('claim','duplicate','form') OR length(NEW.actor) NOT BETWEEN 1 AND 128
 OR length(NEW.draft_key) NOT BETWEEN 1 AND 512 OR NOT json_valid(NEW.selector_json)
 OR length(NEW.selector_json)>65536 OR length(NEW.binding_hash)<>64 OR length(NEW.content_hash)<>64
 OR NEW.availability<>'available' OR NEW.payload_id IS NULL
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR typeof(NEW.updated_at)<>'integer' OR NEW.updated_at<NEW.created_at
BEGIN SELECT RAISE(ABORT,'MANUAL_DRAFT_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER manual_form_drafts_identity BEFORE UPDATE ON manual_form_drafts
WHEN NEW.id IS NOT OLD.id OR NEW.actor IS NOT OLD.actor OR NEW.kind IS NOT OLD.kind
 OR NEW.draft_key IS NOT OLD.draft_key OR NEW.selector_json IS NOT OLD.selector_json
 OR NEW.binding_hash IS NOT OLD.binding_hash OR NEW.content_hash IS NOT OLD.content_hash
 OR NEW.created_at IS NOT OLD.created_at
 OR (NEW.payload_id IS NOT NULL AND NEW.payload_id IS NOT OLD.payload_id)
 OR (OLD.availability='unavailable' AND NEW.availability<>'unavailable')
BEGIN SELECT RAISE(ABORT,'MANUAL_DRAFT_IDENTITY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER manual_form_drafts_no_replace BEFORE INSERT ON manual_form_drafts
WHEN EXISTS(SELECT 1 FROM manual_form_drafts WHERE id=NEW.id OR (actor=NEW.actor AND draft_key=NEW.draft_key))
BEGIN SELECT RAISE(ABORT,'MANUAL_DRAFT_EXISTS'); END;
--> statement-breakpoint
CREATE TRIGGER manual_form_draft_parents_values BEFORE INSERT ON manual_form_draft_parents
WHEN NOT EXISTS(SELECT 1 FROM manual_form_drafts d JOIN derived_payloads p ON p.id=NEW.parent_payload_id
 WHERE d.id=NEW.draft_id AND d.availability='available' AND d.payload_id<>p.id AND rag_sha256(p.bytes)=p.content_hash)
BEGIN SELECT RAISE(ABORT,'MANUAL_DRAFT_PARENT_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER manual_form_draft_parents_immutable BEFORE UPDATE ON manual_form_draft_parents
BEGIN SELECT RAISE(ABORT,'MANUAL_DRAFT_PARENT_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER manual_form_draft_parent_removed AFTER DELETE ON manual_form_draft_parents
BEGIN
 UPDATE manual_form_drafts SET availability='unavailable' WHERE id=OLD.draft_id;
 DELETE FROM derived_payloads WHERE id=(SELECT payload_id FROM manual_form_drafts WHERE id=OLD.draft_id);
 UPDATE manual_form_drafts SET payload_id=NULL WHERE id=OLD.draft_id;
END;
--> statement-breakpoint
CREATE TRIGGER manual_form_draft_payload_removed AFTER DELETE ON derived_payloads
BEGIN
 UPDATE manual_form_drafts SET payload_id=NULL,availability='unavailable' WHERE payload_id=OLD.id;
 DELETE FROM manual_form_draft_parents WHERE parent_payload_id=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER manual_form_draft_deleted AFTER DELETE ON manual_form_drafts
BEGIN
 DELETE FROM manual_form_draft_parents WHERE draft_id=OLD.id;
 DELETE FROM derived_payloads WHERE id=OLD.payload_id;
END;

--> statement-breakpoint
CREATE TRIGGER manual_form_draft_parents_payload_owner_insert BEFORE INSERT ON manual_form_draft_parents WHEN NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.parent_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;

--> statement-breakpoint
CREATE TRIGGER manual_form_draft_parents_payload_owner_update BEFORE UPDATE ON manual_form_draft_parents WHEN NOT EXISTS(SELECT 1 FROM derived_payloads p WHERE p.id=NEW.parent_payload_id AND p.scope_key=NEW.payload_scope_key AND rag_sha256(p.bytes)=p.content_hash) BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;

--> statement-breakpoint
CREATE TRIGGER manual_form_draft_parents_payload_scope_immutable BEFORE UPDATE ON manual_form_draft_parents WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;

--> statement-breakpoint
DROP TRIGGER payload_scope_shape;
--> statement-breakpoint
CREATE TRIGGER payload_scope_shape BEFORE INSERT ON derived_payloads WHEN typeof(NEW.bytes)!='blob' OR CASE WHEN json_valid(NEW.scope_key) THEN
 json_type(NEW.scope_key)!='array' OR json_array_length(NEW.scope_key)!=3
 OR json_type(NEW.scope_key,'$[0]')!='text' OR json_type(NEW.scope_key,'$[1]')!='text' OR json_type(NEW.scope_key,'$[2]')!='text'
 OR json_extract(NEW.scope_key,'$[0]') NOT IN ('note','source','run','dataset_version','artifact')
 OR length(json_extract(NEW.scope_key,'$[1]'))=0 OR length(json_extract(NEW.scope_key,'$[2]'))=0
 OR (json_extract(NEW.scope_key,'$[0]')='artifact' AND NOT (json_extract(NEW.scope_key,'$[1]') GLOB 'answer_feedback:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'web_evidence:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'change_preview:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'index_publication:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'index_candidate_decision:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'claim_review:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'conflict_group:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'similarity_group:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'knowledge_gap_candidate:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'manual_form_draft:?*')) ELSE 1 END BEGIN SELECT RAISE(ABORT,'PAYLOAD_SCOPE_INVALID'); END;
