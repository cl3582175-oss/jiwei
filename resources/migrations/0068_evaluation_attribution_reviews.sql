CREATE TABLE `eval_attribution_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`result_id` text NOT NULL,
	`version` integer NOT NULL,
	`category` text NOT NULL,
	`actor` text NOT NULL,
	`note_payload_id` text,
	`note_hash` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`audit_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`result_id`) REFERENCES `eval_case_results`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`note_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`audit_id`) REFERENCES `safe_audit_payloads`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_attribution_reviews_version` ON `eval_attribution_reviews` (`result_id`,`version`);--> statement-breakpoint
CREATE INDEX `eval_attribution_reviews_note` ON `eval_attribution_reviews` (`note_payload_id`);--> statement-breakpoint
CREATE INDEX `eval_attribution_reviews_audit` ON `eval_attribution_reviews` (`audit_id`);
--> statement-breakpoint
CREATE TRIGGER eval_attribution_review_no_replace BEFORE INSERT ON eval_attribution_reviews
WHEN EXISTS(SELECT 1 FROM eval_attribution_reviews r WHERE r.id=NEW.id OR (r.result_id=NEW.result_id AND r.version=NEW.version))
BEGIN SELECT RAISE(ABORT,'EVALUATION_ATTRIBUTION_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_attribution_review_no_delete BEFORE DELETE ON eval_attribution_reviews
BEGIN SELECT RAISE(ABORT,'EVALUATION_ATTRIBUTION_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_attribution_review_immutable BEFORE UPDATE ON eval_attribution_reviews WHEN
 NEW.id IS NOT OLD.id OR NEW.result_id IS NOT OLD.result_id OR NEW.version IS NOT OLD.version OR NEW.category IS NOT OLD.category
 OR NEW.actor IS NOT OLD.actor OR NEW.note_hash IS NOT OLD.note_hash OR NEW.payload_scope_key IS NOT OLD.payload_scope_key
 OR NEW.audit_id IS NOT OLD.audit_id OR NEW.created_at IS NOT OLD.created_at
 OR (NEW.note_payload_id IS NOT OLD.note_payload_id AND NOT(NEW.note_payload_id IS NULL AND NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=OLD.note_payload_id)))
BEGIN SELECT RAISE(ABORT,'EVALUATION_ATTRIBUTION_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_attribution_review_insert BEFORE INSERT ON eval_attribution_reviews WHEN
 NOT EXISTS(SELECT 1 FROM eval_attribution_reviews r WHERE r.id=NEW.id OR (r.result_id=NEW.result_id AND r.version=NEW.version)) AND (
 length(NEW.id)<>36 OR substr(NEW.id,15,1)<>'7' OR typeof(NEW.version)<>'integer' OR NEW.version<1
 OR NEW.version!=(SELECT coalesce(max(r.version),0)+1 FROM eval_attribution_reviews r WHERE r.result_id=NEW.result_id)
 OR NEW.category NOT IN ('parsing','scope','retrieval','ranking','context','generation','citation','gold','environment','unknown')
 OR length(trim(NEW.actor))=0 OR length(NEW.actor)>128
 OR length(NEW.note_hash)<>64 OR NEW.note_hash GLOB '*[^0-9a-f]*'
 OR typeof(NEW.created_at)<>'integer' OR NEW.created_at<0 OR NEW.created_at>9007199254740991
 OR NOT EXISTS(SELECT 1 FROM eval_case_results v JOIN eval_execution_attempts e ON e.id=v.execution_attempt_id
 JOIN eval_runs r ON r.id=v.run_id JOIN eval_plans p ON p.id=r.eval_plan_id
 JOIN jobs j ON j.id=r.job_id JOIN knowledge_work_confirmations c ON c.job_id=j.id
 WHERE v.id=NEW.result_id AND v.attribution_of IS NULL AND e.run_id=r.id AND e.matrix_cell_id=v.matrix_cell_id
 AND p.confirmation_actor=NEW.actor AND c.actor=NEW.actor AND j.kind='knowledge.evaluate'
 AND v.control_hash=p.control_hash AND v.rubric_hash=p.rubric_hash AND v.result_kind=p.result_kind)
 OR NOT EXISTS(SELECT 1 FROM safe_audit_payloads a WHERE a.id=NEW.audit_id AND a.agent_audit_id IS NULL
 AND a.schema_version='evaluation-attribution-review-v1' AND a.action='review_attribution' AND a.result='complete' AND a.count=1
 AND a.created_at=NEW.created_at AND CASE WHEN json_valid(a.safe_ref) THEN json_type(a.safe_ref)='object'
 AND (SELECT count(*) FROM json_each(a.safe_ref))=3 AND json_extract(a.safe_ref,'$.reviewId')=NEW.id
 AND json_extract(a.safe_ref,'$.resultId')=NEW.result_id AND json_extract(a.safe_ref,'$.version')=NEW.version ELSE 0 END)
 OR NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=NEW.note_payload_id AND d.scope_key=NEW.payload_scope_key
 AND d.content_hash=NEW.note_hash AND rag_sha256(d.bytes)=NEW.note_hash
 AND d.scope_key=json_array('run',NEW.id,'evaluation-attribution-review-v1')
 AND CASE WHEN json_valid(CAST(d.bytes AS TEXT)) THEN json_extract(CAST(d.bytes AS TEXT),'$.schemaVersion')='evaluation-attribution-review-v1'
 AND json_extract(CAST(d.bytes AS TEXT),'$.reviewId')=NEW.id AND json_extract(CAST(d.bytes AS TEXT),'$.resultId')=NEW.result_id
 AND json_extract(CAST(d.bytes AS TEXT),'$.version')=NEW.version AND json_extract(CAST(d.bytes AS TEXT),'$.actor')=NEW.actor
 AND json_extract(CAST(d.bytes AS TEXT),'$.category')=NEW.category AND json_type(CAST(d.bytes AS TEXT),'$.note')='text'
 AND length(json_extract(CAST(d.bytes AS TEXT),'$.note'))<=8000 ELSE 0 END))
BEGIN SELECT RAISE(ABORT,'EVALUATION_ATTRIBUTION_OWNER_INVALID'); END;
