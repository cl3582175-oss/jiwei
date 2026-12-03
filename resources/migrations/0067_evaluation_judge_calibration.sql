CREATE TABLE `eval_judge_human_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`study_id` text NOT NULL,
	`execution_attempt_id` text NOT NULL,
	`answer_hash` text NOT NULL,
	`version` integer NOT NULL,
	`human_score` real,
	`human_verdict` text NOT NULL,
	`author_ref` text NOT NULL,
	`basis_payload_id` text,
	`basis_hash` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`availability` text DEFAULT 'available' NOT NULL,
	`idempotency_key` text NOT NULL,
	`request_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`study_id`) REFERENCES `eval_judge_studies`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`execution_attempt_id`) REFERENCES `eval_execution_attempts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`basis_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_judge_human_reviews_version` ON `eval_judge_human_reviews` (`study_id`,`execution_attempt_id`,`version`);--> statement-breakpoint
CREATE UNIQUE INDEX `eval_judge_human_reviews_request` ON `eval_judge_human_reviews` (`author_ref`,`idempotency_key`);--> statement-breakpoint
CREATE TABLE `eval_judge_studies` (
	`id` text PRIMARY KEY NOT NULL,
	`dataset_version_id` text NOT NULL,
	`dataset_hash` text NOT NULL,
	`metric_version` text NOT NULL,
	`judge_identity_hash` text NOT NULL,
	`judge_prompt_hash` text NOT NULL,
	`judge_parser_hash` text NOT NULL,
	`calibration_case_ids` text NOT NULL,
	`holdout_case_ids` text NOT NULL,
	`minimum_calibration_cases` integer NOT NULL,
	`minimum_holdout_cases` integer NOT NULL,
	`score_tolerance` real NOT NULL,
	`original_bindings` text NOT NULL,
	`author_ref` text NOT NULL,
	`attestation_payload_id` text,
	`attestation_hash` text NOT NULL,
	`payload_scope_key` text NOT NULL,
	`availability` text DEFAULT 'available' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`dataset_version_id`) REFERENCES `eval_dataset_versions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attestation_payload_id`) REFERENCES `derived_payloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `eval_judge_studies_lookup` ON `eval_judge_studies` (`dataset_version_id`,`metric_version`,`judge_identity_hash`,`created_at`);
--> statement-breakpoint
CREATE TRIGGER eval_judge_study_no_replace BEFORE INSERT ON eval_judge_studies WHEN EXISTS(SELECT 1 FROM eval_judge_studies s WHERE s.id=NEW.id)
BEGIN SELECT RAISE(ABORT,'JUDGE_STUDY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_study_no_delete BEFORE DELETE ON eval_judge_studies
BEGIN SELECT RAISE(ABORT,'JUDGE_STUDY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_human_review_no_replace BEFORE INSERT ON eval_judge_human_reviews WHEN
 EXISTS(SELECT 1 FROM eval_judge_human_reviews r WHERE r.id=NEW.id OR (r.study_id=NEW.study_id AND r.execution_attempt_id=NEW.execution_attempt_id AND r.version=NEW.version) OR (r.author_ref=NEW.author_ref AND r.idempotency_key=NEW.idempotency_key))
BEGIN SELECT RAISE(ABORT,'JUDGE_HUMAN_REVIEW_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_human_review_no_delete BEFORE DELETE ON eval_judge_human_reviews
BEGIN SELECT RAISE(ABORT,'JUDGE_HUMAN_REVIEW_IMMUTABLE'); END;
--> statement-breakpoint
-- A holdout is committed before this dataset has any model scoring claim or
-- terminal. No retrospective split can turn an already observed score into an
-- untuned holdout. Original answers and model scores remain in existing owners.
CREATE TRIGGER eval_judge_study_insert BEFORE INSERT ON eval_judge_studies WHEN
 NEW.availability<>'available' OR length(NEW.id)<>36 OR substr(NEW.id,15,1)<>'7'
 OR length(NEW.dataset_hash)<>64 OR length(NEW.judge_identity_hash)<>64
 OR length(NEW.judge_prompt_hash)<>64 OR length(NEW.judge_parser_hash)<>64
 OR length(NEW.attestation_hash)<>64 OR length(trim(NEW.author_ref))=0
 OR NOT json_valid(NEW.calibration_case_ids) OR json_type(NEW.calibration_case_ids)<>'array'
 OR NOT json_valid(NEW.holdout_case_ids) OR json_type(NEW.holdout_case_ids)<>'array'
 OR NOT json_valid(NEW.original_bindings) OR json_type(NEW.original_bindings)<>'array'
 OR typeof(NEW.minimum_calibration_cases)<>'integer' OR typeof(NEW.minimum_holdout_cases)<>'integer'
 OR NEW.minimum_calibration_cases<1 OR NEW.minimum_holdout_cases<1
 OR NEW.score_tolerance<0 OR NEW.score_tolerance>1
 OR json_array_length(NEW.calibration_case_ids)<NEW.minimum_calibration_cases
 OR json_array_length(NEW.holdout_case_ids)<NEW.minimum_holdout_cases
 OR EXISTS(SELECT 1 FROM (SELECT value FROM json_each(NEW.calibration_case_ids) UNION ALL SELECT value FROM json_each(NEW.holdout_case_ids)) GROUP BY value HAVING count(*)<>1)
 OR (SELECT count(*) FROM eval_cases WHERE version_id=NEW.dataset_version_id)<>
    json_array_length(NEW.calibration_case_ids)+json_array_length(NEW.holdout_case_ids)
 OR EXISTS(SELECT 1 FROM (SELECT value FROM json_each(NEW.calibration_case_ids) UNION ALL SELECT value FROM json_each(NEW.holdout_case_ids)) a
    WHERE NOT EXISTS(SELECT 1 FROM eval_cases c WHERE c.id=a.value AND c.version_id=NEW.dataset_version_id AND c.availability='available'))
 OR NOT EXISTS(SELECT 1 FROM eval_dataset_versions v JOIN eval_datasets d ON d.id=v.dataset_id WHERE v.id=NEW.dataset_version_id
    AND v.state='frozen' AND v.frozen_at IS NOT NULL AND v.collection_hash=NEW.dataset_hash AND d.deleted_at IS NULL)
 OR EXISTS(SELECT 1 FROM eval_scoring_attempts s JOIN eval_execution_attempts e ON e.id=s.execution_attempt_id
    JOIN eval_runs r ON r.id=e.run_id JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.dataset_version_id=NEW.dataset_version_id AND s.judge_type='model'
    AND (s.judge_reserved_calls IS NULL OR s.judge_reserved_calls>0 OR s.status='complete'))
 OR EXISTS(SELECT 1 FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.dataset_version_id=NEW.dataset_version_id
    AND p.judge_binding IS NOT NULL AND r.active_scoring_id IS NOT NULL AND (r.active_judge_reserved_calls IS NULL OR r.active_judge_reserved_calls>0))
 OR NEW.attestation_payload_id IS NULL OR NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=NEW.attestation_payload_id
    AND d.scope_key=NEW.payload_scope_key AND d.content_hash=NEW.attestation_hash AND rag_sha256(d.bytes)=NEW.attestation_hash)
BEGIN SELECT RAISE(ABORT,'JUDGE_STUDY_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_study_immutable BEFORE UPDATE ON eval_judge_studies WHEN
 NEW.id IS NOT OLD.id OR NEW.dataset_version_id IS NOT OLD.dataset_version_id OR NEW.dataset_hash IS NOT OLD.dataset_hash
 OR NEW.metric_version IS NOT OLD.metric_version OR NEW.judge_identity_hash IS NOT OLD.judge_identity_hash
 OR NEW.judge_prompt_hash IS NOT OLD.judge_prompt_hash OR NEW.judge_parser_hash IS NOT OLD.judge_parser_hash
 OR NEW.calibration_case_ids IS NOT OLD.calibration_case_ids OR NEW.holdout_case_ids IS NOT OLD.holdout_case_ids
 OR NEW.minimum_calibration_cases IS NOT OLD.minimum_calibration_cases OR NEW.minimum_holdout_cases IS NOT OLD.minimum_holdout_cases
 OR NEW.score_tolerance IS NOT OLD.score_tolerance OR NEW.original_bindings IS NOT OLD.original_bindings
 OR NEW.author_ref IS NOT OLD.author_ref OR NEW.attestation_hash IS NOT OLD.attestation_hash
 OR NEW.payload_scope_key IS NOT OLD.payload_scope_key OR NEW.created_at IS NOT OLD.created_at
 OR (NEW.availability IS NOT OLD.availability AND NOT(OLD.availability='available' AND NEW.availability='restricted'))
 OR (NEW.attestation_payload_id IS NOT OLD.attestation_payload_id AND NOT(NEW.attestation_payload_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=OLD.attestation_payload_id)))
BEGIN SELECT RAISE(ABORT,'JUDGE_STUDY_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_human_review_insert BEFORE INSERT ON eval_judge_human_reviews WHEN
 NEW.availability<>'available' OR length(NEW.id)<>36 OR substr(NEW.id,15,1)<>'7'
 OR length(NEW.answer_hash)<>64 OR length(NEW.basis_hash)<>64 OR length(NEW.request_hash)<>64
 OR length(trim(NEW.author_ref))=0 OR NEW.version<1
 OR NEW.human_verdict NOT IN ('pass','fail','unscored')
 OR (NEW.human_verdict='unscored')<>(NEW.human_score IS NULL)
 OR (NEW.human_score IS NOT NULL AND (NEW.human_score<0 OR NEW.human_score>1))
 OR NEW.version<>(SELECT coalesce(max(v.version),0)+1 FROM eval_judge_human_reviews v WHERE v.study_id=NEW.study_id AND v.execution_attempt_id=NEW.execution_attempt_id)
 OR NOT EXISTS(SELECT 1 FROM eval_judge_studies s JOIN eval_execution_attempts e ON e.id=NEW.execution_attempt_id
    JOIN eval_runs r ON r.id=e.run_id JOIN eval_plans p ON p.id=r.eval_plan_id JOIN eval_expected_matrix c ON c.id=e.matrix_cell_id
    JOIN messages m ON m.id=e.message_id JOIN conversations x ON x.id=m.conversation_id
    WHERE s.id=NEW.study_id AND s.availability='available'
    AND p.dataset_version_id=s.dataset_version_id AND p.dataset_hash=s.dataset_hash AND p.metric_version=s.metric_version
    AND p.judge_prompt_hash=s.judge_prompt_hash AND p.judge_parser_hash=s.judge_parser_hash
    AND e.status='complete' AND e.answer_hash=NEW.answer_hash AND rag_sha256(m.content)=NEW.answer_hash
    AND m.role='assistant' AND m.status='done' AND x.deleted_at IS NULL AND x.incognito=0
    AND (EXISTS(SELECT 1 FROM json_each(s.calibration_case_ids) a WHERE a.value=c.case_id)
      OR EXISTS(SELECT 1 FROM json_each(s.holdout_case_ids) a WHERE a.value=c.case_id)))
 OR NEW.basis_payload_id IS NULL OR NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=NEW.basis_payload_id
    AND d.scope_key=NEW.payload_scope_key AND d.content_hash=NEW.basis_hash AND rag_sha256(d.bytes)=NEW.basis_hash)
BEGIN SELECT RAISE(ABORT,'JUDGE_HUMAN_REVIEW_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_judge_human_review_immutable BEFORE UPDATE ON eval_judge_human_reviews WHEN
 NEW.id IS NOT OLD.id OR NEW.study_id IS NOT OLD.study_id OR NEW.execution_attempt_id IS NOT OLD.execution_attempt_id
 OR NEW.answer_hash IS NOT OLD.answer_hash OR NEW.version IS NOT OLD.version OR NEW.human_score IS NOT OLD.human_score
 OR NEW.human_verdict IS NOT OLD.human_verdict OR NEW.author_ref IS NOT OLD.author_ref OR NEW.basis_hash IS NOT OLD.basis_hash
 OR NEW.payload_scope_key IS NOT OLD.payload_scope_key OR NEW.idempotency_key IS NOT OLD.idempotency_key
 OR NEW.request_hash IS NOT OLD.request_hash OR NEW.created_at IS NOT OLD.created_at
 OR (NEW.availability IS NOT OLD.availability AND NOT(OLD.availability='available' AND NEW.availability='restricted'))
 OR (NEW.basis_payload_id IS NOT OLD.basis_payload_id AND NOT(NEW.basis_payload_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM derived_payloads d WHERE d.id=OLD.basis_payload_id)))
BEGIN SELECT RAISE(ABORT,'JUDGE_HUMAN_REVIEW_IMMUTABLE'); END;
