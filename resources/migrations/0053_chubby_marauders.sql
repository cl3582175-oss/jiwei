CREATE TABLE `override_rebase_edits` (
	`id` text PRIMARY KEY NOT NULL,
	`rebase_id` text NOT NULL,
	`version` integer NOT NULL,
	`action` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`payload_id` text,
	`content_hash` text NOT NULL,
	`availability` text NOT NULL,
	`actor` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`rebase_id`) REFERENCES `override_rebase_plans`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `override_rebase_edits_version` ON `override_rebase_edits` (`rebase_id`,`version`);--> statement-breakpoint
CREATE INDEX `override_rebase_edits_scope` ON `override_rebase_edits` (`payload_scope_key`);--> statement-breakpoint
CREATE TABLE `override_rebase_plans` (
	`id` text PRIMARY KEY NOT NULL,
	`base_revision_id` text NOT NULL,
	`new_revision_id` text NOT NULL,
	`source_draft_id` text,
	`source_edit_sequence` integer,
	`binding_hash` text NOT NULL,
	`source_epoch` integer NOT NULL,
	`policy_epoch` integer NOT NULL,
	`actor` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`base_revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`new_revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_draft_id`) REFERENCES `representation_drafts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `override_rebase_plans_target` ON `override_rebase_plans` (`new_revision_id`);
--> statement-breakpoint
CREATE TRIGGER override_rebase_plan_valid BEFORE INSERT ON override_rebase_plans WHEN
 typeof(NEW.source_epoch)<>'integer' OR NEW.source_epoch<0 OR NEW.source_epoch>9007199254740991
 OR typeof(NEW.policy_epoch)<>'integer' OR NEW.policy_epoch<0 OR NEW.policy_epoch>9007199254740991
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR length(NEW.binding_hash)<>64 OR NEW.binding_hash GLOB '*[^a-f0-9]*' OR length(NEW.actor)=0
 OR NOT EXISTS(SELECT 1 FROM representation_revisions n JOIN representation_revisions b ON b.id=NEW.base_revision_id
   WHERE n.id=NEW.new_revision_id AND n.parent_revision_id=b.id AND n.root_type=b.root_type AND n.root_id=b.root_id AND n.source_epoch=NEW.source_epoch)
 OR ((NEW.source_draft_id IS NULL)<>(NEW.source_edit_sequence IS NULL))
 OR (NEW.source_draft_id IS NOT NULL AND (typeof(NEW.source_edit_sequence)<>'integer' OR NEW.source_edit_sequence<0
   OR NOT EXISTS(SELECT 1 FROM representation_drafts d WHERE d.id=NEW.source_draft_id AND d.base_revision_id=NEW.base_revision_id
     AND d.edit_sequence=NEW.source_edit_sequence AND d.author=NEW.actor AND d.state='draft' AND d.deleted_at IS NULL)))
BEGIN SELECT RAISE(ABORT,'OVERRIDE_REBASE_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_plan_immutable BEFORE UPDATE ON override_rebase_plans
BEGIN SELECT RAISE(ABORT,'OVERRIDE_REBASE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_plan_retain BEFORE DELETE ON override_rebase_plans
BEGIN SELECT RAISE(ABORT,'OVERRIDE_REBASE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_edit_valid BEFORE INSERT ON override_rebase_edits WHEN
 typeof(NEW.version)<>'integer' OR NEW.version<0 OR NEW.version>9007199254740991
 OR NEW.version<>COALESCE((SELECT MAX(e.version)+1 FROM override_rebase_edits e WHERE e.rebase_id=NEW.rebase_id),0)
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR NEW.action NOT IN ('prepare','retain','remap','discard','cancel') OR (NEW.version=0)<>(NEW.action='prepare')
 OR NEW.availability<>'available' OR NEW.payload_id IS NULL OR length(NEW.actor)=0
BEGIN SELECT RAISE(ABORT,'OVERRIDE_REBASE_EDIT_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_edits_payload_owner_insert BEFORE INSERT ON override_rebase_edits WHEN
 NOT EXISTS(SELECT 1 FROM override_rebase_plans p JOIN representation_revisions r ON r.id=p.new_revision_id
   WHERE p.id=NEW.rebase_id AND r.payload_scope_key=NEW.payload_scope_key
    AND CASE WHEN json_valid(NEW.payload_scope_key) THEN json_array_length(NEW.payload_scope_key)=3
    AND json_extract(NEW.payload_scope_key,'$[0]')=r.root_type AND json_extract(NEW.payload_scope_key,'$[1]')=r.root_id
    AND json_type(NEW.payload_scope_key,'$[2]')='text' AND length(json_extract(NEW.payload_scope_key,'$[2]'))>0 ELSE 0 END)
 OR NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=NEW.payload_id AND d.scope_key=NEW.payload_scope_key
   AND d.content_hash=NEW.content_hash AND rag_sha256(d.bytes)=NEW.content_hash)
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_edits_payload_owner_update BEFORE UPDATE ON override_rebase_edits WHEN
 NEW.payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=NEW.payload_id
   AND d.scope_key=NEW.payload_scope_key AND d.content_hash=NEW.content_hash AND rag_sha256(d.bytes)=NEW.content_hash)
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_edit_immutable BEFORE UPDATE ON override_rebase_edits WHEN
 NEW.id IS NOT OLD.id OR NEW.rebase_id IS NOT OLD.rebase_id OR NEW.version IS NOT OLD.version
 OR NEW.action IS NOT OLD.action OR NEW.payload_scope_key IS NOT OLD.payload_scope_key OR NEW.content_hash IS NOT OLD.content_hash
 OR NEW.actor IS NOT OLD.actor OR NEW.created_at IS NOT OLD.created_at
 OR (NEW.payload_id IS NOT OLD.payload_id AND NEW.payload_id IS NOT NULL)
 OR (NEW.availability IS NOT OLD.availability AND NEW.availability<>'unavailable')
 OR (OLD.payload_id IS NULL AND NEW.availability='available')
BEGIN SELECT RAISE(ABORT,'OVERRIDE_REBASE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_edit_detach AFTER UPDATE OF payload_id ON override_rebase_edits
WHEN OLD.payload_id IS NOT NULL AND NEW.payload_id IS NULL
BEGIN UPDATE override_rebase_edits SET availability='unavailable' WHERE id=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_edit_retain BEFORE DELETE ON override_rebase_edits
BEGIN SELECT RAISE(ABORT,'OVERRIDE_REBASE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER override_rebase_edits_payload_scope_immutable BEFORE UPDATE ON override_rebase_edits
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'PAYLOAD_LIFECYCLE_IMMUTABLE'); END;
