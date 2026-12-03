CREATE TABLE `representation_draft_edits` (
	`id` text PRIMARY KEY NOT NULL,
	`draft_id` text NOT NULL,
	`edit_sequence` integer NOT NULL,
	`action` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`patches_payload_id` text,
	`content_hash` text NOT NULL,
	`author` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`draft_id`) REFERENCES `representation_drafts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`patches_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `representation_draft_edits_sequence` ON `representation_draft_edits` (`draft_id`,`edit_sequence`);--> statement-breakpoint
CREATE INDEX `representation_draft_edits_scope` ON `representation_draft_edits` (`payload_scope_key`);
--> statement-breakpoint
CREATE TRIGGER draft_edit_valid_insert BEFORE INSERT ON representation_draft_edits WHEN
 EXISTS(SELECT 1 FROM representation_draft_edits WHERE id=NEW.id OR (draft_id=NEW.draft_id AND edit_sequence=NEW.edit_sequence))
 OR typeof(NEW.edit_sequence)<>'integer' OR NEW.edit_sequence<0 OR NEW.edit_sequence>9007199254740991
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR NEW.action NOT IN ('initial','save','undo','redo','discard') OR NEW.availability<>'available'
 OR NEW.patches_payload_id IS NULL
 OR NOT EXISTS(SELECT 1 FROM representation_drafts d
   WHERE d.id=NEW.draft_id AND d.edit_sequence=NEW.edit_sequence AND d.author=NEW.author)
BEGIN SELECT RAISE(ABORT,'DRAFT_EDIT_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER draft_edit_detach AFTER UPDATE OF patches_payload_id ON representation_draft_edits
WHEN OLD.patches_payload_id IS NOT NULL AND NEW.patches_payload_id IS NULL
BEGIN UPDATE representation_draft_edits SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER draft_edit_retain BEFORE DELETE ON representation_draft_edits
BEGIN SELECT RAISE(ABORT,'DRAFT_EDIT_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER representation_draft_edits_payload_scope_immutable BEFORE UPDATE ON representation_draft_edits
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER representation_draft_edits_payload_owner_insert BEFORE INSERT ON representation_draft_edits WHEN
 NOT EXISTS(SELECT 1 FROM representation_drafts d JOIN representation_revisions r ON r.id=d.base_revision_id
   WHERE d.id=NEW.draft_id AND d.payload_scope_key=NEW.payload_scope_key AND
   CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array_length(NEW.payload_scope_key)=3
    AND json_type(NEW.payload_scope_key,'$[2]')='text' AND length(json_extract(NEW.payload_scope_key,'$[2]'))>0
    AND json_extract(NEW.payload_scope_key,'$[0]')=r.root_type AND json_extract(NEW.payload_scope_key,'$[1]')=r.root_id ELSE 0 END)
 OR (NEW.patches_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
   WHERE p.id=NEW.patches_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.content_hash AND rag_sha256(p.bytes)=NEW.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER representation_draft_edits_payload_owner_update BEFORE UPDATE ON representation_draft_edits WHEN
 NOT EXISTS(SELECT 1 FROM representation_drafts d JOIN representation_revisions r ON r.id=d.base_revision_id
   WHERE d.id=NEW.draft_id AND d.payload_scope_key=NEW.payload_scope_key AND
   CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array_length(NEW.payload_scope_key)=3
    AND json_type(NEW.payload_scope_key,'$[2]')='text' AND length(json_extract(NEW.payload_scope_key,'$[2]'))>0
    AND json_extract(NEW.payload_scope_key,'$[0]')=r.root_type AND json_extract(NEW.payload_scope_key,'$[1]')=r.root_id ELSE 0 END)
 OR (NEW.patches_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads p
   WHERE p.id=NEW.patches_payload_id AND p.scope_key=NEW.payload_scope_key AND p.content_hash=NEW.content_hash AND rag_sha256(p.bytes)=NEW.content_hash))
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER draft_edit_immutable BEFORE UPDATE ON representation_draft_edits WHEN
 NEW.id IS NOT OLD.id OR NEW.draft_id IS NOT OLD.draft_id OR NEW.edit_sequence IS NOT OLD.edit_sequence
 OR NEW.action IS NOT OLD.action OR NEW.content_hash IS NOT OLD.content_hash
 OR NEW.author IS NOT OLD.author OR NEW.created_at IS NOT OLD.created_at
 OR (NEW.patches_payload_id IS NOT OLD.patches_payload_id AND NEW.patches_payload_id IS NOT NULL)
 OR (OLD.patches_payload_id IS NULL AND NEW.availability='available')
BEGIN SELECT RAISE(ABORT,'DRAFT_EDIT_IMMUTABLE'); END;
