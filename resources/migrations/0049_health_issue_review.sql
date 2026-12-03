CREATE TABLE `health_issue_occurrences` (
	`id` text PRIMARY KEY NOT NULL,
	`check_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`check_id`) REFERENCES `health_checks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`issue_id`) REFERENCES `health_issues`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `health_issues` ADD `reason_code` text DEFAULT 'LEGACY_REASON_UNKNOWN' NOT NULL;--> statement-breakpoint
ALTER TABLE `health_issues` ADD `version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `health_issues` ADD `identity_key` text;--> statement-breakpoint
CREATE TRIGGER health_issue_metadata_immutable BEFORE UPDATE ON health_issues WHEN NEW.reason_code IS NOT OLD.reason_code OR NEW.identity_key IS NOT OLD.identity_key BEGIN SELECT RAISE(ABORT,'HEALTH_BASIS_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_review_version BEFORE UPDATE ON health_issues WHEN (NEW.version IS NOT OLD.version AND (NEW.version != OLD.version+1 OR NEW.review_status IS OLD.review_status)) OR (NEW.review_status IS NOT OLD.review_status AND NEW.version != OLD.version+1) BEGIN SELECT RAISE(ABORT,'HEALTH_REVIEW_VERSION'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_occurrences_immutable BEFORE UPDATE ON health_issue_occurrences BEGIN SELECT RAISE(ABORT,'HEALTH_OCCURRENCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_occurrences_retain BEFORE DELETE ON health_issue_occurrences BEGIN SELECT RAISE(ABORT,'HEALTH_OCCURRENCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_occurrences_owner BEFORE INSERT ON health_issue_occurrences WHEN NOT EXISTS (SELECT 1 FROM health_checks c JOIN health_issues i ON i.root_type=c.root_type AND i.root_id=c.root_id WHERE c.id=NEW.check_id AND i.id=NEW.issue_id) BEGIN SELECT RAISE(ABORT,'HEALTH_OCCURRENCE_OWNER'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_review_values_insert BEFORE INSERT ON health_issues WHEN typeof(NEW.version) != 'integer' OR NEW.version < 0 OR NEW.version > 9007199254740991 BEGIN SELECT RAISE(ABORT,'HEALTH_REVIEW_VERSION'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_review_values_update BEFORE UPDATE ON health_issues WHEN typeof(NEW.version) != 'integer' OR NEW.version < 0 OR NEW.version > 9007199254740991 BEGIN SELECT RAISE(ABORT,'HEALTH_REVIEW_VERSION'); END;
