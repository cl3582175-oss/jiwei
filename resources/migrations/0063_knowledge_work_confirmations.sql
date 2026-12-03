CREATE TABLE `knowledge_work_confirmations` (
	`id` text PRIMARY KEY NOT NULL,
	`preview_id` text NOT NULL,
	`actor` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`job_id` text NOT NULL,
	`request_hash` text NOT NULL,
	`receipt` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_work_confirmations_preview_id_unique` ON `knowledge_work_confirmations` (`preview_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_work_confirmations_job_id_unique` ON `knowledge_work_confirmations` (`job_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_work_confirmations_key` ON `knowledge_work_confirmations` (`actor`,`idempotency_key`);
--> statement-breakpoint
CREATE TRIGGER knowledge_work_confirmations_immutable BEFORE UPDATE ON knowledge_work_confirmations
WHEN NEW.id IS NOT OLD.id OR NEW.preview_id IS NOT OLD.preview_id OR NEW.actor IS NOT OLD.actor
 OR NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.job_id IS NOT OLD.job_id
 OR NEW.request_hash IS NOT OLD.request_hash OR NEW.receipt IS NOT OLD.receipt OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT,'WORK_CONFIRMATION_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_work_confirmations_retain BEFORE DELETE ON knowledge_work_confirmations
BEGIN SELECT RAISE(ABORT,'WORK_CONFIRMATION_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_work_confirmations_no_replace BEFORE INSERT ON knowledge_work_confirmations
WHEN EXISTS(SELECT 1 FROM knowledge_work_confirmations c WHERE c.id=NEW.id OR c.preview_id=NEW.preview_id
 OR c.job_id=NEW.job_id OR (c.actor=NEW.actor AND c.idempotency_key=NEW.idempotency_key))
BEGIN SELECT RAISE(ABORT,'WORK_CONFIRMATION_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER knowledge_work_confirmations_values_insert BEFORE INSERT ON knowledge_work_confirmations
WHEN length(NEW.id)=0 OR length(NEW.actor)=0 OR length(NEW.actor)>128 OR length(NEW.idempotency_key)<16 OR length(NEW.idempotency_key)>128
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR length(NEW.request_hash)<>64 OR NEW.request_hash GLOB '*[^0-9a-f]*'
 OR CASE WHEN json_valid(NEW.receipt) THEN
   json_type(NEW.receipt,'$')<>'object' OR json_type(NEW.receipt,'$.vaultId') IS NOT 'text'
   OR json_extract(NEW.receipt,'$.vaultId')='' OR json_extract(NEW.receipt,'$.jobId') IS NOT NEW.job_id
   OR json_extract(NEW.receipt,'$.status') IS NOT 'queued'
   OR json_type(NEW.receipt,'$.actualTargets') IS NOT 'array' OR json_type(NEW.receipt,'$.unprocessed') IS NOT 'array'
 ELSE 1 END
 OR NOT EXISTS(SELECT 1 FROM change_previews p JOIN jobs j ON j.id=NEW.job_id
   WHERE p.id=NEW.preview_id AND p.action='reexecute' AND p.availability='available'
   AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at AND p.content_hash=NEW.request_hash
   AND j.kind='knowledge.reexecute' AND j.status='queued' AND CASE WHEN json_valid(j.payload) THEN
     json_extract(j.payload,'$.previewId')=p.id AND json_extract(j.payload,'$.actor')=NEW.actor
     AND json_extract(j.payload,'$.vaultId')=json_extract(NEW.receipt,'$.vaultId')
   ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'WORK_CONFIRMATION_BINDING_INVALID'); END;
