CREATE TABLE `health_issue_resolution_previews` (
	`id` text PRIMARY KEY NOT NULL,
	`feedback_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`actor` text NOT NULL,
	`expected_version` integer NOT NULL,
	`proof_hash` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`data_payload_id` text,
	`expires_at` integer NOT NULL,
	`consumed_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`feedback_id`) REFERENCES `answer_feedback`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`issue_id`) REFERENCES `health_issues`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`data_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `health_issue_resolution_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`preview_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`actor` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`issue_version` integer NOT NULL,
	`audit_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`preview_id`) REFERENCES `health_issue_resolution_previews`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`issue_id`) REFERENCES `health_issues`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`audit_id`) REFERENCES `safe_audit_payloads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `health_issue_resolution_receipt_preview` ON `health_issue_resolution_receipts` (`preview_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `health_issue_resolution_receipt_issue` ON `health_issue_resolution_receipts` (`issue_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `health_issue_resolution_receipt_key` ON `health_issue_resolution_receipts` (`actor`,`idempotency_key`);
--> statement-breakpoint
CREATE TRIGGER health_issue_resolution_previews_values BEFORE INSERT ON health_issue_resolution_previews
WHEN length(NEW.actor) NOT BETWEEN 1 AND 128
 OR typeof(NEW.expected_version)<>'integer' OR NEW.expected_version NOT BETWEEN 0 AND 9007199254740990
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR typeof(NEW.expires_at)<>'integer' OR NEW.expires_at<=NEW.created_at
 OR NEW.consumed_at IS NOT NULL OR NEW.data_payload_id IS NULL
 OR length(NEW.proof_hash)<>64 OR NEW.proof_hash GLOB '*[^0-9a-f]*'
 OR NEW.payload_scope_key<>json_array('artifact','issue_resolution:'||NEW.id,'issue-resolution-v1')
 OR NOT EXISTS(SELECT 1 FROM answer_feedback f JOIN health_issues i ON i.id=f.issue_id JOIN derived_payloads d ON d.id=NEW.data_payload_id
   WHERE f.id=NEW.feedback_id AND f.issue_id=NEW.issue_id AND f.availability='available'
   AND i.root_type='message' AND i.root_id=f.message_id AND i.identity_key='answer-feedback:'||f.id
   AND i.deleted_at IS NULL AND i.availability='available' AND i.resolution<>'resolved' AND i.version=NEW.expected_version
   AND d.scope_key=NEW.payload_scope_key AND d.content_hash=rag_sha256(d.bytes)
   AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) THEN
     json_extract(CAST(d.bytes AS TEXT),'$.schemaVersion')='issue-resolution-v1'
     AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
     AND json_extract(CAST(d.bytes AS TEXT),'$.issueId')=NEW.issue_id
     AND json_extract(CAST(d.bytes AS TEXT),'$.issueIdentity')=i.identity_key
     AND json_extract(CAST(d.bytes AS TEXT),'$.expectedIssueVersion')=NEW.expected_version
     AND json_extract(CAST(d.bytes AS TEXT),'$.proofHash')=NEW.proof_hash
     AND json_extract(CAST(d.bytes AS TEXT),'$.selection.feedbackId')=f.id
     AND json_extract(CAST(d.bytes AS TEXT),'$.selection.messageId')=f.message_id
     AND json_extract(CAST(d.bytes AS TEXT),'$.comparison.originalsCompared')=1
     AND json_extract(CAST(d.bytes AS TEXT),'$.comparison.newAnswerCompared')=1
     AND length(trim(json_extract(CAST(d.bytes AS TEXT),'$.comparison.note'))) BETWEEN 1 AND 8000
   ELSE 0 END)
BEGIN SELECT RAISE(ABORT,'ISSUE_RESOLUTION_BINDING_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_resolution_previews_immutable BEFORE UPDATE ON health_issue_resolution_previews
WHEN NEW.id IS NOT OLD.id OR NEW.feedback_id IS NOT OLD.feedback_id OR NEW.issue_id IS NOT OLD.issue_id OR NEW.actor IS NOT OLD.actor
 OR NEW.expected_version IS NOT OLD.expected_version OR NEW.proof_hash IS NOT OLD.proof_hash
 OR NEW.payload_scope_key IS NOT OLD.payload_scope_key OR NEW.expires_at IS NOT OLD.expires_at OR NEW.created_at IS NOT OLD.created_at
 OR (NEW.data_payload_id IS NOT OLD.data_payload_id AND NEW.data_payload_id IS NOT NULL)
 OR (NEW.consumed_at IS NOT OLD.consumed_at AND (OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NULL OR typeof(NEW.consumed_at)<>'integer'
   OR NEW.consumed_at<OLD.created_at OR NEW.consumed_at>=OLD.expires_at
   OR NOT EXISTS(SELECT 1 FROM health_issue_resolution_receipts r WHERE r.preview_id=OLD.id AND r.actor=OLD.actor)))
BEGIN SELECT RAISE(ABORT,'ISSUE_RESOLUTION_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_resolution_receipts_values BEFORE INSERT ON health_issue_resolution_receipts
WHEN length(NEW.actor) NOT BETWEEN 1 AND 128 OR length(NEW.idempotency_key) NOT BETWEEN 16 AND 128
 OR typeof(NEW.issue_version)<>'integer' OR NEW.issue_version NOT BETWEEN 1 AND 9007199254740991
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0
 OR NOT EXISTS(SELECT 1 FROM health_issue_resolution_previews p JOIN health_issues i ON i.id=p.issue_id
   WHERE p.id=NEW.preview_id AND p.issue_id=NEW.issue_id AND p.actor=NEW.actor AND p.data_payload_id IS NOT NULL
   AND p.consumed_at IS NULL AND p.expires_at>NEW.created_at AND p.expected_version+1=NEW.issue_version
   AND i.version=p.expected_version AND i.deleted_at IS NULL AND i.resolution<>'resolved')
BEGIN SELECT RAISE(ABORT,'ISSUE_RESOLUTION_RECEIPT_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_resolution_receipts_immutable BEFORE UPDATE ON health_issue_resolution_receipts
BEGIN SELECT RAISE(ABORT,'ISSUE_RESOLUTION_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_resolution_receipts_no_delete BEFORE DELETE ON health_issue_resolution_receipts
BEGIN SELECT RAISE(ABORT,'ISSUE_RESOLUTION_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_resolution_previews_payload_owner_insert BEFORE INSERT ON health_issue_resolution_previews
WHEN NEW.data_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=NEW.data_payload_id AND d.scope_key=NEW.payload_scope_key
 AND NEW.payload_scope_key=json_array('artifact','issue_resolution:'||NEW.id,'issue-resolution-v1'))
BEGIN SELECT RAISE(ABORT,'RAG_PAYLOAD_OWNER_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_resolution_previews_payload_owner_update BEFORE UPDATE OF data_payload_id,payload_scope_key ON health_issue_resolution_previews
WHEN NEW.data_payload_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=NEW.data_payload_id AND d.scope_key=NEW.payload_scope_key
 AND NEW.payload_scope_key=json_array('artifact','issue_resolution:'||NEW.id,'issue-resolution-v1'))
BEGIN SELECT RAISE(ABORT,'RAG_PAYLOAD_OWNER_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER health_issue_resolution_previews_payload_scope_immutable BEFORE UPDATE OF payload_scope_key ON health_issue_resolution_previews
WHEN NEW.payload_scope_key IS NOT OLD.payload_scope_key
BEGIN SELECT RAISE(ABORT,'RAG_PAYLOAD_OWNER_MISMATCH'); END;
--> statement-breakpoint
DROP TRIGGER health_issue_review_version;
--> statement-breakpoint
CREATE TRIGGER health_issue_review_version BEFORE UPDATE ON health_issues
WHEN (NEW.version IS NOT OLD.version AND (NEW.version<>OLD.version+1 OR (NEW.review_status IS OLD.review_status AND NEW.resolution IS OLD.resolution)))
 OR ((NEW.review_status IS NOT OLD.review_status OR NEW.resolution IS NOT OLD.resolution) AND NEW.version<>OLD.version+1)
 OR (NEW.resolution IS NOT OLD.resolution AND (NEW.resolution<>'resolved' OR OLD.resolution='resolved'
   OR NEW.review_status IS NOT OLD.review_status
   OR NOT EXISTS(SELECT 1 FROM health_issue_resolution_receipts r JOIN health_issue_resolution_previews p ON p.id=r.preview_id
     WHERE r.issue_id=OLD.id AND r.issue_version=NEW.version AND p.issue_id=OLD.id AND p.expected_version=OLD.version
     AND p.consumed_at=r.created_at AND p.data_payload_id IS NOT NULL)))
BEGIN SELECT RAISE(ABORT,'HEALTH_REVIEW_VERSION'); END;
--> statement-breakpoint
DROP TRIGGER payload_scope_shape;
--> statement-breakpoint
CREATE TRIGGER payload_scope_shape BEFORE INSERT ON derived_payloads WHEN typeof(NEW.bytes)!='blob' OR CASE WHEN json_valid(NEW.scope_key) THEN
 json_type(NEW.scope_key)!='array' OR json_array_length(NEW.scope_key)!=3
 OR json_type(NEW.scope_key,'$[0]')!='text' OR json_type(NEW.scope_key,'$[1]')!='text' OR json_type(NEW.scope_key,'$[2]')!='text'
 OR json_extract(NEW.scope_key,'$[0]') NOT IN ('note','source','run','dataset_version','artifact')
 OR length(json_extract(NEW.scope_key,'$[1]'))=0 OR length(json_extract(NEW.scope_key,'$[2]'))=0
 OR (json_extract(NEW.scope_key,'$[0]')='artifact' AND NOT (json_extract(NEW.scope_key,'$[1]') GLOB 'answer_feedback:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'web_evidence:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'change_preview:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'index_publication:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'index_candidate_decision:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'claim_review:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'conflict_group:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'similarity_group:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'knowledge_gap_candidate:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'manual_form_draft:?*' OR json_extract(NEW.scope_key,'$[1]') GLOB 'issue_resolution:?*')) ELSE 1 END BEGIN SELECT RAISE(ABORT,'PAYLOAD_SCOPE_INVALID'); END;
