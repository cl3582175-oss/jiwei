-- Preserve every pre-0064 value. Legacy completion sequences express migration
-- order only; NULL kind/control/rubric provenance never becomes an official result.
-- defer_foreign_keys works inside Drizzle's migration transaction; foreign_keys=OFF does not.
PRAGMA defer_foreign_keys=ON;
--> statement-breakpoint
DROP TRIGGER matrix_coherence;
--> statement-breakpoint
DROP TRIGGER run_frozen_plan;
--> statement-breakpoint
CREATE TABLE `__new_eval_case_results` (
	`completion_sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL UNIQUE,
	`matrix_cell_id` text NOT NULL,
	`run_id` text NOT NULL,
	`execution_attempt_id` text NOT NULL,
	`scoring_attempt_id` text NOT NULL,
	`dimension` text NOT NULL,
	`status` text NOT NULL,
	`raw_score` real,
	`effective_score` real,
	`case_verdict` text NOT NULL,
	`reason_code` text,
	`trace_refs` text NOT NULL,
	`judge_type` text NOT NULL,
	`created_at` integer NOT NULL,
	`result_kind` text,
	`control_hash` text,
	`rubric_hash` text,
	`attribution_of` text,
	`attribution_version` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`matrix_cell_id`) REFERENCES `eval_expected_matrix`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `eval_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`execution_attempt_id`) REFERENCES `eval_execution_attempts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`scoring_attempt_id`) REFERENCES `eval_scoring_attempts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`attribution_of`) REFERENCES `eval_case_results`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_eval_case_results`("id", "matrix_cell_id", "run_id", "execution_attempt_id", "scoring_attempt_id", "dimension", "status", "raw_score", "effective_score", "case_verdict", "reason_code", "trace_refs", "judge_type", "created_at") SELECT "id", "matrix_cell_id", "run_id", "execution_attempt_id", "scoring_attempt_id", "dimension", "status", "raw_score", "effective_score", "case_verdict", "reason_code", "trace_refs", "judge_type", "created_at" FROM `eval_case_results` ORDER BY rowid;--> statement-breakpoint
DROP TABLE `eval_case_results`;--> statement-breakpoint
ALTER TABLE `__new_eval_case_results` RENAME TO `eval_case_results`;--> statement-breakpoint
-- Keep the original implicit UUID uniqueness index and the named schema index.
CREATE UNIQUE INDEX `eval_case_results_id_unique` ON `eval_case_results` (`id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `eval_case_results_u0` ON `eval_case_results` (`scoring_attempt_id`,`dimension`) WHERE "eval_case_results"."attribution_of" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `eval_case_results_attribution` ON `eval_case_results` (`attribution_of`,`attribution_version`);--> statement-breakpoint
CREATE TABLE `__new_eval_plans` (
	`id` text PRIMARY KEY NOT NULL,
	`dataset_version_id` text NOT NULL,
	`configurations` text NOT NULL,
	`baseline_manifest_id` text NOT NULL,
	`candidate_manifest_id` text NOT NULL,
	`model_hash` text,
	`strategy_hash` text NOT NULL,
	`control_hash` text NOT NULL,
	`repetitions` integer NOT NULL,
	`budget` text NOT NULL,
	`matrix_hash` text NOT NULL,
	`result_selection_policy` text NOT NULL,
	`frozen_at` integer,
	`created_at` integer NOT NULL,
	`model_profile_id` text,
	`metric_version` text NOT NULL,
	`gate_policy_id` text NOT NULL,
	`judge_prompt_hash` text NOT NULL,
	`judge_parser_hash` text NOT NULL,
	`plan_hash` text NOT NULL,
	`evaluation_mode` text,
	`result_kind` text,
	`dataset_hash` text,
	`rubric_hash` text,
	`model_binding` text,
	`confirmation_actor` text,
	`confirmation_key` text,
	`confirmation_preview_id` text,
	`confirmation_request_hash` text,
	FOREIGN KEY (`dataset_version_id`) REFERENCES `eval_dataset_versions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`baseline_manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`candidate_manifest_id`) REFERENCES `index_manifests`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`gate_policy_id`) REFERENCES `quality_gate_policies`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`confirmation_preview_id`) REFERENCES `change_previews`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_eval_plans`("id", "dataset_version_id", "configurations", "baseline_manifest_id", "candidate_manifest_id", "model_hash", "strategy_hash", "control_hash", "repetitions", "budget", "matrix_hash", "result_selection_policy", "frozen_at", "created_at", "model_profile_id", "metric_version", "gate_policy_id", "judge_prompt_hash", "judge_parser_hash", "plan_hash") SELECT "id", "dataset_version_id", "configurations", "baseline_manifest_id", "candidate_manifest_id", "model_hash", "strategy_hash", "control_hash", "repetitions", "budget", "matrix_hash", "result_selection_policy", "frozen_at", "created_at", "model_profile_id", "metric_version", "gate_policy_id", "judge_prompt_hash", "judge_parser_hash", "plan_hash" FROM `eval_plans` ORDER BY rowid;--> statement-breakpoint
DROP TABLE `eval_plans`;--> statement-breakpoint
ALTER TABLE `__new_eval_plans` RENAME TO `eval_plans`;--> statement-breakpoint
CREATE UNIQUE INDEX `eval_plans_u0` ON `eval_plans` (`id`,`dataset_version_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `eval_plans_confirmation_key` ON `eval_plans` (`confirmation_actor`,`confirmation_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `eval_plans_confirmation_preview` ON `eval_plans` (`confirmation_preview_id`);--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `result_kind` text;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `control_hash` text;--> statement-breakpoint
ALTER TABLE `eval_runs` ADD `rubric_hash` text;--> statement-breakpoint
ALTER TABLE `eval_scoring_attempts` ADD `rubric_hash` text;--> statement-breakpoint
ALTER TABLE `eval_scoring_attempts` ADD `expires_at` integer;
--> statement-breakpoint
-- Reinstall the original guards verbatim, including complete matrix/hash guards.
CREATE TRIGGER eval_plans_immutable BEFORE UPDATE ON eval_plans WHEN OLD.frozen_at IS NOT NULL AND (NEW.id IS NOT OLD.id OR NEW.dataset_version_id IS NOT OLD.dataset_version_id OR NEW.configurations IS NOT OLD.configurations OR NEW.baseline_manifest_id IS NOT OLD.baseline_manifest_id OR NEW.candidate_manifest_id IS NOT OLD.candidate_manifest_id OR NEW.model_hash IS NOT OLD.model_hash OR NEW.strategy_hash IS NOT OLD.strategy_hash OR NEW.control_hash IS NOT OLD.control_hash OR NEW.repetitions IS NOT OLD.repetitions OR NEW.budget IS NOT OLD.budget OR NEW.matrix_hash IS NOT OLD.matrix_hash OR NEW.result_selection_policy IS NOT OLD.result_selection_policy OR NEW.frozen_at IS NOT OLD.frozen_at OR NEW.created_at IS NOT OLD.created_at OR NEW.model_profile_id IS NOT OLD.model_profile_id OR NEW.metric_version IS NOT OLD.metric_version OR NEW.gate_policy_id IS NOT OLD.gate_policy_id OR NEW.judge_prompt_hash IS NOT OLD.judge_prompt_hash OR NEW.judge_parser_hash IS NOT OLD.judge_parser_hash OR NEW.plan_hash IS NOT OLD.plan_hash) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_plans_retain_identity BEFORE DELETE ON eval_plans BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_plans_values_insert BEFORE INSERT ON eval_plans WHEN (NEW.configurations IS NOT NULL AND NOT json_valid(NEW.configurations)) OR (NEW.repetitions IS NOT NULL AND (typeof(NEW.repetitions) != 'integer' OR NEW.repetitions < 0 OR NEW.repetitions > 9007199254740991)) OR (NEW.budget IS NOT NULL AND NOT json_valid(NEW.budget)) OR (NEW.result_selection_policy IS NOT NULL AND NOT json_valid(NEW.result_selection_policy)) OR (NEW.frozen_at IS NOT NULL AND (typeof(NEW.frozen_at) != 'integer' OR NEW.frozen_at < 0 OR NEW.frozen_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_plans_values_update BEFORE UPDATE ON eval_plans WHEN (NEW.configurations IS NOT NULL AND NOT json_valid(NEW.configurations)) OR (NEW.repetitions IS NOT NULL AND (typeof(NEW.repetitions) != 'integer' OR NEW.repetitions < 0 OR NEW.repetitions > 9007199254740991)) OR (NEW.budget IS NOT NULL AND NOT json_valid(NEW.budget)) OR (NEW.result_selection_policy IS NOT NULL AND NOT json_valid(NEW.result_selection_policy)) OR (NEW.frozen_at IS NOT NULL AND (typeof(NEW.frozen_at) != 'integer' OR NEW.frozen_at < 0 OR NEW.frozen_at > 9007199254740991)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX eval_plans_dataset_version_id_fk ON eval_plans(dataset_version_id);
--> statement-breakpoint
CREATE INDEX eval_plans_baseline_manifest_id_fk ON eval_plans(baseline_manifest_id);
--> statement-breakpoint
CREATE INDEX eval_plans_candidate_manifest_id_fk ON eval_plans(candidate_manifest_id);
--> statement-breakpoint
CREATE INDEX eval_plans_gate_policy_id_fk ON eval_plans(gate_policy_id);
--> statement-breakpoint
CREATE TRIGGER eval_case_results_immutable BEFORE UPDATE ON eval_case_results WHEN NEW.id IS NOT OLD.id OR NEW.matrix_cell_id IS NOT OLD.matrix_cell_id OR NEW.run_id IS NOT OLD.run_id OR NEW.execution_attempt_id IS NOT OLD.execution_attempt_id OR NEW.scoring_attempt_id IS NOT OLD.scoring_attempt_id OR NEW.dimension IS NOT OLD.dimension OR NEW.status IS NOT OLD.status OR NEW.raw_score IS NOT OLD.raw_score OR NEW.effective_score IS NOT OLD.effective_score OR NEW.case_verdict IS NOT OLD.case_verdict OR NEW.reason_code IS NOT OLD.reason_code OR NEW.trace_refs IS NOT OLD.trace_refs OR NEW.judge_type IS NOT OLD.judge_type OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_case_results_retain_identity BEFORE DELETE ON eval_case_results BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_case_results_values_insert BEFORE INSERT ON eval_case_results WHEN (NEW.trace_refs IS NOT NULL AND NOT json_valid(NEW.trace_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_case_results_values_update BEFORE UPDATE ON eval_case_results WHEN (NEW.trace_refs IS NOT NULL AND NOT json_valid(NEW.trace_refs)) OR (NEW.created_at IS NOT NULL AND (typeof(NEW.created_at) != 'integer' OR NEW.created_at < 0 OR NEW.created_at > 9007199254740991)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE INDEX eval_case_results_matrix_cell_id_fk ON eval_case_results(matrix_cell_id);
--> statement-breakpoint
CREATE INDEX eval_case_results_run_id_fk ON eval_case_results(run_id);
--> statement-breakpoint
CREATE INDEX eval_case_results_execution_attempt_id_fk ON eval_case_results(execution_attempt_id);
--> statement-breakpoint
CREATE TRIGGER plan_frozen_dataset BEFORE INSERT ON eval_plans WHEN NOT EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=NEW.dataset_version_id AND v.frozen_at IS NOT NULL) OR NEW.repetitions<1 BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER matrix_coherence BEFORE INSERT ON eval_expected_matrix WHEN NOT EXISTS (SELECT 1 FROM eval_plans p JOIN eval_cases c ON c.version_id=p.dataset_version_id WHERE p.id=NEW.plan_id AND c.id=NEW.case_id AND p.dataset_version_id=NEW.dataset_version_id AND p.frozen_at IS NULL AND NEW.repetition>=1 AND NEW.repetition<=p.repetitions AND EXISTS (SELECT 1 FROM json_each(p.configurations) WHERE json_extract(value,'$.id')=NEW.configuration_id)) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER plan_complete_matrix BEFORE UPDATE ON eval_plans WHEN OLD.frozen_at IS NULL AND NEW.frozen_at IS NOT NULL AND (SELECT count(*) FROM eval_expected_matrix e WHERE e.plan_id=NEW.id)!=(SELECT count(*) FROM eval_cases c WHERE c.version_id=NEW.dataset_version_id)*json_array_length(NEW.configurations)*NEW.repetitions BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER plan_insert_unfrozen BEFORE INSERT ON eval_plans WHEN NEW.frozen_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER run_frozen_plan BEFORE INSERT ON eval_runs WHEN NOT EXISTS (SELECT 1 FROM eval_plans p WHERE p.id=NEW.eval_plan_id AND p.frozen_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER result_attempts BEFORE INSERT ON eval_case_results WHEN NOT EXISTS (SELECT 1 FROM eval_execution_attempts e JOIN eval_scoring_attempts s ON s.execution_attempt_id=e.id WHERE e.id=NEW.execution_attempt_id AND s.id=NEW.scoring_attempt_id AND e.run_id=NEW.run_id AND e.matrix_cell_id=NEW.matrix_cell_id) OR (NEW.effective_score IS NULL AND NEW.reason_code IS NULL) OR NEW.case_verdict NOT IN ('pass','fail','unscored','invalidated') BEGIN SELECT RAISE(ABORT, 'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_plans_stable_id BEFORE UPDATE ON eval_plans WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_case_results_stable_id BEFORE UPDATE ON eval_case_results WHEN NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT,'RAG_ID_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER plan_shape BEFORE INSERT ON eval_plans WHEN json_type(NEW.configurations)!='array' OR json_array_length(NEW.configurations)<1
OR json_array_length(NEW.configurations)!=(SELECT count(DISTINCT json_extract(value,'$.id')) FROM json_each(NEW.configurations))
OR json_extract(NEW.result_selection_policy,'$.selection') IS NOT 'first_valid_completion'
BEGIN SELECT RAISE(ABORT,'EVAL_PLAN_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER plan_matrix_hash BEFORE UPDATE ON eval_plans WHEN OLD.frozen_at IS NULL AND NEW.frozen_at IS NOT NULL
AND NEW.matrix_hash IS NOT rag_sha256((SELECT json_group_array(json_object('planId',plan_id,'caseId',case_id,'configurationId',configuration_id,'repetition',repetition))
FROM (SELECT * FROM eval_expected_matrix WHERE plan_id=NEW.id ORDER BY case_id,configuration_id,repetition)))
BEGIN SELECT RAISE(ABORT,'EVAL_MATRIX_HASH_MISMATCH'); END;
--> statement-breakpoint
CREATE TRIGGER plan_freeze_coherence BEFORE UPDATE ON eval_plans WHEN NEW.frozen_at IS NOT NULL AND (NOT EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=NEW.dataset_version_id AND v.frozen_at IS NOT NULL)
OR json_type(NEW.configurations)!='array' OR json_array_length(NEW.configurations)<1
OR json_array_length(NEW.configurations)!=(SELECT count(DISTINCT json_extract(value,'$.id')) FROM json_each(NEW.configurations))
OR NEW.repetitions<1 OR json_extract(NEW.result_selection_policy,'$.selection') IS NOT 'first_valid_completion'
OR EXISTS (SELECT 1 FROM eval_expected_matrix m LEFT JOIN eval_cases c ON c.id=m.case_id
 WHERE m.plan_id=NEW.id AND (m.dataset_version_id IS NOT NEW.dataset_version_id OR c.version_id IS NOT NEW.dataset_version_id
 OR m.repetition<1 OR m.repetition>NEW.repetitions OR NOT EXISTS (SELECT 1 FROM json_each(NEW.configurations) WHERE json_extract(value,'$.id')=m.configuration_id)))
OR (SELECT count(*) FROM eval_cases c WHERE c.version_id=NEW.dataset_version_id)<1
OR (SELECT count(*) FROM eval_expected_matrix m WHERE m.plan_id=NEW.id)!=(SELECT count(*) FROM eval_cases c WHERE c.version_id=NEW.dataset_version_id)*json_array_length(NEW.configurations)*NEW.repetitions) BEGIN SELECT RAISE(ABORT,'EVAL_MATRIX_COHERENCE_INVALID'); END;
--> statement-breakpoint
-- New provenance cannot be attached to legacy plans later, or edited after a preview.
CREATE TRIGGER eval_plans_provenance_immutable BEFORE UPDATE ON eval_plans
WHEN NEW.evaluation_mode IS NOT OLD.evaluation_mode OR NEW.result_kind IS NOT OLD.result_kind
 OR NEW.dataset_hash IS NOT OLD.dataset_hash OR NEW.rubric_hash IS NOT OLD.rubric_hash
 OR NEW.model_binding IS NOT OLD.model_binding OR NEW.confirmation_actor IS NOT OLD.confirmation_actor
 OR NEW.confirmation_key IS NOT OLD.confirmation_key OR NEW.confirmation_preview_id IS NOT OLD.confirmation_preview_id
 OR NEW.confirmation_request_hash IS NOT OLD.confirmation_request_hash
BEGIN SELECT RAISE(ABORT,'EVAL_PLAN_PROVENANCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_plans_no_replace BEFORE INSERT ON eval_plans
WHEN EXISTS(SELECT 1 FROM eval_plans p WHERE p.id=NEW.id
 OR (NEW.confirmation_preview_id IS NOT NULL AND p.confirmation_preview_id=NEW.confirmation_preview_id)
 OR (NEW.confirmation_actor IS NOT NULL AND p.confirmation_actor=NEW.confirmation_actor AND p.confirmation_key=NEW.confirmation_key))
BEGIN SELECT RAISE(ABORT,'EVAL_PLAN_PROVENANCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_plans_provenance_insert BEFORE INSERT ON eval_plans
WHEN (NEW.result_kind IS NULL AND (NEW.evaluation_mode IS NOT NULL OR NEW.dataset_hash IS NOT NULL OR NEW.rubric_hash IS NOT NULL
 OR NEW.model_binding IS NOT NULL OR NEW.confirmation_actor IS NOT NULL OR NEW.confirmation_key IS NOT NULL
 OR NEW.confirmation_preview_id IS NOT NULL OR NEW.confirmation_request_hash IS NOT NULL))
OR (NEW.result_kind IS NOT NULL AND (
 NEW.result_kind NOT IN ('engineering_fixture','real_format_parse','retrieval_only','normal_chain_answer','fixed_evidence_answer','gold_diagnostic','historical_replay','mock')
 OR NEW.evaluation_mode IS NULL OR NEW.evaluation_mode NOT IN ('parse','retrieval','answer')
 OR (NEW.result_kind='real_format_parse' AND NEW.evaluation_mode!='parse')
 OR (NEW.result_kind='retrieval_only' AND NEW.evaluation_mode!='retrieval')
 OR (NEW.result_kind IN ('normal_chain_answer','fixed_evidence_answer') AND NEW.evaluation_mode!='answer')
 OR NEW.dataset_hash IS NULL OR length(NEW.dataset_hash)!=64 OR NEW.dataset_hash GLOB '*[^0-9a-f]*'
 OR NEW.rubric_hash IS NULL OR length(NEW.rubric_hash)!=64 OR NEW.rubric_hash GLOB '*[^0-9a-f]*'
 OR length(NEW.control_hash)!=64 OR NEW.control_hash GLOB '*[^0-9a-f]*'
 OR NOT EXISTS(SELECT 1 FROM eval_dataset_versions v WHERE v.id=NEW.dataset_version_id AND v.state='frozen'
   AND v.frozen_at IS NOT NULL AND v.collection_hash=NEW.dataset_hash)
 OR (NEW.evaluation_mode!='answer' AND (NEW.model_profile_id IS NOT NULL OR NEW.model_hash IS NOT NULL OR NEW.model_binding IS NOT NULL))
 OR (NEW.evaluation_mode='answer' AND (NEW.model_profile_id IS NULL OR NEW.model_hash IS NULL OR NEW.model_binding IS NULL
   OR CASE WHEN json_valid(NEW.model_binding) THEN
     json_type(NEW.model_binding)!='object' OR json_extract(NEW.model_binding,'$.id') IS NOT NEW.model_profile_id
     OR json_extract(NEW.model_binding,'$.target.model') IS NOT json_extract(NEW.model_binding,'$.profile.model')
     OR json_type(NEW.model_binding,'$.target.providerId') IS NOT 'text'
     OR json_type(NEW.model_binding,'$.profile') IS NOT 'object' OR json_type(NEW.model_binding,'$.capabilities') IS NOT 'object'
     OR rag_sha256(NEW.model_binding) IS NOT NEW.model_hash
     OR EXISTS(SELECT 1 FROM json_tree(NEW.model_binding) WHERE lower(key) IN ('key','apikey','api_key','encryptedkey','encrypted_key','token','credential'))
   ELSE 1 END))
 OR EXISTS(SELECT 1 FROM json_each(NEW.configurations) c
   WHERE json_extract(c.value,'$.modelProfileId') IS NOT NEW.model_profile_id
   OR json_extract(c.value,'$.controlHash') IS NOT NEW.control_hash)
 OR (NEW.result_kind!='engineering_fixture' AND (
   NEW.confirmation_actor IS NULL OR length(NEW.confirmation_actor)<1 OR length(NEW.confirmation_actor)>128
   OR NEW.confirmation_key IS NULL OR length(NEW.confirmation_key)<16 OR length(NEW.confirmation_key)>128
   OR NEW.confirmation_preview_id IS NULL OR NEW.confirmation_request_hash IS NULL
   OR NOT EXISTS(SELECT 1 FROM change_previews p WHERE p.id=NEW.confirmation_preview_id AND p.action='evaluate'
     AND p.availability='available' AND p.consumed_at=NEW.created_at AND p.expires_at>NEW.created_at
     AND p.content_hash=NEW.confirmation_request_hash)))
)) BEGIN SELECT RAISE(ABORT,'EVAL_PLAN_PROVENANCE_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_runs_provenance_insert BEFORE INSERT ON eval_runs
WHEN NOT EXISTS(SELECT 1 FROM eval_plans p WHERE p.id=NEW.eval_plan_id
 AND NEW.result_kind IS p.result_kind AND NEW.control_hash IS CASE WHEN p.result_kind IS NOT NULL THEN p.control_hash END
 AND NEW.rubric_hash IS p.rubric_hash AND (p.result_kind IS NULL OR NEW.metric_version=p.metric_version))
BEGIN SELECT RAISE(ABORT,'EVAL_RUN_PROVENANCE_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_runs_provenance_immutable BEFORE UPDATE ON eval_runs
WHEN NEW.result_kind IS NOT OLD.result_kind OR NEW.control_hash IS NOT OLD.control_hash OR NEW.rubric_hash IS NOT OLD.rubric_hash
BEGIN SELECT RAISE(ABORT,'EVAL_RUN_PROVENANCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_runs_no_replace BEFORE INSERT ON eval_runs WHEN EXISTS(SELECT 1 FROM eval_runs r WHERE r.id=NEW.id)
BEGIN SELECT RAISE(ABORT,'EVAL_RUN_PROVENANCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_provenance_insert BEFORE INSERT ON eval_scoring_attempts
WHEN NOT EXISTS(SELECT 1 FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id JOIN eval_plans p ON p.id=r.eval_plan_id
 WHERE e.id=NEW.execution_attempt_id AND NEW.rubric_hash IS p.rubric_hash
 AND (p.result_kind IS NULL OR NEW.metric_version=p.metric_version))
 OR (NEW.expires_at IS NOT NULL AND (typeof(NEW.expires_at)!='integer' OR NEW.expires_at<0 OR NEW.expires_at>9007199254740991))
 OR (NEW.rubric_hash IS NULL AND NEW.expires_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'EVAL_SCORING_PROVENANCE_INVALID'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_provenance_immutable BEFORE UPDATE ON eval_scoring_attempts
WHEN NEW.rubric_hash IS NOT OLD.rubric_hash OR NEW.expires_at IS NOT OLD.expires_at
BEGIN SELECT RAISE(ABORT,'EVAL_SCORING_PROVENANCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_scoring_no_replace BEFORE INSERT ON eval_scoring_attempts
WHEN EXISTS(SELECT 1 FROM eval_scoring_attempts s WHERE s.id=NEW.id OR (s.execution_attempt_id=NEW.execution_attempt_id AND s.attempt=NEW.attempt))
BEGIN SELECT RAISE(ABORT,'EVAL_SCORING_PROVENANCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_execution_no_replace BEFORE INSERT ON eval_execution_attempts
WHEN NEW.attempt<1 OR EXISTS(SELECT 1 FROM eval_execution_attempts e WHERE e.id=NEW.id OR (e.run_id=NEW.run_id AND e.matrix_cell_id=NEW.matrix_cell_id AND e.attempt=NEW.attempt))
BEGIN SELECT RAISE(ABORT,'EVAL_EXECUTION_APPEND_ONLY'); END;
--> statement-breakpoint
-- An implicit AUTOINCREMENT value is -1 in BEFORE INSERT. Explicit sequence
-- values are refused; a stored nonpositive value is also refused after insert.
CREATE TRIGGER eval_results_sequence_insert BEFORE INSERT ON eval_case_results WHEN NEW.completion_sequence!=-1
BEGIN SELECT RAISE(ABORT,'EVAL_COMPLETION_SEQUENCE_OWNED'); END;
--> statement-breakpoint
CREATE TRIGGER eval_results_sequence_positive AFTER INSERT ON eval_case_results WHEN NEW.completion_sequence<1
BEGIN SELECT RAISE(ABORT,'EVAL_COMPLETION_SEQUENCE_OWNED'); END;
--> statement-breakpoint
CREATE TRIGGER eval_results_provenance_immutable BEFORE UPDATE ON eval_case_results
WHEN NEW.completion_sequence IS NOT OLD.completion_sequence OR NEW.result_kind IS NOT OLD.result_kind
 OR NEW.control_hash IS NOT OLD.control_hash OR NEW.rubric_hash IS NOT OLD.rubric_hash
 OR NEW.attribution_of IS NOT OLD.attribution_of OR NEW.attribution_version IS NOT OLD.attribution_version
BEGIN SELECT RAISE(ABORT,'EVAL_RESULT_PROVENANCE_IMMUTABLE'); END;
--> statement-breakpoint
CREATE TRIGGER eval_results_no_replace BEFORE INSERT ON eval_case_results
WHEN EXISTS(SELECT 1 FROM eval_case_results v WHERE v.id=NEW.id OR v.completion_sequence=NEW.completion_sequence
 OR (NEW.attribution_of IS NULL AND v.attribution_of IS NULL AND v.scoring_attempt_id=NEW.scoring_attempt_id AND v.dimension=NEW.dimension)
 OR (NEW.attribution_of IS NOT NULL AND v.attribution_of=NEW.attribution_of AND v.attribution_version=NEW.attribution_version))
BEGIN SELECT RAISE(ABORT,'RAG_STORAGE_INVARIANT'); END;
--> statement-breakpoint
CREATE TRIGGER eval_results_provenance_insert BEFORE INSERT ON eval_case_results
WHEN NOT EXISTS(SELECT 1 FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id
 JOIN eval_scoring_attempts s ON s.id=NEW.scoring_attempt_id JOIN eval_execution_attempts e ON e.id=NEW.execution_attempt_id
 WHERE r.id=NEW.run_id AND NEW.result_kind IS p.result_kind
 AND NEW.control_hash IS CASE WHEN p.result_kind IS NOT NULL THEN p.control_hash END
 AND NEW.rubric_hash IS p.rubric_hash AND NEW.rubric_hash IS s.rubric_hash
 AND (p.result_kind IS NULL OR (r.metric_version=p.metric_version AND s.metric_version=p.metric_version
   AND NEW.judge_type=s.judge_type AND NEW.status IN ('not_run','blocked','failed','unscored','invalidated','complete')
   AND (NEW.status!='complete' OR (e.status='complete' AND s.status='complete' AND NEW.judge_type IN ('human','model','deterministic')
     AND NEW.case_verdict IN ('pass','fail') AND NEW.effective_score IS NOT NULL AND NEW.raw_score IS NOT NULL
     AND typeof(NEW.raw_score) IN ('integer','real') AND typeof(NEW.effective_score) IN ('integer','real')
     AND abs(NEW.raw_score)<=1.7976931348623157e308 AND abs(NEW.effective_score)<=1.7976931348623157e308
     AND (s.expires_at IS NULL OR s.expires_at>NEW.created_at)))
   AND (NEW.status='complete' OR (NEW.effective_score IS NULL AND NEW.case_verdict!='pass')))))
 OR typeof(NEW.attribution_version)!='integer' OR NEW.attribution_version<0 OR NEW.attribution_version>9007199254740991
 OR (NEW.attribution_of IS NULL AND NEW.attribution_version!=0)
 OR (NEW.attribution_of IS NOT NULL AND (NEW.status!='invalidated' OR NEW.case_verdict!='invalidated'
   OR NEW.raw_score IS NOT NULL OR NEW.effective_score IS NOT NULL OR NEW.reason_code IS NULL OR length(NEW.reason_code)=0
   OR NOT EXISTS(SELECT 1 FROM eval_case_results b WHERE b.id=NEW.attribution_of AND b.attribution_of IS NULL
     AND b.result_kind IS NEW.result_kind AND b.control_hash IS NEW.control_hash AND b.rubric_hash IS NEW.rubric_hash
     AND b.matrix_cell_id=NEW.matrix_cell_id AND b.run_id=NEW.run_id AND b.execution_attempt_id=NEW.execution_attempt_id
     AND b.scoring_attempt_id=NEW.scoring_attempt_id AND b.dimension=NEW.dimension AND b.judge_type=NEW.judge_type)
   OR NEW.attribution_version!=(SELECT coalesce(max(v.attribution_version),0)+1 FROM eval_case_results v WHERE v.attribution_of=NEW.attribution_of)))
BEGIN SELECT RAISE(ABORT,'EVAL_RESULT_PROVENANCE_INVALID'); END;
--> statement-breakpoint
CREATE TABLE eval_owner64_preflight(ok integer NOT NULL CHECK(ok=1));
--> statement-breakpoint
INSERT INTO eval_owner64_preflight SELECT 0 FROM pragma_foreign_key_check LIMIT 1;
--> statement-breakpoint
DROP TABLE eval_owner64_preflight;
--> statement-breakpoint
PRAGMA defer_foreign_keys=OFF;
