CREATE TABLE `draft_change_confirmations` (
	`id` text PRIMARY KEY NOT NULL,
	`preview_id` text NOT NULL,
	`actor` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`job_id` text NOT NULL,
	`receipt` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`preview_id`) REFERENCES `draft_change_plans`(`preview_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `draft_change_confirmations_preview_id_unique` ON `draft_change_confirmations` (`preview_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `draft_change_confirmations_job_id_unique` ON `draft_change_confirmations` (`job_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `draft_change_confirmations_key` ON `draft_change_confirmations` (`actor`,`idempotency_key`);--> statement-breakpoint
CREATE TABLE `draft_change_plans` (
	`id` text PRIMARY KEY NOT NULL,
	`preview_id` text NOT NULL,
	`draft_id` text NOT NULL,
	`base_revision_id` text NOT NULL,
	`edit_sequence` integer NOT NULL,
	`revision_id` text NOT NULL,
	`candidate_manifest_id` text NOT NULL,
	`actor` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`plan_payload_id` text,
	`content_hash` text NOT NULL,
	`availability` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`draft_id`) REFERENCES `representation_drafts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`base_revision_id`) REFERENCES `representation_revisions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`plan_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `draft_change_plans_preview_id_unique` ON `draft_change_plans` (`preview_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `draft_change_plans_revision_id_unique` ON `draft_change_plans` (`revision_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `draft_change_plans_candidate_manifest_id_unique` ON `draft_change_plans` (`candidate_manifest_id`);
--> statement-breakpoint
CREATE TRIGGER draft_change_plan_valid BEFORE INSERT ON draft_change_plans WHEN
 NEW.id<>NEW.preview_id OR typeof(NEW.edit_sequence)<>'integer' OR NEW.edit_sequence<0 OR NEW.edit_sequence>9007199254740991
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR length(NEW.actor)=0 OR NEW.availability<>'available' OR NEW.plan_payload_id IS NULL
 OR NOT EXISTS(SELECT 1 FROM representation_drafts d JOIN change_previews p ON p.id=NEW.preview_id
   WHERE d.id=NEW.draft_id AND d.base_revision_id=NEW.base_revision_id AND d.author=NEW.actor AND d.edit_sequence=NEW.edit_sequence
   AND d.state='draft' AND d.deleted_at IS NULL AND d.availability='available' AND d.payload_scope_key=NEW.payload_scope_key
   AND p.draft_id=d.id AND p.action='draft_change' AND p.content_hash=NEW.content_hash
   AND p.availability='available' AND p.consumed_at IS NULL AND p.expires_at>NEW.created_at)
BEGIN SELECT RAISE(ABORT,'DRAFT_CHANGE_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER draft_change_plan_payload_owner_insert BEFORE INSERT ON draft_change_plans WHEN
 NOT EXISTS(SELECT 1 FROM representation_revisions r WHERE r.id=NEW.base_revision_id AND r.payload_scope_key=NEW.payload_scope_key)
 OR NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=NEW.plan_payload_id AND d.scope_key=NEW.payload_scope_key
   AND d.content_hash=NEW.content_hash AND rag_sha256(d.bytes)=NEW.content_hash)
BEGIN SELECT RAISE(ABORT,'PAYLOAD_OWNER_OR_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER draft_change_plan_immutable BEFORE UPDATE ON draft_change_plans WHEN
 NEW.id IS NOT OLD.id OR NEW.preview_id IS NOT OLD.preview_id OR NEW.draft_id IS NOT OLD.draft_id OR NEW.base_revision_id IS NOT OLD.base_revision_id
 OR NEW.edit_sequence IS NOT OLD.edit_sequence OR NEW.revision_id IS NOT OLD.revision_id
 OR NEW.candidate_manifest_id IS NOT OLD.candidate_manifest_id OR NEW.actor IS NOT OLD.actor
 OR NEW.payload_scope_key IS NOT OLD.payload_scope_key OR NEW.content_hash IS NOT OLD.content_hash OR NEW.created_at IS NOT OLD.created_at
 OR (NEW.plan_payload_id IS NOT OLD.plan_payload_id AND NEW.plan_payload_id IS NOT NULL)
 OR (NEW.availability IS NOT OLD.availability AND NEW.availability<>'unavailable')
 OR (OLD.plan_payload_id IS NULL AND NEW.availability='available')
BEGIN SELECT RAISE(ABORT,'DRAFT_CHANGE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER draft_change_plan_detach AFTER UPDATE OF plan_payload_id ON draft_change_plans
WHEN OLD.plan_payload_id IS NOT NULL AND NEW.plan_payload_id IS NULL
BEGIN UPDATE draft_change_plans SET availability='unavailable' WHERE preview_id=NEW.preview_id; END;
--> statement-breakpoint
CREATE TRIGGER draft_change_plan_retain BEFORE DELETE ON draft_change_plans
BEGIN SELECT RAISE(ABORT,'DRAFT_CHANGE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER draft_change_confirmation_valid BEFORE INSERT ON draft_change_confirmations WHEN
 length(NEW.actor)=0 OR length(NEW.idempotency_key)<16 OR length(NEW.idempotency_key)>128
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR NOT EXISTS(SELECT 1 FROM draft_change_plans c JOIN change_previews p ON p.id=c.preview_id JOIN jobs j ON j.id=NEW.job_id
   WHERE c.preview_id=NEW.preview_id AND c.actor=NEW.actor AND c.availability='available' AND c.plan_payload_id IS NOT NULL
   AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at AND p.availability='available'
   AND j.kind='health.correction' AND j.status='queued'
   AND CASE WHEN json_valid(j.payload) THEN json_extract(j.payload,'$.previewId')=c.preview_id ELSE 0 END
   AND CASE WHEN json_valid(NEW.receipt) THEN json_extract(NEW.receipt,'$.candidateManifestId')=c.candidate_manifest_id
     AND json_extract(NEW.receipt,'$.purpose')='health_correction' AND json_extract(NEW.receipt,'$.state')='building'
     AND json_extract(NEW.receipt,'$.job.jobId')=NEW.job_id ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'DRAFT_CHANGE_CONFIRMATION_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER draft_change_confirmation_immutable BEFORE UPDATE ON draft_change_confirmations
BEGIN SELECT RAISE(ABORT,'DRAFT_CHANGE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER draft_change_confirmation_retain BEFORE DELETE ON draft_change_confirmations
BEGIN SELECT RAISE(ABORT,'DRAFT_CHANGE_IMMUTABLE'); END;
